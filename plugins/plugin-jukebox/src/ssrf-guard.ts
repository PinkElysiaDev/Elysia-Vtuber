/**
 * Outbound SSRF protection, official per-source domain allowlists, local music path
 * containment (anti-traversal / anti-symlink escape), and anti-masked-credential-leak
 * validation for `@elysia-ai/plugin-jukebox`.
 *
 * Delegates IPv4/IPv6 CIDR classification, obfuscated-IP blocking, hostname blocklisting,
 * and DNS validation directly to `@elysia-ai/kernel`'s unified L0 SSRF guard.
 */

import { lookup as dnsLookupPromises } from 'node:dns/promises'
import { lstat, realpath } from 'node:fs/promises'
import { isIP } from 'node:net'
import path from 'node:path'
import { pathToFileURL } from 'node:url'
import {
  ElysiaError,
  isBlockedHostname,
  isPathInsideRoot,
  isPrivateOrReservedIp,
  type OutboundDnsLookupFn,
  parseExactSecretReference,
  type ResolvedIpRecord,
  validateOutboundUrl,
} from '@elysia-ai/kernel'
import {
  createJukeboxError,
  JukeboxErrorCode,
  MASKED_SECRET_VALUE,
  MusicSourceKind,
  type OnlineMusicSourceKind,
} from './config.ts'

export { isPrivateOrReservedIp, type ResolvedIpRecord }

/** Maximum redirect hops followed with per-hop SSRF and allowlist verification. */
export const MAX_SOURCE_REDIRECT_HOPS = 5

/** Supported audio file extensions permitted inside `localMusicDir`. */
export const ALLOWED_LOCAL_AUDIO_EXTENSIONS: ReadonlySet<string> = new Set([
  '.mp3',
  '.wav',
  '.flac',
  '.ogg',
  '.m4a',
  '.m4s',
  '.aac',
  '.opus',
])

/**
 * Strict official domain allowlists per online music source (exact hosts + suffix domains).
 *
 * Covers official API, song page, and audio CDN hosts while rejecting arbitrary third-party
 * or multi-tenant shared CDN hosts (such as wildcard `.akamaized.net`).
 */
export const OFFICIAL_SOURCE_DOMAIN_ALLOWLIST: Readonly<
  Record<OnlineMusicSourceKind, readonly string[]>
> = Object.freeze({
  [MusicSourceKind.NETEASE]: Object.freeze([
    'music.163.com',
    'y.music.163.com',
    'interface.music.163.com',
    'interface3.music.163.com',
    '.music.126.net',
  ]),
  [MusicSourceKind.QQMUSIC]: Object.freeze([
    'y.qq.com',
    'c.y.qq.com',
    'u.y.qq.com',
    'i.y.qq.com',
    'ws.stream.qqmusic.qq.com',
    '.stream.qqmusic.qq.com',
    '.aqqmusic.tc.qq.com',
  ]),
  [MusicSourceKind.BILIBILI]: Object.freeze([
    'bilibili.com',
    'www.bilibili.com',
    'm.bilibili.com',
    'api.bilibili.com',
    'b23.tv',
    '.bilivideo.com',
    '.bilivideo.cn',
    'upos-hz-mirrorakam.akamaized.net',
    'upos-sz-mirrorakam.akamaized.net',
  ]),
  [MusicSourceKind.KUGOU]: Object.freeze([
    'kugou.com',
    'www.kugou.com',
    'm.kugou.com',
    'songsearch.kugou.com',
    'wwwapi.kugou.com',
    'trackercdn.kugou.com',
    '.kugou.com',
  ]),
  [MusicSourceKind.KUWO]: Object.freeze([
    'kuwo.cn',
    'www.kuwo.cn',
    'm.kuwo.cn',
    'antiserver.kuwo.cn',
    'search.kuwo.cn',
    '.sycdn.kuwo.cn',
    '.kuwo.cn',
  ]),
})

const HTTPS_PROTOCOL = 'https:'
const ALLOWED_HTTPS_PROTOCOLS: readonly string[] = Object.freeze([HTTPS_PROTOCOL])
const NULL_BYTE_CHAR = '\0'
const ENCODED_NULL_BYTE_PATTERN = /%00/i
const WINDOWS_UNC_PREFIX = '\\\\'
const IPV4_FAMILY = 4 as const
const IPV6_FAMILY = 6 as const
const MAX_ASCII_CONTROL_CODE = 0x1f
const ASCII_DEL_CODE = 0x7f
const MASKED_ASTERISK_PATTERN = /^[*•·]{3,}$/
const MASKED_PLACEHOLDER_LITERALS: ReadonlySet<string> = new Set([
  MASKED_SECRET_VALUE,
  '[redacted]',
  '<redacted>',
  'redacted',
  '[masked]',
  '<masked>',
])
const MASKED_PLACEHOLDER_TOKEN_PATTERN = /(?:\*{3,}|\[redacted\]|<redacted>|\[masked\]|<masked>)/i

/**
 * Injectable DNS lookup signature returning all A/AAAA records for a hostname.
 */
export type JukeboxDnsLookupFn = OutboundDnsLookupFn

/**
 * Split host and suffix allowlist rules accepted by `@elysia-ai/kernel`'s L0 SSRF guard.
 */
export interface SourceAllowlistRules {
  readonly allowedHosts: readonly string[]
  readonly allowedHostSuffixes: readonly string[]
}

/**
 * Input validated by {@link assertSafeSecretUpdate} to block masked-credential exfiltration.
 */
export interface SecretUpdateValidationInput {
  readonly source: OnlineMusicSourceKind
  readonly currentEndpoint: string
  readonly nextEndpoint?: string
  readonly currentSecretRef?: string
  readonly submittedSecretRef?: string
}

/**
 * Outcome returned by {@link assertSafeSecretUpdate}.
 */
export interface SafeSecretUpdateResult {
  readonly endpoint: string
  readonly secretRef: string | undefined
}

function stripIpv6Brackets(hostname: string): string {
  if (hostname.startsWith('[') && hostname.endsWith(']')) {
    return hostname.slice(1, -1)
  }
  return hostname
}

function trimTrailingDots(value: string): string {
  let endIndex = value.length
  while (endIndex > 0 && value[endIndex - 1] === '.') {
    endIndex -= 1
  }
  return endIndex === value.length ? value : value.slice(0, endIndex)
}

function hasControlChar(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= MAX_ASCII_CONTROL_CODE || code === ASCII_DEL_CODE) return true
  }
  return false
}

/**
 * Normalize a raw hostname string (lowercase, strip IPv6 brackets and trailing FQDN dots).
 *
 * @param rawHostname - Raw URL hostname.
 * @returns Normalized lowercase bare hostname.
 */
export function normalizeHostname(rawHostname: string): string {
  return trimTrailingDots(stripIpv6Brackets(rawHostname.trim().toLowerCase()))
}

/**
 * Determine whether a hostname refers to localhost, mDNS `.local`, internal domains,
 * cloud metadata hosts, or a non-public IP literal via `@elysia-ai/kernel`.
 *
 * @param hostname - Raw or normalized hostname.
 * @returns `true` if the hostname is forbidden by SSRF policy.
 */
export function isBlockedInternalHostname(hostname: string): boolean {
  return isBlockedHostname(hostname)
}

/**
 * Determine whether a normalized hostname matches a source's official domain allowlist.
 *
 * Entries starting with `.` match subdomains of that suffix (and never bare suffix spoofing
 * like `evilmusic.126.net`); entries without `.` require exact match.
 *
 * @param hostname - Raw or normalized hostname.
 * @param source - Online music source identifier.
 * @returns `true` when `hostname` is explicitly allowed for `source`.
 */
export function isHostAllowedForSource(hostname: string, source: OnlineMusicSourceKind): boolean {
  const normalized = normalizeHostname(hostname)
  if (
    normalized.length === 0 ||
    normalized.startsWith('.') ||
    isIP(normalized) !== 0 ||
    isBlockedInternalHostname(normalized)
  ) {
    return false
  }
  const allowlist = OFFICIAL_SOURCE_DOMAIN_ALLOWLIST[source]
  return allowlist.some((rule) =>
    rule.startsWith('.')
      ? normalized.length > rule.length && normalized.endsWith(rule)
      : normalized === rule,
  )
}

/**
 * Build exact-host and domain-suffix allowlists for `@elysia-ai/kernel`'s L0 SSRF guard,
 * optionally extending a source's official list with validated operator-configured proxy hosts.
 *
 * @param source - Optional online music source; when omitted, merges all 5 official lists.
 * @param extraAllowedHosts - Optional operator-configured custom proxy hostnames.
 * @returns Frozen `{ allowedHosts, allowedHostSuffixes }` ruleset.
 */
export function buildSourceAllowlistRules(
  source?: OnlineMusicSourceKind,
  extraAllowedHosts?: readonly string[],
): SourceAllowlistRules {
  const entries =
    source !== undefined
      ? OFFICIAL_SOURCE_DOMAIN_ALLOWLIST[source]
      : Object.values(OFFICIAL_SOURCE_DOMAIN_ALLOWLIST).flat()

  const hostSet = new Set<string>()
  const suffixSet = new Set<string>()
  for (const rule of entries) {
    if (rule.startsWith('.')) {
      suffixSet.add(rule)
    } else {
      hostSet.add(rule)
    }
  }

  for (const extraHost of extraAllowedHosts ?? []) {
    const normalized = normalizeHostname(extraHost)
    if (
      normalized.length > 0 &&
      !normalized.startsWith('.') &&
      isIP(normalized) === 0 &&
      !isBlockedInternalHostname(normalized)
    ) {
      hostSet.add(normalized)
    }
  }

  return Object.freeze({
    allowedHosts: Object.freeze([...hostSet]),
    allowedHostSuffixes: Object.freeze([...suffixSet]),
  })
}

/**
 * Extract a validated custom proxy hostname for `source` from its configured endpoint URL
 * when the operator has overridden the default official upstream host.
 *
 * @param source - Online music source identifier.
 * @param configuredEndpoint - Active base URL configured for `source`.
 * @returns Single-element array with the custom proxy hostname, or an empty array.
 */
export function extractCustomAllowedHostsForSource(
  source: OnlineMusicSourceKind,
  configuredEndpoint: string | undefined,
): readonly string[] {
  if (configuredEndpoint === undefined || configuredEndpoint.trim().length === 0) return []
  let parsedUrl: URL
  try {
    parsedUrl = new URL(configuredEndpoint.trim())
  } catch {
    return []
  }
  if (parsedUrl.protocol !== HTTPS_PROTOCOL) return []
  const host = normalizeHostname(parsedUrl.hostname)
  if (
    host.length === 0 ||
    host.startsWith('.') ||
    isIP(host) !== 0 ||
    isBlockedInternalHostname(host) ||
    isHostAllowedForSource(host, source)
  ) {
    return []
  }
  return Object.freeze([host])
}

/**
 * Detect which online music source owns `rawUrl` based on its HTTPS hostname allowlist.
 *
 * @param rawUrl - Candidate absolute URL string.
 * @returns Matching {@link OnlineMusicSourceKind}, or `null` if not an official allowlisted URL.
 */
export function identifySourceByUrl(rawUrl: string): OnlineMusicSourceKind | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (parsedUrl.protocol !== HTTPS_PROTOCOL) return null
  const host = normalizeHostname(parsedUrl.hostname)
  for (const source of Object.keys(OFFICIAL_SOURCE_DOMAIN_ALLOWLIST) as OnlineMusicSourceKind[]) {
    if (isHostAllowedForSource(host, source)) return source
  }
  return null
}

/**
 * Default DNS resolver returning all A/AAAA addresses using `node:dns/promises`.
 *
 * @param hostname - Domain name to resolve.
 * @param signal - Optional cancellation signal.
 * @returns Frozen array of resolved IPv4/IPv6 records.
 */
export async function defaultJukeboxDnsLookup(
  hostname: string,
  signal?: AbortSignal,
): Promise<readonly ResolvedIpRecord[]> {
  signal?.throwIfAborted()
  const entries = await dnsLookupPromises(hostname, { all: true, verbatim: true })
  return Object.freeze(
    entries.map((entry) =>
      Object.freeze({
        address: entry.address,
        family: entry.family === IPV6_FAMILY ? IPV6_FAMILY : IPV4_FAMILY,
      }),
    ),
  )
}

function parseAndValidateHttpsEndpointUrl(rawUrl: string): URL {
  const trimmed = rawUrl.trim()
  if (
    trimmed.length === 0 ||
    trimmed.includes(NULL_BYTE_CHAR) ||
    ENCODED_NULL_BYTE_PATTERN.test(trimmed) ||
    hasControlChar(trimmed)
  ) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: 'Blocked empty or control-character-containing source URL',
    })
  }

  let parsedUrl: URL
  try {
    parsedUrl = new URL(trimmed)
  } catch (error: unknown) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Invalid source URL "${trimmed}"`,
      cause: error,
    })
  }

  if (parsedUrl.protocol !== HTTPS_PROTOCOL) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Disallowed URL protocol "${parsedUrl.protocol}"; only https: is permitted`,
      details: { protocol: parsedUrl.protocol },
    })
  }
  if (parsedUrl.username.length > 0 || parsedUrl.password.length > 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: 'Blocked URL containing embedded credentials',
    })
  }

  const host = normalizeHostname(parsedUrl.hostname)
  if (
    host.length === 0 ||
    host.startsWith('.') ||
    isBlockedInternalHostname(host) ||
    isIP(host) !== 0
  ) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Blocked direct IP or internal hostname "${host}"`,
      details: { host },
    })
  }

  return parsedUrl
}

/**
 * Validate an outbound online-source URL synchronously against HTTPS + allowlist rules and
 * asynchronously against DNS resolution via `@elysia-ai/kernel`'s L0 {@link validateOutboundUrl}.
 *
 * @param rawUrl - Candidate HTTPS URL (including redirect targets).
 * @param options - Optional source scope, operator custom proxy hosts, DNS lookup, and AbortSignal.
 * @returns Validated {@link URL} instance safe for outbound fetch.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SSRF_BLOCKED` (403) on any SSRF violation.
 */
export async function validateOutboundSourceUrl(
  rawUrl: string,
  options?: {
    readonly source?: OnlineMusicSourceKind
    readonly extraAllowedHosts?: readonly string[]
    readonly dnsLookup?: JukeboxDnsLookupFn
    readonly signal?: AbortSignal
  },
): Promise<URL> {
  const trimmed = rawUrl.trim()
  const { allowedHosts, allowedHostSuffixes } = buildSourceAllowlistRules(
    options?.source,
    options?.extraAllowedHosts,
  )

  try {
    const validated = await validateOutboundUrl(trimmed, {
      allowedProtocols: ALLOWED_HTTPS_PROTOCOLS,
      allowedHosts,
      allowedHostSuffixes,
      allowLoopback: false,
      lookupFn: options?.dnsLookup,
      signal: options?.signal,
    })
    const bareHost = normalizeHostname(validated.url.hostname)
    if (isIP(bareHost) !== 0) {
      throw createJukeboxError({
        code: JukeboxErrorCode.SSRF_BLOCKED,
        message: `Blocked direct IP hostname "${bareHost}"`,
        details: { host: bareHost },
      })
    }
    return validated.url
  } catch (error: unknown) {
    if (options?.signal?.aborted) {
      throw options.signal.reason instanceof Error ? options.signal.reason : error
    }
    if (ElysiaError.is(error) && error.code === JukeboxErrorCode.SSRF_BLOCKED) {
      throw error
    }
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: error instanceof Error ? error.message : `Blocked outbound source URL "${trimmed}"`,
      details: ElysiaError.is(error) ? error.details : { source: options?.source ?? null },
      cause: error,
    })
  }
}

async function resolveCanonicalAnchor(targetPath: string): Promise<string> {
  const absolutePath = path.resolve(targetPath)
  const trailingSegments: string[] = []
  let currentPath = absolutePath

  while (true) {
    try {
      const canonical = await realpath(currentPath)
      return trailingSegments.length === 0
        ? canonical
        : path.join(canonical, ...trailingSegments.reverse())
    } catch {
      const parentPath = path.dirname(currentPath)
      if (parentPath === currentPath) return absolutePath
      trailingSegments.push(path.basename(currentPath))
      currentPath = parentPath
    }
  }
}

async function canonicalizeExistingLocalFile(
  resolvedCandidate: string,
  candidatePath: string,
): Promise<string> {
  let linkStats: Awaited<ReturnType<typeof lstat>>
  try {
    linkStats = await lstat(resolvedCandidate)
  } catch (error: unknown) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Local music file does not exist or cannot be inspected safely',
      details: { candidatePath },
      cause: error,
    })
  }

  try {
    return await realpath(resolvedCandidate)
  } catch (error: unknown) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: linkStats.isSymbolicLink()
        ? 'Blocked dangling symbolic link inside localMusicDir'
        : 'Unable to canonicalize local music file path',
      details: { candidatePath },
      cause: error,
    })
  }
}

function resolveLexicallyContainedPath(candidatePath: string, resolvedRoot: string): string {
  const trimmed = candidatePath.trim()
  if (
    trimmed.length === 0 ||
    trimmed.includes(NULL_BYTE_CHAR) ||
    ENCODED_NULL_BYTE_PATTERN.test(trimmed) ||
    trimmed.startsWith(WINDOWS_UNC_PREFIX)
  ) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Local music path contains forbidden null bytes, UNC prefix, or is empty',
    })
  }

  const resolvedCandidate = path.isAbsolute(trimmed)
    ? path.resolve(trimmed)
    : path.resolve(resolvedRoot, trimmed)
  if (!isPathInsideRoot(resolvedCandidate, resolvedRoot)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Local music path escapes the configured localMusicDir boundary',
      details: { candidatePath },
    })
  }
  return resolvedCandidate
}

/**
 * Validate a candidate local audio file path strictly inside `localMusicDir`.
 *
 * Defends against `..` traversal, null bytes, UNC paths, non-audio extensions, and both
 * live and dangling symbolic links escaping `localMusicDir`.
 *
 * @param candidatePath - Relative or absolute candidate audio file path.
 * @param localMusicDir - Configured trusted local music directory.
 * @param rootDir - Workspace root used to resolve relative `localMusicDir`.
 * @returns Canonical absolute path and `file://` URL guaranteed inside `localMusicDir`.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_PATH_FORBIDDEN` (403) on escape or invalid path.
 */
export async function validateLocalMusicFilePath(
  candidatePath: string,
  localMusicDir: string,
  rootDir: string,
): Promise<{
  readonly canonicalPath: string
  readonly relativePosixPath: string
  readonly fileUrl: string
}> {
  const resolvedRoot = path.resolve(rootDir, localMusicDir)
  const resolvedCandidate = resolveLexicallyContainedPath(candidatePath, resolvedRoot)
  const canonicalRoot = await resolveCanonicalAnchor(resolvedRoot)
  const canonicalTarget = await canonicalizeExistingLocalFile(resolvedCandidate, candidatePath)
  const relativePath = path.relative(canonicalRoot, canonicalTarget)
  if (relativePath.length === 0 || !isPathInsideRoot(canonicalTarget, canonicalRoot)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: 'Canonicalized local music file escapes localMusicDir via symbolic link',
      details: { candidatePath },
    })
  }

  const ext = path.extname(canonicalTarget).toLowerCase()
  if (!ALLOWED_LOCAL_AUDIO_EXTENSIONS.has(ext)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PATH_FORBIDDEN,
      message: `Disallowed local audio file extension "${ext || '(none)'}"`,
      details: { extension: ext },
    })
  }

  return {
    canonicalPath: canonicalTarget,
    relativePosixPath: relativePath.split(path.sep).join('/'),
    fileUrl: pathToFileURL(canonicalTarget).href,
  }
}

/**
 * Determine whether a credential string is a masked placeholder (such as `'***'`).
 *
 * @param value - Candidate credential string.
 * @returns `true` if `value` is a masked placeholder that must never be sent or persisted.
 */
export function isMaskedSecretPlaceholder(value: string): boolean {
  const trimmed = value.trim()
  const lowered = trimmed.toLowerCase()
  return (
    MASKED_PLACEHOLDER_LITERALS.has(lowered) ||
    MASKED_ASTERISK_PATTERN.test(trimmed) ||
    MASKED_PLACEHOLDER_TOKEN_PATTERN.test(trimmed)
  )
}

/**
 * Assert that a resolved runtime cookie/credential is NOT a masked placeholder before attaching
 * it to any outbound HTTP request.
 *
 * @param resolvedCredential - Resolved secret string about to be placed in an outbound header.
 * @param source - Online music source identifier.
 * @returns Clean credential string, or `undefined` when empty/unconfigured.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED` (403) if masked.
 */
export function assertUsableOutboundCredential(
  resolvedCredential: string | undefined,
  source: OnlineMusicSourceKind,
): string | undefined {
  if (resolvedCredential === undefined) return undefined
  const trimmed = resolvedCredential.trim()
  if (trimmed.length === 0) return undefined
  if (isMaskedSecretPlaceholder(trimmed)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Refused to transmit masked credential placeholder to "${source}"`,
      details: { source },
    })
  }
  return trimmed
}

/**
 * Assert that a persisted secret configuration value uses `${secret:<key>}` or `${env:<VAR>}`
 * reference syntax rather than raw plaintext credentials or masked placeholders.
 *
 * @param secretRef - Candidate secret reference string to store.
 * @param fieldName - Configuration field name for diagnostics.
 * @returns Trimmed validated `${secret:...}` or `${env:...}` reference.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED` or `RUNTIME_JUKEBOX_PLAINTEXT_SECRET_FORBIDDEN`.
 */
export function assertSecretReferenceOnly(secretRef: string, fieldName: string): string {
  const trimmed = secretRef.trim()
  if (isMaskedSecretPlaceholder(trimmed)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Refused to persist masked placeholder into "${fieldName}"`,
      details: { fieldName },
    })
  }
  if (parseExactSecretReference(trimmed) === undefined) {
    throw createJukeboxError({
      code: JukeboxErrorCode.PLAINTEXT_SECRET_FORBIDDEN,
      message: `Plaintext credential forbidden in "${fieldName}"; use "\${secret:<key>}" or "\${env:<VAR>}"`,
      details: { fieldName },
    })
  }
  return trimmed
}

/**
 * Enforce anti-masked-credential-leak protection when updating an online source's endpoint
 * (official or operator self-hosted HTTPS proxy) and/or secret reference.
 *
 * Blocks the classic exfiltration attack where an attacker submits a masked placeholder (`***`)
 * while simultaneously changing the upstream endpoint host to trick the backend into forwarding
 * an existing stored Cookie to a different host. Also enforces HTTPS + non-internal hostname
 * checks and `${secret:...}` / `${env:...}`-only storage on non-masked updates.
 *
 * @param input - Current and submitted source endpoint & secret reference values.
 * @returns Validated next `{ endpoint, secretRef }` pair.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SECRET_LEAK_BLOCKED` (403), `RUNTIME_JUKEBOX_SSRF_BLOCKED` (403), or `RUNTIME_JUKEBOX_PLAINTEXT_SECRET_FORBIDDEN` (400).
 */
export function assertSafeSecretUpdate(input: SecretUpdateValidationInput): SafeSecretUpdateResult {
  const currentUrl = parseAndValidateHttpsEndpointUrl(input.currentEndpoint)
  const submittedSecret = input.submittedSecretRef?.trim()
  const hasSubmittedMasked =
    submittedSecret !== undefined && isMaskedSecretPlaceholder(submittedSecret)
  const hasEndpointChange =
    input.nextEndpoint !== undefined && input.nextEndpoint.trim() !== input.currentEndpoint.trim()

  if (hasSubmittedMasked && hasEndpointChange) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Blocked source config update for "${input.source}": cannot retain masked secret while changing upstream endpoint`,
      details: { source: input.source },
    })
  }

  const nextUrl =
    input.nextEndpoint !== undefined
      ? parseAndValidateHttpsEndpointUrl(input.nextEndpoint)
      : currentUrl
  const isOriginChanged = nextUrl.origin !== currentUrl.origin

  if (isOriginChanged && input.currentSecretRef !== undefined && submittedSecret === undefined) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      message: `Blocked endpoint origin change for "${input.source}" while retaining existing stored credential`,
      details: { source: input.source },
    })
  }

  if (submittedSecret === undefined) {
    return { endpoint: nextUrl.href, secretRef: input.currentSecretRef }
  }
  if (submittedSecret.length === 0) {
    return { endpoint: nextUrl.href, secretRef: undefined }
  }
  if (hasSubmittedMasked) {
    if (input.currentSecretRef === undefined) {
      throw createJukeboxError({
        code: JukeboxErrorCode.SECRET_LEAK_BLOCKED,
        message: `Refused to store masked secret placeholder for "${input.source}"`,
        details: { source: input.source },
      })
    }
    return { endpoint: nextUrl.href, secretRef: input.currentSecretRef }
  }

  const validatedRef = assertSecretReferenceOnly(submittedSecret, `sourceSecrets.${input.source}`)
  return { endpoint: nextUrl.href, secretRef: validatedRef }
}

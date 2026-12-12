/**
 * Shared SSRF-protected HTTP fetch helper for all 5 online music sources.
 *
 * In production (when `ctx.fetchFn` is omitted), routes every outbound request through
 * `@elysia-ai/kernel`'s DNS-pinned `fetchWithPinnedSsrfGuard` to eliminate DNS-rebinding
 * TOCTOU races. When an injectable `ctx.fetchFn` is supplied for unit tests, enforces the
 * exact same per-hop allowlist, DNS validation, cross-origin Cookie stripping, and byte caps.
 */

import { ElysiaError, fetchWithPinnedSsrfGuard, SsrfErrorCode } from '@elysia-ai/kernel'
import { createJukeboxError, JukeboxErrorCode, type OnlineMusicSourceKind } from '../config.ts'
import {
  assertUsableOutboundCredential,
  buildSourceAllowlistRules,
  extractCustomAllowedHostsForSource,
  MAX_SOURCE_REDIRECT_HOPS,
  validateOutboundSourceUrl,
} from '../ssrf-guard.ts'
import type { JukeboxFetchFn, MusicSourceContext } from './types.ts'

/** Maximum response bytes accepted from an upstream music metadata API (`2 MiB`). */
export const MAX_SOURCE_JSON_BYTES = 2 * 1024 * 1024

const HTTPS_PROTOCOLS: readonly string[] = Object.freeze(['https:'])
const HTTP_METHOD_GET = 'GET'
const REDIRECT_MODE_MANUAL = 'manual' as const
const LOCATION_HEADER = 'location'
const COOKIE_HEADER = 'Cookie'
const USER_AGENT_HEADER = 'User-Agent'
const ACCEPT_HEADER = 'Accept'
const DEFAULT_USER_AGENT = 'Mozilla/5.0 (compatible; ElysiaJukebox/0.1)'
const ACCEPT_JSON = 'application/json, text/plain, */*'
const REDIRECT_STATUS_CODES: ReadonlySet<number> = new Set([301, 302, 303, 307, 308])
const HTTP_OK_MIN = 200
const HTTP_OK_MAX = 299

const UPSTREAM_MAPPED_SSRF_CODES: ReadonlySet<string> = new Set([
  SsrfErrorCode.RESPONSE_TOO_LARGE,
  SsrfErrorCode.REQUEST_TIMEOUT,
  SsrfErrorCode.TRANSPORT_ERROR,
])

/**
 * Options accepted by {@link safeSourceFetch} and {@link safeSourceFetchJson}.
 */
export interface SafeSourceFetchOptions {
  readonly source: OnlineMusicSourceKind
  readonly url: string
  readonly ctx: MusicSourceContext
  readonly method?: string
  readonly headers?: Readonly<Record<string, string>>
  readonly body?: string
  readonly signal?: AbortSignal
  readonly maxRedirects?: number
}

function buildRequestSignal(timeoutMs: number, callerSignal?: AbortSignal): AbortSignal {
  const timeoutSignal = AbortSignal.timeout(timeoutMs)
  return callerSignal !== undefined ? AbortSignal.any([callerSignal, timeoutSignal]) : timeoutSignal
}

function buildSafeHeaders(
  source: OnlineMusicSourceKind,
  ctx: MusicSourceContext,
  extraHeaders?: Readonly<Record<string, string>>,
  shouldIncludeCookie = true,
): Record<string, string> {
  const merged: Record<string, string> = {
    [USER_AGENT_HEADER]: DEFAULT_USER_AGENT,
    [ACCEPT_HEADER]: ACCEPT_JSON,
    ...extraHeaders,
  }
  if (!shouldIncludeCookie) return merged

  const cookie = assertUsableOutboundCredential(ctx.resolveCookie(source), source)
  if (cookie !== undefined) {
    merged[COOKIE_HEADER] = cookie
  }
  return merged
}

async function readBoundedResponseText(response: Response): Promise<string> {
  if (response.body === null) return ''
  const reader = response.body.getReader()
  const decoder = new TextDecoder('utf-8')
  const chunks: string[] = []
  let totalBytes = 0

  while (true) {
    const { done, value } = await reader.read()
    if (done) break
    totalBytes += value.byteLength
    if (totalBytes > MAX_SOURCE_JSON_BYTES) {
      await reader.cancel().catch(() => {})
      throw createJukeboxError({
        code: JukeboxErrorCode.UPSTREAM_ERROR,
        message: 'Music source API response exceeded maximum byte ceiling',
      })
    }
    chunks.push(decoder.decode(value, { stream: true }))
  }
  chunks.push(decoder.decode())
  return chunks.join('')
}

function resolveValidatedRedirectLocation(
  response: Response,
  currentUrl: URL,
  source: OnlineMusicSourceKind,
): string {
  const location = response.headers.get(LOCATION_HEADER)
  void response.body?.cancel().catch(() => {})
  if (location === null || location.trim().length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `Music source "${source}" redirect missing Location header`,
    })
  }
  return new URL(location, currentUrl).href
}

function mapPinnedFetchError(
  error: unknown,
  source: OnlineMusicSourceKind,
  callerSignal?: AbortSignal,
): never {
  if (callerSignal?.aborted) {
    throw callerSignal.reason instanceof Error ? callerSignal.reason : error
  }
  if (ElysiaError.is(error) && UPSTREAM_MAPPED_SSRF_CODES.has(error.code)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.UPSTREAM_ERROR,
      message: error.message,
      details: { source, ...(error.details ?? {}) },
      cause: error,
    })
  }
  throw createJukeboxError({
    code: JukeboxErrorCode.SSRF_BLOCKED,
    message: error instanceof Error ? error.message : `Blocked outbound request for "${source}"`,
    details: ElysiaError.is(error) ? { source, ...(error.details ?? {}) } : { source },
    cause: error,
  })
}

async function executePinnedSafeFetch(
  options: SafeSourceFetchOptions,
  extraAllowedHosts: readonly string[],
): Promise<Response> {
  const { allowedHosts, allowedHostSuffixes } = buildSourceAllowlistRules(
    options.source,
    extraAllowedHosts,
  )
  const headers = buildSafeHeaders(options.source, options.ctx, options.headers, true)

  let pinnedResult: Awaited<ReturnType<typeof fetchWithPinnedSsrfGuard>>
  try {
    pinnedResult = await fetchWithPinnedSsrfGuard(options.url, {
      allowedProtocols: HTTPS_PROTOCOLS,
      allowedHosts,
      allowedHostSuffixes,
      allowLoopback: false,
      lookupFn: options.ctx.dnsLookup,
      method: options.method ?? HTTP_METHOD_GET,
      headers,
      body: options.body,
      maxRedirects: options.maxRedirects ?? MAX_SOURCE_REDIRECT_HOPS,
      maxResponseBytes: MAX_SOURCE_JSON_BYTES,
      timeoutMs: options.ctx.requestTimeoutMs,
      signal: options.signal,
    })
  } catch (error: unknown) {
    mapPinnedFetchError(error, options.source, options.signal)
  }

  if (pinnedResult.status < HTTP_OK_MIN || pinnedResult.status > HTTP_OK_MAX) {
    throw createJukeboxError({
      code: JukeboxErrorCode.UPSTREAM_ERROR,
      message: `Music source "${options.source}" returned HTTP ${String(pinnedResult.status)}`,
      details: { source: options.source, status: pinnedResult.status },
    })
  }

  return new Response(Buffer.from(pinnedResult.body), {
    status: pinnedResult.status,
    headers: pinnedResult.headers,
  })
}

async function executeInjectedSafeFetch(
  options: SafeSourceFetchOptions,
  fetchFn: JukeboxFetchFn,
  extraAllowedHosts: readonly string[],
): Promise<Response> {
  const maxHops = options.maxRedirects ?? MAX_SOURCE_REDIRECT_HOPS
  const signal = buildRequestSignal(options.ctx.requestTimeoutMs, options.signal)
  let currentUrl = await validateOutboundSourceUrl(options.url, {
    source: options.source,
    extraAllowedHosts,
    dnsLookup: options.ctx.dnsLookup,
    signal,
  })
  const initialOrigin = currentUrl.origin

  for (let hop = 0; hop <= maxHops; hop += 1) {
    const isSameOrigin = currentUrl.origin === initialOrigin
    const headers = buildSafeHeaders(options.source, options.ctx, options.headers, isSameOrigin)
    const response = await fetchFn(currentUrl.href, {
      method: hop === 0 ? (options.method ?? HTTP_METHOD_GET) : HTTP_METHOD_GET,
      headers,
      body: hop === 0 ? options.body : undefined,
      redirect: REDIRECT_MODE_MANUAL,
      signal,
    })

    if (!REDIRECT_STATUS_CODES.has(response.status)) {
      if (response.status < HTTP_OK_MIN || response.status > HTTP_OK_MAX) {
        throw createJukeboxError({
          code: JukeboxErrorCode.UPSTREAM_ERROR,
          message: `Music source "${options.source}" returned HTTP ${String(response.status)}`,
          details: { source: options.source, status: response.status },
        })
      }
      return response
    }

    const nextCandidate = resolveValidatedRedirectLocation(response, currentUrl, options.source)
    currentUrl = await validateOutboundSourceUrl(nextCandidate, {
      source: options.source,
      extraAllowedHosts,
      dnsLookup: options.ctx.dnsLookup,
      signal,
    })
  }

  throw createJukeboxError({
    code: JukeboxErrorCode.SSRF_BLOCKED,
    message: `Music source "${options.source}" exceeded maximum redirect hops (${String(maxHops)})`,
    details: { source: options.source, maxHops },
  })
}

/**
 * Execute an SSRF-guarded HTTP request for an online music source, enforcing HTTPS-only
 * allowlists (official domains plus any operator-configured custom proxy host), per-hop
 * DNS validation, DNS pinning in production, and cross-origin `Cookie` header stripping.
 *
 * @param options - Source identifier, target URL, runtime context, and optional headers/body.
 * @returns Verified HTTP {@link Response} with a 2xx status.
 */
export async function safeSourceFetch(options: SafeSourceFetchOptions): Promise<Response> {
  const extraAllowedHosts = extractCustomAllowedHostsForSource(
    options.source,
    options.ctx.endpoints[options.source],
  )
  if (options.ctx.fetchFn !== undefined) {
    return executeInjectedSafeFetch(options, options.ctx.fetchFn, extraAllowedHosts)
  }
  return executePinnedSafeFetch(options, extraAllowedHosts)
}

/**
 * Fetch and parse a JSON payload through {@link safeSourceFetch}.
 *
 * @param options - Source fetch options.
 * @returns Parsed JSON value.
 */
export async function safeSourceFetchJson(options: SafeSourceFetchOptions): Promise<unknown> {
  const response = await safeSourceFetch(options)
  const rawText = await readBoundedResponseText(response)
  try {
    return JSON.parse(rawText) as unknown
  } catch (error: unknown) {
    throw createJukeboxError({
      code: JukeboxErrorCode.UPSTREAM_ERROR,
      message: `Music source "${options.source}" returned invalid JSON`,
      details: { source: options.source },
      cause: error,
    })
  }
}

/**
 * Validate a resolved external audio stream URL against the source's SSRF and domain allowlist
 * (plus any operator-configured custom proxy host) before passing it downstream to `ctx.audio.play`.
 *
 * @param rawUrl - Candidate stream URL returned by a music source API.
 * @param source - Online music source identifier.
 * @param ctx - Active source execution context.
 * @param signal - Optional abort signal.
 * @returns Verified canonical HTTPS URL string.
 */
export async function validateResolvedStreamUrl(
  rawUrl: string,
  source: OnlineMusicSourceKind,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<string> {
  const extraAllowedHosts = extractCustomAllowedHostsForSource(source, ctx.endpoints[source])
  const validated = await validateOutboundSourceUrl(rawUrl, {
    source,
    extraAllowedHosts,
    dnsLookup: ctx.dnsLookup,
    signal,
  })
  return validated.href
}

/**
 * Read a clean string property from an untyped JSON object record, or empty string if absent.
 *
 * @param record - Candidate JSON object.
 * @param key - Field name to read.
 * @returns Trimmed string value or `""`.
 */
export function readJsonString(record: Record<string, unknown>, key: string): string {
  const value = record[key]
  if (typeof value === 'string') return value.trim()
  if (typeof value === 'number' && Number.isFinite(value)) return String(value)
  return ''
}

/**
 * Read a finite non-negative number property from an untyped JSON object record, or `0`.
 *
 * @param record - Candidate JSON object.
 * @param key - Field name to read.
 * @returns Non-negative finite number or `0`.
 */
export function readJsonNonNegativeNumber(record: Record<string, unknown>, key: string): number {
  const value = record[key]
  if (typeof value === 'number' && Number.isFinite(value) && value >= 0) return value
  if (typeof value === 'string' && value.trim().length > 0) {
    const parsed = Number(value)
    if (Number.isFinite(parsed) && parsed >= 0) return parsed
  }
  return 0
}

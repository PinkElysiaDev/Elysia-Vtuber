/**
 * Music source registry aggregating all 6 official jukebox adapters (`netease`, `qqmusic`,
 * `bilibili`, `kugou`, `kuwo`, `local`) and URL/query dispatch helpers.
 */

import {
  createJukeboxError,
  JukeboxErrorCode,
  type JukeboxTrack,
  MusicSourceKind,
  type OnlineMusicSourceKind,
} from '../config.ts'
import { identifySourceByUrl, validateOutboundSourceUrl } from '../ssrf-guard.ts'
import { createBilibiliSourceAdapter } from './bilibili.ts'
import { createKugouSourceAdapter } from './kugou.ts'
import { createKuwoSourceAdapter } from './kuwo.ts'
import { createLocalSourceAdapter } from './local.ts'
import { createNeteaseSourceAdapter } from './netease.ts'
import { createQqMusicSourceAdapter } from './qqmusic.ts'
import type { MusicSourceAdapter, MusicSourceContext } from './types.ts'

const EXPLICIT_URL_SCHEME_PATTERN =
  /^(?:[a-zA-Z][a-zA-Z0-9+.-]*:\/\/|(?:file|ftp|http|https|ws|wss|gopher|javascript|data|dict|ldap):)/i
const LOCAL_PREFIX_PATTERN = /^local:(.+)$/i

/**
 * Parsed URL-to-source extraction outcome.
 */
export interface ParsedSourceUrlTrackRef {
  readonly source: OnlineMusicSourceKind
  readonly songId: string
}

/**
 * Construct the default map of all 6 official {@link MusicSourceAdapter} instances.
 *
 * @returns Frozen lookup map keyed by {@link MusicSourceKind}.
 */
export function createDefaultMusicSourceAdapters(): Readonly<
  Record<MusicSourceKind, MusicSourceAdapter>
> {
  return Object.freeze({
    [MusicSourceKind.NETEASE]: createNeteaseSourceAdapter(),
    [MusicSourceKind.QQMUSIC]: createQqMusicSourceAdapter(),
    [MusicSourceKind.BILIBILI]: createBilibiliSourceAdapter(),
    [MusicSourceKind.KUGOU]: createKugouSourceAdapter(),
    [MusicSourceKind.KUWO]: createKuwoSourceAdapter(),
    [MusicSourceKind.LOCAL]: createLocalSourceAdapter(),
  })
}

const DEFAULT_ADAPTERS_FOR_URL_PARSE = createDefaultMusicSourceAdapters()

/**
 * Extract the relative path from a `local:<relativePath>` song request prefix, or `null`.
 *
 * @param rawQuery - Raw user song request query.
 * @returns Trimmed relative local path when prefixed with `local:`, otherwise `null`.
 */
export function extractLocalPrefixedPath(rawQuery: string): string | null {
  const match = LOCAL_PREFIX_PATTERN.exec(rawQuery.trim())
  const target = match?.[1]?.trim() ?? ''
  return target.length > 0 ? target : null
}

/**
 * Determine whether a user query string is an explicit URL or dangerous URI scheme
 * (such as `http://`, `https://`, `file:`, `ftp:`, `gopher:`, `javascript:`, `data:`),
 * without misclassifying `local:` references or song titles containing colons (e.g. `Re:Zero`).
 *
 * @param rawQuery - Raw user song request query.
 * @returns `true` if `rawQuery` carries a URL/URI scheme prefix.
 */
export function isUrlLikeQuery(rawQuery: string): boolean {
  return EXPLICIT_URL_SCHEME_PATTERN.test(rawQuery.trim())
}

/**
 * Synchronously extract `(source, songId)` from an official HTTPS song URL without performing
 * network I/O, or return `null` when the input is not an official song link.
 *
 * @param rawUrl - Candidate official HTTPS song URL.
 * @param adapters - Optional custom source adapter map (defaults to all 6 official adapters).
 * @returns Canonical `{ source, songId }` pair, or `null`.
 */
export function extractSongRefFromOfficialUrl(
  rawUrl: string,
  adapters: Readonly<Record<MusicSourceKind, MusicSourceAdapter>> = DEFAULT_ADAPTERS_FOR_URL_PARSE,
): ParsedSourceUrlTrackRef | null {
  const detectedSource = identifySourceByUrl(rawUrl)
  if (detectedSource === null) return null
  const songId = adapters[detectedSource].parseUrl?.(rawUrl.trim()) ?? null
  if (songId === null || songId.length === 0) return null
  return { source: detectedSource, songId }
}

/**
 * Validate an input URL against SSRF & official domain allowlists and extract its
 * `(source, songId)` reference.
 *
 * @param rawUrl - User-supplied URL string.
 * @param adapters - Registered music source adapters.
 * @param ctx - Active music source context for DNS SSRF validation.
 * @param signal - Optional cancellation signal.
 * @returns Validated source and extracted `songId`.
 * @throws {ElysiaError} With `RUNTIME_JUKEBOX_SSRF_BLOCKED` if the URL violates SSRF rules,
 * or `RUNTIME_JUKEBOX_INVALID_INPUT` if the URL matches no supported song route.
 */
export async function parseAndValidateSongUrl(
  rawUrl: string,
  adapters: Readonly<Record<MusicSourceKind, MusicSourceAdapter>>,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ParsedSourceUrlTrackRef> {
  const validatedUrl = await validateOutboundSourceUrl(rawUrl, {
    dnsLookup: ctx.dnsLookup,
    signal,
  })
  const detectedSource = identifySourceByUrl(validatedUrl.href)
  if (detectedSource === null) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SSRF_BLOCKED,
      message: `URL "${validatedUrl.href}" does not belong to any official music source`,
    })
  }

  const songId = adapters[detectedSource].parseUrl?.(validatedUrl.href) ?? null
  if (songId === null || songId.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.INVALID_INPUT,
      message: `Could not extract a track ID from "${detectedSource}" URL`,
      details: { source: detectedSource },
    })
  }

  return { source: detectedSource, songId }
}

async function resolveLocalPrefixedTrack(
  localRef: string,
  orderedSources: readonly MusicSourceKind[],
  adapters: Readonly<Record<MusicSourceKind, MusicSourceAdapter>>,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<JukeboxTrack> {
  if (!orderedSources.includes(MusicSourceKind.LOCAL)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SOURCE_DISABLED,
      message: 'Local music source is not enabled',
    })
  }
  const localTrack = await adapters[MusicSourceKind.LOCAL].resolveTrack(localRef, ctx, signal)
  if (localTrack !== null) return localTrack
  throw createJukeboxError({
    code: JukeboxErrorCode.TRACK_NOT_FOUND,
    message: `Local track "${localRef}" not found`,
  })
}

async function resolveOfficialUrlTrack(
  rawUrl: string,
  orderedSources: readonly MusicSourceKind[],
  adapters: Readonly<Record<MusicSourceKind, MusicSourceAdapter>>,
  ctx: MusicSourceContext,
  prevalidatedRef?: ParsedSourceUrlTrackRef | null,
  signal?: AbortSignal,
): Promise<JukeboxTrack> {
  const parsedRef =
    prevalidatedRef ?? (await parseAndValidateSongUrl(rawUrl, adapters, ctx, signal))
  if (!orderedSources.includes(parsedRef.source)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.SOURCE_DISABLED,
      message: `Music source "${parsedRef.source}" is not enabled`,
      details: { source: parsedRef.source },
    })
  }
  const resolved = await adapters[parsedRef.source].resolveTrack(parsedRef.songId, ctx, signal)
  if (resolved !== null) return resolved
  throw createJukeboxError({
    code: JukeboxErrorCode.TRACK_NOT_FOUND,
    message: `Track "${parsedRef.songId}" could not be resolved from "${parsedRef.source}"`,
    details: { source: parsedRef.source, songId: parsedRef.songId },
  })
}

/**
 * Resolve a raw text query, `local:<relativePath>` reference, or official song URL
 * into a single canonical {@link JukeboxTrack}.
 *
 * @param rawQuery - User query, local path reference, or HTTPS song URL.
 * @param orderedSources - Enabled sources ordered by search priority.
 * @param adapters - Registered music source adapters.
 * @param ctx - Active music source context.
 * @param signal - Optional cancellation signal.
 * @param prevalidatedUrlRef - Optional already-validated URL ref avoiding duplicate DNS/SSRF checks.
 * @returns First resolved {@link JukeboxTrack}.
 */
export async function resolveTrackFromQuery(
  rawQuery: string,
  orderedSources: readonly MusicSourceKind[],
  adapters: Readonly<Record<MusicSourceKind, MusicSourceAdapter>>,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
  prevalidatedUrlRef?: ParsedSourceUrlTrackRef | null,
): Promise<JukeboxTrack> {
  const trimmed = rawQuery.trim()
  const localPath = extractLocalPrefixedPath(trimmed)
  if (localPath !== null) {
    return resolveLocalPrefixedTrack(localPath, orderedSources, adapters, ctx, signal)
  }
  if (prevalidatedUrlRef != null || isUrlLikeQuery(trimmed)) {
    return resolveOfficialUrlTrack(
      trimmed,
      orderedSources,
      adapters,
      ctx,
      prevalidatedUrlRef,
      signal,
    )
  }

  for (const sourceKind of orderedSources) {
    const adapter = adapters[sourceKind]
    if (sourceKind !== MusicSourceKind.LOCAL) {
      const directTrack = await adapter.resolveTrack(trimmed, ctx, signal)
      if (directTrack !== null) return directTrack
    }
    const results = await adapter.search(trimmed, 1, ctx, signal)
    if (results[0] !== undefined) return results[0]
  }

  throw createJukeboxError({
    code: JukeboxErrorCode.TRACK_NOT_FOUND,
    message: `No playable track found for query "${trimmed}"`,
    details: { query: trimmed },
  })
}

export {
  type BilibiliSourceAdapterOptions,
  type BilibiliWbiKeys,
  type BilibiliWbiSignedResult,
  createBilibiliSourceAdapter,
  deriveBilibiliMixinKey,
  extractBilibiliWbiKeyFromUrl,
  signBilibiliWbiParams,
} from './bilibili.ts'
export {
  MAX_SOURCE_JSON_BYTES,
  readJsonNonNegativeNumber,
  readJsonString,
  type SafeSourceFetchOptions,
  safeSourceFetch,
  safeSourceFetchJson,
  validateResolvedStreamUrl,
} from './http-client.ts'
export { createKugouSourceAdapter } from './kugou.ts'
export { createKuwoSourceAdapter } from './kuwo.ts'
export { createLocalSourceAdapter } from './local.ts'
export { createNeteaseSourceAdapter } from './netease.ts'
export { createQqMusicSourceAdapter } from './qqmusic.ts'
export {
  DEFAULT_SOURCE_ENDPOINTS,
  DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
  type JukeboxFetchFn,
  type MusicSourceAdapter,
  type MusicSourceContext,
  type ResolvedAudioStream,
} from './types.ts'

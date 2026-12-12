/**
 * Bilibili video/audio (`bilibili`) source adapter for `@elysia-ai/plugin-jukebox`
 * with standard WBI request signing (`mixinKey` permutation, `wts`, and MD5 `w_rid`).
 */

import { createHash } from 'node:crypto'
import { isPlainRecord } from '@elysia-ai/kernel'
import {
  createJukeboxError,
  JukeboxErrorCode,
  type JukeboxTrack,
  MusicSourceKind,
} from '../config.ts'
import { isHostAllowedForSource } from '../ssrf-guard.ts'
import {
  readJsonNonNegativeNumber,
  readJsonString,
  safeSourceFetchJson,
  validateResolvedStreamUrl,
} from './http-client.ts'
import type { MusicSourceAdapter, MusicSourceContext, ResolvedAudioStream } from './types.ts'

const BILIBILI_REFERER = 'https://www.bilibili.com/'
const BILIBILI_BVID_PATTERN = /(BV[0-9A-Za-z]{10})/
const BILIBILI_AUDIO_ID_PATTERN = /\bau(\d{3,16})\b/i
const BILIBILI_EXACT_AUDIO_ID_PATTERN = /^au(\d{3,16})$/i
const BILIBILI_EXACT_ID_PATTERN = /^(?:BV[0-9A-Za-z]{10}|au\d{3,16})$/i
const BILIBILI_AUDIO_URL_PRIVILEGE = '2'
const BILIBILI_AUDIO_URL_QUALITY = '2'
const HTML_EM_TAG_PATTERN = /<\/?em[^>]*>/gi
const DURATION_SPLIT_PATTERN = ':'
const SECONDS_PER_MINUTE = 60
const MS_PER_SECOND = 1_000
const BILIBILI_DASH_FNVAL = '16'
const WBI_MIXIN_KEY_LENGTH = 32
const WBI_FORBIDDEN_VALUE_CHARS = /[!'()*]/g
const WBI_MD5_ALGORITHM = 'md5'
const WBI_HEX_ENCODING = 'hex'
const DEFAULT_WBI_KEY_TTL_MS = 6 * 60 * 60 * 1_000

/**
 * Standard 64-entry Bilibili WBI mixin permutation table.
 */
const WBI_MIXIN_KEY_ENC_TAB: readonly number[] = Object.freeze([
  46, 47, 18, 2, 53, 8, 23, 32, 15, 50, 10, 31, 58, 3, 45, 35, 27, 43, 5, 49, 33, 9, 42, 19, 29, 28,
  14, 39, 12, 38, 41, 13, 37, 48, 7, 16, 24, 55, 40, 61, 26, 17, 0, 1, 60, 51, 30, 4, 22, 25, 54,
  21, 56, 59, 6, 63, 57, 62, 11, 36, 20, 34, 44, 52,
])

/**
 * Pair of Bilibili WBI keys extracted from `/x/web-interface/nav` (`img_url` & `sub_url`).
 */
export interface BilibiliWbiKeys {
  readonly imgKey: string
  readonly subKey: string
}

/**
 * Result produced by {@link signBilibiliWbiParams}.
 */
export interface BilibiliWbiSignedResult {
  readonly wts: string
  readonly w_rid: string
  readonly queryString: string
  readonly params: Readonly<Record<string, string>>
}

/**
 * Optional configuration for {@link createBilibiliSourceAdapter} supporting deterministic
 * WBI key injection and custom clocks for unit testing.
 */
export interface BilibiliSourceAdapterOptions {
  readonly wbiKeys?: BilibiliWbiKeys
  readonly wbiKeyTtlMs?: number
  readonly now?: () => number
}

interface CachedWbiKeysEntry {
  readonly endpoint: string
  readonly keys: BilibiliWbiKeys
  readonly fetchedAt: number
}

/**
 * Extract the WBI key stem from a Bilibili `img_url` or `sub_url` image path
 * (e.g. `https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png` -> `7cd084...`).
 *
 * @param rawUrl - Image URL returned inside `/x/web-interface/nav` `data.wbi_img`.
 * @returns Extracted key stem, or `""` if invalid.
 */
export function extractBilibiliWbiKeyFromUrl(rawUrl: string): string {
  const trimmed = rawUrl.trim()
  if (trimmed.length === 0) return ''
  const withoutFragment = trimmed.split('#')[0] ?? trimmed
  const withoutQuery = withoutFragment.split('?')[0] ?? withoutFragment
  const slashIndex = withoutQuery.lastIndexOf('/')
  const fileName = slashIndex >= 0 ? withoutQuery.slice(slashIndex + 1) : withoutQuery
  const dotIndex = fileName.lastIndexOf('.')
  const stem = dotIndex > 0 ? fileName.slice(0, dotIndex) : fileName
  return stem.trim()
}

/**
 * Derive the 32-character Bilibili WBI `mixinKey` from `(imgKey, subKey)` using the
 * canonical 64-entry permutation table.
 *
 * @param imgKey - WBI image key stem.
 * @param subKey - WBI sub key stem.
 * @returns 32-character shuffled mixin key.
 */
export function deriveBilibiliMixinKey(imgKey: string, subKey: string): string {
  const combined = `${imgKey}${subKey}`
  let mixed = ''
  for (const position of WBI_MIXIN_KEY_ENC_TAB) {
    const ch = combined[position]
    if (ch !== undefined) mixed += ch
    if (mixed.length >= WBI_MIXIN_KEY_LENGTH) break
  }
  return mixed
}

/**
 * Sign a Bilibili WBI query parameter object:
 * 1. Injects second-precision `wts` timestamp;
 * 2. Sorts keys lexicographically and strips forbidden characters (`!'()*`) from values;
 * 3. Encodes canonical `key=value` pairs with `encodeURIComponent`;
 * 4. Computes `w_rid = md5(query + mixinKey)`.
 *
 * @param params - Un-signed request query parameters.
 * @param keys - Active `{ imgKey, subKey }` pair.
 * @param wtsSeconds - Optional Unix timestamp in seconds (defaults to current clock).
 * @returns Signed `{ wts, w_rid, queryString, params }`.
 */
export function signBilibiliWbiParams(
  params: Readonly<Record<string, string | number>>,
  keys: BilibiliWbiKeys,
  wtsSeconds: number = Math.floor(Date.now() / MS_PER_SECOND),
): BilibiliWbiSignedResult {
  const mixinKey = deriveBilibiliMixinKey(keys.imgKey, keys.subKey)
  const wts = String(Math.floor(wtsSeconds))
  const combined: Record<string, string | number> = { ...params, wts }
  const sortedKeys = Object.keys(combined).sort()

  const sanitizedParams: Record<string, string> = {}
  const encodedPairs: string[] = []
  for (const key of sortedKeys) {
    const rawValue = String(combined[key] ?? '')
    const sanitizedValue = rawValue.replace(WBI_FORBIDDEN_VALUE_CHARS, '')
    sanitizedParams[key] = sanitizedValue
    encodedPairs.push(`${encodeURIComponent(key)}=${encodeURIComponent(sanitizedValue)}`)
  }

  const canonicalQuery = encodedPairs.join('&')
  const wRid = createHash(WBI_MD5_ALGORITHM)
    .update(`${canonicalQuery}${mixinKey}`)
    .digest(WBI_HEX_ENCODING)

  sanitizedParams.w_rid = wRid
  return Object.freeze({
    wts,
    w_rid: wRid,
    queryString: `${canonicalQuery}&w_rid=${wRid}`,
    params: Object.freeze(sanitizedParams),
  })
}

function stripSearchHighlightTags(rawTitle: string): string {
  return rawTitle.replace(HTML_EM_TAG_PATTERN, '').trim()
}

function parseBilibiliDurationMs(rawDuration: unknown): number {
  if (typeof rawDuration === 'number' && Number.isFinite(rawDuration) && rawDuration >= 0) {
    return rawDuration * MS_PER_SECOND
  }
  if (typeof rawDuration !== 'string' || rawDuration.trim().length === 0) return 0

  const segments = rawDuration.trim().split(DURATION_SPLIT_PATTERN)
  let totalSeconds = 0
  for (const segment of segments) {
    const numeric = Number(segment)
    if (!Number.isFinite(numeric) || numeric < 0) return 0
    totalSeconds = totalSeconds * SECONDS_PER_MINUTE + numeric
  }
  return totalSeconds * MS_PER_SECOND
}

function mapBilibiliItemToTrack(rawItem: Record<string, unknown>): JukeboxTrack | null {
  const bvid = readJsonString(rawItem, 'bvid')
  const rawAudioId = readJsonString(rawItem, 'auid')
  const songId = bvid.length > 0 ? bvid : rawAudioId.length > 0 ? `au${rawAudioId}` : ''
  const title = stripSearchHighlightTags(readJsonString(rawItem, 'title'))
  if (songId.length === 0 || title.length === 0) return null

  const ownerObj = isPlainRecord(rawItem.owner) ? rawItem.owner : null
  const artist =
    readJsonString(rawItem, 'author') || (ownerObj !== null ? readJsonString(ownerObj, 'name') : '')
  const rawCover = readJsonString(rawItem, 'pic')
  const coverUrl = rawCover.startsWith('//') ? `https:${rawCover}` : rawCover

  return Object.freeze({
    source: MusicSourceKind.BILIBILI,
    songId,
    title,
    artist,
    album: '',
    durationMs: parseBilibiliDurationMs(rawItem.duration),
    coverUrl,
  })
}

function parseBilibiliUrl(rawUrl: string): string | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (!isHostAllowedForSource(parsedUrl.hostname, MusicSourceKind.BILIBILI)) return null

  const bvidMatch = BILIBILI_BVID_PATTERN.exec(parsedUrl.pathname)
  if (bvidMatch?.[1] !== undefined) return bvidMatch[1]

  const audioMatch = BILIBILI_AUDIO_ID_PATTERN.exec(parsedUrl.pathname)
  if (audioMatch?.[1] !== undefined) return `au${audioMatch[1]}`
  return null
}

function extractBilibiliAudioSid(songId: string): string | null {
  const match = BILIBILI_EXACT_AUDIO_ID_PATTERN.exec(songId.trim())
  return match?.[1] ?? null
}

function inferBilibiliStreamFormat(
  rawUrl: string,
  fallbackFormat: ResolvedAudioStream['format'],
): ResolvedAudioStream['format'] {
  try {
    const pathname = new URL(rawUrl).pathname.toLowerCase()
    if (pathname.endsWith('.m4s')) return 'm4s'
    if (pathname.endsWith('.m4a')) return 'm4a'
    if (pathname.endsWith('.mp4')) return 'mp4'
    if (pathname.endsWith('.aac')) return 'aac'
    if (pathname.endsWith('.mp3')) return 'mp3'
    if (pathname.endsWith('.flac')) return 'flac'
    if (pathname.endsWith('.ogg')) return 'ogg'
  } catch {
    // Fall through to caller-supplied fallback format.
  }
  return fallbackFormat
}

function extractBilibiliAudioStream(payload: unknown): {
  readonly url: string
  readonly format: ResolvedAudioStream['format']
} {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.data)) {
    return { url: '', format: undefined }
  }
  const dataObj = payload.data
  if (isPlainRecord(dataObj.dash) && Array.isArray(dataObj.dash.audio)) {
    const firstAudio = dataObj.dash.audio.find(isPlainRecord)
    if (firstAudio !== undefined) {
      const dashUrl =
        readJsonString(firstAudio, 'baseUrl') || readJsonString(firstAudio, 'base_url')
      if (dashUrl.length > 0) {
        return { url: dashUrl, format: inferBilibiliStreamFormat(dashUrl, 'm4s') }
      }
    }
  }
  if (Array.isArray(dataObj.durl)) {
    const firstDurl = dataObj.durl.find(isPlainRecord)
    if (firstDurl !== undefined) {
      const durl = readJsonString(firstDurl, 'url')
      if (durl.length > 0) {
        return { url: durl, format: inferBilibiliStreamFormat(durl, 'mp4') }
      }
    }
  }
  return { url: '', format: undefined }
}

function mapBilibiliAudioZoneInfoToTrack(
  sid: string,
  rawData: Record<string, unknown>,
): JukeboxTrack | null {
  const title = stripSearchHighlightTags(readJsonString(rawData, 'title'))
  if (title.length === 0) return null
  const artist = readJsonString(rawData, 'author') || readJsonString(rawData, 'uname')
  const rawCover = readJsonString(rawData, 'cover') || readJsonString(rawData, 'pic')
  const coverUrl = rawCover.startsWith('//') ? `https:${rawCover}` : rawCover
  return Object.freeze({
    source: MusicSourceKind.BILIBILI,
    songId: `au${sid}`,
    title,
    artist,
    album: '',
    durationMs: parseBilibiliDurationMs(rawData.duration),
    coverUrl,
  })
}

function extractBilibiliAudioZoneUrl(payload: unknown): string {
  if (!isPlainRecord(payload) || !isPlainRecord(payload.data)) return ''
  const dataObj = payload.data
  if (Array.isArray(dataObj.cdns)) {
    for (const candidate of dataObj.cdns) {
      if (typeof candidate === 'string' && candidate.trim().length > 0) {
        return candidate.trim()
      }
    }
  }
  return readJsonString(dataObj, 'url')
}

function extractWbiKeysFromNavPayload(payload: unknown): BilibiliWbiKeys {
  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  const wbiImg = dataObj !== null && isPlainRecord(dataObj.wbi_img) ? dataObj.wbi_img : null
  const imgKey =
    wbiImg !== null ? extractBilibiliWbiKeyFromUrl(readJsonString(wbiImg, 'img_url')) : ''
  const subKey =
    wbiImg !== null ? extractBilibiliWbiKeyFromUrl(readJsonString(wbiImg, 'sub_url')) : ''
  if (imgKey.length === 0 || subKey.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.UPSTREAM_ERROR,
      message: 'Bilibili /x/web-interface/nav did not return valid WBI img_url/sub_url keys',
      details: { source: MusicSourceKind.BILIBILI },
    })
  }
  return Object.freeze({ imgKey, subKey })
}

async function resolveBilibiliTrackById(
  songId: string,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<JukeboxTrack | null> {
  const normalizedId = songId.trim()
  if (!BILIBILI_EXACT_ID_PATTERN.test(normalizedId)) return null

  const base = ctx.endpoints[MusicSourceKind.BILIBILI]
  const audioSid = extractBilibiliAudioSid(normalizedId)
  if (audioSid !== null) {
    const infoUrl = new URL('/audio/music-service-c/web/song/info', base)
    infoUrl.searchParams.set('sid', audioSid)
    const payload = await safeSourceFetchJson({
      source: MusicSourceKind.BILIBILI,
      url: infoUrl.href,
      ctx,
      headers: { Referer: BILIBILI_REFERER },
      signal,
    })
    const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
    return dataObj !== null ? mapBilibiliAudioZoneInfoToTrack(audioSid, dataObj) : null
  }

  const viewUrl = new URL('/x/web-interface/view', base)
  viewUrl.searchParams.set('bvid', normalizedId)

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: viewUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  return dataObj !== null ? mapBilibiliItemToTrack(dataObj) : null
}

async function resolveBilibiliAudioZoneStreamUrl(
  sid: string,
  songId: string,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ResolvedAudioStream> {
  const base = ctx.endpoints[MusicSourceKind.BILIBILI]
  const streamApiUrl = new URL('/audio/music-service-c/web/url', base)
  streamApiUrl.searchParams.set('sid', sid)
  streamApiUrl.searchParams.set('privilege', BILIBILI_AUDIO_URL_PRIVILEGE)
  streamApiUrl.searchParams.set('quality', BILIBILI_AUDIO_URL_QUALITY)

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: streamApiUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const rawAudioUrl = extractBilibiliAudioZoneUrl(payload)
  if (rawAudioUrl.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.TRACK_NOT_FOUND,
      message: `Bilibili audio zone returned no playable stream for "${songId}"`,
      details: { source: MusicSourceKind.BILIBILI, songId },
    })
  }

  const verifiedUrl = await validateResolvedStreamUrl(
    rawAudioUrl,
    MusicSourceKind.BILIBILI,
    ctx,
    signal,
  )
  return {
    url: verifiedUrl,
    format: inferBilibiliStreamFormat(verifiedUrl, 'm4a'),
    headers: { Referer: BILIBILI_REFERER },
  }
}

async function resolveBilibiliStreamUrl(
  track: JukeboxTrack,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ResolvedAudioStream> {
  const audioSid = extractBilibiliAudioSid(track.songId)
  if (audioSid !== null) {
    return resolveBilibiliAudioZoneStreamUrl(audioSid, track.songId, ctx, signal)
  }

  const base = ctx.endpoints[MusicSourceKind.BILIBILI]
  const viewUrl = new URL('/x/web-interface/view', base)
  viewUrl.searchParams.set('bvid', track.songId)
  const viewPayload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: viewUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const viewData =
    isPlainRecord(viewPayload) && isPlainRecord(viewPayload.data) ? viewPayload.data : null
  const cid = viewData !== null ? readJsonNonNegativeNumber(viewData, 'cid') : 0

  const playUrl = new URL('/x/player/playurl', base)
  playUrl.searchParams.set('bvid', track.songId)
  if (cid > 0) playUrl.searchParams.set('cid', String(cid))
  playUrl.searchParams.set('fnval', BILIBILI_DASH_FNVAL)

  const playPayload = await safeSourceFetchJson({
    source: MusicSourceKind.BILIBILI,
    url: playUrl.href,
    ctx,
    headers: { Referer: BILIBILI_REFERER },
    signal,
  })

  const extracted = extractBilibiliAudioStream(playPayload)
  if (extracted.url.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.TRACK_NOT_FOUND,
      message: `Bilibili returned no playable audio stream for "${track.songId}"`,
      details: { source: MusicSourceKind.BILIBILI, songId: track.songId },
    })
  }

  const verifiedUrl = await validateResolvedStreamUrl(
    extracted.url,
    MusicSourceKind.BILIBILI,
    ctx,
    signal,
  )
  return {
    url: verifiedUrl,
    ...(extracted.format !== undefined ? { format: extracted.format } : {}),
    headers: { Referer: BILIBILI_REFERER },
  }
}

/**
 * Create the Bilibili (`bilibili`) {@link MusicSourceAdapter} with automatic `/x/web-interface/nav`
 * WBI key caching or injected `wbiKeys` for deterministic testing.
 *
 * @param options - Optional injected WBI keys, cache TTL, and clock function.
 * @returns Official Bilibili audio/video source adapter guarded by SSRF and domain allowlists.
 */
export function createBilibiliSourceAdapter(
  options: BilibiliSourceAdapterOptions = {},
): MusicSourceAdapter {
  const now = options.now ?? Date.now
  const wbiKeyTtlMs = options.wbiKeyTtlMs ?? DEFAULT_WBI_KEY_TTL_MS
  let cachedWbi: CachedWbiKeysEntry | null = null

  async function resolveWbiKeys(
    ctx: MusicSourceContext,
    signal?: AbortSignal,
  ): Promise<BilibiliWbiKeys> {
    if (options.wbiKeys !== undefined) return options.wbiKeys

    const base = ctx.endpoints[MusicSourceKind.BILIBILI]
    const currentMs = now()
    if (
      cachedWbi !== null &&
      cachedWbi.endpoint === base &&
      currentMs - cachedWbi.fetchedAt < wbiKeyTtlMs
    ) {
      return cachedWbi.keys
    }

    const navUrl = new URL('/x/web-interface/nav', base)
    const navPayload = await safeSourceFetchJson({
      source: MusicSourceKind.BILIBILI,
      url: navUrl.href,
      ctx,
      headers: { Referer: BILIBILI_REFERER },
      signal,
    })
    const keys = extractWbiKeysFromNavPayload(navPayload)
    cachedWbi = { endpoint: base, keys, fetchedAt: currentMs }
    return keys
  }

  async function searchBilibiliTracks(
    query: string,
    limit: number,
    ctx: MusicSourceContext,
    signal?: AbortSignal,
  ): Promise<readonly JukeboxTrack[]> {
    const base = ctx.endpoints[MusicSourceKind.BILIBILI]
    const wbiKeys = await resolveWbiKeys(ctx, signal)
    const signed = signBilibiliWbiParams(
      {
        search_type: 'video',
        keyword: query,
        page_size: String(limit),
      },
      wbiKeys,
      Math.floor(now() / MS_PER_SECOND),
    )

    const searchUrl = new URL('/x/web-interface/wbi/search/type', base)
    searchUrl.search = signed.queryString

    const payload = await safeSourceFetchJson({
      source: MusicSourceKind.BILIBILI,
      url: searchUrl.href,
      ctx,
      headers: { Referer: BILIBILI_REFERER },
      signal,
    })

    const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
    const resultList = dataObj !== null && Array.isArray(dataObj.result) ? dataObj.result : []
    const tracks: JukeboxTrack[] = []
    for (const item of resultList) {
      if (!isPlainRecord(item)) continue
      const mapped = mapBilibiliItemToTrack(item)
      if (mapped !== null) tracks.push(mapped)
    }
    return Object.freeze(tracks.slice(0, limit))
  }

  return {
    kind: MusicSourceKind.BILIBILI,
    parseUrl: parseBilibiliUrl,
    search: searchBilibiliTracks,
    resolveTrack: resolveBilibiliTrackById,
    resolveStream: resolveBilibiliStreamUrl,
  }
}

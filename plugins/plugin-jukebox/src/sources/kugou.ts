/**
 * Kugou Music (`kugou`) source adapter for `@elysia-ai/plugin-jukebox`.
 */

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
import {
  DEFAULT_SOURCE_ENDPOINTS,
  type MusicSourceAdapter,
  type MusicSourceContext,
  type ResolvedAudioStream,
} from './types.ts'

const KUGOU_REFERER = 'https://www.kugou.com/'
const KUGOU_DETAIL_ENDPOINT = 'https://wwwapi.kugou.com/yy/index.php'
const KUGOU_HASH_PATTERN = /^[A-Fa-f0-9]{16,64}$/
const KUGOU_MIXSONG_PATTERN = /\/mixsong\/([A-Za-z0-9]+)\.html/
const MS_PER_SECOND = 1_000

function mapKugouItemToTrack(rawItem: Record<string, unknown>): JukeboxTrack | null {
  const songId =
    readJsonString(rawItem, 'FileHash') ||
    readJsonString(rawItem, 'hash') ||
    readJsonString(rawItem, 'encode_album_audio_id')
  const title = readJsonString(rawItem, 'SongName') || readJsonString(rawItem, 'song_name')
  if (songId.length === 0 || title.length === 0) return null

  const durationSec =
    readJsonNonNegativeNumber(rawItem, 'Duration') ||
    readJsonNonNegativeNumber(rawItem, 'timelength')
  const durationMs =
    readJsonNonNegativeNumber(rawItem, 'timelength') > 0
      ? readJsonNonNegativeNumber(rawItem, 'timelength')
      : durationSec * MS_PER_SECOND

  return Object.freeze({
    source: MusicSourceKind.KUGOU,
    songId,
    title,
    artist: readJsonString(rawItem, 'SingerName') || readJsonString(rawItem, 'author_name'),
    album: readJsonString(rawItem, 'AlbumName') || readJsonString(rawItem, 'album_name'),
    durationMs,
    coverUrl: readJsonString(rawItem, 'img'),
  })
}

function parseKugouUrl(rawUrl: string): string | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (!isHostAllowedForSource(parsedUrl.hostname, MusicSourceKind.KUGOU)) return null

  const hashParam = parsedUrl.searchParams.get('hash')
  if (hashParam !== null && KUGOU_HASH_PATTERN.test(hashParam)) return hashParam

  const mixMatch = KUGOU_MIXSONG_PATTERN.exec(parsedUrl.pathname)
  return mixMatch?.[1] ?? null
}

async function searchKugouTracks(
  query: string,
  limit: number,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<readonly JukeboxTrack[]> {
  const base = ctx.endpoints[MusicSourceKind.KUGOU]
  const searchUrl = new URL('/song_search_v2', base)
  searchUrl.searchParams.set('keyword', query)
  searchUrl.searchParams.set('pagesize', String(limit))

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.KUGOU,
    url: searchUrl.href,
    ctx,
    headers: { Referer: KUGOU_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  const lists = dataObj !== null && Array.isArray(dataObj.lists) ? dataObj.lists : []
  const tracks: JukeboxTrack[] = []
  for (const item of lists) {
    if (!isPlainRecord(item)) continue
    const mapped = mapKugouItemToTrack(item)
    if (mapped !== null) tracks.push(mapped)
  }
  return Object.freeze(tracks.slice(0, limit))
}

function resolveKugouDetailUrl(ctx: MusicSourceContext): URL {
  const configuredBase = ctx.endpoints[MusicSourceKind.KUGOU]
  if (configuredBase !== DEFAULT_SOURCE_ENDPOINTS[MusicSourceKind.KUGOU]) {
    return new URL('/yy/index.php', configuredBase)
  }
  return new URL(KUGOU_DETAIL_ENDPOINT)
}

async function resolveKugouTrackById(
  songId: string,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<JukeboxTrack | null> {
  const trimmedId = songId.trim()
  if (!KUGOU_HASH_PATTERN.test(trimmedId)) return null

  const detailUrl = resolveKugouDetailUrl(ctx)
  detailUrl.searchParams.set('r', 'play/getdata')
  detailUrl.searchParams.set('hash', trimmedId)

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.KUGOU,
    url: detailUrl.href,
    ctx,
    headers: { Referer: KUGOU_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  return dataObj !== null ? mapKugouItemToTrack(dataObj) : null
}

async function resolveKugouStreamUrl(
  track: JukeboxTrack,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ResolvedAudioStream> {
  const detailUrl = resolveKugouDetailUrl(ctx)
  detailUrl.searchParams.set('r', 'play/getdata')
  detailUrl.searchParams.set('hash', track.songId)

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.KUGOU,
    url: detailUrl.href,
    ctx,
    headers: { Referer: KUGOU_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  const rawAudioUrl = dataObj !== null ? readJsonString(dataObj, 'play_url') : ''
  if (rawAudioUrl.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.TRACK_NOT_FOUND,
      message: `Kugou returned no playable stream URL for "${track.songId}"`,
      details: { source: MusicSourceKind.KUGOU, songId: track.songId },
    })
  }

  const verifiedUrl = await validateResolvedStreamUrl(
    rawAudioUrl,
    MusicSourceKind.KUGOU,
    ctx,
    signal,
  )
  return { url: verifiedUrl, headers: { Referer: KUGOU_REFERER } }
}

/**
 * Create the Kugou Music (`kugou`) {@link MusicSourceAdapter}.
 *
 * @returns Official Kugou source adapter guarded by SSRF and domain allowlists.
 */
export function createKugouSourceAdapter(): MusicSourceAdapter {
  return {
    kind: MusicSourceKind.KUGOU,
    parseUrl: parseKugouUrl,
    search: searchKugouTracks,
    resolveTrack: resolveKugouTrackById,
    resolveStream: resolveKugouStreamUrl,
  }
}

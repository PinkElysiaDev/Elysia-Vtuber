/**
 * Kuwo Music (`kuwo`) source adapter for `@elysia-ai/plugin-jukebox`.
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
import type { MusicSourceAdapter, MusicSourceContext, ResolvedAudioStream } from './types.ts'

const KUWO_REFERER = 'https://www.kuwo.cn/'
const KUWO_PLAY_DETAIL_PATTERN = /\/play_detail\/(\d{2,16})/
const KUWO_RID_PATTERN = /^\d{2,16}$/
const MS_PER_SECOND = 1_000

function mapKuwoItemToTrack(rawItem: Record<string, unknown>): JukeboxTrack | null {
  const songId = readJsonString(rawItem, 'rid') || readJsonString(rawItem, 'musicrid')
  const title = readJsonString(rawItem, 'name')
  if (songId.length === 0 || title.length === 0) return null

  const durationSec = readJsonNonNegativeNumber(rawItem, 'duration')
  return Object.freeze({
    source: MusicSourceKind.KUWO,
    songId,
    title,
    artist: readJsonString(rawItem, 'artist'),
    album: readJsonString(rawItem, 'album'),
    durationMs: durationSec * MS_PER_SECOND,
    coverUrl: readJsonString(rawItem, 'pic'),
  })
}

function parseKuwoUrl(rawUrl: string): string | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (!isHostAllowedForSource(parsedUrl.hostname, MusicSourceKind.KUWO)) return null

  const match = KUWO_PLAY_DETAIL_PATTERN.exec(parsedUrl.pathname)
  return match?.[1] ?? null
}

async function searchKuwoTracks(
  query: string,
  limit: number,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<readonly JukeboxTrack[]> {
  const base = ctx.endpoints[MusicSourceKind.KUWO]
  const searchUrl = new URL('/api/www/search/searchMusicBykeyWord', base)
  searchUrl.searchParams.set('key', query)
  searchUrl.searchParams.set('pn', '1')
  searchUrl.searchParams.set('rn', String(limit))

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.KUWO,
    url: searchUrl.href,
    ctx,
    headers: { Referer: KUWO_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  const list = dataObj !== null && Array.isArray(dataObj.list) ? dataObj.list : []
  const tracks: JukeboxTrack[] = []
  for (const item of list) {
    if (!isPlainRecord(item)) continue
    const mapped = mapKuwoItemToTrack(item)
    if (mapped !== null) tracks.push(mapped)
  }
  return Object.freeze(tracks.slice(0, limit))
}

async function resolveKuwoTrackById(
  songId: string,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<JukeboxTrack | null> {
  const normalizedRid = songId.trim()
  if (!KUWO_RID_PATTERN.test(normalizedRid)) return null

  const base = ctx.endpoints[MusicSourceKind.KUWO]
  const detailUrl = new URL('/api/www/music/musicInfo', base)
  detailUrl.searchParams.set('mid', normalizedRid)

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.KUWO,
    url: detailUrl.href,
    ctx,
    headers: { Referer: KUWO_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  return dataObj !== null ? mapKuwoItemToTrack(dataObj) : null
}

async function resolveKuwoStreamUrl(
  track: JukeboxTrack,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ResolvedAudioStream> {
  const base = ctx.endpoints[MusicSourceKind.KUWO]
  const streamUrl = new URL('/api/v1/www/music/playUrl', base)
  streamUrl.searchParams.set('mid', track.songId)
  streamUrl.searchParams.set('type', 'music')

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.KUWO,
    url: streamUrl.href,
    ctx,
    headers: { Referer: KUWO_REFERER },
    signal,
  })

  const dataObj = isPlainRecord(payload) && isPlainRecord(payload.data) ? payload.data : null
  const rawAudioUrl = dataObj !== null ? readJsonString(dataObj, 'url') : ''
  if (rawAudioUrl.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.TRACK_NOT_FOUND,
      message: `Kuwo returned no playable stream URL for "${track.songId}"`,
      details: { source: MusicSourceKind.KUWO, songId: track.songId },
    })
  }

  const verifiedUrl = await validateResolvedStreamUrl(
    rawAudioUrl,
    MusicSourceKind.KUWO,
    ctx,
    signal,
  )
  return { url: verifiedUrl, headers: { Referer: KUWO_REFERER } }
}

/**
 * Create the Kuwo Music (`kuwo`) {@link MusicSourceAdapter}.
 *
 * @returns Official Kuwo source adapter guarded by SSRF and domain allowlists.
 */
export function createKuwoSourceAdapter(): MusicSourceAdapter {
  return {
    kind: MusicSourceKind.KUWO,
    parseUrl: parseKuwoUrl,
    search: searchKuwoTracks,
    resolveTrack: resolveKuwoTrackById,
    resolveStream: resolveKuwoStreamUrl,
  }
}

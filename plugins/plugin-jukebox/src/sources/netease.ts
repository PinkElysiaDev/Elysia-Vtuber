/**
 * NetEase Cloud Music (`netease`) source adapter for `@elysia-ai/plugin-jukebox`.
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

const NETEASE_REFERER = 'https://music.163.com/'
const NETEASE_SEARCH_TYPE_SONG = '1'
const NETEASE_DEFAULT_OFFSET = '0'
const NETEASE_DEFAULT_BITRATE = '320000'
const HTTP_METHOD_POST = 'POST'
const CONTENT_TYPE_FORM_URLENCODED = 'application/x-www-form-urlencoded'
const NETEASE_HASH_ID_PATTERN = /(?:^|[?&#])id=(\d+)/
const NETEASE_NUMERIC_ID_PATTERN = /^\d{3,16}$/
const ARTIST_SEPARATOR = ' / '

function extractNeteaseArtists(rawSong: Record<string, unknown>): string {
  const candidates = Array.isArray(rawSong.ar)
    ? rawSong.ar
    : Array.isArray(rawSong.artists)
      ? rawSong.artists
      : []
  const names: string[] = []
  for (const item of candidates) {
    if (isPlainRecord(item)) {
      const name = readJsonString(item, 'name')
      if (name.length > 0) names.push(name)
    }
  }
  return names.join(ARTIST_SEPARATOR)
}

function mapNeteaseSongToTrack(rawSong: Record<string, unknown>): JukeboxTrack | null {
  const songId = readJsonString(rawSong, 'id')
  const title = readJsonString(rawSong, 'name')
  if (songId.length === 0 || title.length === 0) return null

  const albumObj = isPlainRecord(rawSong.al)
    ? rawSong.al
    : isPlainRecord(rawSong.album)
      ? rawSong.album
      : null
  const durationMs =
    readJsonNonNegativeNumber(rawSong, 'dt') || readJsonNonNegativeNumber(rawSong, 'duration')

  return Object.freeze({
    source: MusicSourceKind.NETEASE,
    songId,
    title,
    artist: extractNeteaseArtists(rawSong),
    album: albumObj !== null ? readJsonString(albumObj, 'name') : '',
    durationMs,
    coverUrl: albumObj !== null ? readJsonString(albumObj, 'picUrl') : '',
  })
}

function parseNeteaseSongUrl(rawUrl: string): string | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (!isHostAllowedForSource(parsedUrl.hostname, MusicSourceKind.NETEASE)) return null

  const queryId = parsedUrl.searchParams.get('id')
  if (queryId !== null && NETEASE_NUMERIC_ID_PATTERN.test(queryId)) return queryId

  const hashMatch = NETEASE_HASH_ID_PATTERN.exec(parsedUrl.hash)
  const hashId = hashMatch?.[1]
  return hashId !== undefined && NETEASE_NUMERIC_ID_PATTERN.test(hashId) ? hashId : null
}

function extractNeteaseSongList(payload: unknown): readonly Record<string, unknown>[] {
  if (!isPlainRecord(payload)) return []
  const resultObj = isPlainRecord(payload.result) ? payload.result : payload
  const rawSongs = Array.isArray(resultObj.songs) ? resultObj.songs : []
  return rawSongs.filter(isPlainRecord)
}

async function searchNeteaseTracks(
  query: string,
  limit: number,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<readonly JukeboxTrack[]> {
  const base = ctx.endpoints[MusicSourceKind.NETEASE]
  const searchUrl = new URL('/api/cloudsearch/pc', base)
  const formBody = new URLSearchParams({
    s: query,
    type: NETEASE_SEARCH_TYPE_SONG,
    limit: String(limit),
    offset: NETEASE_DEFAULT_OFFSET,
  }).toString()

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.NETEASE,
    url: searchUrl.href,
    ctx,
    method: HTTP_METHOD_POST,
    headers: {
      Referer: NETEASE_REFERER,
      'Content-Type': CONTENT_TYPE_FORM_URLENCODED,
    },
    body: formBody,
    signal,
  })

  const tracks: JukeboxTrack[] = []
  for (const song of extractNeteaseSongList(payload)) {
    const mapped = mapNeteaseSongToTrack(song)
    if (mapped !== null) tracks.push(mapped)
  }
  return Object.freeze(tracks.slice(0, limit))
}

async function resolveNeteaseTrackById(
  songId: string,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<JukeboxTrack | null> {
  const normalizedId = songId.trim()
  if (!NETEASE_NUMERIC_ID_PATTERN.test(normalizedId)) return null

  const base = ctx.endpoints[MusicSourceKind.NETEASE]
  const detailUrl = new URL('/api/song/detail', base)
  const formBody = new URLSearchParams({
    ids: `[${normalizedId}]`,
  }).toString()

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.NETEASE,
    url: detailUrl.href,
    ctx,
    method: HTTP_METHOD_POST,
    headers: {
      Referer: NETEASE_REFERER,
      'Content-Type': CONTENT_TYPE_FORM_URLENCODED,
    },
    body: formBody,
    signal,
  })

  const firstSong = extractNeteaseSongList(payload)[0]
  return firstSong !== undefined ? mapNeteaseSongToTrack(firstSong) : null
}

async function resolveNeteaseStreamUrl(
  track: JukeboxTrack,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ResolvedAudioStream> {
  const base = ctx.endpoints[MusicSourceKind.NETEASE]
  const streamApiUrl = new URL('/api/song/enhance/player/url', base)
  streamApiUrl.searchParams.set('ids', `[${track.songId}]`)
  streamApiUrl.searchParams.set('br', NETEASE_DEFAULT_BITRATE)

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.NETEASE,
    url: streamApiUrl.href,
    ctx,
    headers: { Referer: NETEASE_REFERER },
    signal,
  })

  const items = isPlainRecord(payload) && Array.isArray(payload.data) ? payload.data : []
  const firstEntry = items.find(isPlainRecord)
  const rawAudioUrl = firstEntry !== undefined ? readJsonString(firstEntry, 'url') : ''
  if (rawAudioUrl.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.TRACK_NOT_FOUND,
      message: `NetEase returned no playable stream URL for song "${track.songId}"`,
      details: { source: MusicSourceKind.NETEASE, songId: track.songId },
    })
  }

  const verifiedUrl = await validateResolvedStreamUrl(
    rawAudioUrl,
    MusicSourceKind.NETEASE,
    ctx,
    signal,
  )
  return { url: verifiedUrl, headers: { Referer: NETEASE_REFERER } }
}

/**
 * Create the NetEase Cloud Music (`netease`) {@link MusicSourceAdapter}.
 *
 * @returns Official NetEase source adapter guarded by SSRF and domain allowlists.
 */
export function createNeteaseSourceAdapter(): MusicSourceAdapter {
  return {
    kind: MusicSourceKind.NETEASE,
    parseUrl: parseNeteaseSongUrl,
    search: searchNeteaseTracks,
    resolveTrack: resolveNeteaseTrackById,
    resolveStream: resolveNeteaseStreamUrl,
  }
}

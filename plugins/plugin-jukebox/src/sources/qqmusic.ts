/**
 * QQ Music (`qqmusic`) source adapter for `@elysia-ai/plugin-jukebox`.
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

const QQMUSIC_REFERER = 'https://y.qq.com/'
const QQMUSIC_STREAM_HOST_BASE = 'https://ws.stream.qqmusic.qq.com/'
const QQMUSIC_SONG_URL_PATTERN = /\/(?:songDetail|song)\/([A-Za-z0-9]+)(?:\.html)?/
const QQMUSIC_MID_PATTERN = /^[A-Za-z0-9]{4,32}$/
const QQMUSIC_DEFAULT_GUID = '1429839143'
const QQMUSIC_VKEY_MODULE = 'vkey.GetVkeyServer'
const QQMUSIC_VKEY_METHOD = 'CgiGetVkey'
const QQMUSIC_UIN = '0'
const QQMUSIC_LOGIN_FLAG = 1
const QQMUSIC_PLATFORM = '20'
const QQMUSIC_DEFAULT_SONGTYPE = 0
const HTTP_METHOD_POST = 'POST'
const CONTENT_TYPE_JSON = 'application/json'
const MS_PER_SECOND = 1_000
const ARTIST_SEPARATOR = ' / '

function extractQqArtists(rawSong: Record<string, unknown>): string {
  const singers = Array.isArray(rawSong.singer) ? rawSong.singer : []
  const names: string[] = []
  for (const singer of singers) {
    if (isPlainRecord(singer)) {
      const name = readJsonString(singer, 'name')
      if (name.length > 0) names.push(name)
    }
  }
  return names.join(ARTIST_SEPARATOR)
}

function mapQqSongToTrack(rawSong: Record<string, unknown>): JukeboxTrack | null {
  const songId = readJsonString(rawSong, 'songmid') || readJsonString(rawSong, 'mid')
  const title = readJsonString(rawSong, 'songname') || readJsonString(rawSong, 'name')
  if (songId.length === 0 || title.length === 0) return null

  const intervalSec = readJsonNonNegativeNumber(rawSong, 'interval')
  const albumName =
    readJsonString(rawSong, 'albumname') ||
    (isPlainRecord(rawSong.album) ? readJsonString(rawSong.album, 'name') : '')
  const coverUrl = readJsonString(rawSong, 'coverUrl')

  return Object.freeze({
    source: MusicSourceKind.QQMUSIC,
    songId,
    title,
    artist: extractQqArtists(rawSong),
    album: albumName,
    durationMs: intervalSec * MS_PER_SECOND,
    coverUrl,
  })
}

function parseQqSongUrl(rawUrl: string): string | null {
  let parsedUrl: URL
  try {
    parsedUrl = new URL(rawUrl.trim())
  } catch {
    return null
  }
  if (!isHostAllowedForSource(parsedUrl.hostname, MusicSourceKind.QQMUSIC)) return null

  const pathMatch = QQMUSIC_SONG_URL_PATTERN.exec(parsedUrl.pathname)
  const matchedMid = pathMatch?.[1] ?? parsedUrl.searchParams.get('songmid')
  return matchedMid !== null && QQMUSIC_MID_PATTERN.test(matchedMid) ? matchedMid : null
}

function extractQqSearchList(payload: unknown): readonly Record<string, unknown>[] {
  if (!isPlainRecord(payload)) return []
  const dataObj = isPlainRecord(payload.data) ? payload.data : null
  const songObj = dataObj !== null && isPlainRecord(dataObj.song) ? dataObj.song : null
  const rawList = songObj !== null && Array.isArray(songObj.list) ? songObj.list : []
  return rawList.filter(isPlainRecord)
}

function extractQqPurl(payload: unknown): string {
  if (!isPlainRecord(payload)) return ''
  const req0 = isPlainRecord(payload.req_0) ? payload.req_0 : null
  const dataObj = req0 !== null && isPlainRecord(req0.data) ? req0.data : null
  const midUrlList = dataObj !== null && Array.isArray(dataObj.midurlinfo) ? dataObj.midurlinfo : []
  const firstEntry = midUrlList.find(isPlainRecord)
  return firstEntry !== undefined ? readJsonString(firstEntry, 'purl') : ''
}

async function searchQqMusicTracks(
  query: string,
  limit: number,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<readonly JukeboxTrack[]> {
  const base = ctx.endpoints[MusicSourceKind.QQMUSIC]
  const searchUrl = new URL('/soso/fcgi-bin/client_search_cp', base)
  searchUrl.searchParams.set('w', query)
  searchUrl.searchParams.set('n', String(limit))
  searchUrl.searchParams.set('format', 'json')

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.QQMUSIC,
    url: searchUrl.href,
    ctx,
    headers: { Referer: QQMUSIC_REFERER },
    signal,
  })

  const tracks: JukeboxTrack[] = []
  for (const item of extractQqSearchList(payload)) {
    const mapped = mapQqSongToTrack(item)
    if (mapped !== null) tracks.push(mapped)
  }
  return Object.freeze(tracks.slice(0, limit))
}

async function resolveQqMusicTrackById(
  songId: string,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<JukeboxTrack | null> {
  const normalizedMid = songId.trim()
  if (!QQMUSIC_MID_PATTERN.test(normalizedMid)) return null

  const base = ctx.endpoints[MusicSourceKind.QQMUSIC]
  const detailUrl = new URL('/v8/fcg-bin/fcg_play_single_song.fcg', base)
  detailUrl.searchParams.set('songmid', normalizedMid)
  detailUrl.searchParams.set('format', 'json')

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.QQMUSIC,
    url: detailUrl.href,
    ctx,
    headers: { Referer: QQMUSIC_REFERER },
    signal,
  })

  const items = isPlainRecord(payload) && Array.isArray(payload.data) ? payload.data : []
  const firstSong = items.find(isPlainRecord)
  return firstSong !== undefined ? mapQqSongToTrack(firstSong) : null
}

function extractQqSipBase(payload: unknown): string {
  if (!isPlainRecord(payload)) return QQMUSIC_STREAM_HOST_BASE
  const req0 = isPlainRecord(payload.req_0) ? payload.req_0 : null
  const dataObj = req0 !== null && isPlainRecord(req0.data) ? req0.data : null
  const sipList = dataObj !== null && Array.isArray(dataObj.sip) ? dataObj.sip : []
  for (const candidate of sipList) {
    if (typeof candidate === 'string' && candidate.trim().startsWith('https://')) {
      return candidate.trim()
    }
  }
  return QQMUSIC_STREAM_HOST_BASE
}

async function resolveQqMusicStreamUrl(
  track: JukeboxTrack,
  ctx: MusicSourceContext,
  signal?: AbortSignal,
): Promise<ResolvedAudioStream> {
  const base = ctx.endpoints[MusicSourceKind.QQMUSIC]
  const vkeyUrl = new URL('/cgi-bin/musicu.fcg', base)
  const requestBody = JSON.stringify({
    req_0: {
      module: QQMUSIC_VKEY_MODULE,
      method: QQMUSIC_VKEY_METHOD,
      param: {
        guid: QQMUSIC_DEFAULT_GUID,
        songmid: [track.songId],
        songtype: [QQMUSIC_DEFAULT_SONGTYPE],
        uin: QQMUSIC_UIN,
        loginflag: QQMUSIC_LOGIN_FLAG,
        platform: QQMUSIC_PLATFORM,
      },
    },
  })

  const payload = await safeSourceFetchJson({
    source: MusicSourceKind.QQMUSIC,
    url: vkeyUrl.href,
    ctx,
    method: HTTP_METHOD_POST,
    headers: {
      Referer: QQMUSIC_REFERER,
      'Content-Type': CONTENT_TYPE_JSON,
    },
    body: requestBody,
    signal,
  })

  const purl = extractQqPurl(payload)
  if (purl.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.TRACK_NOT_FOUND,
      message: `QQ Music returned no playable stream URL for "${track.songId}"`,
      details: { source: MusicSourceKind.QQMUSIC, songId: track.songId },
    })
  }

  const streamHostBase = extractQqSipBase(payload)
  const rawAudioUrl = purl.startsWith('https://') ? purl : new URL(purl, streamHostBase).href
  const verifiedUrl = await validateResolvedStreamUrl(
    rawAudioUrl,
    MusicSourceKind.QQMUSIC,
    ctx,
    signal,
  )
  return { url: verifiedUrl, headers: { Referer: QQMUSIC_REFERER } }
}

/**
 * Create the QQ Music (`qqmusic`) {@link MusicSourceAdapter}.
 *
 * @returns Official QQ Music source adapter guarded by SSRF and domain allowlists.
 */
export function createQqMusicSourceAdapter(): MusicSourceAdapter {
  return {
    kind: MusicSourceKind.QQMUSIC,
    parseUrl: parseQqSongUrl,
    search: searchQqMusicTracks,
    resolveTrack: resolveQqMusicTrackById,
    resolveStream: resolveQqMusicStreamUrl,
  }
}

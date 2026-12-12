/**
 * Shared music source adapter contracts and default official endpoints for all 6
 * jukebox sources (`netease`, `qqmusic`, `bilibili`, `kugou`, `kuwo`, `local`).
 */

import { type JukeboxTrack, MusicSourceKind, type OnlineMusicSourceKind } from '../config.ts'
import type { JukeboxDnsLookupFn } from '../ssrf-guard.ts'

/** Default per-request HTTP timeout in milliseconds for online music source APIs. */
export const DEFAULT_SOURCE_REQUEST_TIMEOUT_MS = 10_000

/**
 * Authoritative default HTTPS base endpoints for all 5 online music sources.
 */
export const DEFAULT_SOURCE_ENDPOINTS: Readonly<Record<OnlineMusicSourceKind, string>> =
  Object.freeze({
    [MusicSourceKind.NETEASE]: 'https://music.163.com',
    [MusicSourceKind.QQMUSIC]: 'https://c.y.qq.com',
    [MusicSourceKind.BILIBILI]: 'https://api.bilibili.com',
    [MusicSourceKind.KUGOU]: 'https://songsearch.kugou.com',
    [MusicSourceKind.KUWO]: 'https://www.kuwo.cn',
  })

/** Injectable Fetch API function used by online music source adapters. */
export type JukeboxFetchFn = (input: string, init?: RequestInit) => Promise<Response>

/**
 * Playable audio stream payload produced by {@link MusicSourceAdapter.resolveStream}.
 */
export interface ResolvedAudioStream {
  readonly url: string
  readonly format?: 'mp3' | 'wav' | 'ogg' | 'flac' | 'pcm' | 'm4a' | 'm4s' | 'mp4' | 'aac' | 'opus'
  readonly headers?: Readonly<Record<string, string>>
}

/**
 * Execution environment passed to every music source adapter method.
 */
export interface MusicSourceContext {
  readonly rootDir: string
  readonly localMusicDir: string
  readonly endpoints: Readonly<Record<OnlineMusicSourceKind, string>>
  /**
   * Optional Fetch API override for deterministic tests. When omitted in production,
   * outbound requests execute via `@elysia-ai/kernel`'s DNS-pinned `fetchWithPinnedSsrfGuard`.
   */
  readonly fetchFn?: JukeboxFetchFn
  readonly dnsLookup?: JukeboxDnsLookupFn
  readonly resolveCookie: (source: OnlineMusicSourceKind) => string | undefined
  readonly requestTimeoutMs: number
}

/**
 * Uniform adapter interface implemented by all 6 official jukebox music sources.
 */
export interface MusicSourceAdapter {
  /** Canonical {@link MusicSourceKind} handled by this adapter. */
  readonly kind: MusicSourceKind
  /** Extract a canonical `songId` from a source-specific official HTTPS URL, or `null`. */
  parseUrl?(rawUrl: string): string | null
  /** Search tracks matching `query`, returning up to `limit` normalized records. */
  search(
    query: string,
    limit: number,
    ctx: MusicSourceContext,
    signal?: AbortSignal,
  ): Promise<readonly JukeboxTrack[]>
  /** Resolve complete track metadata from a canonical `songId`, or `null` if unavailable. */
  resolveTrack(
    songId: string,
    ctx: MusicSourceContext,
    signal?: AbortSignal,
  ): Promise<JukeboxTrack | null>
  /** Resolve a validated playable stream URL and headers for `track`. */
  resolveStream(
    track: JukeboxTrack,
    ctx: MusicSourceContext,
    signal?: AbortSignal,
  ): Promise<ResolvedAudioStream>
}

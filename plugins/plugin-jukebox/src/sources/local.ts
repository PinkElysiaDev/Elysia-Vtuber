/**
 * Whitelisted local directory (`local`) music source adapter for `@elysia-ai/plugin-jukebox`.
 *
 * Strictly confines scanning and stream resolution inside `localMusicDir`, blocking path
 * traversal (`..`), null bytes, non-audio files, and symbolic link escapes.
 */

import type { Dirent } from 'node:fs'
import { readdir } from 'node:fs/promises'
import path from 'node:path'
import { type JukeboxTrack, MusicSourceKind } from '../config.ts'
import { ALLOWED_LOCAL_AUDIO_EXTENSIONS, validateLocalMusicFilePath } from '../ssrf-guard.ts'
import type { MusicSourceAdapter, MusicSourceContext, ResolvedAudioStream } from './types.ts'

const MAX_LOCAL_SCAN_DEPTH = 4
const ARTIST_TITLE_DELIMITER = ' - '

const AUDIO_FORMAT_BY_EXT: Readonly<Record<string, ResolvedAudioStream['format']>> = Object.freeze({
  '.mp3': 'mp3',
  '.wav': 'wav',
  '.flac': 'flac',
  '.ogg': 'ogg',
  '.m4a': 'm4a',
  '.m4s': 'm4s',
  '.mp4': 'mp4',
  '.aac': 'aac',
  '.opus': 'opus',
})

function parseFilenameMetadata(fileName: string): {
  readonly title: string
  readonly artist: string
} {
  const baseName = path.basename(fileName, path.extname(fileName)).trim()
  const delimiterIndex = baseName.indexOf(ARTIST_TITLE_DELIMITER)
  if (delimiterIndex > 0) {
    const artist = baseName.slice(0, delimiterIndex).trim()
    const title = baseName.slice(delimiterIndex + ARTIST_TITLE_DELIMITER.length).trim()
    if (artist.length > 0 && title.length > 0) {
      return { title, artist }
    }
  }
  return { title: baseName, artist: 'Local' }
}

function buildLocalTrack(relativePosixPath: string): JukeboxTrack {
  const { title, artist } = parseFilenameMetadata(relativePosixPath)
  return Object.freeze({
    source: MusicSourceKind.LOCAL,
    songId: relativePosixPath,
    title,
    artist,
    album: 'Local Library',
    durationMs: 0,
    coverUrl: '',
  })
}

async function scanLocalAudioDirectory(
  currentDir: string,
  localMusicDir: string,
  rootDir: string,
  depth: number,
  collected: JukeboxTrack[],
): Promise<void> {
  if (depth > MAX_LOCAL_SCAN_DEPTH) return

  let entries: Dirent[]
  try {
    entries = await readdir(currentDir, { withFileTypes: true })
  } catch {
    return
  }

  for (const entry of entries) {
    const fullPath = path.join(currentDir, entry.name)
    if (entry.isDirectory()) {
      await scanLocalAudioDirectory(fullPath, localMusicDir, rootDir, depth + 1, collected)
      continue
    }

    const ext = path.extname(entry.name).toLowerCase()
    if (!ALLOWED_LOCAL_AUDIO_EXTENSIONS.has(ext)) continue

    try {
      const validated = await validateLocalMusicFilePath(fullPath, localMusicDir, rootDir)
      collected.push(buildLocalTrack(validated.relativePosixPath))
    } catch {
      // Skip symlinks or entries escaping localMusicDir without leaking filesystem paths.
    }
  }
}

/**
 * Create the local music library (`local`) {@link MusicSourceAdapter}.
 *
 * @returns Local directory source adapter strictly confined to `localMusicDir`.
 */
export function createLocalSourceAdapter(): MusicSourceAdapter {
  return {
    kind: MusicSourceKind.LOCAL,

    async search(
      query: string,
      limit: number,
      ctx: MusicSourceContext,
    ): Promise<readonly JukeboxTrack[]> {
      const resolvedRoot = path.resolve(ctx.rootDir, ctx.localMusicDir)
      const allTracks: JukeboxTrack[] = []
      await scanLocalAudioDirectory(resolvedRoot, ctx.localMusicDir, ctx.rootDir, 0, allTracks)

      const normalizedQuery = query.trim().toLowerCase()
      const matched =
        normalizedQuery.length === 0
          ? allTracks
          : allTracks.filter((track) => {
              const haystack = `${track.title} ${track.artist} ${track.songId}`.toLowerCase()
              return haystack.includes(normalizedQuery)
            })
      return Object.freeze(matched.slice(0, limit))
    },

    async resolveTrack(songId: string, ctx: MusicSourceContext): Promise<JukeboxTrack | null> {
      const validated = await validateLocalMusicFilePath(songId, ctx.localMusicDir, ctx.rootDir)
      return buildLocalTrack(validated.relativePosixPath)
    },

    async resolveStream(
      track: JukeboxTrack,
      ctx: MusicSourceContext,
    ): Promise<ResolvedAudioStream> {
      const validated = await validateLocalMusicFilePath(
        track.songId,
        ctx.localMusicDir,
        ctx.rootDir,
      )
      const ext = path.extname(validated.canonicalPath).toLowerCase()
      return {
        url: validated.fileUrl,
        format: AUDIO_FORMAT_BY_EXT[ext],
      }
    },
  }
}

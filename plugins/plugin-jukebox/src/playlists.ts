/**
 * Persistent Kysely repository for `jukebox__playlists` and `jukebox__playlist_items`
 * owned by `@elysia-ai/plugin-jukebox`.
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseService } from '@elysia-ai/database'
import { isPlainRecord } from '@elysia-ai/kernel'
import {
  createJukeboxError,
  DEFAULT_MAX_PLAYLIST_ITEMS,
  DEFAULT_MAX_PLAYLISTS,
  type JukeboxCreatePlaylistInput,
  JukeboxErrorCode,
  type JukeboxPlaylistItemRecord,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  type JukeboxPlaylistRecord,
  type JukeboxTrack,
  type JukeboxUpdatePlaylistInput,
} from './config.ts'
import { asJukeboxDb, mapPlaylistItemRow, mapPlaylistRow } from './migrations.ts'

const EMPTY_STRING = ''
const MAX_POSITION_CONFLICT_RETRIES = 3
const POSTGRES_UNIQUE_VIOLATION_CODE = '23505'
const SQLITE_UNIQUE_CONSTRAINT_CODE = 'SQLITE_CONSTRAINT_UNIQUE'

/**
 * Capacity options enforced by {@link JukeboxPlaylistStore}.
 */
export interface JukeboxPlaylistStoreOptions {
  /** Maximum total persisted playlists permitted (defaults to `50`). */
  readonly maxPlaylists?: number
  /** Maximum track items permitted inside a single playlist (defaults to `500`). */
  readonly maxPlaylistItems?: number
}

function isUniqueConstraintViolation(error: unknown): boolean {
  if (isPlainRecord(error)) {
    const code = error.code
    if (code === POSTGRES_UNIQUE_VIOLATION_CODE || code === SQLITE_UNIQUE_CONSTRAINT_CODE) {
      return true
    }
  }
  const message = error instanceof Error ? error.message : String(error)
  return (
    message.includes('UNIQUE constraint failed') ||
    message.includes('duplicate key value violates unique constraint')
  )
}

function assertNonEmptyName(rawName: string): string {
  const trimmed = rawName.trim()
  if (trimmed.length === 0) {
    throw createJukeboxError({
      code: JukeboxErrorCode.INVALID_INPUT,
      message: 'Playlist name must be a non-empty string',
    })
  }
  return trimmed
}

function normalizeSortOrder(value: number | undefined, fallback: number): number {
  if (value === undefined) return fallback
  if (!Number.isInteger(value)) {
    throw createJukeboxError({
      code: JukeboxErrorCode.INVALID_INPUT,
      message: 'Playlist sortOrder must be an integer',
    })
  }
  return value
}

/**
 * Transactional persistence store managing `jukebox__playlists` and `jukebox__playlist_items`.
 */
export class JukeboxPlaylistStore {
  private readonly db: DatabaseService
  private readonly now: () => number
  private readonly maxPlaylists: number
  private readonly maxPlaylistItems: number

  /**
   * Construct a {@link JukeboxPlaylistStore} backed by `ctx.db`.
   *
   * @param db - Active `DatabaseService` owning `jukebox__playlists` and `jukebox__playlist_items`.
   * @param now - Optional clock function returning UTC milliseconds.
   * @param options - Optional playlist and per-playlist item capacity limits.
   */
  constructor(
    db: DatabaseService,
    now: () => number = Date.now,
    options: JukeboxPlaylistStoreOptions = {},
  ) {
    this.db = db
    this.now = now
    this.maxPlaylists = options.maxPlaylists ?? DEFAULT_MAX_PLAYLISTS
    this.maxPlaylistItems = options.maxPlaylistItems ?? DEFAULT_MAX_PLAYLIST_ITEMS
  }

  /**
   * List all playlists ordered deterministically by `(sort_order ASC, created_at ASC)`.
   *
   * @returns Frozen list of {@link JukeboxPlaylistRecord} entries.
   */
  async listPlaylists(): Promise<readonly JukeboxPlaylistRecord[]> {
    const rows = await asJukeboxDb(this.db.kysely)
      .selectFrom('jukebox__playlists')
      .selectAll()
      .orderBy('sort_order', 'asc')
      .orderBy('created_at', 'asc')
      .execute()
    return Object.freeze(rows.map(mapPlaylistRow))
  }

  /**
   * List all items inside a playlist ordered by `(position ASC, added_at ASC)`.
   *
   * @param playlistId - Target playlist ID.
   * @returns Frozen list of {@link JukeboxPlaylistItemRecord} entries.
   * @throws {ElysiaError} With `RUNTIME_JUKEBOX_ITEM_NOT_FOUND` if the playlist does not exist.
   */
  async listPlaylistItems(playlistId: string): Promise<readonly JukeboxPlaylistItemRecord[]> {
    const db = asJukeboxDb(this.db.kysely)
    const playlist = await db
      .selectFrom('jukebox__playlists')
      .select('id')
      .where('id', '=', playlistId)
      .executeTakeFirst()
    if (playlist === undefined) {
      throw createJukeboxError({
        code: JukeboxErrorCode.ITEM_NOT_FOUND,
        message: `Playlist "${playlistId}" not found`,
        details: { playlistId },
      })
    }

    const rows = await db
      .selectFrom('jukebox__playlist_items')
      .selectAll()
      .where('playlist_id', '=', playlistId)
      .orderBy('position', 'asc')
      .orderBy('added_at', 'asc')
      .execute()
    return Object.freeze(rows.map(mapPlaylistItemRow))
  }

  /**
   * Create and persist a new playlist in `jukebox__playlists`.
   *
   * @param input - Playlist name, kind, loop mode, activation state, and optional metadata.
   * @returns Newly created {@link JukeboxPlaylistRecord}.
   */
  async createPlaylist(input: JukeboxCreatePlaylistInput): Promise<JukeboxPlaylistRecord> {
    const name = assertNonEmptyName(input.name)
    const sortOrder = normalizeSortOrder(input.sortOrder, 0)

    return this.db.transaction(async (rawTrx) => {
      const trx = asJukeboxDb(rawTrx)
      const existing = await trx.selectFrom('jukebox__playlists').select('id').execute()
      if (existing.length >= this.maxPlaylists) {
        throw createJukeboxError({
          code: JukeboxErrorCode.PLAYLIST_LIMIT_EXCEEDED,
          message: `Maximum playlist count reached (${String(this.maxPlaylists)})`,
          details: { maxPlaylists: this.maxPlaylists },
        })
      }

      const timestamp = this.now()
      const row = {
        id: randomUUID(),
        name,
        kind: input.kind ?? JukeboxPlaylistKind.IDLE,
        enabled: input.enabled === false ? 0 : 1,
        loop_mode: input.loopMode ?? JukeboxPlaylistLoopMode.CYCLE,
        sort_order: sortOrder,
        source: (input.source ?? EMPTY_STRING).trim(),
        ref: (input.ref ?? EMPTY_STRING).trim(),
        item_count: 0,
        last_resolved_at: null,
        created_at: timestamp,
        updated_at: timestamp,
      }

      await trx.insertInto('jukebox__playlists').values(row).execute()
      return mapPlaylistRow(row)
    })
  }

  /**
   * Partially update an existing playlist in `jukebox__playlists`.
   *
   * @param playlistId - Target playlist ID.
   * @param patch - Fields to update (`name`, `kind`, `enabled`, `loopMode`, `sortOrder`, `source`, `ref`).
   * @returns Updated {@link JukeboxPlaylistRecord}.
   * @throws {ElysiaError} With `RUNTIME_JUKEBOX_ITEM_NOT_FOUND` if the playlist does not exist.
   */
  async updatePlaylist(
    playlistId: string,
    patch: JukeboxUpdatePlaylistInput,
  ): Promise<JukeboxPlaylistRecord> {
    return this.db.transaction(async (rawTrx) => {
      const trx = asJukeboxDb(rawTrx)
      const existing = await trx
        .selectFrom('jukebox__playlists')
        .selectAll()
        .where('id', '=', playlistId)
        .executeTakeFirst()
      if (existing === undefined) {
        throw createJukeboxError({
          code: JukeboxErrorCode.ITEM_NOT_FOUND,
          message: `Playlist "${playlistId}" not found`,
          details: { playlistId },
        })
      }

      const nextRow = {
        ...existing,
        name: patch.name !== undefined ? assertNonEmptyName(patch.name) : existing.name,
        kind: patch.kind ?? existing.kind,
        enabled: patch.enabled !== undefined ? (patch.enabled ? 1 : 0) : existing.enabled,
        loop_mode: patch.loopMode ?? existing.loop_mode,
        sort_order: normalizeSortOrder(patch.sortOrder, existing.sort_order),
        source: patch.source !== undefined ? patch.source.trim() : existing.source,
        ref: patch.ref !== undefined ? patch.ref.trim() : existing.ref,
        updated_at: this.now(),
      }

      await trx
        .updateTable('jukebox__playlists')
        .set({
          name: nextRow.name,
          kind: nextRow.kind,
          enabled: nextRow.enabled,
          loop_mode: nextRow.loop_mode,
          sort_order: nextRow.sort_order,
          source: nextRow.source,
          ref: nextRow.ref,
          updated_at: nextRow.updated_at,
        })
        .where('id', '=', playlistId)
        .execute()

      return mapPlaylistRow(nextRow)
    })
  }

  /**
   * Delete a playlist and all its items atomically from `jukebox__playlists` and `jukebox__playlist_items`.
   *
   * @param playlistId - Target playlist ID.
   * @returns `true` if the playlist existed and was deleted, or `false` if absent.
   */
  async deletePlaylist(playlistId: string): Promise<boolean> {
    return this.db.transaction(async (rawTrx) => {
      const trx = asJukeboxDb(rawTrx)
      await trx
        .deleteFrom('jukebox__playlist_items')
        .where('playlist_id', '=', playlistId)
        .execute()
      const deleted = await trx
        .deleteFrom('jukebox__playlists')
        .where('id', '=', playlistId)
        .executeTakeFirst()
      return Number(deleted.numDeletedRows) > 0
    })
  }

  /**
   * Append a canonical track to `jukebox__playlist_items` and update `jukebox__playlists.item_count`.
   *
   * @param playlistId - Target playlist ID.
   * @param track - Canonical track metadata to persist.
   * @param resolvedAt - Optional timestamp recorded in `last_resolved_at`.
   * @returns Newly persisted {@link JukeboxPlaylistItemRecord}.
   */
  async addPlaylistItem(
    playlistId: string,
    track: JukeboxTrack,
    resolvedAt?: number | null,
  ): Promise<JukeboxPlaylistItemRecord> {
    if (track.songId.trim().length === 0 || track.title.trim().length === 0) {
      throw createJukeboxError({
        code: JukeboxErrorCode.INVALID_INPUT,
        message: 'Playlist track requires non-empty songId and title',
      })
    }

    for (let attempt = 1; attempt <= MAX_POSITION_CONFLICT_RETRIES; attempt += 1) {
      try {
        return await this.db.transaction(async (rawTrx) => {
          const trx = asJukeboxDb(rawTrx)
          const playlist = await trx
            .selectFrom('jukebox__playlists')
            .select(['id', 'last_resolved_at'])
            .where('id', '=', playlistId)
            .executeTakeFirst()
          if (playlist === undefined) {
            throw createJukeboxError({
              code: JukeboxErrorCode.ITEM_NOT_FOUND,
              message: `Playlist "${playlistId}" not found`,
              details: { playlistId },
            })
          }

          const existingItems = await trx
            .selectFrom('jukebox__playlist_items')
            .select(['position'])
            .where('playlist_id', '=', playlistId)
            .orderBy('position', 'asc')
            .execute()

          if (existingItems.length >= this.maxPlaylistItems) {
            throw createJukeboxError({
              code: JukeboxErrorCode.PLAYLIST_LIMIT_EXCEEDED,
              message: `Playlist "${playlistId}" reached maximum item limit (${String(this.maxPlaylistItems)})`,
              details: { playlistId, maxPlaylistItems: this.maxPlaylistItems },
            })
          }

          const maxPosition = existingItems.reduce((acc, row) => Math.max(acc, row.position), 0)
          const timestamp = this.now()
          const insertedRow = {
            id: randomUUID(),
            playlist_id: playlistId,
            position: maxPosition + 1,
            source: track.source,
            song_id: track.songId.trim(),
            title: track.title.trim(),
            artist: track.artist.trim(),
            album: track.album.trim(),
            duration_ms: Math.max(0, Math.trunc(track.durationMs)),
            cover_url: track.coverUrl.trim(),
            added_at: timestamp,
          }

          await trx.insertInto('jukebox__playlist_items').values(insertedRow).execute()
          await trx
            .updateTable('jukebox__playlists')
            .set({
              item_count: existingItems.length + 1,
              last_resolved_at: resolvedAt !== undefined ? resolvedAt : playlist.last_resolved_at,
              updated_at: timestamp,
            })
            .where('id', '=', playlistId)
            .execute()

          return mapPlaylistItemRow(insertedRow)
        })
      } catch (error: unknown) {
        if (attempt < MAX_POSITION_CONFLICT_RETRIES && isUniqueConstraintViolation(error)) {
          continue
        }
        throw error
      }
    }
    throw createJukeboxError({
      code: JukeboxErrorCode.INVALID_INPUT,
      message: `Failed to assign unique playlist position for "${playlistId}" after retries`,
    })
  }

  /**
   * Remove a single item from `jukebox__playlist_items`, compact remaining positions, and update
   * `jukebox__playlists.item_count`.
   *
   * @param playlistId - Owning playlist ID.
   * @param itemId - Item ID inside `jukebox__playlist_items`.
   * @returns `true` if a row was removed, or `false` if not found.
   */
  async removePlaylistItem(playlistId: string, itemId: string): Promise<boolean> {
    return this.db.transaction(async (rawTrx) => {
      const trx = asJukeboxDb(rawTrx)
      const deleted = await trx
        .deleteFrom('jukebox__playlist_items')
        .where('playlist_id', '=', playlistId)
        .where('id', '=', itemId)
        .executeTakeFirst()
      if (Number(deleted.numDeletedRows) === 0) return false

      const remaining = await trx
        .selectFrom('jukebox__playlist_items')
        .select(['id', 'position'])
        .where('playlist_id', '=', playlistId)
        .orderBy('position', 'asc')
        .orderBy('added_at', 'asc')
        .execute()

      for (const [index, row] of remaining.entries()) {
        const expectedPos = index + 1
        if (row.position !== expectedPos) {
          await trx
            .updateTable('jukebox__playlist_items')
            .set({ position: expectedPos })
            .where('id', '=', row.id)
            .execute()
        }
      }

      await trx
        .updateTable('jukebox__playlists')
        .set({
          item_count: remaining.length,
          updated_at: this.now(),
        })
        .where('id', '=', playlistId)
        .execute()

      return true
    })
  }

  /**
   * Reorder items inside a playlist according to `orderedItemIds` (appending any omitted items
   * in their previous relative order) and persist compact 1-based `position` values.
   *
   * @param playlistId - Target playlist ID.
   * @param orderedItemIds - Desired sequence of playlist item IDs.
   * @returns Updated frozen list of {@link JukeboxPlaylistItemRecord} in new order.
   */
  async reorderPlaylistItems(
    playlistId: string,
    orderedItemIds: readonly string[],
  ): Promise<readonly JukeboxPlaylistItemRecord[]> {
    return this.db.transaction(async (rawTrx) => {
      const trx = asJukeboxDb(rawTrx)
      const playlist = await trx
        .selectFrom('jukebox__playlists')
        .select('id')
        .where('id', '=', playlistId)
        .executeTakeFirst()
      if (playlist === undefined) {
        throw createJukeboxError({
          code: JukeboxErrorCode.ITEM_NOT_FOUND,
          message: `Playlist "${playlistId}" not found`,
          details: { playlistId },
        })
      }

      const existingRows = await trx
        .selectFrom('jukebox__playlist_items')
        .selectAll()
        .where('playlist_id', '=', playlistId)
        .orderBy('position', 'asc')
        .orderBy('added_at', 'asc')
        .execute()

      const byId = new Map(existingRows.map((row) => [row.id, row]))
      const seen = new Set<string>()
      const reordered = []

      for (const id of orderedItemIds) {
        const match = byId.get(id)
        if (match !== undefined && !seen.has(id)) {
          seen.add(id)
          reordered.push(match)
        }
      }
      for (const row of existingRows) {
        if (!seen.has(row.id)) reordered.push(row)
      }

      const updatedRecords: JukeboxPlaylistItemRecord[] = []
      const rowsToShift: Array<{ readonly id: string; readonly nextPosition: number }> = []
      for (const [index, row] of reordered.entries()) {
        const nextPosition = index + 1
        if (row.position !== nextPosition) {
          rowsToShift.push({ id: row.id, nextPosition })
        }
        updatedRecords.push(mapPlaylistItemRow({ ...row, position: nextPosition }))
      }

      // Two-pass negative shift avoids UNIQUE(playlist_id, position) collisions during swaps.
      for (const item of rowsToShift) {
        await trx
          .updateTable('jukebox__playlist_items')
          .set({ position: -item.nextPosition })
          .where('id', '=', item.id)
          .execute()
      }
      for (const item of rowsToShift) {
        await trx
          .updateTable('jukebox__playlist_items')
          .set({ position: item.nextPosition })
          .where('id', '=', item.id)
          .execute()
      }

      await trx
        .updateTable('jukebox__playlists')
        .set({
          item_count: updatedRecords.length,
          updated_at: this.now(),
        })
        .where('id', '=', playlistId)
        .execute()

      return Object.freeze(updatedRecords)
    })
  }
}

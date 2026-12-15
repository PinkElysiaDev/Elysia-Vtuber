/**
 * Isolated Kysely schema, dual-dialect forward-only migrations (`scope = 'plugin:jukebox'`),
 * and crash-recovery helpers for the 5 `jukebox__*` tables owned by `@elysia-ai/plugin-jukebox`.
 */

import { randomUUID } from 'node:crypto'
import {
  type DatabaseSchema,
  type DatabaseService,
  DbDialect,
  type DialectColumnTypes,
  getDialectColumnTypes,
  type PluginMigrationContext,
  type PluginMigrationDefinition,
} from '@elysia-ai/database'
import type { Kysely } from 'kysely'
import {
  JUKEBOX_PLUGIN_SHORT_NAME,
  type JukeboxBlockMatchMode,
  type JukeboxBlockRule,
  type JukeboxBlockTarget,
  type JukeboxPlayHistoryRecord,
  type JukeboxPlaylistItemRecord,
  type JukeboxPlaylistKind,
  type JukeboxPlaylistLoopMode,
  type JukeboxPlaylistRecord,
  JukeboxPlayStatus,
  type JukeboxQueueItem,
  JukeboxQueueItemState,
  type MusicSourceKind,
} from './config.ts'

/** Canonical initial migration version creating all 5 `jukebox__*` tables. */
export const JUKEBOX_INIT_MIGRATION_VERSION = '0001_init_jukebox' as const

/** Forward-only migration enforcing unique `(playlist_id, position)` on `jukebox__playlist_items`. */
export const JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION_VERSION =
  '0002_jukebox_playlist_items_unique_pos' as const

/** Canonical plugin migration scope recorded in `schema_migrations.scope`. */
export const JUKEBOX_MIGRATION_SCOPE = `plugin:${JUKEBOX_PLUGIN_SHORT_NAME}` as const

/** Canonical plugin table names owned exclusively by `@elysia-ai/plugin-jukebox`. */
export const JUKEBOX_TABLE_NAMES = Object.freeze([
  'jukebox__queue',
  'jukebox__playlists',
  'jukebox__playlist_items',
  'jukebox__play_history',
  'jukebox__blocks',
] as const)

const JUKEBOX_INIT_MIGRATION_NAME =
  'Initialize jukebox queue, playlists, playlist_items, play_history, and blocks'
const JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION_NAME =
  'Enforce unique (playlist_id, position) ordering on jukebox__playlist_items'
const PLAYLIST_ITEMS_RENUMBER_DUPLICATE_POS_SQL = `WITH ranked AS MATERIALIZED (
    SELECT id,
      ROW_NUMBER() OVER (
        PARTITION BY playlist_id
        ORDER BY position ASC, added_at ASC, id ASC
      ) - 1 AS next_position
    FROM jukebox__playlist_items
  )
  UPDATE jukebox__playlist_items
  SET position = (
    SELECT ranked.next_position
    FROM ranked
    WHERE ranked.id = jukebox__playlist_items.id
  )`
const PLAYLIST_ITEMS_UNIQUE_POS_DDL = `CREATE UNIQUE INDEX IF NOT EXISTS idx_jukebox__playlist_items_unique_pos
  ON jukebox__playlist_items(playlist_id, position)`
const RESTART_INTERRUPT_REASON = 'restart'

/**
 * Kysely table definition for `jukebox__queue`.
 */
export interface JukeboxQueueTable {
  id: string
  position: number
  priority: number
  source: MusicSourceKind
  song_id: string
  title: string
  artist: string
  album: string
  duration_ms: number
  cover_url: string
  user_id: string
  viewer_no: number | null
  user_name: string
  requested_at: number
  updated_at: number
  is_idle: number
  state: JukeboxQueueItemState
}

/**
 * Kysely table definition for `jukebox__playlists`.
 */
export interface JukeboxPlaylistsTable {
  id: string
  name: string
  kind: JukeboxPlaylistKind
  enabled: number
  loop_mode: JukeboxPlaylistLoopMode
  sort_order: number
  created_at: number
  updated_at: number
}

/**
 * Kysely table definition for `jukebox__playlist_items`.
 */
export interface JukeboxPlaylistItemsTable {
  id: string
  playlist_id: string
  position: number
  source: MusicSourceKind
  song_id: string
  title: string
  artist: string
  album: string
  duration_ms: number
  cover_url: string
  added_at: number
}

/**
 * Kysely table definition for `jukebox__play_history`.
 */
export interface JukeboxPlayHistoryTable {
  id: string
  queue_item_id: string | null
  live_session_id: string | null
  source: MusicSourceKind
  song_id: string
  title: string
  artist: string
  album: string
  duration_ms: number
  cover_url: string
  user_id: string
  viewer_no: number | null
  user_name: string
  is_idle: number
  requested_at: number
  started_at: number
  ended_at: number | null
  played_ms: number
  status: JukeboxPlayStatus
  reason: string
}

/**
 * Kysely table definition for `jukebox__blocks`.
 */
export interface JukeboxBlocksTable {
  id: string
  source: string
  song_id: string
  pattern: string
  target: JukeboxBlockTarget
  match_mode: JukeboxBlockMatchMode
  enabled: number
  reason: string
  created_by: string
  created_at: number
}

/**
 * Strongly typed Kysely schema covering the 5 tables owned by `@elysia-ai/plugin-jukebox`.
 */
export interface JukeboxDatabaseSchema {
  jukebox__queue: JukeboxQueueTable
  jukebox__playlists: JukeboxPlaylistsTable
  jukebox__playlist_items: JukeboxPlaylistItemsTable
  jukebox__play_history: JukeboxPlayHistoryTable
  jukebox__blocks: JukeboxBlocksTable
}

const VALID_MUSIC_SOURCE_SQL_LIST = "'netease', 'qqmusic', 'bilibili', 'kugou', 'kuwo', 'local'"
const VALID_BLOCK_SOURCE_SQL_LIST = `'', ${VALID_MUSIC_SOURCE_SQL_LIST}`

function buildQueueTableDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS jukebox__queue (
      id           TEXT PRIMARY KEY,
      position     INTEGER NOT NULL,
      priority     INTEGER NOT NULL DEFAULT 0,
      source       TEXT NOT NULL CHECK (source IN (${VALID_MUSIC_SOURCE_SQL_LIST})),
      song_id      TEXT NOT NULL,
      title        TEXT NOT NULL DEFAULT '',
      artist       TEXT NOT NULL DEFAULT '',
      album        TEXT NOT NULL DEFAULT '',
      duration_ms  ${types.bigInt} NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
      cover_url    TEXT NOT NULL DEFAULT '',
      user_id      TEXT NOT NULL DEFAULT '',
      viewer_no    ${types.bigInt},
      user_name    TEXT NOT NULL DEFAULT '',
      requested_at ${types.bigInt} NOT NULL,
      updated_at   ${types.bigInt} NOT NULL,
      is_idle      ${types.intBool} NOT NULL DEFAULT 0 CHECK (is_idle IN (0, 1)),
      state        TEXT NOT NULL DEFAULT 'pending' CHECK (state IN ('pending', 'playing'))
    )`,
    `CREATE INDEX IF NOT EXISTS idx_jukebox__queue_order
      ON jukebox__queue(priority DESC, position ASC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_jukebox__queue_playing
      ON jukebox__queue(state) WHERE state = 'playing'`,
  ]
}

function buildPlaylistsTableDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS jukebox__playlists (
      id               TEXT PRIMARY KEY,
      name             TEXT NOT NULL,
      kind             TEXT NOT NULL CHECK (kind IN ('idle', 'normal')),
      enabled          ${types.intBool} NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      loop_mode        TEXT NOT NULL DEFAULT 'cycle' CHECK (loop_mode IN ('cycle', 'shuffle')),
      sort_order       INTEGER NOT NULL DEFAULT 0,
      created_at       ${types.bigInt} NOT NULL,
      updated_at       ${types.bigInt} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_jukebox__playlists_kind_order
      ON jukebox__playlists(kind, sort_order)`,
  ]
}

function buildPlaylistItemsTableDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS jukebox__playlist_items (
      id          TEXT PRIMARY KEY,
      playlist_id TEXT NOT NULL REFERENCES jukebox__playlists(id) ON DELETE CASCADE,
      position    INTEGER NOT NULL,
      source      TEXT NOT NULL CHECK (source IN (${VALID_MUSIC_SOURCE_SQL_LIST})),
      song_id     TEXT NOT NULL,
      title       TEXT NOT NULL DEFAULT '',
      artist      TEXT NOT NULL DEFAULT '',
      album       TEXT NOT NULL DEFAULT '',
      duration_ms ${types.bigInt} NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
      cover_url   TEXT NOT NULL DEFAULT '',
      added_at    ${types.bigInt} NOT NULL
    )`,
  ]
}

function buildPlayHistoryTableDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS jukebox__play_history (
      id              TEXT PRIMARY KEY,
      queue_item_id   TEXT,
      live_session_id TEXT,
      source          TEXT NOT NULL CHECK (source IN (${VALID_MUSIC_SOURCE_SQL_LIST})),
      song_id         TEXT NOT NULL,
      title           TEXT NOT NULL DEFAULT '',
      artist          TEXT NOT NULL DEFAULT '',
      album           TEXT NOT NULL DEFAULT '',
      duration_ms     ${types.bigInt} NOT NULL DEFAULT 0 CHECK (duration_ms >= 0),
      cover_url       TEXT NOT NULL DEFAULT '',
      user_id         TEXT NOT NULL DEFAULT '',
      viewer_no       ${types.bigInt},
      user_name       TEXT NOT NULL DEFAULT '',
      is_idle         ${types.intBool} NOT NULL DEFAULT 0 CHECK (is_idle IN (0, 1)),
      requested_at    ${types.bigInt} NOT NULL,
      started_at      ${types.bigInt} NOT NULL,
      ended_at        ${types.bigInt},
      played_ms       ${types.bigInt} NOT NULL DEFAULT 0 CHECK (played_ms >= 0),
      status          TEXT NOT NULL CHECK (status IN ('playing', 'completed', 'skipped', 'interrupted', 'failed')),
      reason          TEXT NOT NULL DEFAULT ''
    )`,
    `CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_started
      ON jukebox__play_history(started_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_user
      ON jukebox__play_history(user_id, started_at DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_session
      ON jukebox__play_history(live_session_id, started_at DESC) WHERE live_session_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_jukebox__play_history_playing
      ON jukebox__play_history(started_at) WHERE status = 'playing'`,
  ]
}

function buildBlocksTableDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS jukebox__blocks (
      id         TEXT PRIMARY KEY,
      source     TEXT NOT NULL DEFAULT '' CHECK (source IN (${VALID_BLOCK_SOURCE_SQL_LIST})),
      song_id    TEXT NOT NULL DEFAULT '',
      pattern    TEXT NOT NULL DEFAULT '',
      target     TEXT NOT NULL DEFAULT 'any' CHECK (target IN ('any', 'title', 'artist', 'song')),
      match_mode TEXT NOT NULL DEFAULT 'contains' CHECK (match_mode IN ('contains', 'exact', 'regex')),
      enabled    ${types.intBool} NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      reason     TEXT NOT NULL DEFAULT '',
      created_by TEXT NOT NULL DEFAULT '',
      created_at ${types.bigInt} NOT NULL,
      CHECK (song_id <> '' OR pattern <> '')
    )`,
    `CREATE INDEX IF NOT EXISTS idx_jukebox__blocks_enabled
      ON jukebox__blocks(enabled)`,
  ]
}

/**
 * Build ordered DDL statements creating all 5 `jukebox__*` tables and 8 initial indexes for
 * the target SQL dialect (`sqlite` or `postgres`) with zero cross-domain foreign keys.
 *
 * @param dialect - Target SQL storage dialect.
 * @returns Ordered DDL statements executed through {@link PluginMigrationContext}.
 */
export function buildJukeboxDdlStatements(dialect: DbDialect): readonly string[] {
  const types = getDialectColumnTypes(dialect)
  return [
    ...buildQueueTableDdl(types),
    ...buildPlaylistsTableDdl(types),
    ...buildPlaylistItemsTableDdl(types),
    ...buildPlayHistoryTableDdl(types),
    ...buildBlocksTableDdl(types),
  ]
}

const CANONICAL_JUKEBOX_CHECKSUM_SOURCE = buildJukeboxDdlStatements(DbDialect.SQLITE).join(';\n')
const CANONICAL_JUKEBOX_UNIQUE_POS_CHECKSUM_SOURCE = `${PLAYLIST_ITEMS_RENUMBER_DUPLICATE_POS_SQL};\n${PLAYLIST_ITEMS_UNIQUE_POS_DDL}`

/**
 * Initial forward-only plugin migration (`0001_init_jukebox`) registered under `plugin:jukebox`.
 */
export const JUKEBOX_INIT_MIGRATION: PluginMigrationDefinition = {
  version: JUKEBOX_INIT_MIGRATION_VERSION,
  name: JUKEBOX_INIT_MIGRATION_NAME,
  checksumSource: CANONICAL_JUKEBOX_CHECKSUM_SOURCE,
  async up(context: PluginMigrationContext): Promise<void> {
    const statements = buildJukeboxDdlStatements(context.dialect)
    for (const statement of statements) {
      await context.executeSql(statement)
    }
  },
}

/**
 * Forward-only migration (`0002_jukebox_playlist_items_unique_pos`) preventing duplicate
 * positions under concurrent PostgreSQL `READ COMMITTED` inserts.
 */
export const JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION: PluginMigrationDefinition = {
  version: JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION_VERSION,
  name: JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION_NAME,
  checksumSource: CANONICAL_JUKEBOX_UNIQUE_POS_CHECKSUM_SOURCE,
  async up(context: PluginMigrationContext): Promise<void> {
    await context.executeSql(PLAYLIST_ITEMS_RENUMBER_DUPLICATE_POS_SQL)
    await context.executeSql(PLAYLIST_ITEMS_UNIQUE_POS_DDL)
  },
}

/**
 * Authoritative ordered migration list registered via `ctx.db.registerPluginMigrations('jukebox', ...)`.
 */
export const JUKEBOX_MIGRATIONS: readonly PluginMigrationDefinition[] = [
  JUKEBOX_INIT_MIGRATION,
  JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION,
]

/**
 * Narrow a core {@link Kysely} handle to the plugin-owned {@link JukeboxDatabaseSchema}.
 *
 * @param db - Active Kysely handle from `ctx.db.kysely` or `ctx.db.transaction(...)`.
 * @returns Typed Kysely instance targeting `jukebox__*` tables.
 */
export function asJukeboxDb(db: Kysely<DatabaseSchema>): Kysely<JukeboxDatabaseSchema> {
  return db as unknown as Kysely<JukeboxDatabaseSchema>
}

/**
 * Map a `jukebox__queue` database row to an immutable {@link JukeboxQueueItem}.
 *
 * @param row - Raw Kysely row from `jukebox__queue`.
 * @returns Frozen {@link JukeboxQueueItem}.
 */
export function mapQueueRow(row: JukeboxQueueTable): JukeboxQueueItem {
  return Object.freeze({
    id: row.id,
    position: Number(row.position),
    priority: Number(row.priority),
    source: row.source,
    songId: row.song_id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    durationMs: Number(row.duration_ms),
    coverUrl: row.cover_url,
    userId: row.user_id,
    viewerNo: row.viewer_no === null ? null : Number(row.viewer_no),
    userName: row.user_name,
    requestedAt: Number(row.requested_at),
    isIdle: Number(row.is_idle) === 1,
    state: row.state,
  })
}

/**
 * Map a `jukebox__blocks` database row to an immutable {@link JukeboxBlockRule}.
 *
 * @param row - Raw Kysely row from `jukebox__blocks`.
 * @returns Frozen {@link JukeboxBlockRule}.
 */
export function mapBlockRow(row: JukeboxBlocksTable): JukeboxBlockRule {
  return Object.freeze({
    id: row.id,
    source: row.source,
    songId: row.song_id,
    pattern: row.pattern,
    target: row.target,
    matchMode: row.match_mode,
    enabled: Number(row.enabled) === 1,
    reason: row.reason,
    createdBy: row.created_by,
    createdAt: Number(row.created_at),
  })
}

/**
 * Map a `jukebox__playlists` database row to an immutable {@link JukeboxPlaylistRecord}.
 *
 * @param row - Raw Kysely row from `jukebox__playlists`.
 * @param itemCount - Live count of items in `jukebox__playlist_items` for this playlist.
 * @returns Frozen {@link JukeboxPlaylistRecord}.
 */
export function mapPlaylistRow(row: JukeboxPlaylistsTable, itemCount = 0): JukeboxPlaylistRecord {
  return Object.freeze({
    id: row.id,
    name: row.name,
    kind: row.kind,
    enabled: Number(row.enabled) === 1,
    loopMode: row.loop_mode,
    sortOrder: Number(row.sort_order),
    itemCount,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

/**
 * Map a `jukebox__playlist_items` database row to an immutable {@link JukeboxPlaylistItemRecord}.
 *
 * @param row - Raw Kysely row from `jukebox__playlist_items`.
 * @returns Frozen {@link JukeboxPlaylistItemRecord}.
 */
export function mapPlaylistItemRow(row: JukeboxPlaylistItemsTable): JukeboxPlaylistItemRecord {
  return Object.freeze({
    id: row.id,
    playlistId: row.playlist_id,
    position: Number(row.position),
    source: row.source,
    songId: row.song_id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    durationMs: Number(row.duration_ms),
    coverUrl: row.cover_url,
    addedAt: Number(row.added_at),
  })
}

/**
 * Map a `jukebox__play_history` database row to an immutable {@link JukeboxPlayHistoryRecord}.
 *
 * @param row - Raw Kysely row from `jukebox__play_history`.
 * @returns Frozen {@link JukeboxPlayHistoryRecord}.
 */
export function mapPlayHistoryRow(row: JukeboxPlayHistoryTable): JukeboxPlayHistoryRecord {
  return Object.freeze({
    id: row.id,
    queueItemId: row.queue_item_id,
    liveSessionId: row.live_session_id,
    source: row.source,
    songId: row.song_id,
    title: row.title,
    artist: row.artist,
    album: row.album,
    durationMs: Number(row.duration_ms),
    coverUrl: row.cover_url,
    userId: row.user_id,
    viewerNo: row.viewer_no === null ? null : Number(row.viewer_no),
    userName: row.user_name,
    isIdle: Number(row.is_idle) === 1,
    requestedAt: Number(row.requested_at),
    startedAt: Number(row.started_at),
    endedAt: row.ended_at === null ? null : Number(row.ended_at),
    playedMs: Number(row.played_ms),
    status: row.status,
    reason: row.reason,
  })
}

/**
 * Result returned by {@link recoverInterruptedQueueOnStartup}.
 */
export interface QueueStartupRecoveryResult {
  readonly interruptedCount: number
  readonly pendingItems: readonly JukeboxQueueItem[]
}

async function closeOpenHistoryRowsOnRestart(
  trx: Kysely<JukeboxDatabaseSchema>,
  nowMs: number,
): Promise<{ readonly closedCount: number; readonly closedQueueIds: ReadonlySet<string> }> {
  const openHistoryRows = await trx
    .selectFrom('jukebox__play_history')
    .select(['id', 'queue_item_id', 'started_at'])
    .where('status', '=', JukeboxPlayStatus.PLAYING)
    .execute()

  const closedQueueIds = new Set<string>()
  for (const histRow of openHistoryRows) {
    if (histRow.queue_item_id !== null) closedQueueIds.add(histRow.queue_item_id)
    await trx
      .updateTable('jukebox__play_history')
      .set({
        status: JukeboxPlayStatus.INTERRUPTED,
        reason: RESTART_INTERRUPT_REASON,
        ended_at: nowMs,
        played_ms: Math.max(0, nowMs - Number(histRow.started_at)),
      })
      .where('id', '=', histRow.id)
      .execute()
  }
  return { closedCount: openHistoryRows.length, closedQueueIds }
}

async function archiveOrphanPlayingRows(
  trx: Kysely<JukeboxDatabaseSchema>,
  closedQueueIds: ReadonlySet<string>,
  nowMs: number,
): Promise<number> {
  const playingRows = await trx
    .selectFrom('jukebox__queue')
    .selectAll()
    .where('state', '=', JukeboxQueueItemState.PLAYING)
    .execute()

  for (const row of playingRows) {
    if (!closedQueueIds.has(row.id)) {
      await trx
        .insertInto('jukebox__play_history')
        .values({
          id: randomUUID(),
          queue_item_id: row.id,
          live_session_id: null,
          source: row.source,
          song_id: row.song_id,
          title: row.title,
          artist: row.artist,
          album: row.album,
          duration_ms: row.duration_ms,
          cover_url: row.cover_url,
          user_id: row.user_id,
          viewer_no: row.viewer_no,
          user_name: row.user_name,
          is_idle: row.is_idle,
          requested_at: row.requested_at,
          started_at: row.requested_at,
          ended_at: nowMs,
          played_ms: 0,
          status: JukeboxPlayStatus.INTERRUPTED,
          reason: RESTART_INTERRUPT_REASON,
        })
        .execute()
    }
    await trx.deleteFrom('jukebox__queue').where('id', '=', row.id).execute()
  }
  return playingRows.length
}

/**
 * Perform startup crash recovery on `jukebox__queue` and `jukebox__play_history`.
 *
 * Archives any orphaned `state = 'playing'` queue entries into `jukebox__play_history`
 * with `status = 'interrupted'` and `reason = 'restart'`, marks any dangling `playing`
 * history rows as `interrupted`, deletes archived `playing` rows from `jukebox__queue`,
 * and returns the surviving `pending` items ordered by `(priority DESC, position ASC)`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param nowMs - Current UTC timestamp in milliseconds.
 * @returns Interrupted count and ordered surviving pending items.
 */
export async function recoverInterruptedQueueOnStartup(
  dbService: DatabaseService,
  nowMs: number = Date.now(),
): Promise<QueueStartupRecoveryResult> {
  return dbService.transaction(async (rawTrx) => {
    const trx = asJukeboxDb(rawTrx)
    const { closedCount, closedQueueIds } = await closeOpenHistoryRowsOnRestart(trx, nowMs)
    const archivedPlayingCount = await archiveOrphanPlayingRows(trx, closedQueueIds, nowMs)

    const pendingRows = await trx
      .selectFrom('jukebox__queue')
      .selectAll()
      .where('state', '=', JukeboxQueueItemState.PENDING)
      .orderBy('priority', 'desc')
      .orderBy('position', 'asc')
      .execute()

    return {
      interruptedCount: Math.max(archivedPlayingCount, closedCount),
      pendingItems: Object.freeze(pendingRows.map(mapQueueRow)),
    }
  })
}

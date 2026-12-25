/**
 * Isolated Kysely schema, dual-dialect forward-only migrations (`scope = 'plugin:bililive'`),
 * orphaned session recovery, idempotent event archival, and 2-second batched viewer statistics
 * persistence for `@elysia-ai/plugin-adapter-bililive`.
 */

import {
  type DatabaseSchema,
  type DatabaseService,
  DbDialect,
  type DialectColumnTypes,
  getDialectColumnTypes,
  type PluginMigrationContext,
  type PluginMigrationDefinition,
} from '@elysia-ai/database'
import { type Generated, type Kysely, sql, type UpdateObject } from 'kysely'
import {
  BILILIVE_PLUGIN_SHORT_NAME,
  type BililiveGuardLevel,
  DEFAULT_IDLE_SESSION_OFFSET_MS,
  DEFAULT_STATS_FLUSH_INTERVAL_MS,
  type LiveViewerMedal,
} from './config.ts'

/** Canonical plugin migration version creating the 3 `bililive__*` tables. */
export const BILILIVE_INIT_MIGRATION_VERSION = '0001_init_bililive' as const

/** Canonical plugin migration scope recorded in `schema_migrations.scope`. */
export const BILILIVE_MIGRATION_SCOPE = `plugin:${BILILIVE_PLUGIN_SHORT_NAME}` as const

/** Canonical plugin table names owned exclusively by `@elysia-ai/plugin-adapter-bililive`. */
export const BILILIVE_TABLE_NAMES = Object.freeze([
  'bililive__sessions',
  'bililive__viewer_stats',
  'bililive__event_log',
] as const)

const BILILIVE_INIT_MIGRATION_NAME = 'Initialize bililive sessions, viewer_stats, and event_log'
const MS_PER_DAY = 24 * 60 * 60 * 1_000
const EMPTY_JSON_OBJECT = '{}'
const EVENT_LOG_INSERT_CHUNK_SIZE = 50
const GUARD_LEVEL_NONE = 0

/**
 * Valid `close_reason` values stored on `bililive__sessions`.
 */
export const BililiveCloseReason = {
  LIVE_END: 'liveEnd',
  CUT_OFF: 'cutOff',
  IDLE: 'idle',
  SHUTDOWN: 'shutdown',
  MANUAL: 'manual',
} as const

/** Union of all valid {@link BililiveCloseReason} string literals. */
export type BililiveCloseReason = (typeof BililiveCloseReason)[keyof typeof BililiveCloseReason]

/**
 * Kysely table definition for `bililive__sessions`.
 */
export interface BililiveSessionsTable {
  id: string
  room_id: string
  started_at: number
  ended_at: number | null
  title: string
  area_name: string
  first_event_at: number | null
  last_event_at: number | null
  peak_online: number
  close_reason: BililiveCloseReason | null
  updated_at: number
}

/**
 * Kysely table definition for `bililive__viewer_stats`.
 */
export interface BililiveViewerStatsTable {
  no: Generated<number>
  room_id: string
  user_id: string
  last_name: string
  avatar_url: string | null
  is_anchor: number
  is_admin: number
  guard_level: number
  top_guard_level: number
  medal_name: string | null
  medal_level: number | null
  medal_wearing: number
  first_seen_at: number
  last_seen_at: number
  follow_at: number | null
  danmaku_count: number
  gift_count: number
  gift_total_fen: number
  sc_count: number
  sc_total_fen: number
  guard_count: number
  guard_total_fen: number
  like_count: number
  share_count: number
  enter_count: number
  updated_at: number
}

/**
 * Kysely table definition for `bililive__event_log`.
 */
export interface BililiveEventLogTable {
  id: string
  room_id: string
  session_id: string | null
  event_type: string
  dedupe_key: string | null
  user_id: string | null
  viewer_no: number | null
  user_name: string
  is_admin: number
  is_anchor: number
  guard_level: number
  medal_wearing: number
  content_text: string
  price_fen: number
  payload_json: string
  ts: number
}

/**
 * Strongly typed Kysely schema covering the 3 tables owned by `@elysia-ai/plugin-adapter-bililive`.
 */
export interface BililiveDatabaseSchema {
  bililive__sessions: BililiveSessionsTable
  bililive__viewer_stats: BililiveViewerStatsTable
  bililive__event_log: BililiveEventLogTable
}

function buildSessionsDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS bililive__sessions (
      id             TEXT PRIMARY KEY,
      room_id        TEXT NOT NULL,
      started_at     ${types.bigInt} NOT NULL,
      ended_at       ${types.bigInt},
      title          TEXT NOT NULL DEFAULT '',
      area_name      TEXT NOT NULL DEFAULT '',
      first_event_at ${types.bigInt},
      last_event_at  ${types.bigInt},
      peak_online    INTEGER NOT NULL DEFAULT 0 CHECK (peak_online >= 0),
      close_reason   TEXT CHECK (
        close_reason IS NULL OR close_reason IN ('liveEnd', 'cutOff', 'idle', 'shutdown', 'manual')
      ),
      updated_at     ${types.bigInt} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_bililive__sessions_room
      ON bililive__sessions(room_id, started_at DESC, id DESC)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_bililive__sessions_active
      ON bililive__sessions(room_id) WHERE ended_at IS NULL`,
  ]
}

function buildViewerStatsDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS bililive__viewer_stats (
      no              ${types.identityPrimaryKey},
      room_id         TEXT NOT NULL,
      user_id         TEXT NOT NULL,
      last_name       TEXT NOT NULL,
      avatar_url      TEXT,
      is_anchor       ${types.intBool} NOT NULL DEFAULT 0 CHECK (is_anchor IN (0, 1)),
      is_admin        ${types.intBool} NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
      guard_level     INTEGER NOT NULL DEFAULT 0 CHECK (guard_level >= 0),
      top_guard_level INTEGER NOT NULL DEFAULT 0 CHECK (top_guard_level >= 0),
      medal_name      TEXT,
      medal_level     INTEGER,
      medal_wearing   ${types.intBool} NOT NULL DEFAULT 0 CHECK (medal_wearing IN (0, 1)),
      first_seen_at   ${types.bigInt} NOT NULL,
      last_seen_at    ${types.bigInt} NOT NULL,
      follow_at       ${types.bigInt},
      danmaku_count   INTEGER NOT NULL DEFAULT 0 CHECK (danmaku_count >= 0),
      gift_count      INTEGER NOT NULL DEFAULT 0 CHECK (gift_count >= 0),
      gift_total_fen  ${types.bigInt} NOT NULL DEFAULT 0 CHECK (gift_total_fen >= 0),
      sc_count        INTEGER NOT NULL DEFAULT 0 CHECK (sc_count >= 0),
      sc_total_fen    ${types.bigInt} NOT NULL DEFAULT 0 CHECK (sc_total_fen >= 0),
      guard_count     INTEGER NOT NULL DEFAULT 0 CHECK (guard_count >= 0),
      guard_total_fen ${types.bigInt} NOT NULL DEFAULT 0 CHECK (guard_total_fen >= 0),
      like_count      INTEGER NOT NULL DEFAULT 0 CHECK (like_count >= 0),
      share_count     INTEGER NOT NULL DEFAULT 0 CHECK (share_count >= 0),
      enter_count     INTEGER NOT NULL DEFAULT 0 CHECK (enter_count >= 0),
      updated_at      ${types.bigInt} NOT NULL
    )`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_bililive__viewer_room_user
      ON bililive__viewer_stats(room_id, user_id)`,
    `CREATE INDEX IF NOT EXISTS idx_bililive__viewer_last_seen
      ON bililive__viewer_stats(room_id, last_seen_at DESC, no DESC)`,
  ]
}

function buildEventLogDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS bililive__event_log (
      id            TEXT PRIMARY KEY,
      room_id       TEXT NOT NULL,
      session_id    TEXT REFERENCES bililive__sessions(id) ON DELETE SET NULL,
      event_type    TEXT NOT NULL,
      dedupe_key    TEXT,
      user_id       TEXT,
      viewer_no     ${types.bigInt},
      user_name     TEXT NOT NULL DEFAULT '',
      is_admin      ${types.intBool} NOT NULL DEFAULT 0 CHECK (is_admin IN (0, 1)),
      is_anchor     ${types.intBool} NOT NULL DEFAULT 0 CHECK (is_anchor IN (0, 1)),
      guard_level   INTEGER NOT NULL DEFAULT 0 CHECK (guard_level >= 0),
      medal_wearing ${types.intBool} NOT NULL DEFAULT 0 CHECK (medal_wearing IN (0, 1)),
      content_text  TEXT NOT NULL DEFAULT '',
      price_fen     ${types.bigInt} NOT NULL DEFAULT 0 CHECK (price_fen >= 0),
      payload_json  ${types.json} NOT NULL DEFAULT '${EMPTY_JSON_OBJECT}'${types.jsonDefaultSuffix},
      ts            ${types.bigInt} NOT NULL
    )`,
    `CREATE INDEX IF NOT EXISTS idx_bililive__event_log_room_ts
      ON bililive__event_log(room_id, ts DESC, id DESC)`,
    `CREATE INDEX IF NOT EXISTS idx_bililive__event_log_session
      ON bililive__event_log(session_id, ts DESC) WHERE session_id IS NOT NULL`,
    `CREATE INDEX IF NOT EXISTS idx_bililive__event_log_ts
      ON bililive__event_log(ts)`,
    `CREATE UNIQUE INDEX IF NOT EXISTS idx_bililive__event_log_dedupe
      ON bililive__event_log(room_id, dedupe_key) WHERE dedupe_key IS NOT NULL`,
  ]
}

/**
 * Build ordered DDL statements creating all 3 `bililive__*` tables and 8 indexes
 * for the requested SQL dialect (`sqlite` or `postgres`) with zero cross-domain foreign keys.
 *
 * @param dialect - Target SQL storage dialect.
 * @returns Ordered DDL statements ready for execution through {@link PluginMigrationContext}.
 */
export function buildBililiveDdlStatements(dialect: DbDialect): readonly string[] {
  const types = getDialectColumnTypes(dialect)
  return [...buildSessionsDdl(types), ...buildViewerStatsDdl(types), ...buildEventLogDdl(types)]
}

const CANONICAL_BILILIVE_CHECKSUM_SOURCE = buildBililiveDdlStatements(DbDialect.SQLITE).join(';\n')

/**
 * Initial forward-only plugin migration (`0001_init_bililive`) registered under `plugin:bililive`.
 */
export const BILILIVE_INIT_MIGRATION: PluginMigrationDefinition = {
  version: BILILIVE_INIT_MIGRATION_VERSION,
  name: BILILIVE_INIT_MIGRATION_NAME,
  checksumSource: CANONICAL_BILILIVE_CHECKSUM_SOURCE,
  async up(context: PluginMigrationContext): Promise<void> {
    const statements = buildBililiveDdlStatements(context.dialect)
    for (const statement of statements) {
      await context.executeSql(statement)
    }
  },
}

/**
 * Authoritative ordered migration list registered via `ctx.db.registerPluginMigrations('bililive', ...)`.
 */
export const BILILIVE_MIGRATIONS: readonly PluginMigrationDefinition[] = [BILILIVE_INIT_MIGRATION]

/**
 * Narrow a core {@link Kysely} handle to the plugin-owned {@link BililiveDatabaseSchema}.
 *
 * @param db - Active Kysely handle from `ctx.db.kysely` or `ctx.db.transaction(...)`.
 * @returns Typed Kysely instance targeting `bililive__*` tables.
 */
export function asBililiveDb(db: Kysely<DatabaseSchema>): Kysely<BililiveDatabaseSchema> {
  return db as unknown as Kysely<BililiveDatabaseSchema>
}

/**
 * Close all unclosed (`ended_at IS NULL`) rows in `bililive__sessions` inside an active
 * transaction, optionally scoped to a single `roomId`, inferring each row's `ended_at`
 * via `min(nowMs, coalesce(last_event_at, started_at) + 30 min)` with `close_reason = 'idle'`.
 *
 * @param trx - Active Kysely transaction handle scoped to {@link BililiveDatabaseSchema}.
 * @param nowMs - Current UTC timestamp in milliseconds.
 * @param roomId - Optional room filter; closes dangling sessions across all rooms when omitted.
 * @returns Number of orphaned sessions closed.
 */
export async function closeOrphanedSessionsInTrx(
  trx: Kysely<BililiveDatabaseSchema>,
  nowMs: number,
  roomId?: string,
): Promise<number> {
  let query = trx
    .selectFrom('bililive__sessions')
    .select(['id', 'started_at', 'last_event_at'])
    .where('ended_at', 'is', null)
  if (roomId !== undefined) {
    query = query.where('room_id', '=', roomId)
  }
  const openRows = await query.execute()

  for (const row of openRows) {
    const anchorTs = Number(row.last_event_at ?? row.started_at)
    const inferredEndedAt = Math.min(nowMs, anchorTs + DEFAULT_IDLE_SESSION_OFFSET_MS)
    await trx
      .updateTable('bililive__sessions')
      .set({
        ended_at: inferredEndedAt,
        close_reason: BililiveCloseReason.IDLE,
        updated_at: nowMs,
      })
      .where('id', '=', row.id)
      .where('ended_at', 'is', null)
      .execute()
  }
  return openRows.length
}

/**
 * Scan `bililive__sessions` for unclosed legacy rows (`ended_at IS NULL`) left over
 * from an unclean exit and close each using `min(now, coalesce(last_event_at, started_at) + 30 min)`
 * with `close_reason = 'idle'`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param nowMs - Current UTC timestamp in milliseconds.
 * @param roomId - Optional room filter; recovers all rooms when omitted.
 * @returns Number of orphaned sessions closed.
 */
export async function recoverOrphanedSessions(
  dbService: DatabaseService,
  nowMs: number = Date.now(),
  roomId?: string,
): Promise<number> {
  return dbService.transaction((rawTrx) =>
    closeOrphanedSessionsInTrx(asBililiveDb(rawTrx), nowMs, roomId),
  )
}

/**
 * Idempotently close the specified active sessions (`ended_at IS NULL`) with an explicit
 * close timestamp and {@link BililiveCloseReason} (e.g. `'shutdown'` on graceful unload).
 *
 * @param dbService - Active `ctx.db` service.
 * @param sessionIds - Candidate open session IDs to close.
 * @param closeReason - Terminal close reason to record.
 * @param nowMs - Close timestamp in UTC milliseconds.
 * @returns Number of sessions transitioned from open to closed.
 */
export async function closeOpenSessionsWithReason(
  dbService: DatabaseService,
  sessionIds: readonly string[],
  closeReason: BililiveCloseReason,
  nowMs: number = Date.now(),
): Promise<number> {
  if (sessionIds.length === 0) return 0
  const result = await asBililiveDb(dbService.kysely)
    .updateTable('bililive__sessions')
    .set({
      ended_at: nowMs,
      close_reason: closeReason,
      updated_at: nowMs,
    })
    .where('id', 'in', [...sessionIds])
    .where('ended_at', 'is', null)
    .executeTakeFirst()
  return Number(result.numUpdatedRows)
}

/**
 * Delete archived `bililive__event_log` rows older than `retentionDays`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param retentionDays - Retention window in whole days.
 * @param nowMs - Current UTC timestamp in milliseconds.
 * @returns Number of deleted event log rows.
 */
export async function pruneExpiredEventLogs(
  dbService: DatabaseService,
  retentionDays: number,
  nowMs: number = Date.now(),
): Promise<number> {
  const cutoffTs = nowMs - retentionDays * MS_PER_DAY
  const result = await asBililiveDb(dbService.kysely)
    .deleteFrom('bililive__event_log')
    .where('ts', '<', cutoffTs)
    .executeTakeFirst()
  return Number(result.numDeletedRows)
}

/**
 * Viewer identity fields required to assign or retrieve a stable room viewer short number (`#no`).
 */
export interface EnsureViewerNumberInput {
  readonly roomId: string
  readonly userId: string
  readonly name: string
  readonly avatarUrl?: string
  readonly isAnchor: boolean
  readonly isAdmin: boolean
  readonly guardLevel: BililiveGuardLevel
  readonly medal?: LiveViewerMedal
  readonly timestamp: number
}

function buildInitialViewerInsertRow(input: EnsureViewerNumberInput) {
  return {
    room_id: input.roomId,
    user_id: input.userId,
    last_name: input.name,
    avatar_url: input.avatarUrl ?? null,
    is_anchor: input.isAnchor ? 1 : 0,
    is_admin: input.isAdmin ? 1 : 0,
    guard_level: input.guardLevel,
    top_guard_level: input.guardLevel,
    medal_name: input.medal?.name ?? null,
    medal_level: input.medal?.level ?? null,
    medal_wearing: input.medal?.wearing ? 1 : 0,
    first_seen_at: input.timestamp,
    last_seen_at: input.timestamp,
    follow_at: null,
    danmaku_count: 0,
    gift_count: 0,
    gift_total_fen: 0,
    sc_count: 0,
    sc_total_fen: 0,
    guard_count: 0,
    guard_total_fen: 0,
    like_count: 0,
    share_count: 0,
    enter_count: 0,
    updated_at: input.timestamp,
  }
}

async function selectViewerNumber(
  trx: Kysely<BililiveDatabaseSchema>,
  roomId: string,
  userId: string,
): Promise<number | undefined> {
  const row = await trx
    .selectFrom('bililive__viewer_stats')
    .select('no')
    .where('room_id', '=', roomId)
    .where('user_id', '=', userId)
    .executeTakeFirst()
  return row === undefined ? undefined : Number(row.no)
}

/**
 * Ensure a viewer row exists in `bililive__viewer_stats` and return its assigned `#no`.
 *
 * Uses `ON CONFLICT DO NOTHING` so concurrent first-sight arrivals never fail on unique keys.
 *
 * @param dbService - Active `ctx.db` service.
 * @param input - Viewer profile and room identifier.
 * @returns Assigned integer viewer short number (`bililive__viewer_stats.no`).
 */
export async function ensureViewerNumber(
  dbService: DatabaseService,
  input: EnsureViewerNumberInput,
): Promise<number> {
  return dbService.transaction(async (rawTrx) => {
    const trx = asBililiveDb(rawTrx)
    const existingNo = await selectViewerNumber(trx, input.roomId, input.userId)
    if (existingNo !== undefined) return existingNo

    await trx
      .insertInto('bililive__viewer_stats')
      .values(buildInitialViewerInsertRow(input))
      .onConflict((oc) => oc.doNothing())
      .execute()

    const assignedNo = await selectViewerNumber(trx, input.roomId, input.userId)
    if (assignedNo === undefined) {
      throw new Error(
        `Failed to resolve viewer number for room=${input.roomId} user=${input.userId}`,
      )
    }
    return assignedNo
  })
}

/**
 * Row payload accepted by {@link appendBililiveEventLog}.
 */
export interface AppendBililiveEventLogInput {
  readonly id: string
  readonly roomId: string
  readonly sessionId: string | null
  readonly eventType: string
  readonly dedupeKey?: string | null
  readonly userId?: string | null
  readonly viewerNo?: number | null
  readonly userName?: string
  readonly isAdmin?: boolean
  readonly isAnchor?: boolean
  readonly guardLevel?: number
  readonly isMedalWearing?: boolean
  readonly contentText?: string
  readonly priceFen?: number
  readonly payloadJson?: string
  readonly timestamp: number
}

function buildEventLogInsertRow(entry: AppendBililiveEventLogInput) {
  return {
    id: entry.id,
    room_id: entry.roomId,
    session_id: entry.sessionId,
    event_type: entry.eventType,
    dedupe_key: entry.dedupeKey ?? null,
    user_id: entry.userId ?? null,
    viewer_no: entry.viewerNo ?? null,
    user_name: entry.userName ?? '',
    is_admin: entry.isAdmin ? 1 : 0,
    is_anchor: entry.isAnchor ? 1 : 0,
    guard_level: entry.guardLevel ?? 0,
    medal_wearing: entry.isMedalWearing ? 1 : 0,
    content_text: entry.contentText ?? '',
    price_fen: entry.priceFen ?? 0,
    payload_json: entry.payloadJson ?? EMPTY_JSON_OBJECT,
    ts: entry.timestamp,
  }
}

/**
 * Idempotently append an event record to `bililive__event_log`.
 *
 * Duplicate `(room_id, dedupe_key)` or `id` replays are silently ignored via `ON CONFLICT DO NOTHING`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param entry - Normalized event log fields.
 * @returns `true` if a new row was inserted, or `false` if ignored as a duplicate.
 */
export async function appendBililiveEventLog(
  dbService: DatabaseService,
  entry: AppendBililiveEventLogInput,
): Promise<boolean> {
  const result = await asBililiveDb(dbService.kysely)
    .insertInto('bililive__event_log')
    .values(buildEventLogInsertRow(entry))
    .onConflict((oc) => oc.doNothing())
    .executeTakeFirst()
  return Number(result.numInsertedOrUpdatedRows ?? 0) > 0
}

/**
 * Incremental viewer statistics delta coalesced by {@link BililiveStatsBatcher}.
 */
export interface ViewerStatsDeltaInput {
  readonly roomId: string
  readonly userId: string
  readonly name: string
  readonly avatarUrl?: string
  readonly isAnchor: boolean
  readonly isAdmin: boolean
  readonly guardLevel: BililiveGuardLevel
  readonly medal?: LiveViewerMedal
  readonly timestamp: number
  readonly followAt?: number
  readonly danmakuCount?: number
  readonly giftCount?: number
  readonly giftTotalFen?: number
  readonly scCount?: number
  readonly scTotalFen?: number
  readonly guardCount?: number
  readonly guardTotalFen?: number
  readonly likeCount?: number
  readonly shareCount?: number
  readonly enterCount?: number
}

interface PendingViewerStatsDelta {
  readonly roomId: string
  readonly userId: string
  lastName: string
  avatarUrl: string | null
  isAnchor: number
  isAdmin: number
  guardLevel: number
  topGuardLevel: number
  medalName: string | null
  medalLevel: number | null
  medalWearing: number
  firstSeenAt: number
  lastSeenAt: number
  followAt: number | null
  danmakuCount: number
  giftCount: number
  giftTotalFen: number
  scCount: number
  scTotalFen: number
  guardCount: number
  guardTotalFen: number
  likeCount: number
  shareCount: number
  enterCount: number
}

/**
 * Incremental live session activity timestamps and peak online count
 * coalesced in memory by {@link BililiveStatsBatcher}.
 */
export type SessionActivityDeltaInput =
  | {
      readonly sessionId: string
      readonly eventTimestamp: number
      readonly peakOnline?: number
    }
  | {
      readonly sessionId: string
      readonly eventTimestamp?: number
      readonly peakOnline: number
    }

interface PendingSessionActivityDelta {
  readonly sessionId: string
  firstEventAt: number | null
  lastEventAt: number | null
  peakOnline: number | null
}

/**
 * Options configuring {@link BililiveStatsBatcher}.
 */
export interface BililiveStatsBatcherOptions {
  /** Active `ctx.db` service used to run atomic batch upsert transactions. */
  readonly db: DatabaseService
  /** Periodic flush interval in milliseconds (defaults to `2000ms`). */
  readonly flushIntervalMs?: number
  /** Optional clock provider returning UTC milliseconds for session `updated_at` timestamps. */
  readonly now?: () => number
  /** Optional error callback invoked when a periodic background flush fails. */
  readonly onFlushError?: (error: unknown) => void
}

/**
 * Compute the highest historical Bilibili guard tier across two observations.
 *
 * Bilibili guard ranks `1` (Governor) > `2` (Admiral) > `3` (Captain) > `0` (None),
 * so any non-zero tier outranks `0`, and among non-zero tiers the smaller integer is higher.
 *
 * @param currentLevel - Previously recorded top guard level (`0..3`).
 * @param incomingLevel - Newly observed guard level (`0..3`).
 * @returns Highest historical guard tier.
 */
export function mergeTopGuardLevel(currentLevel: number, incomingLevel: number): number {
  if (currentLevel === GUARD_LEVEL_NONE) return incomingLevel
  if (incomingLevel === GUARD_LEVEL_NONE) return currentLevel
  return Math.min(currentLevel, incomingLevel)
}

function buildViewerBatchKey(roomId: string, userId: string): string {
  return `${encodeURIComponent(roomId)}:${encodeURIComponent(userId)}`
}

function createPendingDelta(input: ViewerStatsDeltaInput): PendingViewerStatsDelta {
  return {
    roomId: input.roomId,
    userId: input.userId,
    lastName: input.name,
    avatarUrl: input.avatarUrl ?? null,
    isAnchor: input.isAnchor ? 1 : 0,
    isAdmin: input.isAdmin ? 1 : 0,
    guardLevel: input.guardLevel,
    topGuardLevel: input.guardLevel,
    medalName: input.medal?.name ?? null,
    medalLevel: input.medal?.level ?? null,
    medalWearing: input.medal?.wearing ? 1 : 0,
    firstSeenAt: input.timestamp,
    lastSeenAt: input.timestamp,
    followAt: input.followAt ?? null,
    danmakuCount: input.danmakuCount ?? 0,
    giftCount: input.giftCount ?? 0,
    giftTotalFen: input.giftTotalFen ?? 0,
    scCount: input.scCount ?? 0,
    scTotalFen: input.scTotalFen ?? 0,
    guardCount: input.guardCount ?? 0,
    guardTotalFen: input.guardTotalFen ?? 0,
    likeCount: input.likeCount ?? 0,
    shareCount: input.shareCount ?? 0,
    enterCount: input.enterCount ?? 0,
  }
}

function mergePendingDelta(target: PendingViewerStatsDelta, incoming: ViewerStatsDeltaInput): void {
  target.lastName = incoming.name
  if (incoming.avatarUrl !== undefined) target.avatarUrl = incoming.avatarUrl
  target.isAnchor = incoming.isAnchor ? 1 : 0
  target.isAdmin = incoming.isAdmin ? 1 : 0
  target.guardLevel = incoming.guardLevel
  target.topGuardLevel = mergeTopGuardLevel(target.topGuardLevel, incoming.guardLevel)
  if (incoming.medal !== undefined) {
    target.medalName = incoming.medal.name
    target.medalLevel = incoming.medal.level
    target.medalWearing = incoming.medal.wearing ? 1 : 0
  }
  target.firstSeenAt = Math.min(target.firstSeenAt, incoming.timestamp)
  target.lastSeenAt = Math.max(target.lastSeenAt, incoming.timestamp)
  if (incoming.followAt !== undefined && target.followAt === null) {
    target.followAt = incoming.followAt
  }
  target.danmakuCount += incoming.danmakuCount ?? 0
  target.giftCount += incoming.giftCount ?? 0
  target.giftTotalFen += incoming.giftTotalFen ?? 0
  target.scCount += incoming.scCount ?? 0
  target.scTotalFen += incoming.scTotalFen ?? 0
  target.guardCount += incoming.guardCount ?? 0
  target.guardTotalFen += incoming.guardTotalFen ?? 0
  target.likeCount += incoming.likeCount ?? 0
  target.shareCount += incoming.shareCount ?? 0
  target.enterCount += incoming.enterCount ?? 0
}

function buildDeltaInsertValues(delta: PendingViewerStatsDelta) {
  return {
    room_id: delta.roomId,
    user_id: delta.userId,
    last_name: delta.lastName,
    avatar_url: delta.avatarUrl,
    is_anchor: delta.isAnchor,
    is_admin: delta.isAdmin,
    guard_level: delta.guardLevel,
    top_guard_level: delta.topGuardLevel,
    medal_name: delta.medalName,
    medal_level: delta.medalLevel,
    medal_wearing: delta.medalWearing,
    first_seen_at: delta.firstSeenAt,
    last_seen_at: delta.lastSeenAt,
    follow_at: delta.followAt,
    danmaku_count: delta.danmakuCount,
    gift_count: delta.giftCount,
    gift_total_fen: delta.giftTotalFen,
    sc_count: delta.scCount,
    sc_total_fen: delta.scTotalFen,
    guard_count: delta.guardCount,
    guard_total_fen: delta.guardTotalFen,
    like_count: delta.likeCount,
    share_count: delta.shareCount,
    enter_count: delta.enterCount,
    updated_at: delta.lastSeenAt,
  }
}

function buildDeltaUpdateSet(delta: PendingViewerStatsDelta) {
  return {
    last_name: delta.lastName,
    avatar_url: sql<string | null>`COALESCE(${delta.avatarUrl}, bililive__viewer_stats.avatar_url)`,
    is_anchor: delta.isAnchor,
    is_admin: delta.isAdmin,
    guard_level: delta.guardLevel,
    top_guard_level: sql<number>`CASE WHEN bililive__viewer_stats.top_guard_level = 0 THEN ${delta.topGuardLevel} WHEN ${delta.topGuardLevel} = 0 THEN bililive__viewer_stats.top_guard_level WHEN ${delta.topGuardLevel} < bililive__viewer_stats.top_guard_level THEN ${delta.topGuardLevel} ELSE bililive__viewer_stats.top_guard_level END`,
    medal_name: sql<string | null>`COALESCE(${delta.medalName}, bililive__viewer_stats.medal_name)`,
    medal_level: sql<
      number | null
    >`COALESCE(${delta.medalLevel}, bililive__viewer_stats.medal_level)`,
    medal_wearing: delta.medalWearing,
    last_seen_at: sql<number>`CASE WHEN bililive__viewer_stats.last_seen_at < ${delta.lastSeenAt} THEN ${delta.lastSeenAt} ELSE bililive__viewer_stats.last_seen_at END`,
    follow_at: sql<number | null>`COALESCE(bililive__viewer_stats.follow_at, ${delta.followAt})`,
    danmaku_count: sql<number>`bililive__viewer_stats.danmaku_count + ${delta.danmakuCount}`,
    gift_count: sql<number>`bililive__viewer_stats.gift_count + ${delta.giftCount}`,
    gift_total_fen: sql<number>`bililive__viewer_stats.gift_total_fen + ${delta.giftTotalFen}`,
    sc_count: sql<number>`bililive__viewer_stats.sc_count + ${delta.scCount}`,
    sc_total_fen: sql<number>`bililive__viewer_stats.sc_total_fen + ${delta.scTotalFen}`,
    guard_count: sql<number>`bililive__viewer_stats.guard_count + ${delta.guardCount}`,
    guard_total_fen: sql<number>`bililive__viewer_stats.guard_total_fen + ${delta.guardTotalFen}`,
    like_count: sql<number>`bililive__viewer_stats.like_count + ${delta.likeCount}`,
    share_count: sql<number>`bililive__viewer_stats.share_count + ${delta.shareCount}`,
    enter_count: sql<number>`bililive__viewer_stats.enter_count + ${delta.enterCount}`,
    updated_at: delta.lastSeenAt,
  }
}

function createPendingSessionDelta(input: SessionActivityDeltaInput): PendingSessionActivityDelta {
  return {
    sessionId: input.sessionId,
    firstEventAt: input.eventTimestamp ?? null,
    lastEventAt: input.eventTimestamp ?? null,
    peakOnline: input.peakOnline ?? null,
  }
}

function mergeNullableMin(
  current: number | null,
  incoming: number | null | undefined,
): number | null {
  if (incoming === null || incoming === undefined) return current
  return current === null ? incoming : Math.min(current, incoming)
}

function mergeNullableMax(
  current: number | null,
  incoming: number | null | undefined,
): number | null {
  if (incoming === null || incoming === undefined) return current
  return current === null ? incoming : Math.max(current, incoming)
}

function mergeSessionDeltaFields(
  target: PendingSessionActivityDelta,
  firstEventAt: number | null | undefined,
  lastEventAt: number | null | undefined,
  peakOnline: number | null | undefined,
): void {
  target.firstEventAt = mergeNullableMin(target.firstEventAt, firstEventAt)
  target.lastEventAt = mergeNullableMax(target.lastEventAt, lastEventAt)
  target.peakOnline = mergeNullableMax(target.peakOnline, peakOnline)
}

function mergeFailedViewerDelta(
  target: PendingViewerStatsDelta,
  failed: PendingViewerStatsDelta,
): void {
  // Preserve counts and timestamps from both the failed snapshot and deltas enqueued during flush.
  target.firstSeenAt = Math.min(target.firstSeenAt, failed.firstSeenAt)
  target.lastSeenAt = Math.max(target.lastSeenAt, failed.lastSeenAt)
  target.topGuardLevel = mergeTopGuardLevel(target.topGuardLevel, failed.topGuardLevel)
  if (target.followAt === null) target.followAt = failed.followAt
  target.danmakuCount += failed.danmakuCount
  target.giftCount += failed.giftCount
  target.giftTotalFen += failed.giftTotalFen
  target.scCount += failed.scCount
  target.scTotalFen += failed.scTotalFen
  target.guardCount += failed.guardCount
  target.guardTotalFen += failed.guardTotalFen
  target.likeCount += failed.likeCount
  target.shareCount += failed.shareCount
  target.enterCount += failed.enterCount
}

async function applySessionActivityUpdate(
  trx: Kysely<BililiveDatabaseSchema>,
  delta: PendingSessionActivityDelta,
  updatedAt: number,
): Promise<void> {
  const patch: UpdateObject<BililiveDatabaseSchema, 'bililive__sessions'> = {
    updated_at: updatedAt,
  }
  if (delta.firstEventAt !== null) {
    patch.first_event_at = sql<number>`CASE WHEN first_event_at IS NULL OR first_event_at > ${delta.firstEventAt} THEN ${delta.firstEventAt} ELSE first_event_at END`
  }
  if (delta.lastEventAt !== null) {
    patch.last_event_at = sql<number>`CASE WHEN last_event_at IS NULL OR last_event_at < ${delta.lastEventAt} THEN ${delta.lastEventAt} ELSE last_event_at END`
  }
  if (delta.peakOnline !== null) {
    patch.peak_online = sql<number>`CASE WHEN peak_online < ${delta.peakOnline} THEN ${delta.peakOnline} ELSE peak_online END`
  }
  await trx.updateTable('bililive__sessions').set(patch).where('id', '=', delta.sessionId).execute()
}

async function insertEventLogBatch(
  trx: Kysely<BililiveDatabaseSchema>,
  entries: readonly AppendBililiveEventLogInput[],
): Promise<void> {
  for (let offset = 0; offset < entries.length; offset += EVENT_LOG_INSERT_CHUNK_SIZE) {
    const chunk = entries.slice(offset, offset + EVENT_LOG_INSERT_CHUNK_SIZE)
    await trx
      .insertInto('bililive__event_log')
      .values(chunk.map(buildEventLogInsertRow))
      .onConflict((oc) => oc.doNothing())
      .execute()
  }
}

/**
 * Check whether an event with `(roomId, dedupeKey)` has already been persisted in
 * `bililive__event_log` so replayed events are dropped before incrementing viewer stats
 * or broadcasting downstream Cordis events.
 *
 * @param db - Database service hosting `bililive__event_log`.
 * @param roomId - Bilibili live room identifier.
 * @param dedupeKey - Non-empty idempotency key for the inbound event.
 * @returns `true` if a matching row already exists.
 */
export async function hasEventLogDedupeKey(
  db: DatabaseService,
  roomId: string,
  dedupeKey: string,
): Promise<boolean> {
  const existing = await asBililiveDb(db.kysely)
    .selectFrom('bililive__event_log')
    .select('id')
    .where('room_id', '=', roomId)
    .where('dedupe_key', '=', dedupeKey)
    .limit(1)
    .executeTakeFirst()
  return existing !== undefined
}

async function upsertSingleViewerDelta(
  trx: Kysely<BililiveDatabaseSchema>,
  delta: PendingViewerStatsDelta,
): Promise<void> {
  await trx
    .insertInto('bililive__viewer_stats')
    .values(buildDeltaInsertValues(delta))
    .onConflict((oc) => oc.columns(['room_id', 'user_id']).doUpdateSet(buildDeltaUpdateSet(delta)))
    .execute()
}

/**
 * Throttled 2-second batch writer coalescing high-frequency `bililive__viewer_stats` counter
 * deltas, `bililive__sessions` activity updates, and `bililive__event_log` archives into
 * serialized atomic `BEGIN IMMEDIATE` transactions.
 */
export class BililiveStatsBatcher {
  private readonly db: DatabaseService
  private readonly flushIntervalMs: number
  private readonly now: () => number
  private readonly onFlushError: ((error: unknown) => void) | undefined
  private readonly pending = new Map<string, PendingViewerStatsDelta>()
  private readonly pendingSessions = new Map<string, PendingSessionActivityDelta>()
  private pendingEventLogs: AppendBililiveEventLogInput[] = []
  private timer: ReturnType<typeof setInterval> | null = null
  private flushChain: Promise<number> = Promise.resolve(0)

  /**
   * Construct a {@link BililiveStatsBatcher}.
   *
   * @param options - Database handle, flush interval, and optional error listener.
   */
  constructor(options: BililiveStatsBatcherOptions) {
    this.db = options.db
    this.flushIntervalMs = options.flushIntervalMs ?? DEFAULT_STATS_FLUSH_INTERVAL_MS
    this.now = options.now ?? (() => Date.now())
    this.onFlushError = options.onFlushError
  }

  /** Number of distinct `(roomId, userId)` viewer deltas currently buffered in memory. */
  get bufferedCount(): number {
    return this.pending.size
  }

  /** Number of distinct active sessions with buffered timestamp or peak-online updates. */
  get bufferedSessionCount(): number {
    return this.pendingSessions.size
  }

  /** Number of archived event log entries currently buffered in memory. */
  get bufferedEventLogCount(): number {
    return this.pendingEventLogs.length
  }

  /**
   * Buffer a single viewer counter delta into memory for the next batched flush.
   *
   * @param delta - Incremental viewer activity counts and profile metadata.
   */
  enqueue(delta: ViewerStatsDeltaInput): void {
    const key = buildViewerBatchKey(delta.roomId, delta.userId)
    const existing = this.pending.get(key)
    if (existing !== undefined) {
      mergePendingDelta(existing, delta)
      return
    }
    this.pending.set(key, createPendingDelta(delta))
  }

  /**
   * Coalesce a session timestamp or peak-online update into memory for the next batched flush.
   *
   * @param delta - Session identifier with event timestamp and/or peak online count.
   */
  enqueueSessionActivity(delta: SessionActivityDeltaInput): void {
    const existing = this.pendingSessions.get(delta.sessionId)
    if (existing !== undefined) {
      mergeSessionDeltaFields(
        existing,
        delta.eventTimestamp,
        delta.eventTimestamp,
        delta.peakOnline,
      )
      return
    }
    this.pendingSessions.set(delta.sessionId, createPendingSessionDelta(delta))
  }

  /**
   * Buffer an archived event log entry into memory for the next batched flush.
   *
   * @param entry - Normalized event log row payload.
   */
  enqueueEventLog(entry: AppendBililiveEventLogInput): void {
    this.pendingEventLogs.push(entry)
  }

  /** Start the periodic 2-second background flush timer. */
  start(): void {
    if (this.timer !== null) return
    this.timer = setInterval(() => {
      void this.flush().catch((error: unknown) => {
        this.onFlushError?.(error)
      })
    }, this.flushIntervalMs)
    this.timer.unref?.()
  }

  /** Stop the periodic background flush timer without discarding buffered deltas. */
  stopTimer(): void {
    if (this.timer === null) return
    clearInterval(this.timer)
    this.timer = null
  }

  /**
   * Drain all currently buffered viewer deltas, session activity updates, and event logs
   * and commit them in one atomic transaction.
   *
   * Concurrent calls serialize cleanly on an internal promise chain so teardown flushes
   * never race with periodic timer ticks.
   *
   * @returns Number of distinct viewer rows flushed in this call.
   */
  flush(): Promise<number> {
    const nextFlush = this.flushChain.then(() => this.executeFlushBatch())
    this.flushChain = nextFlush.catch(() => 0)
    return nextFlush
  }

  private async executeFlushBatch(): Promise<number> {
    if (
      this.pending.size === 0 &&
      this.pendingSessions.size === 0 &&
      this.pendingEventLogs.length === 0
    ) {
      return 0
    }
    const viewerSnapshot = [...this.pending.values()]
    const sessionSnapshot = [...this.pendingSessions.values()]
    const eventLogSnapshot = this.pendingEventLogs
    this.pending.clear()
    this.pendingSessions.clear()
    this.pendingEventLogs = []

    try {
      await this.db.transaction(async (rawTrx) => {
        const trx = asBililiveDb(rawTrx)
        const flushNow = this.now()
        for (const sessionDelta of sessionSnapshot) {
          await applySessionActivityUpdate(trx, sessionDelta, sessionDelta.lastEventAt ?? flushNow)
        }
        for (const viewerDelta of viewerSnapshot) {
          await upsertSingleViewerDelta(trx, viewerDelta)
        }
        if (eventLogSnapshot.length > 0) {
          await insertEventLogBatch(trx, eventLogSnapshot)
        }
      })
      return viewerSnapshot.length
    } catch (error) {
      this.requeueFailedBatch(viewerSnapshot, sessionSnapshot, eventLogSnapshot)
      throw error
    }
  }

  private requeueFailedBatch(
    failedViewers: readonly PendingViewerStatsDelta[],
    failedSessions: readonly PendingSessionActivityDelta[],
    failedEventLogs: readonly AppendBililiveEventLogInput[],
  ): void {
    for (const failedViewer of failedViewers) {
      const key = buildViewerBatchKey(failedViewer.roomId, failedViewer.userId)
      const pendingViewer = this.pending.get(key)
      if (pendingViewer === undefined) {
        this.pending.set(key, failedViewer)
        continue
      }
      mergeFailedViewerDelta(pendingViewer, failedViewer)
    }

    for (const failedSession of failedSessions) {
      const pendingSession = this.pendingSessions.get(failedSession.sessionId)
      if (pendingSession === undefined) {
        this.pendingSessions.set(failedSession.sessionId, failedSession)
        continue
      }
      mergeSessionDeltaFields(
        pendingSession,
        failedSession.firstEventAt,
        failedSession.lastEventAt,
        failedSession.peakOnline,
      )
    }

    if (failedEventLogs.length > 0) {
      this.pendingEventLogs = [...failedEventLogs, ...this.pendingEventLogs]
    }
  }
}

/**
 * Dual-database contract suite verifying all 10 official VTuber plugin tables
 * (`bililive__*`, `jukebox__*`, `live_studio__*`) across SQLite 3.45+ and live
 * PostgreSQL 16+ (when `ELYSIA_TEST_PG_URL` is set).
 */

import { randomBytes } from 'node:crypto'
import {
  asBililiveDb,
  BILILIVE_MIGRATIONS,
  BILILIVE_PLUGIN_SHORT_NAME,
  BILILIVE_TABLE_NAMES,
  BililiveCloseReason,
  buildBililiveDdlStatements,
} from '@elysia-ai/adapter-bililive'
import {
  assertPostgresCompatibleSql,
  createPostgresConnection,
  createSqliteConnection,
  type DatabaseSchema,
  DbDialect,
  encodeJsonbParameter,
  MigrationRunner,
  type PluginMigrationDefinition,
  type PostgresConnectionHandle,
  SQLITE_MEMORY_PATH,
  type SqliteConnectionHandle,
  stripSqlCommentsAndLiterals,
} from '@elysia-ai/database'
import {
  asJukeboxDb,
  buildJukeboxDdlStatements,
  JUKEBOX_MIGRATIONS,
  JUKEBOX_PLUGIN_SHORT_NAME,
  JUKEBOX_TABLE_NAMES,
  JukeboxBlockMatchMode,
  JukeboxBlockTarget,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  JukeboxPlayStatus,
  JukeboxQueueItemState,
  MusicSourceKind,
} from '@elysia-ai/plugin-jukebox'
import {
  asLiveStudioDb,
  buildLiveStudioDdlStatements,
  InstantRuleEventType,
  LIVE_STUDIO_MIGRATIONS,
  LIVE_STUDIO_PLUGIN_SHORT_NAME,
  LIVE_STUDIO_TABLE_NAMES,
} from '@elysia-ai/plugin-live-studio'
import type { Kysely } from 'kysely'
import { sql } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'

const EXPECTED_VTUBER_TABLE_COUNT = 10
const FIXED_TIMESTAMP_MS = 1_765_173_600_123
const SCHEMA_RANDOM_BYTES = 6
const SAMPLE_DURATION_MS = 215_000
const SAMPLE_PRICE_FEN = 19_800
const SAMPLE_PEAK_ONLINE = 320
const SAMPLE_PRIORITY = 50
const SAMPLE_DANMAKU_COUNT = 12
const SAMPLE_OVERLAY_FONT_SIZE = 18
const SHA256_HEX_LENGTH = 64
const CREATE_TABLE_NAME_PATTERN =
  /^\s*CREATE\s+TABLE\s+(?:IF\s+NOT\s+EXISTS\s+)?(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))/i
const REFERENCES_TARGET_PATTERN = /\bREFERENCES\s+(?:"([^"]+)"|([a-zA-Z_][a-zA-Z0-9_]*))/gi

const VTUBER_PLUGIN_SUITES: ReadonlyArray<{
  readonly shortName: string
  readonly tableNames: readonly string[]
  readonly migrations: readonly PluginMigrationDefinition[]
  readonly buildDdl: (dialect: DbDialect) => readonly string[]
}> = [
  {
    shortName: BILILIVE_PLUGIN_SHORT_NAME,
    tableNames: BILILIVE_TABLE_NAMES,
    migrations: BILILIVE_MIGRATIONS,
    buildDdl: buildBililiveDdlStatements,
  },
  {
    shortName: JUKEBOX_PLUGIN_SHORT_NAME,
    tableNames: JUKEBOX_TABLE_NAMES,
    migrations: JUKEBOX_MIGRATIONS,
    buildDdl: buildJukeboxDdlStatements,
  },
  {
    shortName: LIVE_STUDIO_PLUGIN_SHORT_NAME,
    tableNames: LIVE_STUDIO_TABLE_NAMES,
    migrations: LIVE_STUDIO_MIGRATIONS,
    buildDdl: buildLiveStudioDdlStatements,
  },
]

const EXPECTED_INTRA_DOMAIN_FKS = new Set([
  'bililive__event_log->bililive__sessions',
  'jukebox__playlist_items->jukebox__playlists',
])

const cleanups: Array<() => Promise<void>> = []

afterEach(async () => {
  while (cleanups.length > 0) {
    const cleanup = cleanups.pop()
    await cleanup?.()
  }
})

async function exerciseVtuberPluginTables(db: Kysely<DatabaseSchema>): Promise<void> {
  const biliDb = asBililiveDb(db)
  await biliDb
    .insertInto('bililive__sessions')
    .values({
      id: 'live-sess-1',
      room_id: '21452505',
      started_at: FIXED_TIMESTAMP_MS,
      ended_at: null,
      title: 'PG 16 Contract Stream',
      area_name: 'VTuber',
      first_event_at: FIXED_TIMESTAMP_MS,
      last_event_at: FIXED_TIMESTAMP_MS,
      peak_online: SAMPLE_PEAK_ONLINE,
      stats_json: encodeJsonbParameter({ danmaku: SAMPLE_DANMAKU_COUNT }),
      close_reason: BililiveCloseReason.MANUAL,
    })
    .execute()

  await biliDb
    .insertInto('bililive__viewer_stats')
    .values({
      room_id: '21452505',
      user_id: 'cas-user-1',
      last_name: 'ViewerOne',
      avatar_url: null,
      is_anchor: 0,
      is_admin: 0,
      guard_level: 0,
      top_guard_level: 0,
      medal_name: null,
      medal_level: null,
      medal_wearing: 0,
      first_seen_at: FIXED_TIMESTAMP_MS,
      last_seen_at: FIXED_TIMESTAMP_MS,
      follow_at: null,
      danmaku_count: 1,
      gift_count: 1,
      gift_total_fen: SAMPLE_PRICE_FEN,
      sc_count: 0,
      sc_total_fen: 0,
      guard_count: 0,
      guard_total_fen: 0,
      like_count: 0,
      share_count: 0,
      enter_count: 1,
      flag: 'normal',
      note: '',
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  const viewerRow = await biliDb
    .selectFrom('bililive__viewer_stats')
    .select(['no', 'gift_total_fen'])
    .where('room_id', '=', '21452505')
    .where('user_id', '=', 'cas-user-1')
    .executeTakeFirstOrThrow()
  expect(viewerRow.no).toBeGreaterThanOrEqual(1)

  const insertEventOnce = () =>
    biliDb
      .insertInto('bililive__event_log')
      .values({
        id: 'evt-1',
        room_id: '21452505',
        session_id: 'live-sess-1',
        event_type: 'danmaku',
        dedupe_key: 'dedupe-1',
        user_id: 'cas-user-1',
        viewer_no: viewerRow.no,
        user_name: 'ViewerOne',
        is_admin: 0,
        is_anchor: 0,
        guard_level: 0,
        medal_wearing: 0,
        content_text: 'hello pg16',
        price_fen: 0,
        payload_json: encodeJsonbParameter({ text: 'hello pg16' }),
        ts: FIXED_TIMESTAMP_MS,
      })
      .onConflict((oc) => oc.doNothing())
      .executeTakeFirst()
  expect(Number((await insertEventOnce()).numInsertedOrUpdatedRows ?? 0)).toBe(1)
  expect(Number((await insertEventOnce()).numInsertedOrUpdatedRows ?? 0)).toBe(0)

  const jukeDb = asJukeboxDb(db)
  await jukeDb
    .insertInto('jukebox__playlists')
    .values({
      id: 'pl-1',
      name: 'Idle Loop',
      kind: JukeboxPlaylistKind.IDLE,
      enabled: 1,
      loop_mode: JukeboxPlaylistLoopMode.CYCLE,
      sort_order: 0,
      source: 'local',
      ref: 'default',
      item_count: 1,
      last_resolved_at: FIXED_TIMESTAMP_MS,
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  await jukeDb
    .insertInto('jukebox__playlist_items')
    .values({
      id: 'pli-1',
      playlist_id: 'pl-1',
      position: 0,
      source: MusicSourceKind.LOCAL,
      song_id: 'track-1',
      title: 'Starlight',
      artist: 'Elysia',
      album: 'OST',
      duration_ms: SAMPLE_DURATION_MS,
      cover_url: '',
      added_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  await jukeDb
    .insertInto('jukebox__queue')
    .values({
      id: 'q-1',
      position: 0,
      priority: SAMPLE_PRIORITY,
      source: MusicSourceKind.LOCAL,
      song_id: 'track-1',
      title: 'Starlight',
      artist: 'Elysia',
      album: 'OST',
      duration_ms: SAMPLE_DURATION_MS,
      cover_url: '',
      user_id: 'cas-user-1',
      viewer_no: viewerRow.no,
      user_name: 'ViewerOne',
      requested_at: FIXED_TIMESTAMP_MS,
      is_idle: 0,
      state: JukeboxQueueItemState.PENDING,
    })
    .execute()

  await jukeDb
    .insertInto('jukebox__blocks')
    .values({
      id: 'blk-1',
      source: 'local',
      song_id: 'blocked-track',
      pattern: '',
      target: JukeboxBlockTarget.SONG,
      match_mode: JukeboxBlockMatchMode.EXACT,
      enabled: 1,
      reason: 'contract-test',
      created_by: 'admin',
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  await jukeDb
    .insertInto('jukebox__play_history')
    .values({
      id: 'hist-1',
      queue_item_id: 'q-1',
      live_session_id: 'live-sess-1',
      source: MusicSourceKind.LOCAL,
      song_id: 'track-1',
      title: 'Starlight',
      artist: 'Elysia',
      album: 'OST',
      duration_ms: SAMPLE_DURATION_MS,
      cover_url: '',
      user_id: 'cas-user-1',
      viewer_no: viewerRow.no,
      user_name: 'ViewerOne',
      is_idle: 0,
      requested_at: FIXED_TIMESTAMP_MS,
      started_at: FIXED_TIMESTAMP_MS,
      ended_at: FIXED_TIMESTAMP_MS + SAMPLE_DURATION_MS,
      played_ms: SAMPLE_DURATION_MS,
      status: JukeboxPlayStatus.COMPLETED,
      reason: '',
    })
    .execute()

  const studioDb = asLiveStudioDb(db)
  await studioDb
    .insertInto('live_studio__instant_rules')
    .values({
      id: 'ir-1',
      name: 'Gift Thanks',
      enabled: 1,
      priority: SAMPLE_PRIORITY,
      event_type: InstantRuleEventType.GIFT,
      match_json: encodeJsonbParameter({ minPriceFen: SAMPLE_PRICE_FEN }),
      actions_json: encodeJsonbParameter({ danmakuTemplate: 'Thank you!' }),
      global_cooldown_ms: 0,
      user_cooldown_ms: 0,
      created_at: FIXED_TIMESTAMP_MS,
      updated_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  await studioDb
    .insertInto('live_studio__overlay_tokens')
    .values({
      id: 'otk-id-1',
      label: 'OBS Main',
      token_hash: 'f'.repeat(SHA256_HEX_LENGTH),
      views_json: encodeJsonbParameter(['danmaku', 'subtitle']),
      style_json: encodeJsonbParameter({ fontSize: SAMPLE_OVERLAY_FONT_SIZE }),
      revoked: 0,
      expires_at: null,
      last_used_at: null,
      created_at: FIXED_TIMESTAMP_MS,
    })
    .execute()

  const studioRule = await studioDb
    .selectFrom('live_studio__instant_rules')
    .selectAll()
    .where('id', '=', 'ir-1')
    .executeTakeFirstOrThrow()
  expect(studioRule.name).toBe('Gift Thanks')
}

describe('Elysia-Vtuber Dual-Database Contract (10 VTuber Tables)', () => {
  it('validates PG16 DDL compatibility and intra-domain-only FKs across all 10 VTuber tables', () => {
    const allTables = VTUBER_PLUGIN_SUITES.flatMap((suite) => suite.tableNames)
    expect(allTables).toHaveLength(EXPECTED_VTUBER_TABLE_COUNT)

    const discoveredFks = new Set<string>()
    for (const suite of VTUBER_PLUGIN_SUITES) {
      const owned = new Set(suite.tableNames)
      const statements = suite.buildDdl(DbDialect.POSTGRES)
      for (const stmt of statements) {
        assertPostgresCompatibleSql(stmt)
        const stripped = stripSqlCommentsAndLiterals(stmt)
        const tableMatch = CREATE_TABLE_NAME_PATTERN.exec(stripped)
        const sourceTable = tableMatch?.[1] ?? tableMatch?.[2]
        if (!sourceTable) continue
        for (const refMatch of stripped.matchAll(REFERENCES_TARGET_PATTERN)) {
          const targetTable = refMatch[1] ?? refMatch[2]
          if (!targetTable) continue
          expect(owned.has(targetTable)).toBe(true)
          discoveredFks.add(`${sourceTable}->${targetTable}`)
        }
      }
    }
    expect(discoveredFks).toEqual(EXPECTED_INTRA_DOMAIN_FKS)
  })

  it('migrates and round-trips all 10 VTuber tables cleanly on SQLite', async () => {
    const conn: SqliteConnectionHandle = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
    cleanups.push(async () => {
      await conn.close()
    })

    const runner = new MigrationRunner({
      db: conn.kysely,
      dialect: DbDialect.SQLITE,
      sqliteDb: conn.raw,
    })
    for (const suite of VTUBER_PLUGIN_SUITES) {
      runner.registerPluginMigrations(suite.shortName, suite.migrations)
    }
    const first = await runner.migrateToLatest()
    expect(first.reduce((sum, report) => sum + report.applied.length, 0)).toBeGreaterThanOrEqual(4)
    expect((await runner.migrateToLatest()).every((report) => report.applied.length === 0)).toBe(
      true,
    )

    await exerciseVtuberPluginTables(conn.kysely)
  })

  const livePgUrl = process.env.ELYSIA_TEST_PG_URL
  const liveIt = livePgUrl ? it : it.skip

  liveIt('executes full 10-table VTuber migrations and CRUD on live PostgreSQL 16', async () => {
    const schemaName = `elysia_vtuber_${randomBytes(SCHEMA_RANDOM_BYTES).toString('hex')}`
    const conn: PostgresConnectionHandle = createPostgresConnection({
      connectionString: livePgUrl as string,
      max: 2,
    })
    cleanups.push(async () => {
      await sql
        .raw(`DROP SCHEMA IF EXISTS "${schemaName}" CASCADE`)
        .execute(conn.kysely)
        .catch(() => {})
      await conn.destroy()
    })

    await sql.raw(`CREATE SCHEMA "${schemaName}"`).execute(conn.kysely)
    await sql.raw(`SET search_path TO "${schemaName}"`).execute(conn.kysely)

    const runner = new MigrationRunner({
      db: conn.kysely,
      dialect: DbDialect.POSTGRES,
    })
    for (const suite of VTUBER_PLUGIN_SUITES) {
      runner.registerPluginMigrations(suite.shortName, suite.migrations)
    }
    await runner.migrateToLatest()
    expect((await runner.migrateToLatest()).every((report) => report.applied.length === 0)).toBe(
      true,
    )

    await exerciseVtuberPluginTables(conn.kysely)
  })
})

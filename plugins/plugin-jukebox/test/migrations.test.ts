import {
  assertPluginSqlAllowed,
  DatabaseService,
  DbDialect,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  ElysiaRootConfigSchema,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { sql } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'
import {
  asJukeboxDb,
  buildJukeboxDdlStatements,
  JUKEBOX_INIT_MIGRATION_VERSION,
  JUKEBOX_MIGRATION_SCOPE,
  JUKEBOX_MIGRATIONS,
  JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION_VERSION,
  JUKEBOX_PLUGIN_SHORT_NAME,
  JUKEBOX_TABLE_NAMES,
  JukeboxBlockMatchMode,
  JukeboxBlockTarget,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  JukeboxPlayStatus,
  JukeboxQueueItemState,
  MusicSourceKind,
  recoverInterruptedQueueOnStartup,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const BASE_NOW_MS = 1_740_000_000_000
const PLAYED_ELAPSED_MS = 25_000

const EXPECTED_JUKEBOX_INDEXES = [
  'idx_jukebox__blocks_enabled',
  'idx_jukebox__play_history_playing',
  'idx_jukebox__play_history_session',
  'idx_jukebox__play_history_started',
  'idx_jukebox__play_history_user',
  'idx_jukebox__playlist_items_unique_pos',
  'idx_jukebox__playlists_kind_order',
  'idx_jukebox__queue_order',
  'idx_jukebox__queue_playing',
] as const

class StubDbConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubDbConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'jukebox-migrations-test',
      loadedAt: BASE_NOW_MS,
      data: ElysiaRootConfigSchema.parse({
        runtime: { log: { level: 'error' } },
        database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH, pool: { max: 1 } },
      }),
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return { rev: 1, snapshotHash: 'jukebox-migrations-test', rawJsonc: '{}', data: {} }
  }
  getSecret(): string | undefined {
    return undefined
  }
  async setSecret(): Promise<void> {}
  async deleteSecret(): Promise<boolean> {
    return false
  }
  listSecretKeys(): readonly string[] {
    return []
  }
  validate() {
    return { ok: true, issues: [] }
  }
  async patch(): Promise<never> {
    throw new Error('not implemented')
  }
  async reloadFromDisk(): Promise<never> {
    throw new Error('not implemented')
  }
  watch() {
    return () => {}
  }
}

async function createMigratedJukeboxDb(): Promise<KernelHandle> {
  const kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubDbConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.root.db.registerPluginMigrations(JUKEBOX_PLUGIN_SHORT_NAME, JUKEBOX_MIGRATIONS)
  return kernel
}

describe('plugin:jukebox 5-table isolated migrations, constraints, and startup recovery', () => {
  let kernel: KernelHandle | null = null

  afterEach(async () => {
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
  })

  it('creates all 5 jukebox__* tables, 10 indexes, zero cross-domain FKs, and valid SQLite + PostgreSQL DDL', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubDbConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)

    const firstReport = await kernel.root.db.registerPluginMigrations(
      JUKEBOX_PLUGIN_SHORT_NAME,
      JUKEBOX_MIGRATIONS,
    )
    expect(firstReport).toEqual({
      scope: JUKEBOX_MIGRATION_SCOPE,
      backupPath: null,
      applied: [JUKEBOX_INIT_MIGRATION_VERSION, JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION_VERSION],
      skipped: [],
    })

    const secondReport = await kernel.root.db.registerPluginMigrations(
      JUKEBOX_PLUGIN_SHORT_NAME,
      JUKEBOX_MIGRATIONS,
    )
    expect(secondReport.applied).toEqual([])
    expect(secondReport.skipped).toEqual([
      JUKEBOX_INIT_MIGRATION_VERSION,
      JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION_VERSION,
    ])

    const tableRows = await sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'jukebox__%' ORDER BY name ASC
    `.execute(kernel.root.db.kysely)
    expect(tableRows.rows.map((row) => row.name)).toEqual([...JUKEBOX_TABLE_NAMES].sort())

    const indexRows = await sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_jukebox__%' ORDER BY name ASC
    `.execute(kernel.root.db.kysely)
    expect(indexRows.rows.map((row) => row.name)).toEqual([...EXPECTED_JUKEBOX_INDEXES])

    for (const tableName of JUKEBOX_TABLE_NAMES) {
      const fkRows = await sql<{ readonly table: string }>`
        SELECT "table" FROM pragma_foreign_key_list(${tableName})
      `.execute(kernel.root.db.kysely)
      for (const fk of fkRows.rows) {
        expect(fk.table.startsWith('jukebox__')).toBe(true)
      }
    }

    const pgStatements = buildJukeboxDdlStatements(DbDialect.POSTGRES)
    expect(pgStatements.some((stmt) => stmt.includes('BIGINT'))).toBe(true)
    expect(pgStatements.some((stmt) => stmt.includes('SMALLINT'))).toBe(true)
    for (const stmt of [...buildJukeboxDdlStatements(DbDialect.SQLITE), ...pgStatements]) {
      expect(() => assertPluginSqlAllowed(stmt, JUKEBOX_PLUGIN_SHORT_NAME)).not.toThrow()
    }
  })

  it('enforces single playing row, non-empty block rule CHECK, and intra-domain playlist cascade delete', async () => {
    kernel = await createMigratedJukeboxDb()
    const db = asJukeboxDb(kernel.root.db.kysely)

    await db
      .insertInto('jukebox__queue')
      .values({
        id: 'q-playing-1',
        position: 1,
        priority: 0,
        source: MusicSourceKind.NETEASE,
        song_id: '1001',
        title: 'Track 1',
        artist: 'Artist 1',
        album: '',
        duration_ms: 180_000,
        cover_url: '',
        user_id: 'u-1',
        viewer_no: null,
        user_name: 'Viewer 1',
        requested_at: BASE_NOW_MS,
        updated_at: BASE_NOW_MS,
        is_idle: 0,
        state: JukeboxQueueItemState.PLAYING,
      })
      .execute()

    await expect(
      db
        .insertInto('jukebox__queue')
        .values({
          id: 'q-playing-2',
          position: 2,
          priority: 0,
          source: MusicSourceKind.NETEASE,
          song_id: '1002',
          title: 'Track 2',
          artist: 'Artist 2',
          album: '',
          duration_ms: 180_000,
          cover_url: '',
          user_id: 'u-2',
          viewer_no: null,
          user_name: 'Viewer 2',
          requested_at: BASE_NOW_MS,
          updated_at: BASE_NOW_MS,
          is_idle: 0,
          state: JukeboxQueueItemState.PLAYING,
        })
        .execute(),
    ).rejects.toThrow()

    await expect(
      db
        .insertInto('jukebox__blocks')
        .values({
          id: 'block-empty',
          source: '',
          song_id: '',
          pattern: '',
          target: JukeboxBlockTarget.ANY,
          match_mode: JukeboxBlockMatchMode.CONTAINS,
          enabled: 1,
          reason: 'empty rule must fail',
          created_by: 'admin',
          created_at: BASE_NOW_MS,
        })
        .execute(),
    ).rejects.toThrow()

    await db
      .insertInto('jukebox__playlists')
      .values({
        id: 'pl-idle-1',
        name: 'Idle Chill',
        kind: JukeboxPlaylistKind.IDLE,
        enabled: 1,
        loop_mode: JukeboxPlaylistLoopMode.CYCLE,
        sort_order: 1,
        created_at: BASE_NOW_MS,
        updated_at: BASE_NOW_MS,
      })
      .execute()

    await db
      .insertInto('jukebox__playlist_items')
      .values({
        id: 'pli-1',
        playlist_id: 'pl-idle-1',
        position: 1,
        source: MusicSourceKind.NETEASE,
        song_id: '888',
        title: 'Chill Song',
        artist: 'DJ',
        album: '',
        duration_ms: 200_000,
        cover_url: '',
        added_at: BASE_NOW_MS,
      })
      .execute()

    await expect(
      db
        .insertInto('jukebox__playlist_items')
        .values({
          id: 'pli-dup-pos',
          playlist_id: 'pl-idle-1',
          position: 1,
          source: MusicSourceKind.NETEASE,
          song_id: '889',
          title: 'Duplicate Pos',
          artist: 'DJ',
          album: '',
          duration_ms: 200_000,
          cover_url: '',
          added_at: BASE_NOW_MS,
        })
        .execute(),
    ).rejects.toThrow()

    await db.deleteFrom('jukebox__playlists').where('id', '=', 'pl-idle-1').execute()
    const remainingItems = await db.selectFrom('jukebox__playlist_items').selectAll().execute()
    expect(remainingItems).toHaveLength(0)
  })

  it('archives interrupted playing items on startup and preserves ordered pending queue', async () => {
    kernel = await createMigratedJukeboxDb()
    const db = asJukeboxDb(kernel.root.db.kysely)

    await db
      .insertInto('jukebox__queue')
      .values([
        {
          id: 'q-active',
          position: 1,
          priority: 0,
          source: MusicSourceKind.NETEASE,
          song_id: '101',
          title: 'Active Before Crash',
          artist: 'Singer A',
          album: '',
          duration_ms: 210_000,
          cover_url: '',
          user_id: 'u-1',
          viewer_no: 7,
          user_name: 'Alice',
          requested_at: BASE_NOW_MS,
          updated_at: BASE_NOW_MS,
          is_idle: 0,
          state: JukeboxQueueItemState.PLAYING,
        },
        {
          id: 'q-pending-low',
          position: 2,
          priority: 0,
          source: MusicSourceKind.BILIBILI,
          song_id: 'BV1xx411c7mD',
          title: 'Pending Low',
          artist: 'Singer B',
          album: '',
          duration_ms: 190_000,
          cover_url: '',
          user_id: 'u-2',
          viewer_no: null,
          user_name: 'Bob',
          requested_at: BASE_NOW_MS + 100,
          updated_at: BASE_NOW_MS + 100,
          is_idle: 0,
          state: JukeboxQueueItemState.PENDING,
        },
        {
          id: 'q-pending-high',
          position: 3,
          priority: 1_500,
          source: MusicSourceKind.QQMUSIC,
          song_id: '001Qu4I30eVFYb',
          title: 'Pending SC Priority',
          artist: 'Singer C',
          album: '',
          duration_ms: 200_000,
          cover_url: '',
          user_id: 'u-3',
          viewer_no: 42,
          user_name: 'Carol',
          requested_at: BASE_NOW_MS + 200,
          updated_at: BASE_NOW_MS + 200,
          is_idle: 0,
          state: JukeboxQueueItemState.PENDING,
        },
      ])
      .execute()

    await db
      .insertInto('jukebox__play_history')
      .values({
        id: 'hist-active',
        queue_item_id: 'q-active',
        live_session_id: 'live-sess-1',
        source: MusicSourceKind.NETEASE,
        song_id: '101',
        title: 'Active Before Crash',
        artist: 'Singer A',
        album: '',
        duration_ms: 210_000,
        cover_url: '',
        user_id: 'u-1',
        viewer_no: 7,
        user_name: 'Alice',
        is_idle: 0,
        requested_at: BASE_NOW_MS,
        started_at: BASE_NOW_MS,
        ended_at: null,
        played_ms: 0,
        status: JukeboxPlayStatus.PLAYING,
        reason: '',
      })
      .execute()

    const recovery = await recoverInterruptedQueueOnStartup(
      kernel.root.db,
      BASE_NOW_MS + PLAYED_ELAPSED_MS,
    )
    expect(recovery.interruptedCount).toBe(1)
    expect(recovery.pendingItems.map((item) => item.id)).toEqual([
      'q-pending-high',
      'q-pending-low',
    ])

    const queueRows = await db.selectFrom('jukebox__queue').selectAll().execute()
    expect(queueRows.some((row) => row.id === 'q-active')).toBe(false)

    const historyRow = await db
      .selectFrom('jukebox__play_history')
      .selectAll()
      .where('id', '=', 'hist-active')
      .executeTakeFirstOrThrow()
    expect(historyRow.status).toBe(JukeboxPlayStatus.INTERRUPTED)
    expect(historyRow.reason).toBe('restart')
    expect(historyRow.played_ms).toBe(PLAYED_ELAPSED_MS)
  })
})

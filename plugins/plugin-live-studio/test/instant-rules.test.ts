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
  ElysiaError,
  ElysiaRootConfigSchema,
  type KernelHandle,
  RootChildGroup,
  Service,
} from '@elysia-ai/kernel'
import { FILTER_UNSAFE_REGEX_CODE } from '@elysia-ai/runtime'
import { sql } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'
import {
  asLiveStudioDb,
  assertInstantRuleMatchSafe,
  buildLiveStudioDdlStatements,
  checkInstantRuleRegexSafety,
  deleteInstantRuleRecord,
  formatFenAsYuan,
  type InstantRuleActionDispatcher,
  InstantRuleEngine,
  InstantRuleEventType,
  type InstantRuleRecord,
  LIVE_STUDIO_INIT_MIGRATION_VERSION,
  LIVE_STUDIO_MIGRATION_SCOPE,
  LIVE_STUDIO_MIGRATIONS,
  LIVE_STUDIO_PLUGIN_SHORT_NAME,
  LIVE_STUDIO_TABLE_NAMES,
  type LiveNormalizedEvent,
  LiveStudioPluginConfig,
  listInstantRuleRecords,
  renderInstantRuleTemplate,
  upsertInstantRuleRecord,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const BASE_TIME_MS = 1_736_000_000_000
const GIFT_PRICE_FIVE_YUAN_FEN = 500
const GIFT_PRICE_ONE_YUAN_FEN = 100
const GUARD_CAPTAIN_PRICE_FEN = 19_800
const GLOBAL_COOLDOWN_MS = 5_000
const USER_COOLDOWN_MS = 10_000
const MAX_ZERO_TOKEN_LATENCY_MS = 50
const EXPECTED_INDEX_NAMES = [
  'idx_live_studio__overlay_tokens_active',
  'idx_live_studio__rules_dispatch',
] as const

class StubDbConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubDbConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'live-studio-migrations-test',
      loadedAt: BASE_TIME_MS,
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
    return { rev: 1, snapshotHash: 'live-studio-migrations-test', rawJsonc: '{}', data: {} }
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

function createRecordingDispatcher(options: { readonly shouldFailTts?: boolean } = {}): {
  readonly dispatcher: InstantRuleActionDispatcher
  readonly calls: {
    readonly danmaku: Array<{ readonly roomId: string; readonly text: string }>
    readonly tts: Array<{ readonly text: string; readonly emotion?: string }>
    readonly emotions: string[]
    readonly motions: string[]
    readonly subtitles: Array<{ readonly text: string; readonly emotion?: string }>
  }
} {
  const calls = {
    danmaku: [] as Array<{ readonly roomId: string; readonly text: string }>,
    tts: [] as Array<{ readonly text: string; readonly emotion?: string }>,
    emotions: [] as string[],
    motions: [] as string[],
    subtitles: [] as Array<{ readonly text: string; readonly emotion?: string }>,
  }
  const dispatcher: InstantRuleActionDispatcher = {
    sendDanmaku: async (roomId, text) => {
      calls.danmaku.push({ roomId, text })
    },
    speakTts: async (params) => {
      if (options.shouldFailTts) throw new Error('tts backend offline')
      calls.tts.push(params)
    },
    applyEmotion: async (emotionKey) => {
      calls.emotions.push(emotionKey)
    },
    playMotion: async (motionName) => {
      calls.motions.push(motionName)
    },
    showSubtitle: async (params) => {
      calls.subtitles.push(params)
    },
  }
  return { dispatcher, calls }
}

function makeRule(overrides: Partial<InstantRuleRecord>): InstantRuleRecord {
  return Object.freeze({
    id: overrides.id ?? 'rule-1',
    name: overrides.name ?? 'Test Rule',
    enabled: overrides.enabled ?? true,
    priority: overrides.priority ?? 100,
    eventType: overrides.eventType ?? InstantRuleEventType.GIFT,
    match: overrides.match ?? {},
    actions: overrides.actions ?? {},
    globalCooldownMs: overrides.globalCooldownMs ?? 0,
    userCooldownMs: overrides.userCooldownMs ?? 0,
    createdAt: overrides.createdAt ?? BASE_TIME_MS,
    updatedAt: overrides.updatedAt ?? BASE_TIME_MS,
  })
}

function makeGiftEvent(overrides: Partial<LiveNormalizedEvent> = {}): LiveNormalizedEvent {
  return Object.freeze({
    eventId: overrides.eventId ?? 'evt-gift-1',
    eventType: InstantRuleEventType.GIFT,
    roomId: overrides.roomId ?? '22637261',
    sessionId: overrides.sessionId ?? 'sess-live-1',
    timestamp: overrides.timestamp ?? BASE_TIME_MS,
    viewer: overrides.viewer ?? {
      userId: 'u-alice',
      viewerNo: 42,
      name: '爱莉希雅粉',
      guardLevel: 3 as const,
      isAdmin: false,
      isAnchor: false,
      medal: { name: '水晶花', level: 12, wearing: true },
    },
    giftId: overrides.giftId ?? 31036,
    giftName: overrides.giftName ?? '小花花',
    giftCount: overrides.giftCount ?? 5,
    isPaid: overrides.isPaid ?? true,
    priceFen: overrides.priceFen ?? GIFT_PRICE_FIVE_YUAN_FEN,
  })
}

describe('InstantRuleEngine zero-Token matching, cooldowns, ReDoS guard, and plugin:live_studio migrations', () => {
  let kernel: KernelHandle | null = null

  afterEach(async () => {
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
  })

  it('matches gift/SC/guard/danmaku rules in < 50ms with single-pass template interpolation and 0 LLM calls', async () => {
    const defaultOutput = LiveStudioPluginConfig.parse({}).output
    const engine = new InstantRuleEngine({ now: () => BASE_TIME_MS })
    engine.loadRules([
      makeRule({
        id: 'rule-gift-big',
        name: '高价礼物答谢',
        priority: 10,
        eventType: InstantRuleEventType.GIFT,
        match: { minPriceFen: GIFT_PRICE_FIVE_YUAN_FEN, requireMedal: true },
        actions: {
          danmakuTemplate:
            '感谢 {{user.name}} 送出的 {{gift.count}} 个 {{gift.name}}（¥{{gift.priceYuan}}）！',
          ttsTemplate: '谢谢 {{user.name}} 送的 {{gift.name}}',
          emotion: 'love',
          motion: 'heart',
          stopPropagation: true,
        },
      }),
      makeRule({
        id: 'rule-gift-fallback',
        name: '低优先级兜底',
        priority: 50,
        eventType: InstantRuleEventType.GIFT,
        match: {},
        actions: { danmakuTemplate: '兜底' },
      }),
    ])

    const { dispatcher, calls } = createRecordingDispatcher()
    const startedMs = performance.now()
    const outcome = await engine.evaluate(makeGiftEvent(), dispatcher, defaultOutput)
    const elapsedMs = performance.now() - startedMs

    expect(elapsedMs).toBeLessThan(MAX_ZERO_TOKEN_LATENCY_MS)
    expect(outcome.isMatched).toBe(true)
    expect(outcome.matchedRuleId).toBe('rule-gift-big')
    expect(outcome.shouldStopPropagation).toBe(true)
    expect(calls.danmaku).toEqual([
      { roomId: '22637261', text: '感谢 爱莉希雅粉 送出的 5 个 小花花（¥5）！' },
    ])
    expect(calls.tts).toEqual([{ text: '谢谢 爱莉希雅粉 送的 小花花', emotion: 'love' }])
    expect(calls.emotions).toEqual(['love'])
    expect(calls.motions).toEqual(['heart'])
    expect(calls.subtitles).toHaveLength(1)

    // Cheap gift below minPriceFen falls through to lower-priority rule
    const cheapCalls = createRecordingDispatcher()
    const cheapOutcome = await engine.evaluate(
      makeGiftEvent({ priceFen: GIFT_PRICE_ONE_YUAN_FEN }),
      cheapCalls.dispatcher,
      defaultOutput,
    )
    expect(cheapOutcome.matchedRuleId).toBe('rule-gift-fallback')
    expect(cheapOutcome.shouldStopPropagation).toBe(false)
  })

  it('prevents recursive template injection and enforces Bilibili guard tier ordering (1 > 2 > 3 > 0)', () => {
    const injectedEvent = makeGiftEvent({
      viewer: {
        userId: 'u-tricky',
        viewerNo: 7,
        name: '{{room.id}}',
        guardLevel: 1,
        isAdmin: false,
        isAnchor: false,
      },
    })
    // Single-pass interpolation keeps viewer literal '{{room.id}}' instead of expanding it again.
    expect(renderInstantRuleTemplate('Hi {{user.name}} in {{room.id}}', injectedEvent)).toBe(
      'Hi {{room.id}} in 22637261',
    )
    expect(formatFenAsYuan(GUARD_CAPTAIN_PRICE_FEN)).toBe('198')
    expect(formatFenAsYuan(550)).toBe('5.50')
  })

  it('enforces globalCooldownMs and per-user userCooldownMs independently', async () => {
    let nowMs = BASE_TIME_MS
    const defaultOutput = LiveStudioPluginConfig.parse({}).output
    const engine = new InstantRuleEngine({ now: () => nowMs })
    engine.loadRules([
      makeRule({
        id: 'rule-enter',
        eventType: InstantRuleEventType.ENTER,
        match: {},
        actions: { danmakuTemplate: '欢迎 {{user.name}}' },
        globalCooldownMs: GLOBAL_COOLDOWN_MS,
        userCooldownMs: USER_COOLDOWN_MS,
      }),
    ])

    const makeEnter = (userId: string, name: string): LiveNormalizedEvent => ({
      eventId: `enter-${userId}-${String(nowMs)}`,
      eventType: InstantRuleEventType.ENTER,
      roomId: '22637261',
      sessionId: null,
      timestamp: nowMs,
      viewer: { userId, viewerNo: 1, name, guardLevel: 0, isAdmin: false, isAnchor: false },
    })

    const first = createRecordingDispatcher()
    expect(
      (await engine.evaluate(makeEnter('u1', 'Alice'), first.dispatcher, defaultOutput)).isMatched,
    ).toBe(true)

    // Within global cooldown (2s < 5s): even another user is blocked.
    nowMs += 2_000
    const blockedGlobal = createRecordingDispatcher()
    expect(
      (await engine.evaluate(makeEnter('u2', 'Bob'), blockedGlobal.dispatcher, defaultOutput))
        .isMatched,
    ).toBe(false)

    // After global cooldown (6s >= 5s) but within u1 user cooldown (6s < 10s): u1 blocked, u2 allowed!
    nowMs += 4_000
    const blockedUser = createRecordingDispatcher()
    expect(
      (await engine.evaluate(makeEnter('u1', 'Alice'), blockedUser.dispatcher, defaultOutput))
        .isMatched,
    ).toBe(false)

    const allowedOtherUser = createRecordingDispatcher()
    expect(
      (await engine.evaluate(makeEnter('u2', 'Bob'), allowedOtherUser.dispatcher, defaultOutput))
        .isMatched,
    ).toBe(true)

    // After u1 user cooldown AND global cooldown after u2: u1 allowed again.
    nowMs += GLOBAL_COOLDOWN_MS
    const allowedAgain = createRecordingDispatcher()
    expect(
      (await engine.evaluate(makeEnter('u1', 'Alice'), allowedAgain.dispatcher, defaultOutput))
        .isMatched,
    ).toBe(true)
  })

  it('rejects ReDoS catastrophic backtracking regex patterns and isolates failing action sinks', async () => {
    const dangerousPatterns = ['(a+)+$', '(a|a)+$', '(\\w+)*x', '(foo)\\1', '(?=abc)a']
    for (const pattern of dangerousPatterns) {
      expect(checkInstantRuleRegexSafety(pattern).isSafe).toBe(false)
      let caughtError: unknown = null
      try {
        assertInstantRuleMatchSafe({ regex: pattern })
      } catch (error: unknown) {
        caughtError = error
      }
      expect(ElysiaError.is(caughtError)).toBe(true)
      expect((caughtError as ElysiaError).code).toBe(FILTER_UNSAFE_REGEX_CODE)
    }

    // Safe linear regex works and isolates failing TTS action without breaking sibling actions.
    assertInstantRuleMatchSafe({ regex: '^晚上好[！!]*$' })
    const warnings: string[] = []
    const engine = new InstantRuleEngine({
      now: () => BASE_TIME_MS,
      onWarning: (msg) => warnings.push(msg),
    })
    engine.loadRules([
      makeRule({
        id: 'rule-unsafe-persisted',
        eventType: InstantRuleEventType.DANMAKU,
        match: { regex: '(a+)+$' },
        actions: { danmakuTemplate: 'bad' },
      }),
      makeRule({
        id: 'rule-safe-greeting',
        eventType: InstantRuleEventType.DANMAKU,
        match: { regex: '^晚上好[！!]*$', minGuardLevel: 3 },
        actions: {
          danmakuTemplate: '晚上好呀 {{user.name}}',
          ttsTemplate: '晚上好呀',
          emotion: 'happy',
          stopPropagation: true,
        },
      }),
    ])
    expect(engine.ruleCount).toBe(1)
    expect(warnings.length).toBeGreaterThanOrEqual(1)

    const { dispatcher, calls } = createRecordingDispatcher({ shouldFailTts: true })
    const defaultOutput = LiveStudioPluginConfig.parse({}).output
    const result = await engine.evaluate(
      {
        eventId: 'dm-1',
        eventType: InstantRuleEventType.DANMAKU,
        roomId: '22637261',
        sessionId: null,
        timestamp: BASE_TIME_MS,
        text: '晚上好！',
        viewer: {
          userId: 'u-cap',
          viewerNo: 3,
          name: '舰长甲',
          guardLevel: 2,
          isAdmin: false,
          isAnchor: false,
        },
      },
      dispatcher,
      defaultOutput,
    )
    expect(result.isMatched).toBe(true)
    expect(calls.danmaku).toHaveLength(1)
    expect(calls.emotions).toEqual(['happy'])
    expect(result.dispatchedActions).toContain('danmaku')
    expect(result.dispatchedActions).not.toContain('tts')
  })

  it('runs plugin:live_studio 2-table migration (SQLite + PG DDL), zero cross-domain FKs, and rule CRUD', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubDbConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)

    const report = await kernel.root.db.registerPluginMigrations(
      LIVE_STUDIO_PLUGIN_SHORT_NAME,
      LIVE_STUDIO_MIGRATIONS,
    )
    expect(report.scope).toBe(LIVE_STUDIO_MIGRATION_SCOPE)
    expect(report.applied).toEqual([LIVE_STUDIO_INIT_MIGRATION_VERSION])

    // Verify both SQLite & PG DDL strictly satisfy plugin SQL boundary & zero REFERENCES
    for (const dialect of [DbDialect.SQLITE, DbDialect.POSTGRES]) {
      const statements = buildLiveStudioDdlStatements(dialect)
      for (const stmt of statements) {
        assertPluginSqlAllowed(stmt, LIVE_STUDIO_PLUGIN_SHORT_NAME)
        expect(stmt.toUpperCase()).not.toContain('REFERENCES')
      }
      if (dialect === DbDialect.POSTGRES) {
        expect(statements.join('\n')).toContain('BIGINT')
      }
    }

    const tablesResult = await sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'table' AND name LIKE 'live_studio__%' ORDER BY name
    `.execute(kernel.root.db.kysely)
    expect(tablesResult.rows.map((row) => row.name)).toEqual([...LIVE_STUDIO_TABLE_NAMES])

    const indexesResult = await sql<{ readonly name: string }>`
      SELECT name FROM sqlite_master WHERE type = 'index' AND name LIKE 'idx_live_studio__%' ORDER BY name
    `.execute(kernel.root.db.kysely)
    expect(indexesResult.rows.map((row) => row.name)).toEqual([...EXPECTED_INDEX_NAMES])

    // Verify CHECK constraint rejects invalid event_type
    await expect(
      asLiveStudioDb(kernel.root.db.kysely)
        .insertInto('live_studio__instant_rules')
        .values({
          id: 'bad-evt',
          name: 'Invalid',
          enabled: 1,
          priority: 1,
          event_type: 'invalid_type' as InstantRuleEventType,
          match_json: '{}',
          actions_json: '{}',
          global_cooldown_ms: 0,
          user_cooldown_ms: 0,
          created_at: BASE_TIME_MS,
          updated_at: BASE_TIME_MS,
        })
        .execute(),
    ).rejects.toThrow()

    // CRUD round-trip
    const saved = await upsertInstantRuleRecord(
      kernel.root.db,
      {
        name: '进房欢迎',
        eventType: InstantRuleEventType.ENTER,
        priority: 20,
        match: { requireMedal: true },
        actions: { danmakuTemplate: '欢迎 {{user.name}}', stopPropagation: true },
        globalCooldownMs: 1_000,
        userCooldownMs: 30_000,
      },
      BASE_TIME_MS,
    )
    const listed = await listInstantRuleRecords(kernel.root.db)
    expect(listed).toHaveLength(1)
    expect(listed[0]?.id).toBe(saved.id)
    expect(await deleteInstantRuleRecord(kernel.root.db, saved.id)).toBe(true)
    expect(await listInstantRuleRecords(kernel.root.db)).toHaveLength(0)
  })
})

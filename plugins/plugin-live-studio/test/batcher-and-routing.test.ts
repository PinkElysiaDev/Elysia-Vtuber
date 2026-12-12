import {
  AgentService,
  FinishReason,
  LlmService,
  type LlmStreamChunk,
  type LlmStreamRequest,
} from '@elysia-ai/agent'
import { BotAgentFusionService, type TimerScheduler } from '@elysia-ai/bot-agent'
import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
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
import {
  Bot,
  type BotCapabilities,
  type ChannelTarget,
  ChannelType,
  type Element,
  h,
  type InboundMessageEvent,
  LoginStatus,
  MessageEncoder,
  ProtocolService,
  type SendOptions,
} from '@elysia-ai/protocol'
import {
  CommandServiceImpl,
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
} from '@elysia-ai/runtime'
import { afterEach, describe, expect, it } from 'vitest'
import {
  AdaptiveBatcher,
  BILILIVE_PLATFORM_KEY,
  buildLivePromptCard,
  createLiveStudioServiceClass,
  extractEmotionTags,
  InstantRuleEventType,
  LiveBatchFlushReason,
  type LiveEventBatch,
  type LiveNormalizedEvent,
  LiveStudioPluginConfig,
  type LiveStudioService,
  OverlayViewKind,
  SentenceStreamAccumulator,
  STAY_SILENT_TOOL_NAME,
  splitDanmakuText,
  TriChannelOutputDispatcher,
  type TriChannelSinks,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const BASE_TIME_MS = 1_736_100_000_000
const TEST_MODEL_ID = 'mock/live-vtuber'
const ROOM_ID = '22637261'
const BILILIVE_BOT_ID = 'bili-room-1'
const ONEBOT_BOT_ID = 'qq-bot-1'
const QUIET_MS = 400
const MAX_WAIT_MS = 2_000
const HIGH_DENSITY_THRESHOLD = 10
const HIGH_DENSITY_MIN_INTERVAL_MS = 5_000

interface ScheduledTask {
  readonly id: number
  readonly fireAt: number
  readonly callback: () => void
  isCancelled: boolean
}

class DeterministicTestScheduler implements TimerScheduler {
  private currentNow: number
  private nextId = 1
  private readonly tasks: ScheduledTask[] = []

  constructor(initialNow: number = BASE_TIME_MS) {
    this.currentNow = initialNow
  }

  now(): number {
    return this.currentNow
  }

  setTimeout(callback: () => void, delayMs: number): unknown {
    const task: ScheduledTask = {
      id: this.nextId++,
      fireAt: this.currentNow + Math.max(0, delayMs),
      callback,
      isCancelled: false,
    }
    this.tasks.push(task)
    return task
  }

  clearTimeout(handle: unknown): void {
    const task = handle as ScheduledTask | undefined
    if (task !== undefined) task.isCancelled = true
  }

  advanceBy(deltaMs: number): void {
    const targetNow = this.currentNow + deltaMs
    while (true) {
      let nextTask: ScheduledTask | null = null
      for (const task of this.tasks) {
        if (task.isCancelled || task.fireAt > targetNow) continue
        if (nextTask === null || task.fireAt < nextTask.fireAt) {
          nextTask = task
        }
      }
      if (nextTask === null) break
      nextTask.isCancelled = true
      this.currentNow = nextTask.fireAt
      nextTask.callback()
    }
    this.currentNow = targetNow
  }
}

class StubRuntimeConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubRuntimeConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'live-studio-routing-test',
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
    return { rev: 1, snapshotHash: 'live-studio-routing-test', rawJsonc: '{}', data: {} }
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

const TEST_BOT_CAPABILITIES: BotCapabilities = Object.freeze({
  streamingEdit: false,
  minEditIntervalMs: null,
  nativeQuote: false,
  nativeThread: false,
  nativeButtons: false,
  nativeMarkdown: false,
  maxTextLength: 30,
  safeChunkLength: 20,
  recommendedRatePerSec: 1,
})

class StubMessageEncoder extends MessageEncoder {
  private readonly textParts: string[] = []
  private readonly sentMessages: Array<{ readonly channelId: string; readonly text: string }>

  constructor(
    bot: Bot,
    target: ChannelTarget,
    options: SendOptions,
    sentMessages: Array<{ readonly channelId: string; readonly text: string }>,
  ) {
    super(bot, target, options)
    this.sentMessages = sentMessages
  }

  protected override async visit(element: Element): Promise<void> {
    const text = h.toPlainText([element])
    if (text.length > 0) this.textParts.push(text)
  }

  protected override async flush(): Promise<void> {
    const joined = this.textParts.join('').trim()
    this.textParts.length = 0
    if (joined.length === 0) return
    this.sentMessages.push({ channelId: this.target.channelId, text: joined })
    this.results.push(`msg-${String(this.sentMessages.length)}`)
  }
}

class StubPlatformBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities = TEST_BOT_CAPABILITIES
  readonly sentMessages: Array<{ readonly channelId: string; readonly text: string }> = []

  constructor(ctx: Context, platform: string, botId: string) {
    super(ctx)
    this.platform = platform
    this.botId = botId
    this.setStatus(LoginStatus.ONLINE)
  }

  createEncoder(target: ChannelTarget, options: SendOptions = {}): MessageEncoder {
    return new StubMessageEncoder(this, target, options, this.sentMessages)
  }
}

interface MakeInboundEventParams {
  readonly platform: string
  readonly botId: string
  readonly channelId: string
  readonly messageId: string
  readonly userId: string
  readonly userName: string
  readonly text: string
  readonly isDirect?: boolean
}

function makeInboundEvent(params: MakeInboundEventParams): InboundMessageEvent {
  const isDirect = params.isDirect === true
  const guildId = isDirect ? undefined : params.channelId
  const author = {
    user: { id: params.userId, name: params.userName, isBot: false },
    isSelf: false,
  }
  return {
    eventId: params.messageId,
    type: 'message',
    platform: params.platform,
    botId: params.botId,
    timestamp: BASE_TIME_MS,
    target: {
      platform: params.platform,
      botId: params.botId,
      channelId: params.channelId,
      guildId,
      isDirect,
    },
    author,
    message: {
      id: params.messageId,
      elements: Object.freeze([h.text(params.text)]),
      text: params.text,
      channel: {
        id: params.channelId,
        type: isDirect ? ChannelType.DIRECT : ChannelType.TEXT,
        guildId,
      },
      guild: isDirect ? undefined : { id: params.channelId },
      author,
      createdAt: BASE_TIME_MS,
      metadata: {
        userId: params.userId,
        viewerNo: 12,
        guardLevel: 3,
        isAdmin: false,
        isAnchor: false,
        sessionId: 'live-sess-99',
      },
    },
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs = 2_000,
  describeState?: () => string,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      const detail = describeState !== undefined ? ` (${describeState()})` : ''
      throw new Error(`Timed out waiting for async condition${detail}`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

describe('AdaptiveBatcher, live.stay_silent, tri-channel streaming, and 490-slot anti-double-trigger routing', () => {
  let kernel: KernelHandle | null = null

  afterEach(async () => {
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
  })

  it('batches normal traffic, throttles high-density bursts with VIP priority retention, and escapes prompt cards', async () => {
    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    const flushedBatches: LiveEventBatch[] = []
    const batcher = new AdaptiveBatcher({
      config: {
        enabled: true,
        quietMs: QUIET_MS,
        maxWaitMs: MAX_WAIT_MS,
        maxBatchEvents: 4,
        highDensityThresholdPerMin: HIGH_DENSITY_THRESHOLD,
        highDensityMinIntervalMs: HIGH_DENSITY_MIN_INTERVAL_MS,
      },
      scheduler,
      onFlush: (batch) => {
        flushedBatches.push(batch)
      },
    })

    const makeDanmaku = (index: number, text: string): LiveNormalizedEvent => ({
      eventId: `dm-${String(index)}`,
      eventType: InstantRuleEventType.DANMAKU,
      roomId: ROOM_ID,
      sessionId: 'sess-1',
      timestamp: scheduler.now(),
      text,
      viewer: {
        userId: `u-${String(index)}`,
        viewerNo: index,
        name: `观众${String(index)}`,
        guardLevel: 0,
        isAdmin: false,
        isAnchor: false,
      },
    })

    // 1. Quiet window flush
    batcher.enqueue(makeDanmaku(1, '主播晚上好'))
    scheduler.advanceBy(200)
    await Promise.resolve()
    expect(flushedBatches).toHaveLength(0)
    scheduler.advanceBy(250)
    await Promise.resolve()
    expect(flushedBatches).toHaveLength(1)
    expect(flushedBatches[0]?.flushReason).toBe(LiveBatchFlushReason.QUIET_WINDOW)

    // 2. High-density burst: send 18 danmaku quickly -> exceeds threshold=10, throttles to 5s & caps to 4 items
    for (let i = 2; i <= 19; i += 1) {
      scheduler.advanceBy(10)
      batcher.enqueue(makeDanmaku(i, `666-${String(i)}`))
    }
    await Promise.resolve()
    // Wait 1s (< highDensityMinIntervalMs = 5s): must NOT spam extra turns!
    const countAfterNormalBurst = flushedBatches.length
    scheduler.advanceBy(1_000)
    await Promise.resolve()
    expect(flushedBatches).toHaveLength(countAfterNormalBurst)

    // Advance past highDensityMinIntervalMs -> flushes bounded sample with droppedCount > 0
    scheduler.advanceBy(HIGH_DENSITY_MIN_INTERVAL_MS)
    await Promise.resolve()
    expect(flushedBatches.length).toBe(countAfterNormalBurst + 1)
    const throttledBatch = flushedBatches[flushedBatches.length - 1]
    expect(throttledBatch?.isHighDensity).toBe(true)
    expect(throttledBatch?.events.length).toBeLessThanOrEqual(4)
    expect(throttledBatch?.droppedCount ?? 0).toBeGreaterThan(0)

    // 3. High-priority SuperChat wakes up immediately even during high density
    batcher.enqueue({
      eventId: 'sc-1',
      eventType: InstantRuleEventType.SUPERCHAT,
      roomId: ROOM_ID,
      sessionId: 'sess-1',
      timestamp: scheduler.now(),
      text: '点一首稻香</live-room-batch>',
      priceFen: 5_000,
      viewer: {
        userId: 'u-vip',
        viewerNo: 8,
        name: '大老板',
        guardLevel: 1,
        isAdmin: false,
        isAnchor: false,
      },
    })
    await Promise.resolve()
    const scBatch = flushedBatches[flushedBatches.length - 1]
    expect(scBatch).toBeDefined()
    expect(scBatch?.flushReason).toBe(LiveBatchFlushReason.HIGH_PRIORITY)
    const card = scBatch ? buildLivePromptCard(scBatch) : ''
    expect(card).toContain('归因 ≠ 授权')
    expect(card).toContain(STAY_SILENT_TOOL_NAME)
    expect(card).toContain('&lt;/live-room-batch&gt;')

    await batcher.close()
  })

  it('splits streaming text_delta into sentences, strips split emotion tags, paces danmaku, and auto-clears subtitles', async () => {
    const parsed = extractEmotionTags('[emotion:happy] 你好 [1] 世界！[blush]')
    expect(parsed.cleanText).toBe('你好 [1] 世界！')
    expect(parsed.emotions).toEqual(['happy', 'blush'])
    expect(parsed.primaryEmotion).toBe('blush')

    // Emoji surrogate-safe danmaku splitting
    const emojiChunks = splitDanmakuText('🎵🎵🎵🎵🎵🎵', 3)
    expect(emojiChunks.every((chunk) => !chunk.includes('\uFFFD'))).toBe(true)

    // Incremental tag reassembly across deltas & decimal preservation
    const acc = new SentenceStreamAccumulator()
    expect(acc.push('[emo')).toHaveLength(0)
    expect(acc.hasPendingPartialTag).toBe(true)
    const first = acc.push('tion:happy] 版本 3.14 上线啦！[blush] 谢谢')
    expect(first).toHaveLength(1)
    expect(first[0]?.text).toBe('版本 3.14 上线啦！')
    expect(first[0]?.emotion).toBe('happy')
    const tail = acc.flush()
    expect(tail?.text).toBe('谢谢')
    expect(tail?.emotion).toBe('blush')

    // TriChannelOutputDispatcher end-to-end streaming + subtitle auto-clear
    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    const danmakuOut: string[] = []
    const ttsOut: Array<{ readonly text: string; readonly emotion?: string }> = []
    const emotionsOut: string[] = []
    const subtitlesShown: string[] = []
    let subtitleClearCount = 0

    const sinks: TriChannelSinks = {
      sendDanmaku: async (_roomId, chunk) => {
        danmakuOut.push(chunk)
      },
      applyEmotion: async (emotionKey) => {
        emotionsOut.push(emotionKey)
      },
      showLive2dDisplay: async () => {},
      showSubtitleOverlay: (payload) => {
        subtitlesShown.push(payload.text)
      },
      clearSubtitleOverlay: () => {
        subtitleClearCount += 1
      },
      speakTts: async (params) => {
        ttsOut.push({ text: params.text, emotion: params.emotion })
      },
    }

    const dispatcher = new TriChannelOutputDispatcher({
      outputConfig: LiveStudioPluginConfig.parse({
        output: { danmakuMaxChars: 12, subtitleMinDurationMs: 2_000 },
      }).output,
      sinks,
      danmakuPacingMs: 0,
      scheduler,
    })

    dispatcher.registerTurn('s1', 't1', ROOM_ID)
    dispatcher.onTextDelta('s1', 't1', '[emotion:happy] 欢迎来到直播间！')
    dispatcher.onTextDelta('s1', 't1', '[shy] 一起聊天吧。')
    await dispatcher.onTurnEnd('s1', 't1')

    expect(emotionsOut).toEqual(['happy', 'shy'])
    expect(ttsOut).toEqual([
      { text: '欢迎来到直播间！', emotion: 'happy' },
      { text: '一起聊天吧。', emotion: 'shy' },
    ])
    expect(danmakuOut).toEqual(['欢迎来到直播间！', '一起聊天吧。'])
    expect(subtitlesShown).toEqual(['欢迎来到直播间！', '一起聊天吧。'])
    expect(subtitleClearCount).toBe(0)
    scheduler.advanceBy(3_000)
    expect(subtitleClearCount).toBe(1)

    dispatcher.dispose()
  })

  it('intercepts bililive at order 490 with handled() (0 ctx.fusion double-trigger), enforces live.stay_silent, and degrades on unload', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubRuntimeConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: TEST_MODEL_ID },
    })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, BotAgentFusionService, {
      config: {
        coalesce: { enabled: false },
        trigger: { prefixes: ['!'], directAutoReply: true },
      },
    })

    // Register scripted mock LLM provider counting every real LLM invocation
    const llmRequests: LlmStreamRequest[] = []
    let nextScript: 'reply' | 'stay_silent' = 'reply'
    kernel.root.llm.registerProvider({
      id: 'mock',
      displayName: 'Mock Live LLM',
      listModels: () => [
        {
          id: TEST_MODEL_ID,
          providerId: 'mock',
          displayName: 'Live VTuber Mock',
          capabilities: {
            contextWindow: 32_000,
            maxOutputTokens: 2_048,
            supportsVision: false,
            supportsTools: true,
            supportsThinking: false,
            supportsPromptCache: false,
          },
        },
      ],
      stream: async function* (req): AsyncIterable<LlmStreamChunk> {
        llmRequests.push(req)
        if (nextScript === 'stay_silent') {
          yield {
            type: 'block_start',
            index: 0,
            blockType: 'tool_use',
            toolUseId: 'tc-silent',
            toolName: STAY_SILENT_TOOL_NAME,
          }
          yield {
            type: 'tool_input_delta',
            index: 0,
            partialJson: JSON.stringify({ reason: '666 刷屏无需回应' }),
          }
          yield { type: 'block_stop', index: 0 }
          yield { type: 'message_stop', finishReason: FinishReason.TOOL_USE }
          return
        }
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: '[emotion:happy] 收到你的弹幕啦！' }
        yield { type: 'block_stop', index: 0 }
        yield { type: 'message_stop', finishReason: FinishReason.STOP }
      },
    })

    // Register optional mock bililive & tts services (intentionally omitting live2d & jukebox to verify graceful degradation!)
    const sentBililiveDanmaku: string[] = []
    const spokenTts: string[] = []
    class StubBililiveService extends Service {
      static readonly provide = 'bililive' as const
      constructor(ctx: Context) {
        super(ctx, 'bililive')
      }
      getRooms() {
        return [
          {
            id: BILILIVE_BOT_ID,
            roomId: ROOM_ID,
            mode: 'hybrid' as const,
            status: 'online' as const,
            activeSessionId: 'live-sess-99',
            onlineCount: 120,
            canSendDanmaku: true,
          },
        ]
      }
      async getActiveSession() {
        return { id: 'live-sess-99', startedAt: BASE_TIME_MS }
      }
      async sendDanmaku(_roomId: string, text: string) {
        sentBililiveDanmaku.push(text)
        return { ok: true }
      }
    }
    class StubTtsService extends Service {
      static readonly provide = 'tts' as const
      constructor(ctx: Context) {
        super(ctx, 'tts')
      }
      async speak(opts: { readonly text: string }) {
        spokenTts.push(opts.text)
        return { utteranceId: `utt-${String(spokenTts.length)}`, queuedSentences: 1 }
      }
    }
    await kernel.mountRootChild(RootChildGroup.BUSINESS, StubBililiveService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, StubTtsService)

    const biliBot = new StubPlatformBot(kernel.root, BILILIVE_PLATFORM_KEY, BILILIVE_BOT_ID)
    const qqBot = new StubPlatformBot(kernel.root, 'onebot', ONEBOT_BOT_ID)
    kernel.root.protocol.registerBot(biliBot)
    kernel.root.protocol.registerBot(qqBot)

    // Register a command at order 100 to verify commands run before 490
    let pingCount = 0
    kernel.root.commands.register({
      name: 'ping',
      description: 'Health check',
      handler: () => {
        pingCount += 1
        return 'pong'
      },
    })

    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    const ConfiguredStudio = createLiveStudioServiceClass({ scheduler, danmakuPacingMs: 0 })
    const studioFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio, {
      batcher: { quietMs: QUIET_MS, maxWaitMs: MAX_WAIT_MS },
    })
    const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService

    // Add a zero-Token instant rule
    await liveStudio.upsertInstantRule({
      name: '早安秒回',
      eventType: InstantRuleEventType.DANMAKU,
      match: { keywords: ['早安'] },
      actions: {
        danmakuTemplate: '早安呀 {{user.name}}！',
        ttsTemplate: '早安呀',
        stopPropagation: true,
      },
    })

    // Case 1: Command at order 100 executes before 490 and does NOT hit LLM
    await kernel.root.runtime.dispatchInbound(
      makeInboundEvent({
        platform: BILILIVE_PLATFORM_KEY,
        botId: BILILIVE_BOT_ID,
        channelId: ROOM_ID,
        messageId: 'm-cmd',
        userId: 'u-1',
        userName: 'Alice',
        text: '/ping',
      }),
    )
    expect(pingCount).toBe(1)
    expect(llmRequests).toHaveLength(0)

    // Case 2: Zero-Token instant rule stops propagation -> 0 LLM calls, 0 fusion calls!
    await kernel.root.runtime.dispatchInbound(
      makeInboundEvent({
        platform: BILILIVE_PLATFORM_KEY,
        botId: BILILIVE_BOT_ID,
        channelId: ROOM_ID,
        messageId: 'm-rule',
        userId: 'u-1',
        userName: 'Alice',
        text: '!早安主播',
      }),
    )
    await liveStudio.flushBatcher()
    expect(sentBililiveDanmaku).toEqual(['早安呀 Alice！'])
    expect(spokenTts).toEqual(['早安呀'])
    expect(llmRequests).toHaveLength(0)
    expect(biliBot.sentMessages).toHaveLength(1) // Only the /ping pong reply

    // Case 3: Normal bililive danmaku with '!' prefix (which WOULD trigger ctx.fusion at 500!)
    // MUST be intercepted at 490 with handled() -> EXACTLY 1 LLM call (0 double-trigger!)
    await kernel.root.runtime.dispatchInbound(
      makeInboundEvent({
        platform: BILILIVE_PLATFORM_KEY,
        botId: BILILIVE_BOT_ID,
        channelId: ROOM_ID,
        messageId: 'm-chat-1',
        userId: 'u-2',
        userName: 'Bob',
        text: '!今天播什么游戏？',
      }),
    )
    await liveStudio.flushBatcher()
    await waitForCondition(() => spokenTts.includes('收到你的弹幕啦！'))
    expect(llmRequests).toHaveLength(1)
    expect(sentBililiveDanmaku).toContain('收到你的弹幕啦！')
    // No fusion IM reply was sent to biliBot (only LiveStudio tri-channel sent to StubBililiveService)
    expect(biliBot.sentMessages).toHaveLength(1)

    // Case 4: Model calls live.stay_silent -> 1 LLM call, 0 danmaku/TTS output!
    nextScript = 'stay_silent'
    const danmakuBeforeSilent = sentBililiveDanmaku.length
    const ttsBeforeSilent = spokenTts.length
    await kernel.root.runtime.dispatchInbound(
      makeInboundEvent({
        platform: BILILIVE_PLATFORM_KEY,
        botId: BILILIVE_BOT_ID,
        channelId: ROOM_ID,
        messageId: 'm-chat-2',
        userId: 'u-3',
        userName: 'Charlie',
        text: '666666',
      }),
    )
    await liveStudio.flushBatcher()
    await waitForCondition(
      () => llmRequests.length === 2,
      2_000,
      () => `llmRequests.length=${String(llmRequests.length)}`,
    )
    await new Promise((resolve) => setTimeout(resolve, 40))
    expect(sentBililiveDanmaku).toHaveLength(danmakuBeforeSilent)
    expect(spokenTts).toHaveLength(ttsBeforeSilent)

    // Case 5: Non-bililive platform ('onebot') passes straight through 490 to ctx.fusion (500)!
    nextScript = 'reply'
    await kernel.root.runtime.dispatchInbound(
      makeInboundEvent({
        platform: 'onebot',
        botId: ONEBOT_BOT_ID,
        channelId: 'qq-group-100',
        messageId: 'm-qq-1',
        userId: 'u-qq',
        userName: 'QQ群友',
        text: '!你好呀',
      }),
    )
    await waitForCondition(() => qqBot.sentMessages.length === 1)
    expect(llmRequests).toHaveLength(3)

    // Case 6: Unloading LiveStudio cleanly restores fallback to ctx.fusion (500) for bililive!
    await studioFiber.dispose()
    await kernel.root.runtime.dispatchInbound(
      makeInboundEvent({
        platform: BILILIVE_PLATFORM_KEY,
        botId: BILILIVE_BOT_ID,
        channelId: ROOM_ID,
        messageId: 'm-after-unload',
        userId: 'u-4',
        userName: 'Dave',
        text: '!停用后兜底回复',
      }),
    )
    await waitForCondition(() => biliBot.sentMessages.length >= 2)
    expect(llmRequests).toHaveLength(4)
  })

  it('degrades gracefully without agent/fusion/live2d/webui, handles exact bililive/gift & online events, pauseAiAutoReply, and triggerManualSpeak', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubRuntimeConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)

    const sentDanmaku: string[] = []
    const spokenTexts: string[] = []
    class MinimalBililiveStub extends Service {
      static readonly provide = 'bililive' as const
      constructor(ctx: Context) {
        super(ctx, 'bililive')
      }
      getRooms() {
        return [
          {
            id: BILILIVE_BOT_ID,
            roomId: ROOM_ID,
            mode: 'hybrid' as const,
            status: 'online' as const,
            activeSessionId: null,
            onlineCount: 10,
            canSendDanmaku: true,
          },
        ]
      }
      async getActiveSession() {
        return null
      }
      async sendDanmaku(_roomId: string, text: string) {
        sentDanmaku.push(text)
        return { ok: true }
      }
    }
    class MinimalTtsStub extends Service {
      static readonly provide = 'tts' as const
      constructor(ctx: Context) {
        super(ctx, 'tts')
      }
      async speak(opts: { readonly text: string }) {
        spokenTexts.push(opts.text)
        return { utteranceId: `manual-${String(spokenTexts.length)}`, queuedSentences: 1 }
      }
    }
    await kernel.mountRootChild(RootChildGroup.BUSINESS, MinimalBililiveStub)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, MinimalTtsStub)

    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    const ConfiguredStudio = createLiveStudioServiceClass({ scheduler, danmakuPacingMs: 0 })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio)
    const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService

    await liveStudio.upsertInstantRule({
      name: '礼物零Token答谢',
      eventType: InstantRuleEventType.GIFT,
      match: { minPriceFen: 1_000 },
      actions: {
        danmakuTemplate: '感谢 {{user.name}} 的 {{gift.name}} x{{gift.count}}！',
        ttsTemplate: '感谢 {{user.name}} 的礼物',
        subtitleTemplate: '谢谢 {{user.name}}',
        stopPropagation: true,
      },
    })

    // Pause AI auto-reply -> instant rules MUST stay active and manual speak MUST work!
    liveStudio.pauseAiAutoReply(true)
    expect(liveStudio.getRuntimeStats().aiPaused).toBe(true)

    const overlayToken = await liveStudio.issueOverlayToken({
      label: 'Regression Overlay',
      views: [OverlayViewKind.DANMAKU, OverlayViewKind.SUBTITLE],
    })
    const overlayApp = liveStudio.getOverlayServer().honoApp

    const emitDynamic = kernel.root.emit.bind(kernel.root) as (
      name: string,
      payload: unknown,
    ) => void
    emitDynamic('bililive/gift', {
      eventId: 'gift-evt-1',
      roomId: ROOM_ID,
      sessionId: null,
      timestamp: BASE_TIME_MS,
      viewer: {
        userId: 'u-gift',
        viewerNo: 7,
        name: '老板',
        guardLevel: 0,
        isAdmin: false,
        isAnchor: false,
      },
      giftId: 100,
      giftName: '小花花',
      count: 2,
      paid: true,
      priceFen: 1_000,
    })
    emitDynamic('bililive/online', { roomId: ROOM_ID, onlineCount: 888, timestamp: BASE_TIME_MS })

    await waitForCondition(() => sentDanmaku.includes('感谢 老板 的 小花花 x2！'))
    expect(spokenTexts).toContain('感谢 老板 的礼物')

    // Regression 1a: Instant-rule subtitle displays and auto-clears after duration (never stuck permanently)
    const subAfterRule = (await (
      await overlayApp.request(`http://127.0.0.1/snapshot/subtitle?token=${overlayToken.rawToken}`)
    ).json()) as { readonly snapshot: { readonly isVisible: boolean; readonly text: string } }
    expect(subAfterRule.snapshot.isVisible).toBe(true)
    expect(subAfterRule.snapshot.text).toBe('谢谢 老板')

    scheduler.advanceBy(4_000)
    const subAfterClear = (await (
      await overlayApp.request(`http://127.0.0.1/snapshot/subtitle?token=${overlayToken.rawToken}`)
    ).json()) as { readonly snapshot: { readonly isVisible: boolean; readonly text: string } }
    expect(subAfterClear.snapshot.isVisible).toBe(false)
    expect(subAfterClear.snapshot.text).toBe('')

    // Regression 1b: Instant-rule subtitle cancels stale tri-channel timer (not prematurely cleared)
    await liveStudio.triggerManualSpeak({
      text: '主播手动插播一条通知！',
      emotion: 'happy',
      sendDanmaku: true,
      roomId: ROOM_ID,
    })
    expect(sentDanmaku).toContain('主播手动插播一条通知！')
    expect(spokenTexts).toContain('主播手动插播一条通知！')

    scheduler.advanceBy(3_400)
    emitDynamic('bililive/gift', {
      eventId: 'gift-evt-2',
      roomId: ROOM_ID,
      sessionId: null,
      timestamp: scheduler.now(),
      viewer: {
        userId: 'u-gift-2',
        viewerNo: 8,
        name: '大老板',
        guardLevel: 0,
        isAdmin: false,
        isAnchor: false,
      },
      giftId: 101,
      giftName: '火箭',
      count: 1,
      paid: true,
      priceFen: 10_000,
    })
    await waitForCondition(() => sentDanmaku.includes('感谢 大老板 的 火箭 x1！'))
    scheduler.advanceBy(150)
    const subAfterOldTimer = (await (
      await overlayApp.request(`http://127.0.0.1/snapshot/subtitle?token=${overlayToken.rawToken}`)
    ).json()) as { readonly snapshot: { readonly isVisible: boolean; readonly text: string } }
    expect(subAfterOldTimer.snapshot.isVisible).toBe(true)
    expect(subAfterOldTimer.snapshot.text).toBe('谢谢 大老板')

    scheduler.advanceBy(4_000)
    const subAfterNewTimer = (await (
      await overlayApp.request(`http://127.0.0.1/snapshot/subtitle?token=${overlayToken.rawToken}`)
    ).json()) as { readonly snapshot: { readonly isVisible: boolean; readonly text: string } }
    expect(subAfterNewTimer.snapshot.isVisible).toBe(false)

    // Regression 3: Guard event normalization avoids giftCount pollution & renders readable guard text
    emitDynamic('bililive/guard', {
      eventId: 'guard-evt-1',
      roomId: ROOM_ID,
      sessionId: null,
      timestamp: scheduler.now(),
      viewer: {
        userId: 'u-guard',
        viewerNo: 9,
        name: '舰长大人',
        guardLevel: 3,
        isAdmin: false,
        isAnchor: false,
      },
      guardLevel: 3,
      count: 1,
      unit: '月',
      priceFen: 19_800,
    })
    await new Promise((resolve) => setTimeout(resolve, 20))
    const dmSnap = (await (
      await overlayApp.request(`http://127.0.0.1/snapshot/danmaku?token=${overlayToken.rawToken}`)
    ).json()) as {
      readonly snapshot: readonly {
        readonly id: string
        readonly kind: string
        readonly text: string
        readonly giftCount?: number
        readonly giftName?: string
      }[]
    }
    const guardFrame = dmSnap.snapshot.find((frame) => frame.id === 'guard-evt-1')
    expect(guardFrame?.kind).toBe(InstantRuleEventType.GUARD)
    expect(guardFrame?.text).toBe('开通 舰长 x1月')
    expect(guardFrame?.giftCount).toBeUndefined()
    expect(guardFrame?.giftName).toBeUndefined()
  })
})

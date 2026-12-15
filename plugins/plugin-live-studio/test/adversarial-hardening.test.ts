import { access, readFile } from 'node:fs/promises'
import http from 'node:http'
import type { AddressInfo } from 'node:net'
import path from 'node:path'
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
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
} from '@elysia-ai/runtime'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  AdaptiveBatcher,
  ALL_OVERLAY_VIEWS,
  BILILIVE_PLATFORM_KEY,
  createLiveStudioServiceClass,
  InstantRuleEventType,
  issueOverlayTokenRecord,
  LIVE_STUDIO_MIGRATIONS,
  LIVE_STUDIO_PLUGIN_ID,
  LIVE_STUDIO_PLUGIN_SHORT_NAME,
  type Live2dOverlayPushFrameSeam,
  type Live2dOverlayStateSeam,
  type Live2dServiceSeam,
  type LiveEventBatch,
  LiveStudioPluginConfig,
  type LiveStudioService,
  OVERLAY_CLIENT_SCRIPT_PATH,
  OVERLAY_CSP_HEADER,
  OVERLAY_LIVE2D_CSP_HEADER,
  OVERLAY_LIVE2D_SCRIPT_PATH,
  OVERLAY_WS_CLOSE_REVOKED,
  OVERLAY_WS_PATHNAME,
  OverlayServer,
  OverlayViewKind,
  STUDIO_WORKSPACE_DESCRIPTORS,
  TriChannelOutputDispatcher,
  type TriChannelSinks,
  type WebuiMcpAppRegistrationSeam,
  type WebuiRpcMethodSpecSeam,
  type WebuiServiceSeam,
  type WebuiSlotRegistrationSeam,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const BASE_TIME_MS = 1_736_300_000_000
const TEST_MODEL_ID = 'mock/live-vtuber-hardening'
const ROOM_ID = '99887766'
const REAL_BILILIVE_BOT_ID = 'real-bili-bot-42'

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

class StubConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'live-studio-hardening-test',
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
    return { rev: 1, snapshotHash: 'live-studio-hardening-test', rawJsonc: '{}', data: {} }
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
  maxTextLength: 40,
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

function makeDanmakuInbound(params: {
  readonly messageId: string
  readonly text: string
  readonly userId?: string
  readonly userName?: string
}): InboundMessageEvent {
  const userId = params.userId ?? 'u-viewer-1'
  const userName = params.userName ?? '观众甲'
  const author = {
    user: { id: userId, name: userName, isBot: false },
    isSelf: false,
  }
  return {
    eventId: params.messageId,
    type: 'message',
    platform: BILILIVE_PLATFORM_KEY,
    botId: REAL_BILILIVE_BOT_ID,
    timestamp: BASE_TIME_MS,
    target: {
      platform: BILILIVE_PLATFORM_KEY,
      botId: REAL_BILILIVE_BOT_ID,
      channelId: ROOM_ID,
      guildId: ROOM_ID,
      isDirect: false,
    },
    author,
    message: {
      id: params.messageId,
      elements: Object.freeze([h.text(params.text)]),
      text: params.text,
      channel: { id: ROOM_ID, type: ChannelType.TEXT, guildId: ROOM_ID },
      guild: { id: ROOM_ID },
      author,
      createdAt: BASE_TIME_MS,
      metadata: {
        userId,
        viewerNo: 1,
        guardLevel: 0,
        isAdmin: false,
        isAnchor: false,
        sessionId: 'sess-hardening',
      },
    },
  }
}

async function waitForCondition(predicate: () => boolean, timeoutMs = 2_000): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (!predicate()) {
    if (Date.now() > deadline) {
      throw new Error(`Timed out waiting for condition after ${String(timeoutMs)}ms`)
    }
    await new Promise((resolve) => setTimeout(resolve, 10))
  }
}

async function startUpgradeTestServer(overlayServer: OverlayServer): Promise<{
  readonly server: http.Server
  readonly port: number
}> {
  const server = http.createServer((_req, res) => {
    res.writeHead(404)
    res.end()
  })
  server.on('upgrade', (request, socket, head) => {
    const pathname = new URL(request.url ?? '/', 'http://127.0.0.1').pathname
    void overlayServer.handleUpgrade({
      request: {
        url: request.url,
        method: request.method,
        headers: request.headers,
      },
      socket,
      head,
      pathname,
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  return { server, port: (server.address() as AddressInfo).port }
}

async function closeHttpServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

function connectOverlayWs(port: number, view: OverlayViewKind, token: string): Promise<WebSocket> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}${OVERLAY_WS_PATHNAME}?view=${view}`, [
      `elysia-overlay.${token}`,
    ])
    ws.once('open', () => resolve(ws))
    ws.once('error', reject)
    ws.once('unexpected-response', (_req, res) => {
      reject(new Error(`HTTP ${String(res.statusCode ?? 0)}`))
      ws.terminate()
    })
  })
}

function expectWsRejectedStatus(
  port: number,
  view: OverlayViewKind,
  token: string,
): Promise<number> {
  return new Promise((resolve, reject) => {
    const ws = new WebSocket(`ws://127.0.0.1:${String(port)}${OVERLAY_WS_PATHNAME}?view=${view}`, [
      `elysia-overlay.${token}`,
    ])
    ws.once('unexpected-response', (_req, res) => {
      resolve(res.statusCode ?? 0)
      ws.terminate()
    })
    ws.once('open', () => {
      ws.terminate()
      reject(new Error('Expected WebSocket upgrade to be rejected, but it succeeded'))
    })
    ws.once('error', () => {})
  })
}

describe('Phase 7 hardening: botId resolution, batcher.enabled=false, guest principal, live OBS client/CSP/limits, interruptRoom, and 5 MCP Apps', () => {
  let kernel: KernelHandle | null = null
  let activeHttpServer: http.Server | null = null
  let activeOverlayServer: OverlayServer | null = null

  afterEach(async () => {
    if (activeOverlayServer !== null) {
      activeOverlayServer.closeAll()
      activeOverlayServer = null
    }
    if (activeHttpServer !== null) {
      await closeHttpServer(activeHttpServer)
      activeHttpServer = null
    }
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
  })

  it('resolves real botId !== roomId on non-danmaku first event and runs audience turns with least-privilege guest principal', async () => {
    // 1. Unit check on AdaptiveBatcher: never defaults botId to roomId when resolveBotId is supplied
    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    const unitBatches: LiveEventBatch[] = []
    const unitBatcher = new AdaptiveBatcher({
      config: LiveStudioPluginConfig.parse({}).batcher,
      scheduler,
      resolveBotId: (rid) => (rid === ROOM_ID ? REAL_BILILIVE_BOT_ID : undefined),
      onFlush: (batch) => {
        unitBatches.push(batch)
      },
    })
    unitBatcher.enqueue({
      eventId: 'sc-unit-1',
      eventType: InstantRuleEventType.SUPERCHAT,
      roomId: ROOM_ID,
      sessionId: 'sess-1',
      timestamp: BASE_TIME_MS,
      text: '醒目留言测试',
      priceFen: 5_000,
      viewer: {
        userId: 'u-sc',
        viewerNo: 1,
        name: 'SC观众',
        guardLevel: 0,
        isAdmin: false,
        isAnchor: false,
      },
    })
    await Promise.resolve()
    expect(unitBatches).toHaveLength(1)
    expect(unitBatches[0]?.botId).toBe(REAL_BILILIVE_BOT_ID)
    expect(unitBatches[0]?.botId).not.toBe(ROOM_ID)
    await unitBatcher.close()

    // 2. End-to-end LiveStudioService check: first event in room is bililive/superchat (no prior danmaku!)
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: TEST_MODEL_ID },
    })

    kernel.root.llm.registerProvider({
      id: 'mock',
      displayName: 'Mock LLM',
      listModels: () => [
        {
          id: TEST_MODEL_ID,
          providerId: 'mock',
          displayName: 'Mock VTuber',
          capabilities: {
            contextWindow: 32_000,
            maxOutputTokens: 1_024,
            supportsVision: false,
            supportsTools: true,
            supportsThinking: false,
            supportsPromptCache: false,
          },
        },
      ],
      stream: async function* (): AsyncIterable<LlmStreamChunk> {
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: '感谢醒目留言！' }
        yield { type: 'block_stop', index: 0 }
        yield { type: 'message_stop', finishReason: FinishReason.STOP }
      },
    })

    // Spy on agent.submitTurn to assert exact fusionTarget.botId !== roomId and principal.role === 'guest'
    const capturedSessionTargets: Array<{ readonly botId?: string }> = []
    const capturedPrincipalRoles: string[] = []
    const origSubmitTurn = kernel.root.agent.submitTurn.bind(kernel.root.agent)
    kernel.root.agent.submitTurn = (async (input) => {
      const meta = input.metadata as
        | { readonly fusionTarget?: { readonly botId?: string } }
        | undefined
      capturedSessionTargets.push({ botId: meta?.fusionTarget?.botId })
      capturedPrincipalRoles.push(String(input.principal.role))
      return origSubmitTurn(input)
    }) as typeof kernel.root.agent.submitTurn

    class StubBililiveService extends Service {
      static readonly provide = 'bililive' as const
      constructor(ctx: Context) {
        super(ctx, 'bililive')
      }
      getRooms() {
        return [
          {
            id: REAL_BILILIVE_BOT_ID,
            roomId: ROOM_ID,
            mode: 'hybrid' as const,
            status: 'online' as const,
            activeSessionId: 'sess-hardening',
            onlineCount: 42,
            canSendDanmaku: true,
          },
        ]
      }
      async getActiveSession() {
        return { id: 'sess-hardening', startedAt: BASE_TIME_MS }
      }
      async sendDanmaku() {
        return { ok: true }
      }
    }
    await kernel.mountRootChild(RootChildGroup.BUSINESS, StubBililiveService)

    const biliBot = new StubPlatformBot(kernel.root, BILILIVE_PLATFORM_KEY, REAL_BILILIVE_BOT_ID)
    kernel.root.protocol.registerBot(biliBot)

    const ConfiguredStudio = createLiveStudioServiceClass({ scheduler, danmakuPacingMs: 0 })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio)

    const emitDynamic = kernel.root.emit.bind(kernel.root) as (
      name: string,
      payload: unknown,
    ) => void
    emitDynamic('bililive/superchat', {
      eventId: 'sc-first-in-room',
      roomId: ROOM_ID,
      sessionId: 'sess-hardening',
      timestamp: BASE_TIME_MS,
      text: '首条非弹幕SC',
      priceFen: 5_000,
      viewer: {
        userId: 'u-first-sc',
        viewerNo: 1,
        name: '首条SC观众',
        guardLevel: 1,
        isAdmin: false,
        isAnchor: false,
      },
    })

    await waitForCondition(() => capturedPrincipalRoles.length === 1)
    expect(capturedSessionTargets[0]?.botId).toBe(REAL_BILILIVE_BOT_ID)
    expect(capturedSessionTargets[0]?.botId).not.toBe(ROOM_ID)
    expect(capturedPrincipalRoles).toEqual(['guest'])
  })

  it('does not swallow danmaku when batcher.enabled is false (falls through via next() to ctx.fusion while instant rules still intercept)', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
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

    const llmRequests: LlmStreamRequest[] = []
    kernel.root.llm.registerProvider({
      id: 'mock',
      displayName: 'Mock Fusion LLM',
      listModels: () => [
        {
          id: TEST_MODEL_ID,
          providerId: 'mock',
          displayName: 'Mock Fusion',
          capabilities: {
            contextWindow: 32_000,
            maxOutputTokens: 1_024,
            supportsVision: false,
            supportsTools: true,
            supportsThinking: false,
            supportsPromptCache: false,
          },
        },
      ],
      stream: async function* (req): AsyncIterable<LlmStreamChunk> {
        llmRequests.push(req)
        yield { type: 'block_start', index: 0, blockType: 'text' }
        yield { type: 'text_delta', index: 0, text: 'Fusion兜底已收到！' }
        yield { type: 'block_stop', index: 0 }
        yield { type: 'message_stop', finishReason: FinishReason.STOP }
      },
    })

    const sentViaBililive: string[] = []
    class StubBililiveService extends Service {
      static readonly provide = 'bililive' as const
      constructor(ctx: Context) {
        super(ctx, 'bililive')
      }
      getRooms() {
        return [
          {
            id: REAL_BILILIVE_BOT_ID,
            roomId: ROOM_ID,
            mode: 'hybrid' as const,
            status: 'online' as const,
            activeSessionId: 'sess-hardening',
            onlineCount: 10,
            canSendDanmaku: true,
          },
        ]
      }
      async getActiveSession() {
        return { id: 'sess-hardening', startedAt: BASE_TIME_MS }
      }
      async sendDanmaku(_roomId: string, text: string) {
        sentViaBililive.push(text)
        return { ok: true }
      }
    }
    await kernel.mountRootChild(RootChildGroup.BUSINESS, StubBililiveService)

    const biliBot = new StubPlatformBot(kernel.root, BILILIVE_PLATFORM_KEY, REAL_BILILIVE_BOT_ID)
    kernel.root.protocol.registerBot(biliBot)

    const ConfiguredStudio = createLiveStudioServiceClass({ danmakuPacingMs: 0 })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio, {
      batcher: { enabled: false },
    })
    const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService

    await liveStudio.upsertInstantRule({
      name: '暗号秒回',
      eventType: InstantRuleEventType.DANMAKU,
      match: { keywords: ['暗号'] },
      actions: { danmakuTemplate: '对上暗号啦！', stopPropagation: true },
    })

    // 1. Instant rule with stopPropagation still handles matched danmaku without hitting fusion
    await kernel.root.runtime.dispatchInbound(
      makeDanmakuInbound({ messageId: 'dm-rule-hit', text: '!暗号测试' }),
    )
    expect(sentViaBililive).toEqual(['对上暗号啦！'])
    expect(llmRequests).toHaveLength(0)

    // 2. Non-matched danmaku MUST NOT be swallowed -> falls through next() to ctx.fusion!
    await kernel.root.runtime.dispatchInbound(
      makeDanmakuInbound({ messageId: 'dm-fusion-fallback', text: '!关闭攒批后请兜底' }),
    )
    await waitForCondition(() => biliBot.sentMessages.length >= 1)
    expect(llmRequests).toHaveLength(1)
    expect(biliBot.sentMessages[0]?.text).toContain('Fusion兜底已收到！')
  })

  it('serves /overlay/client.js with strict script-src self CSP, zero innerHTML, enforces WS/SSE connection limits & maxPayload backpressure', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(
      LIVE_STUDIO_PLUGIN_SHORT_NAME,
      LIVE_STUDIO_MIGRATIONS,
    )

    activeOverlayServer = new OverlayServer({
      db: kernel.root.db,
      now: () => BASE_TIME_MS,
      maxTotalConnections: 4,
      maxConnectionsPerToken: 2,
    })
    const app = activeOverlayServer.honoApp

    // 1. Verify /overlay/client.js static script headers and zero innerHTML
    const clientJsRes = await app.request('http://127.0.0.1/client.js')
    expect(clientJsRes.status).toBe(200)
    expect(clientJsRes.headers.get('Content-Type')).toContain('text/javascript')
    expect(clientJsRes.headers.get('Cache-Control')).toBe('no-store')
    expect(clientJsRes.headers.get('X-Content-Type-Options')).toBe('nosniff')
    const clientJsBody = await clientJsRes.text()
    expect(clientJsBody).toContain('elysia-overlay.')
    expect(clientJsBody).toContain('/events')
    expect(clientJsBody).toContain('EventSource')
    expect(clientJsBody).toContain('createElement')
    expect(clientJsBody).toContain('textContent')
    expect(clientJsBody).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/)

    // 2. Verify CSP has script-src 'self' (zero 'unsafe-inline' in script-src) and HTML loads /overlay/client.js
    const scriptSrcMatch = /script-src\s+([^;]+)/.exec(OVERLAY_CSP_HEADER)
    expect(scriptSrcMatch?.[1]?.trim()).toBe("'self'")
    expect(scriptSrcMatch?.[1]).not.toContain("'unsafe-inline'")

    const tokenA = await issueOverlayTokenRecord(
      kernel.root.db,
      { label: 'Token A', views: [...ALL_OVERLAY_VIEWS] },
      BASE_TIME_MS,
    )
    const tokenB = await issueOverlayTokenRecord(
      kernel.root.db,
      { label: 'Token B', views: [...ALL_OVERLAY_VIEWS] },
      BASE_TIME_MS,
    )
    const tokenC = await issueOverlayTokenRecord(
      kernel.root.db,
      { label: 'Token C', views: [...ALL_OVERLAY_VIEWS] },
      BASE_TIME_MS,
    )

    for (const view of ALL_OVERLAY_VIEWS) {
      const htmlRes = await app.request(`http://127.0.0.1/${view}?token=${tokenA.rawToken}`)
      expect(htmlRes.status).toBe(200)
      const csp = htmlRes.headers.get('Content-Security-Policy') ?? ''
      expect(csp).toContain("script-src 'self'")
      const viewScriptDirective = /script-src\s+([^;]+)/.exec(csp)?.[1] ?? ''
      expect(viewScriptDirective).not.toContain("'unsafe-inline'")
      const html = await htmlRes.text()
      expect(html).toContain(`<script src="${OVERLAY_CLIENT_SCRIPT_PATH}" defer></script>`)
      expect(html).not.toMatch(/<script\b[^>]*>[^<]+<\/script>/)
    }

    // 3. Enforce per-token limit (2) and global limit (4) across WS & SSE with HTTP 429
    const started = await startUpgradeTestServer(activeOverlayServer)
    activeHttpServer = started.server

    const wsA1 = await connectOverlayWs(started.port, OverlayViewKind.DANMAKU, tokenA.rawToken)
    const wsA2 = await connectOverlayWs(started.port, OverlayViewKind.SUBTITLE, tokenA.rawToken)
    expect(activeOverlayServer.connectedOverlays).toBe(2)

    // 3rd connection for tokenA -> HTTP 429 on both WS and SSE
    expect(
      await expectWsRejectedStatus(started.port, OverlayViewKind.JUKEBOX, tokenA.rawToken),
    ).toBe(429)
    const sseLimitPerToken = await app.request(
      `http://127.0.0.1/events?view=status&token=${tokenA.rawToken}`,
    )
    expect(sseLimitPerToken.status).toBe(429)

    // Fill global cap (4) using tokenB
    const wsB1 = await connectOverlayWs(started.port, OverlayViewKind.DANMAKU, tokenB.rawToken)
    const wsB2 = await connectOverlayWs(started.port, OverlayViewKind.STATUS, tokenB.rawToken)
    expect(activeOverlayServer.connectedOverlays).toBe(4)

    // 5th connection with fresh tokenC -> HTTP 429 on both WS and SSE
    expect(
      await expectWsRejectedStatus(started.port, OverlayViewKind.SUBTITLE, tokenC.rawToken),
    ).toBe(429)
    const sseLimitGlobal = await app.request(
      `http://127.0.0.1/events?view=subtitle&token=${tokenC.rawToken}`,
    )
    expect(sseLimitGlobal.status).toBe(429)

    // 4. Oversized inbound WS frame (> 4096 bytes) is disconnected by maxPayload guard
    const closeCodePromise = new Promise<number>((resolve) => {
      wsA1.once('close', (code) => resolve(code))
    })
    wsA1.send('x'.repeat(8_192))
    const oversizedCloseCode = await closeCodePromise
    expect(oversizedCloseCode).toBe(1009)

    wsA2.close()
    wsB1.close()
    wsB2.close()
    await waitForCondition(() => activeOverlayServer?.connectedOverlays === 0)

    // 5. Slow SSE consumer backpressure (desiredSize <= 0): unread stream is disconnected after slow drops
    const sseRes = await app.request(
      `http://127.0.0.1/events?view=subtitle&token=${tokenC.rawToken}`,
    )
    expect(sseRes.status).toBe(200)
    expect(activeOverlayServer.connectedOverlays).toBe(1)
    for (let i = 0; i < 4; i += 1) {
      activeOverlayServer.showSubtitle(`慢消费者压测帧 ${String(i)}`, 'happy')
    }
    expect(activeOverlayServer.connectedOverlays).toBe(0)
    await sseRes.body?.cancel()
  })

  it('synchronously interrupts all 3 channels via interruptRoom()/interruptAll(), catches rejected serialTail sinks, and sends interrupt:true on manual speak', async () => {
    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    const sentChunks: string[] = []
    const ttsCalls: Array<{ readonly text: string; readonly interrupt?: boolean }> = []
    let stopTtsCalls = 0
    let clearSubtitleCalls = 0
    const recordedErrors: Array<{
      readonly message: string
      readonly details?: Readonly<Record<string, unknown>>
    }> = []

    let shouldFailNextDanmaku = false
    let shouldThrowNextSubtitle = false
    const sinks: TriChannelSinks = {
      sendDanmaku: async (_roomId, chunk) => {
        if (shouldFailNextDanmaku) {
          shouldFailNextDanmaku = false
          throw new Error('simulated danmaku failure')
        }
        sentChunks.push(chunk)
      },
      applyEmotion: async () => {},
      showLive2dDisplay: async () => {},
      showSubtitleOverlay: () => {
        if (shouldThrowNextSubtitle) {
          shouldThrowNextSubtitle = false
          throw new Error('simulated sync subtitle overlay failure')
        }
      },
      clearSubtitleOverlay: () => {
        clearSubtitleCalls += 1
      },
      speakTts: async (params) => {
        ttsCalls.push({ text: params.text, interrupt: params.interrupt })
      },
      stopTts: async () => {
        stopTtsCalls += 1
      },
    }

    const dispatcher = new TriChannelOutputDispatcher({
      outputConfig: LiveStudioPluginConfig.parse({
        output: { danmakuMaxChars: 10, subtitleMinDurationMs: 2_000 },
      }).output,
      sinks,
      danmakuPacingMs: 500,
      scheduler,
      onWarning: (message, details) => {
        recordedErrors.push({ message, details })
      },
    })

    // Register a turn that splits into multiple paced danmaku chunks
    dispatcher.registerTurn('s-int', 't-int', ROOM_ID)
    dispatcher.onTextDelta('s-int', 't-int', '第一段很长的弹幕内容用来测试分片打断！')
    await Promise.resolve()
    await Promise.resolve()

    // First chunk sent immediately; remaining chunks are queued behind 500ms pacing timer
    expect(sentChunks).toHaveLength(1)
    const countBeforeInterrupt = sentChunks.length

    // Synchronously interrupt the room before pacing timer fires
    dispatcher.interruptRoom(ROOM_ID)
    expect(stopTtsCalls).toBe(1)
    expect(clearSubtitleCalls).toBe(1)

    // Subsequent text deltas on the interrupted turn MUST be ignored, and queued chunks MUST NEVER fire
    dispatcher.onTextDelta('s-int', 't-int', '被打断后的迟到文本。')
    scheduler.advanceBy(10_000)
    await dispatcher.onTurnEnd('s-int', 't-int')
    expect(sentChunks).toHaveLength(countBeforeInterrupt)

    // Rejected async sink AND sync throw inside dispatchSentence MUST be caught by serialTail.catch
    shouldFailNextDanmaku = true
    dispatcher.registerTurn('s-err', 't-err', ROOM_ID)
    dispatcher.onTextDelta('s-err', 't-err', '触发异步异常兜底。')
    await dispatcher.onTurnEnd('s-err', 't-err')
    expect(recordedErrors.some((entry) => entry.details?.channel === 'bililive.danmaku')).toBe(true)

    shouldThrowNextSubtitle = true
    dispatcher.registerTurn('s-err2', 't-err2', ROOM_ID)
    dispatcher.onTextDelta('s-err2', 't-err2', '触发同步异常兜底。')
    await dispatcher.onTurnEnd('s-err2', 't-err2')
    expect(recordedErrors.some((entry) => entry.message.includes('turn dispatch failed'))).toBe(
      true,
    )

    // Advance past danmaku pacing window before direct manual speak with interrupt: true
    scheduler.advanceBy(500)
    await dispatcher.dispatchDirect({
      roomId: ROOM_ID,
      text: '紧急插播通知',
      shouldSendDanmaku: true,
      interrupt: true,
    })
    expect(ttsCalls.at(-1)).toEqual({ text: '紧急插播通知', interrupt: true })
    expect(stopTtsCalls).toBe(2)

    dispatcher.interruptAll()
    expect(stopTtsCalls).toBe(3)
    dispatcher.dispose()

    // Verify LiveStudioService wires interruptRoom -> tts.stopCurrent() + tts.clearQueue()
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)

    let ttsStopCurrentCount = 0
    let ttsClearQueueCount = 0
    const serviceTtsCalls: Array<{ readonly text: string; readonly interrupt?: boolean }> = []
    class SpyTtsService extends Service {
      static readonly provide = 'tts' as const
      constructor(ctx: Context) {
        super(ctx, 'tts')
      }
      async speak(opts: { readonly text: string; readonly interrupt?: boolean }) {
        serviceTtsCalls.push({ text: opts.text, interrupt: opts.interrupt })
        return { utteranceId: 'u-1', queuedSentences: 1 }
      }
      stopCurrent() {
        ttsStopCurrentCount += 1
      }
      clearQueue() {
        ttsClearQueueCount += 1
      }
    }
    await kernel.mountRootChild(RootChildGroup.BUSINESS, SpyTtsService)

    const ConfiguredStudio = createLiveStudioServiceClass({ scheduler, danmakuPacingMs: 0 })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio)
    const liveStudio = kernel.root.get('liveStudio', true) as LiveStudioService

    await liveStudio.triggerManualSpeak({ text: '手动播报', roomId: ROOM_ID })
    expect(serviceTtsCalls[0]).toEqual({ text: '手动播报', interrupt: true })
    expect(ttsStopCurrentCount).toBe(1)
    expect(ttsClearQueueCount).toBe(1)

    liveStudio.interruptRoom(ROOM_ID)
    expect(ttsStopCurrentCount).toBe(2)
    expect(ttsClearQueueCount).toBe(2)
  })

  it('registers all 5 Mode B static ESM Studio MCP Apps with verified on-disk assets (zero inline script/style, zero innerHTML) and liveStudio/interrupt RPC', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)

    const registeredSlots: WebuiSlotRegistrationSeam[] = []
    const registeredApps: WebuiMcpAppRegistrationSeam[] = []
    const registeredRpcs = new Map<string, WebuiRpcMethodSpecSeam>()
    const registeredTables: string[] = []
    const mountedPublicPaths: string[] = []

    class MockWebuiService extends Service implements WebuiServiceSeam {
      static readonly provide = 'webui' as const
      constructor(ctx: Context) {
        super(ctx, 'webui')
      }
      registerSlot(slot: WebuiSlotRegistrationSeam) {
        registeredSlots.push(slot)
        return () => {
          const idx = registeredSlots.indexOf(slot)
          if (idx >= 0) registeredSlots.splice(idx, 1)
        }
      }
      registerMcpApp(app: WebuiMcpAppRegistrationSeam) {
        registeredApps.push(app)
        return () => {
          const idx = registeredApps.indexOf(app)
          if (idx >= 0) registeredApps.splice(idx, 1)
        }
      }
      registerRpc<TInput, TOutput>(spec: WebuiRpcMethodSpecSeam<TInput, TOutput>) {
        const key = `${spec.namespace}/${spec.method}`
        registeredRpcs.set(key, spec as WebuiRpcMethodSpecSeam)
        return () => {
          registeredRpcs.delete(key)
        }
      }
      registerExplorerTable(registration: { readonly table: string }) {
        registeredTables.push(registration.table)
        return () => {
          const idx = registeredTables.indexOf(registration.table)
          if (idx >= 0) registeredTables.splice(idx, 1)
        }
      }
      registerPublicApp(basePath: string) {
        mountedPublicPaths.push(basePath)
        return () => {
          const idx = mountedPublicPaths.indexOf(basePath)
          if (idx >= 0) mountedPublicPaths.splice(idx, 1)
        }
      }
    }

    const webuiFiber = await kernel.mountRootChild(RootChildGroup.BUSINESS, MockWebuiService)
    const ConfiguredStudio = createLiveStudioServiceClass({ danmakuPacingMs: 0 })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio)

    await waitForCondition(() => registeredApps.length === 5 && registeredSlots.length === 5)
    expect(mountedPublicPaths).toEqual(['/overlay'])
    expect(registeredRpcs.has('liveStudio/interrupt')).toBe(true)
    expect([...registeredTables].sort()).toEqual([
      'live_studio__instant_rules',
      'live_studio__overlay_tokens',
    ])

    const expectedAppIds = STUDIO_WORKSPACE_DESCRIPTORS.map((d) => d.mcpAppId)
    expect(registeredApps.map((a) => a.appId)).toEqual(expectedAppIds)
    expect(registeredSlots.map((s) => s.mcpAppId)).toEqual(expectedAppIds)

    // Verify EVERY registered MCP App asset on disk meets strict Mode B ESM CSP + zero innerHTML
    for (const app of registeredApps) {
      expect(app.pluginId).toBe(LIVE_STUDIO_PLUGIN_ID)
      expect(app.bundleMode).toBe('esm')
      expect(app.allowedRpcs.length).toBeGreaterThan(0)

      expect(app.entryHtml).toBeDefined()
      const entryPath = path.join(app.assetDir, app.entryHtml ?? '')
      await access(entryPath)
      const html = await readFile(entryPath, 'utf8')
      expect(html).toContain('<script type="module" src="./app.js"></script>')
      expect(html).toContain('<link rel="stylesheet" href="../shared/studio.css"')
      // Zero inline <script> body and zero inline <style> tags (Mode B CSP)
      expect(html).not.toMatch(/<script(?:\s+[^>]*)?>[\s\S]+?<\/script>/)
      expect(html).not.toContain('<style')

      const appJsPath = path.join(path.dirname(entryPath), 'app.js')
      await access(appJsPath)
      const appJs = await readFile(appJsPath, 'utf8')
      expect(appJs).toContain('../shared/bridge.js')
      expect(appJs).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/)

      // Every RPC target invoked by app.js MUST be explicitly whitelisted in app.allowedRpcs
      const rpcTargets = [...appJs.matchAll(/bridge\.callRpc\(\s*'([^']+)'/g)].map(
        (match) => match[1] ?? '',
      )
      expect(rpcTargets.length).toBeGreaterThan(0)
      for (const target of rpcTargets) {
        expect(app.allowedRpcs).toContain(target)
      }
    }

    // Verify strict cross-package RPC schema contracts for stage-mixer & jukebox MCP Apps
    const assetRoot = registeredApps[0]?.assetDir ?? ''
    const stageHtml = await readFile(path.join(assetRoot, 'stage-mixer', 'index.html'), 'utf8')
    const stageJs = await readFile(path.join(assetRoot, 'stage-mixer', 'app.js'), 'utf8')
    expect(stageHtml).toContain('id="vol-music" type="range" min="0" max="100" step="1"')
    expect(stageHtml).toContain('id="vol-voice" type="range" min="0" max="100" step="1"')
    expect(stageJs).toContain("bridge.callRpc('audio/setVolume', { channel: 'music', volume })")
    expect(stageJs).toContain("bridge.callRpc('audio/setVolume', { channel: 'voice', volume })")
    expect(stageJs).not.toContain("{ bus: 'music'")
    expect(stageJs).not.toContain("{ bus: 'voice'")
    expect(stageJs).not.toContain('audioState?.connected')
    expect(stageJs).toContain('Array.isArray(devicesRes?.items)')
    expect(stageJs).toContain('status?.interactionLocked === true')

    const stageApp = registeredApps.find((app) => app.appId === 'live-studio-stage-mixer')
    expect(stageApp?.allowedRpcs).toContain('live2d/rendererUrl')
    expect(stageApp?.allowedRpcs).not.toContain('live2d/applyWindow')

    const jukeboxApp = registeredApps.find((app) => app.appId === 'live-studio-jukebox')
    expect(jukeboxApp?.allowedRpcs).toContain('jukebox/updatePlaylist')
    expect(jukeboxApp?.allowedRpcs).toContain('jukebox/addPlaylistItem')
    expect(jukeboxApp?.allowedRpcs).toContain('jukebox/reorderPlaylistItems')
    expect(jukeboxApp?.allowedRpcs).toContain('jukebox/getMaskedSourceConfig')
    expect(jukeboxApp?.allowedRpcs).toContain('jukebox/updateSourceConfig')
    expect(jukeboxApp?.allowedRpcs).not.toContain('jukebox/setIdlePlaylist')

    const jukeboxHtml = await readFile(path.join(assetRoot, 'jukebox', 'index.html'), 'utf8')
    const jukeboxJs = await readFile(path.join(assetRoot, 'jukebox', 'app.js'), 'utf8')
    expect(jukeboxHtml).toContain('id="jb-target-playlist"')
    expect(jukeboxHtml).toContain('id="jb-block-target"')
    expect(jukeboxHtml).toContain('id="jb-block-mode"')
    expect(jukeboxHtml).not.toContain('<option value="user">')
    expect(jukeboxJs).toContain("bridge.callRpc('jukebox/updatePlaylist', {")
    expect(jukeboxJs).toContain("kind: 'idle'")
    expect(jukeboxJs).toContain('enabled: true')
    expect(jukeboxJs).not.toContain('jukebox/setIdlePlaylist')
    expect(jukeboxJs).toContain("bridge.callRpc('jukebox/reorder', { orderedIds })")
    expect(jukeboxJs).not.toContain('toPosition')
    expect(jukeboxJs).toContain("bridge.callRpc('jukebox/playNow', { id })")
    expect(jukeboxJs).not.toMatch(/jukebox\/playNow'[^)]*query/)
    expect(jukeboxJs).toContain("bridge.callRpc('jukebox/addPlaylistItem', {")
    expect(jukeboxJs).toContain(
      "target === 'song' ? { target: 'song', songId: value } : { target, matchMode, pattern: value }",
    )
    expect(jukeboxJs).not.toContain('{ kind, value }')

    // Verify shared bridge & stylesheet exist and meet Mode B safety contract
    const sharedDir = path.join(assetRoot, 'shared')
    const bridgeJs = await readFile(path.join(sharedDir, 'bridge.js'), 'utf8')
    const studioCss = await readFile(path.join(sharedDir, 'studio.css'), 'utf8')
    expect(bridgeJs).toContain('elysia:mcp-app:ready')
    expect(bridgeJs).toContain('elysia:mcp-app:init')
    expect(bridgeJs).toContain('rpc/call')
    expect(bridgeJs).toContain('MCP App sandbox MessagePort is not established')
    expect(bridgeJs).not.toContain("window.parent.postMessage(frame, '*')")
    expect(bridgeJs).not.toMatch(/innerHTML|outerHTML|insertAdjacentHTML/)
    expect(studioCss.length).toBeGreaterThan(0)

    // Disposing webui cleanly tears down all 5 MCP Apps, slots, RPCs, and public overlay mount
    await webuiFiber.dispose()
    expect(registeredApps).toHaveLength(0)
    expect(registeredSlots).toHaveLength(0)
    expect(registeredRpcs.size).toBe(0)
    expect(mountedPublicPaths).toHaveLength(0)
  })

  it('wires /overlay/live2d WebGL view with token-gated asset proxy, WS live frames, and WASM CSP', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)

    const pushListenerRef: { current: ((frame: Live2dOverlayPushFrameSeam) => void) | null } = {
      current: null,
    }
    const sampleState: Live2dOverlayStateSeam = {
      backend: 'webgl-preview',
      sdkAvailable: false,
      connected: true,
      clientCount: 0,
      model: {
        loaded: true,
        backend: 'webgl-preview',
        path: 'haru/haru.model3.json',
        expressions: ['smile'],
        motions: ['wave'],
        currentExpression: null,
        fps: 60,
        features: ['webgl2', 'lip-sync'],
        diagnostics: [],
      },
      assets: {
        relativeModelPath: 'haru/haru.model3.json',
        moc3RelPath: 'haru/haru.moc3',
        textureRelPaths: ['haru/tex.png'],
        expressionFiles: { smile: 'haru/smile.exp3.json' },
        motionFiles: {},
      },
      activeMotion: '',
      mouthOpenY: 0.2,
      transform: { scale: 1, offsetX: 0, offsetY: 0 },
      stage: {
        windX: 0,
        bgMode: 'transparent',
        bgColor: '#000000',
        bgAlpha: 0,
        bgImage: '',
        fpsOverlay: false,
      },
      interactionLocked: true,
      subtitle: null,
      updatedAt: BASE_TIME_MS,
    }

    class MockLive2dService extends Service implements Live2dServiceSeam {
      static readonly provide = 'live2d' as const
      readonly connected = true
      constructor(ctx: Context) {
        super(ctx, MockLive2dService.provide)
      }
      async applyEmotion(): Promise<void> {}
      async playMotion(): Promise<void> {}
      async showDisplay(): Promise<void> {}
      getWebglState(): Live2dOverlayStateSeam {
        return sampleState
      }
      subscribeState(listener: (frame: Live2dOverlayPushFrameSeam) => void) {
        pushListenerRef.current = listener
        return () => {
          pushListenerRef.current = null
        }
      }
      async serveWebglAsset(routePath: string): Promise<Response> {
        if (routePath === '/renderer.js') {
          return new Response('/* mock live2d renderer */', {
            status: 200,
            headers: { 'Content-Type': 'text/javascript; charset=utf-8' },
          })
        }
        if (routePath === '/assets/model/haru/tex.png') {
          return new Response(new Uint8Array([0x89, 0x50, 0x4e, 0x47]), {
            status: 200,
            headers: { 'Content-Type': 'image/png' },
          })
        }
        return new Response('Not Found', { status: 404 })
      }
    }

    await kernel.mountRootChild(RootChildGroup.BUSINESS, MockLive2dService)
    const ConfiguredStudio = createLiveStudioServiceClass({
      now: () => BASE_TIME_MS,
      danmakuPacingMs: 0,
    })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio)
    const studio = kernel.root.get('liveStudio') as LiveStudioService
    const overlayServer = studio.getOverlayServer()
    const app = overlayServer.honoApp

    const live2dToken = await studio.issueOverlayToken({
      label: 'OBS Live2D Avatar',
      views: [OverlayViewKind.LIVE2D],
    })
    const danmakuOnlyToken = await studio.issueOverlayToken({
      label: 'OBS Danmaku Only',
      views: [OverlayViewKind.DANMAKU],
    })

    // HTML document uses Live2D WASM-capable CSP and loads renderer.js + client.js with zero inline JS
    const htmlRes = await app.request(`http://127.0.0.1/live2d?token=${live2dToken.rawToken}`)
    expect(htmlRes.status).toBe(200)
    expect(htmlRes.headers.get('Content-Security-Policy')).toBe(OVERLAY_LIVE2D_CSP_HEADER)
    const html = await htmlRes.text()
    expect(html).toContain('<canvas id="live2d-canvas"')
    expect(html).toContain('data-base-path="/overlay/live2d" data-embed="1"')
    expect(html).toContain(`<script src="${OVERLAY_LIVE2D_SCRIPT_PATH}" defer></script>`)
    expect(html).toContain(`<script src="${OVERLAY_CLIENT_SCRIPT_PATH}" defer></script>`)
    expect(html).not.toMatch(/<script\b[^>]*>[^<]+<\/script>/)

    // Renderer script is served cleanly; protected assets require live2d token & reject traversal
    const rendererRes = await app.request('http://127.0.0.1/live2d/renderer.js')
    expect(rendererRes.status).toBe(200)
    expect(await rendererRes.text()).toContain('mock live2d renderer')

    const noTokenAsset = await app.request('http://127.0.0.1/live2d/assets/model/haru/tex.png')
    expect(noTokenAsset.status).toBe(401)
    const wrongViewAsset = await app.request(
      `http://127.0.0.1/live2d/assets/model/haru/tex.png?token=${danmakuOnlyToken.rawToken}`,
    )
    expect(wrongViewAsset.status).toBe(403)
    const traversalAsset = await app.request(
      `http://127.0.0.1/live2d/assets/model/haru/..%2f..%2fsecret.png?token=${live2dToken.rawToken}`,
    )
    expect(traversalAsset.status).toBe(403)
    const okAsset = await app.request(
      `http://127.0.0.1/live2d/assets/model/haru/tex.png?token=${live2dToken.rawToken}`,
    )
    expect(okAsset.status).toBe(200)
    expect(okAsset.headers.get('Content-Type')).toBe('image/png')

    // Live WS stream receives initial snapshot + incremental lipSync push frames
    const started = await startUpgradeTestServer(overlayServer)
    activeHttpServer = started.server
    const ws = await connectOverlayWs(started.port, OverlayViewKind.LIVE2D, live2dToken.rawToken)
    const receivedFrames: Array<Record<string, unknown>> = []
    ws.on('message', (raw) => {
      receivedFrames.push(JSON.parse(String(raw)) as Record<string, unknown>)
    })
    expect(pushListenerRef.current).not.toBeNull()
    pushListenerRef.current?.({ type: 'lipSync', mouthOpenY: 0.78, ts: BASE_TIME_MS + 50 })
    await waitForCondition(() => receivedFrames.some((frame) => frame.type === 'live2d.lipSync'))
    const lipFrame = receivedFrames.find((frame) => frame.type === 'live2d.lipSync')
    expect(lipFrame?.payload).toMatchObject({ type: 'lipSync', mouthOpenY: 0.78 })
    ws.close()
  })

  it('sweeps expired overlay WS and SSE sessions (WS 4001 + SSE revoked) and stops client reconnects', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(
      LIVE_STUDIO_PLUGIN_SHORT_NAME,
      LIVE_STUDIO_MIGRATIONS,
    )

    let currentNowMs = BASE_TIME_MS
    activeOverlayServer = new OverlayServer({
      db: kernel.root.db,
      now: () => currentNowMs,
      expirySweepIntervalMs: 0,
    })

    // Client script contains 401/403 probe & SSE revoked termination guard
    const clientJsRes = await activeOverlayServer.honoApp.request('http://127.0.0.1/client.js')
    const clientJs = await clientJsRes.text()
    expect(clientJs).toContain('probeOverlayAuthStatus')
    expect(clientJs).toContain("source.addEventListener('revoked'")
    expect(clientJs).toContain('res.status === 401 || res.status === 403')

    const expiring = await issueOverlayTokenRecord(
      kernel.root.db,
      {
        label: 'Short-Lived Token',
        views: [OverlayViewKind.STATUS],
        expiresAt: BASE_TIME_MS + 5_000,
      },
      BASE_TIME_MS,
    )

    const started = await startUpgradeTestServer(activeOverlayServer)
    activeHttpServer = started.server
    const ws = await connectOverlayWs(started.port, OverlayViewKind.STATUS, expiring.rawToken)
    const wsClosePromise = new Promise<number>((resolve) => {
      ws.once('close', (code) => resolve(code))
    })

    const sseRes = await activeOverlayServer.honoApp.request(
      `http://127.0.0.1/events?view=status&token=${expiring.rawToken}`,
    )
    expect(sseRes.status).toBe(200)
    const reader = sseRes.body?.getReader()
    expect(reader).toBeDefined()
    const firstChunk = await reader?.read()
    expect(new TextDecoder().decode(firstChunk?.value)).toContain('event: hello')
    expect(activeOverlayServer.connectedOverlays).toBe(2)

    // Before expiry: sweep closes 0 connections
    currentNowMs = BASE_TIME_MS + 4_999
    expect(activeOverlayServer.sweepExpiredConnections()).toBe(0)
    expect(activeOverlayServer.connectedOverlays).toBe(2)

    // At expiry: sweep closes both WS (code 4001) and SSE (event: revoked)
    currentNowMs = BASE_TIME_MS + 5_000
    expect(activeOverlayServer.sweepExpiredConnections()).toBe(2)
    expect(await wsClosePromise).toBe(OVERLAY_WS_CLOSE_REVOKED)
    const revokedChunk = await reader?.read()
    expect(new TextDecoder().decode(revokedChunk?.value)).toContain('event: revoked')
    expect(activeOverlayServer.connectedOverlays).toBe(0)
  })

  it('synthesizes fallback botId when adapter-bililive is absent and scopes interruptRoom TTS to active room', async () => {
    // 1. Room-scoped interruptRoom preserves another room's active TTS
    const scheduler = new DeterministicTestScheduler(BASE_TIME_MS)
    let stopTtsCalls = 0
    const spokenTexts: string[] = []
    const sinks: TriChannelSinks = {
      sendDanmaku: async () => {},
      applyEmotion: async () => {},
      showLive2dDisplay: async () => {},
      showSubtitleOverlay: () => {},
      clearSubtitleOverlay: () => {},
      speakTts: async ({ text }) => {
        spokenTexts.push(text)
      },
      stopTts: async () => {
        stopTtsCalls += 1
      },
    }
    const dispatcher = new TriChannelOutputDispatcher({
      outputConfig: LiveStudioPluginConfig.parse({}).output,
      sinks,
      danmakuPacingMs: 0,
      scheduler,
    })

    await dispatcher.dispatchDirect({ roomId: 'room-B', text: 'B房间正在播报。' })
    expect(spokenTexts).toEqual(['B房间正在播报。'])
    dispatcher.interruptRoom('room-A')
    expect(stopTtsCalls).toBe(0)
    dispatcher.interruptRoom('room-B')
    expect(stopTtsCalls).toBe(1)
    dispatcher.dispose()

    // 2. Synthetic botId fallback when adapter-bililive is unmounted
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, LlmService)
    await kernel.mountRootChild(RootChildGroup.BUSINESS, AgentService, {
      loopConfig: { defaultModel: TEST_MODEL_ID },
    })

    const seenSessions: string[] = []
    kernel.root.llm.registerProvider({
      id: 'mock',
      displayName: 'Mock Provider',
      listModels: () => [
        {
          id: TEST_MODEL_ID,
          providerId: 'mock',
          displayName: 'Mock',
          capabilities: {
            contextWindow: 8192,
            maxOutputTokens: 1024,
            supportsVision: false,
            supportsTools: true,
            supportsThinking: false,
            supportsPromptCache: false,
          },
        },
      ],
      stream: (req: LlmStreamRequest): AsyncIterable<LlmStreamChunk> => {
        if (typeof req.metadata?.sessionId === 'string') {
          seenSessions.push(req.metadata.sessionId)
        }
        return (async function* () {
          yield { type: 'block_start', index: 0, blockType: 'text' }
          yield { type: 'text_delta', index: 0, text: '无适配器也能回复！' }
          yield { type: 'block_stop', index: 0 }
          yield { type: 'message_stop', finishReason: FinishReason.STOP }
        })()
      },
    })

    const ConfiguredStudio = createLiveStudioServiceClass({
      scheduler,
      danmakuPacingMs: 0,
    })
    await kernel.mountRootChild(RootChildGroup.BUSINESS, ConfiguredStudio, {
      persona: { agentModelId: TEST_MODEL_ID },
      batcher: { enabled: true, quietMs: 300, maxWaitMs: 1_000 },
    })

    // Emit a non-danmaku event with NO adapter-bililive mounted and NO botId field
    ;(kernel.root.emit as (name: string, payload: unknown) => void)('bililive/superchat', {
      eventId: 'sc-no-adapter-1',
      roomId: '777888',
      message: '测试无适配器兜底',
      priceFen: 3000,
      viewer: {
        userId: 'u-sc-1',
        viewerNo: 1,
        name: 'SC观众',
        guardLevel: 0,
        isAdmin: false,
        isAnchor: false,
      },
    })
    await waitForCondition(() => seenSessions.length >= 1)
    const createdSession = await kernel.root.agent.findLatestSession('live:bililive:777888:idle')
    expect(createdSession).not.toBeNull()
    expect(createdSession?.botId).toBe('live-studio:777888')
  })
})

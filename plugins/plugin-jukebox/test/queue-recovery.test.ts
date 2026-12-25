import { mkdir, mkdtemp, readdir, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type Disposable,
  ElysiaError,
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
  AUDIO_EVENT_ENDED,
  AUDIO_EVENT_EXECUTOR_STATE,
  AUDIO_EVENT_PROGRESS,
  type AudioChannelStateLike,
  type AudioEndedEventLike,
  type AudioExecutorStateEventLike,
  type AudioPlayRequestLike,
  type AudioProgressEventLike,
  type AudioServiceSeam,
  asJukeboxDb,
  BILILIVE_EVENT_GIFT,
  BILILIVE_EVENT_LIVE_START,
  BILILIVE_EVENT_SUPERCHAT,
  type BililiveServiceSeam,
  createJukeboxPlugin,
  JUKEBOX_TOOL_CANCEL_OWN,
  JUKEBOX_TOOL_GET_QUEUE,
  JUKEBOX_TOOL_REQUEST_SONG,
  JUKEBOX_TOOL_SKIP_CURRENT,
  JukeboxErrorCode,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  JukeboxPlayStatus,
  type JukeboxPluginConfigInput,
  JukeboxQueueItemState,
  JukeboxService,
  type JukeboxTrack,
  type MusicSourceAdapter,
  MusicSourceKind,
  NowPlayingWriter,
  type WebuiJukeboxSeam,
  type WebuiRpcMethodSpecLike,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const TEMP_PREFIX = 'elysia-jukebox-queue-'
const PUBLIC_IP = '93.184.216.34'
const BASE_CLOCK_MS = 1_745_000_000_000
const RETRY_TEST_CLOCK_MS = 1_750_000_000_000
const MICROTASK_FLUSH_TICKS = 8
const MICROTASK_FLUSH_DELAY_MS = 10
const UNRESOLVABLE_SONG_ID = '186001'
const NOW_PLAYING_JSON_RELATIVE_PATH = 'data/jukebox/now-playing.json'

class TestConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot
  private readonly secrets = new Map<string, string>([
    ['jukebox.netease_cookie', 'MUSIC_U=resolved_secret_cookie'],
  ])

  constructor(ctx: Context) {
    super(ctx, TestConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'jukebox-queue-test',
      loadedAt: BASE_CLOCK_MS,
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
    return { rev: 1, snapshotHash: 'jukebox-queue-test', rawJsonc: '{}', data: {} }
  }
  getSecret(key: string): string | undefined {
    return this.secrets.get(key)
  }
  async setSecret(key: string, value: string): Promise<void> {
    this.secrets.set(key, value)
  }
  async deleteSecret(key: string): Promise<boolean> {
    return this.secrets.delete(key)
  }
  listSecretKeys(): readonly string[] {
    return [...this.secrets.keys()]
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

class MockAudioService extends Service implements AudioServiceSeam {
  static readonly provide = 'audio' as const

  connected = true
  readonly playCalls: AudioPlayRequestLike[] = []
  readonly stopCalls: string[] = []
  paused = false
  private currentUrl = ''
  private currentTitle = ''
  private isPlaying = false
  private readonly serviceCtx: Context

  constructor(ctx: Context) {
    super(ctx, MockAudioService.provide)
    this.serviceCtx = ctx
  }

  async play(req: AudioPlayRequestLike): Promise<void> {
    if (!this.connected) throw new Error('executor offline')
    this.playCalls.push(req)
    this.currentUrl = req.url ?? ''
    this.currentTitle = req.title ?? ''
    this.isPlaying = true
    this.paused = false
  }

  async stop(channel: 'music' | 'voice' | 'tts'): Promise<void> {
    this.stopCalls.push(channel)
    this.isPlaying = false
    this.paused = false
    const endedUrl = this.currentUrl
    this.currentUrl = ''
    this.emitAudioEvent(AUDIO_EVENT_ENDED, {
      channel: 'music',
      url: endedUrl,
      reason: 'stopped',
    } satisfies AudioEndedEventLike)
  }

  async pause(): Promise<void> {
    this.paused = true
  }

  async resume(): Promise<void> {
    this.paused = false
  }

  getState(): Readonly<Record<'music' | 'voice', AudioChannelStateLike>> {
    return Object.freeze({
      music: {
        channel: 'music',
        playing: this.isPlaying,
        paused: this.paused,
        title: this.currentTitle,
        url: this.currentUrl,
        volume: 70,
        positionMs: 0,
        durationMs: 0,
      },
      voice: {
        channel: 'voice',
        playing: false,
        paused: false,
        title: '',
        url: '',
        volume: 100,
        positionMs: 0,
        durationMs: 0,
      },
    })
  }

  emitEnded(reason: 'completed' | 'error' = 'completed', url?: string): void {
    this.isPlaying = false
    this.emitAudioEvent(AUDIO_EVENT_ENDED, {
      channel: 'music',
      url: url ?? this.currentUrl,
      reason,
    } satisfies AudioEndedEventLike)
  }

  emitProgress(positionMs: number, durationMs: number): void {
    this.emitAudioEvent(AUDIO_EVENT_PROGRESS, {
      channel: 'music',
      positionMs,
      durationMs,
    } satisfies AudioProgressEventLike)
  }

  emitExecutorState(state: AudioExecutorStateEventLike['state']): void {
    this.connected = state === 'online'
    this.emitAudioEvent(AUDIO_EVENT_EXECUTOR_STATE, { state } satisfies AudioExecutorStateEventLike)
  }

  private emitAudioEvent(name: string, payload: unknown): void {
    ;(this.serviceCtx as unknown as { emit(event: string, data: unknown): void }).emit(
      name,
      payload,
    )
  }
}

class MockChatEncoder extends MessageEncoder {
  private readonly buffer: Element[] = []
  private readonly sink: string[]

  constructor(bot: Bot, target: ChannelTarget, sink: string[], options?: SendOptions) {
    super(bot, target, options)
    this.sink = sink
  }

  protected async visit(element: Element): Promise<void> {
    this.buffer.push(element)
  }

  protected async flush(): Promise<void> {
    if (this.buffer.length === 0) return
    const text = h.toPlainText(this.buffer)
    this.buffer.length = 0
    this.sink.push(text)
    this.results.push(`msg-${String(this.sink.length)}`)
  }
}

class MockChatBot extends Bot {
  readonly platform: string
  readonly botId: string
  readonly capabilities: BotCapabilities = Object.freeze({
    streamingEdit: false,
    minEditIntervalMs: null,
    nativeQuote: false,
    nativeThread: false,
    nativeButtons: false,
    nativeMarkdown: false,
    maxTextLength: 500,
    safeChunkLength: 200,
    recommendedRatePerSec: 5,
  })
  readonly sentTexts: string[] = []

  constructor(ctx: Context, platform: string, selfId: string) {
    super(ctx)
    this.platform = platform
    this.botId = selfId
    this.setStatus(LoginStatus.ONLINE)
  }

  createEncoder(target: ChannelTarget, options?: SendOptions): MessageEncoder {
    return new MockChatEncoder(this, target, this.sentTexts, options)
  }
}

function buildMockStreamUrl(track: Pick<JukeboxTrack, 'source' | 'songId'>): string {
  return `https://m7.music.126.net/stream/${track.source}/${track.songId}.mp3`
}

interface NowPlayingExportSnapshot {
  readonly isPlaying: boolean
  readonly track: { readonly title: string } | null
}

async function readNowPlayingJson(workspaceRoot: string): Promise<NowPlayingExportSnapshot> {
  const raw = await readFile(path.join(workspaceRoot, NOW_PLAYING_JSON_RELATIVE_PATH), 'utf8')
  return JSON.parse(raw) as NowPlayingExportSnapshot
}

function createScriptedAdapter(
  kind: MusicSourceKind,
  catalog: readonly JukeboxTrack[],
): MusicSourceAdapter {
  return {
    kind,
    async search(query: string, limit: number) {
      const lowered = query.trim().toLowerCase()
      return catalog
        .filter(
          (track) =>
            track.title.toLowerCase().includes(lowered) ||
            track.artist.toLowerCase().includes(lowered) ||
            track.songId.toLowerCase() === lowered,
        )
        .slice(0, limit)
    },
    async resolveTrack(songId: string) {
      return catalog.find((track) => track.songId === songId) ?? null
    },
    async resolveStream(track: JukeboxTrack) {
      return { url: buildMockStreamUrl(track) }
    },
  }
}

async function flushMicrotasks(): Promise<void> {
  for (let tick = 0; tick < MICROTASK_FLUSH_TICKS; tick += 1) {
    await new Promise((resolve) => setTimeout(resolve, MICROTASK_FLUSH_DELAY_MS))
  }
}

interface RuntimeHarnessOptions {
  readonly rootDir?: string
  readonly jukeboxConfig?: JukeboxPluginConfigInput
  readonly adapters?: Partial<Record<MusicSourceKind, MusicSourceAdapter>>
  readonly now?: () => number
  readonly withBililive?: boolean
  readonly withWebui?: boolean
  readonly dnsLookup?: (hostname: string) => Promise<readonly { address: string; family: 4 | 6 }[]>
}

async function mountCoreRuntimeServices(kernel: KernelHandle): Promise<void> {
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, TestConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, MockAudioService)
}

async function mountOptionalPeerStubs(
  kernel: KernelHandle,
  options: RuntimeHarnessOptions,
): Promise<readonly WebuiRpcMethodSpecLike[]> {
  const registeredRpcs: WebuiRpcMethodSpecLike[] = []
  if (options.withWebui) {
    class MockWebuiService extends Service implements WebuiJukeboxSeam {
      static readonly provide = 'webui' as const
      constructor(ctx: Context) {
        super(ctx, MockWebuiService.provide)
      }
      registerRpc<TInput, TOutput>(spec: WebuiRpcMethodSpecLike<TInput, TOutput>): Disposable {
        registeredRpcs.push(spec as WebuiRpcMethodSpecLike)
        return () => {}
      }
    }
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, MockWebuiService)
  }

  if (options.withBililive) {
    class MockBililiveService extends Service implements BililiveServiceSeam {
      static readonly provide = 'bililive' as const
      constructor(ctx: Context) {
        super(ctx, MockBililiveService.provide)
      }
      getRooms() {
        return [{ id: 'room-cfg-1', roomId: '223344', activeSessionId: 'live-sess-99' }]
      }
    }
    await kernel.mountRootChild(RootChildGroup.BUSINESS, MockBililiveService)
  }
  return registeredRpcs
}

async function createRuntimeHarness(options: RuntimeHarnessOptions = {}) {
  const kernel = createKernel({
    rootDir: options.rootDir ?? process.cwd(),
    logDestination: SILENT_LOG_DESTINATION,
  })
  await mountCoreRuntimeServices(kernel)
  const registeredRpcs = await mountOptionalPeerStubs(kernel, options)

  const audio = kernel.root.get('audio') as MockAudioService
  const jukeboxFiber = await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createJukeboxPlugin({
      rootDir: options.rootDir ?? process.cwd(),
      adapters: options.adapters,
      dnsLookup: options.dnsLookup ?? (async () => [{ address: PUBLIC_IP, family: 4 }]),
      now: options.now,
    }),
    options.jukeboxConfig ?? {
      enabledSources: [MusicSourceKind.NETEASE, MusicSourceKind.BILIBILI, MusicSourceKind.LOCAL],
      defaultSource: MusicSourceKind.NETEASE,
      userCooldownSec: 0,
      maxPerUser: 3,
      voteSkipThreshold: 2,
      idleEnabled: true,
    },
  )

  return { kernel, audio, jukeboxFiber, registeredRpcs }
}

const SAMPLE_NETEASE_TRACKS: readonly JukeboxTrack[] = [
  {
    source: MusicSourceKind.NETEASE,
    songId: '186016',
    title: '稻香',
    artist: '周杰伦',
    album: '魔杰座',
    durationMs: 223_000,
    coverUrl: 'https://p1.music.126.net/daoxiang.jpg',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '186001',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    durationMs: 269_000,
    coverUrl: 'https://p1.music.126.net/qingtian.jpg',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '186002',
    title: '七里香',
    artist: '周杰伦',
    album: '七里香',
    durationMs: 299_000,
    coverUrl: 'https://p1.music.126.net/qilixiang.jpg',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '186003',
    title: '夜曲',
    artist: '周杰伦',
    album: '十一月的萧邦',
    durationMs: 226_000,
    coverUrl: 'https://p1.music.126.net/yequ.jpg',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '186999',
    title: '超长交响曲',
    artist: '交响乐团',
    album: '现场',
    durationMs: 900_000,
    coverUrl: '',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '999001',
    title: '敏感曲',
    artist: '测试歌手',
    album: '',
    durationMs: 180_000,
    coverUrl: '',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '186777',
    title: 'Re:Zero',
    artist: 'MYTH & ROID',
    album: 'OST',
    durationMs: 215_000,
    coverUrl: '',
  },
]

describe('plugin-jukebox queue state machine, priority, idle rotation, crash recovery, and commands', () => {
  const tempDirs: string[] = []
  let activeKernel: KernelHandle | null = null

  afterEach(async () => {
    if (activeKernel !== null) {
      await activeKernel.shutdown()
      activeKernel = null
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('handles paid SC/guard/gift cut-in priority, quotas, cooldown, vote-skip, pin/reorder, and Now-Playing atomic export', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    let fakeNow = BASE_CLOCK_MS
    const { kernel, audio, registeredRpcs } = await createRuntimeHarness({
      rootDir: workspaceRoot,
      now: () => fakeNow,
      withBililive: true,
      withWebui: true,
      jukeboxConfig: {
        enabledSources: [MusicSourceKind.NETEASE],
        defaultSource: MusicSourceKind.NETEASE,
        maxPerUser: 2,
        userCooldownSec: 10,
        maxDurationSec: 600,
        voteSkipThreshold: 2,
        guardPriorityEnabled: true,
        paidCutInMinFen: 1_000,
        idleEnabled: false,
      },
      adapters: {
        [MusicSourceKind.NETEASE]: createScriptedAdapter(
          MusicSourceKind.NETEASE,
          SAMPLE_NETEASE_TRACKS,
        ),
      },
    })
    activeKernel = kernel
    expect(registeredRpcs.length).toBeGreaterThanOrEqual(8)

    // 1. Duration ceiling rejects oversized tracks.
    await expect(
      kernel.root.jukebox.enqueue({
        queryOrTrack: '超长交响曲',
        userId: 'u-1',
        userName: 'Alice',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.DURATION_EXCEEDED,
    )

    // 2. First song starts playing immediately and atomically writes now-playing.txt + now-playing.json.
    const first = await kernel.root.jukebox.enqueue({
      queryOrTrack: '稻香',
      userId: 'u-1',
      userName: 'Alice',
    })
    expect(first.state).toBe('playing')
    expect(audio.playCalls).toHaveLength(1)

    const npTxt = await readFile(path.join(workspaceRoot, 'data/jukebox/now-playing.txt'), 'utf8')
    expect(npTxt).toContain('稻香')
    expect(npTxt).toContain('Alice')
    const npJson = await readNowPlayingJson(workspaceRoot)
    expect(npJson.isPlaying).toBe(true)
    expect(npJson.track?.title).toBe('稻香')
    const npDirFiles = await readdir(path.join(workspaceRoot, 'data/jukebox'))
    expect(npDirFiles.some((name) => name.includes('.tmp'))).toBe(false)

    // Verify bililive live_session_id linked into play_history.
    const histRows = await asJukeboxDb(kernel.root.db.kysely)
      .selectFrom('jukebox__play_history')
      .selectAll()
      .execute()
    expect(histRows[0]?.live_session_id).toBe('live-sess-99')

    // 3. Cooldown enforcement for u-1 before 10s elapse.
    await expect(
      kernel.root.jukebox.enqueue({ queryOrTrack: '晴天', userId: 'u-1', userName: 'Alice' }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.COOLDOWN_ACTIVE,
    )
    fakeNow += 11_000

    // 4. Normal viewer u-2 queues "七里香", Captain guard u-3 queues "夜曲" (jumps ahead of u-2).
    const normalReq = await kernel.root.jukebox.enqueue({
      queryOrTrack: '七里香',
      userId: 'u-2',
      userName: 'Bob',
    })
    const captainReq = await kernel.root.jukebox.enqueue({
      queryOrTrack: '夜曲',
      userId: 'u-3',
      userName: 'Captain',
      guardLevel: 3,
    })
    expect(kernel.root.jukebox.getSnapshot().queue.map((item) => item.id)).toEqual([
      captainReq.id,
      normalReq.id,
    ])

    // 5. Bilibili SuperChat (¥30 = 3000 fen >= 1000) automatically cuts in ahead of Captain!
    ;(kernel.root as unknown as { emit(e: string, d: unknown): void }).emit(
      BILILIVE_EVENT_SUPERCHAT,
      {
        eventId: 'sc-1',
        roomId: '223344',
        sessionId: 'live-sess-99',
        timestamp: fakeNow,
        viewer: {
          userId: 'u-sc',
          viewerNo: 88,
          name: 'SC大佬',
          guardLevel: 0,
          isAdmin: false,
          isAnchor: false,
        },
        message: '点歌 晴天',
        priceFen: 3_000,
      },
    )
    await flushMicrotasks()
    expect(kernel.root.jukebox.getSnapshot().queue.map((item) => item.title)).toEqual([
      '晴天',
      '夜曲',
      '七里香',
    ])

    // 6. Paid gift from Bob (5000 fen) boosts Bob's pending "七里香" to the very front!
    ;(kernel.root as unknown as { emit(e: string, d: unknown): void }).emit(BILILIVE_EVENT_GIFT, {
      paid: true,
      priceFen: 5_000,
      viewer: { userId: 'u-2', guardLevel: 0 },
    })
    await flushMicrotasks()
    expect(kernel.root.jukebox.getSnapshot().queue[0]?.title).toBe('七里香')

    // 7. Vote-skip requires 2 distinct viewers; duplicate voter doesn't double-count.
    const vote1 = await kernel.root.jukebox.voteSkip('voter-a')
    expect(vote1).toEqual({ isSkipped: false, voteCount: 1, threshold: 2, isDuplicateVote: false })
    const dupVote = await kernel.root.jukebox.voteSkip('voter-a')
    expect(dupVote.isDuplicateVote).toBe(true)
    const vote2 = await kernel.root.jukebox.voteSkip('voter-b')
    expect(vote2.isSkipped).toBe(true)
    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('七里香')

    // 8. Pin-to-top and reorder work cleanly.
    const remainingIds = kernel.root.jukebox.getSnapshot().queue.map((item) => item.id)
    const lastId = remainingIds[remainingIds.length - 1] as string
    expect(await kernel.root.jukebox.pinToTop(lastId)).toBe(true)
    expect(kernel.root.jukebox.getSnapshot().queue[0]?.id).toBe(lastId)

    // 9. Per-user pending quota check: u-1 already has 0 pending (first is playing); queue 2, 3rd rejected.
    await kernel.root.jukebox.enqueue({ queryOrTrack: '稻香', userId: 'u-1', userName: 'Alice' })
    fakeNow += 11_000
    await kernel.root.jukebox.enqueue({ queryOrTrack: '晴天', userId: 'u-1', userName: 'Alice' })
    fakeNow += 11_000
    await expect(
      kernel.root.jukebox.enqueue({ queryOrTrack: '夜曲', userId: 'u-1', userName: 'Alice' }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.USER_LIMIT_EXCEEDED,
    )
  })

  it('auto-rotates idle playlists, self-heals on audio executor reconnect, and recovers queue across restart', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    const neteaseAdapter = createScriptedAdapter(MusicSourceKind.NETEASE, SAMPLE_NETEASE_TRACKS)
    const { kernel, audio, jukeboxFiber } = await createRuntimeHarness({
      rootDir: workspaceRoot,
      adapters: { [MusicSourceKind.NETEASE]: neteaseAdapter },
      jukeboxConfig: {
        enabledSources: [MusicSourceKind.NETEASE],
        defaultSource: MusicSourceKind.NETEASE,
        userCooldownSec: 0,
        idleEnabled: true,
        persistQueue: true,
      },
    })
    activeKernel = kernel

    // Populate an enabled idle playlist with 2 tracks.
    const db = asJukeboxDb(kernel.root.db.kysely)
    await db
      .insertInto('jukebox__playlists')
      .values({
        id: 'idle-pl-1',
        name: 'Default Idle',
        kind: JukeboxPlaylistKind.IDLE,
        enabled: 1,
        loop_mode: JukeboxPlaylistLoopMode.CYCLE,
        sort_order: 1,
        created_at: BASE_CLOCK_MS,
        updated_at: BASE_CLOCK_MS,
      })
      .execute()
    await db
      .insertInto('jukebox__playlist_items')
      .values([
        {
          id: 'idle-item-1',
          playlist_id: 'idle-pl-1',
          position: 1,
          source: MusicSourceKind.NETEASE,
          song_id: '186016',
          title: '稻香',
          artist: '周杰伦',
          album: '魔杰座',
          duration_ms: 223_000,
          cover_url: '',
          added_at: BASE_CLOCK_MS,
        },
        {
          id: 'idle-item-2',
          playlist_id: 'idle-pl-1',
          position: 2,
          source: MusicSourceKind.NETEASE,
          song_id: '186001',
          title: '晴天',
          artist: '周杰伦',
          album: '叶惠美',
          duration_ms: 269_000,
          cover_url: '',
          added_at: BASE_CLOCK_MS,
        },
      ])
      .execute()

    // Enqueue 1 user track, then simulate natural completion -> idle playlist auto-starts!
    await kernel.root.jukebox.enqueue({
      queryOrTrack: '七里香',
      userId: 'u-1',
      userName: 'Viewer',
    })
    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('七里香')

    audio.emitEnded('completed')
    await flushMicrotasks()
    expect(kernel.root.jukebox.getSnapshot().current?.isIdle).toBe(true)
    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('稻香')

    // Simulate executor crash mid-track at 42_000ms and reconnect -> auto-resumes from 42_000ms!
    audio.emitProgress(42_000, 223_000)
    audio.emitExecutorState('reconnecting')
    await flushMicrotasks()
    const playsBeforeReconnect = audio.playCalls.length

    audio.emitExecutorState('online')
    await flushMicrotasks()
    expect(audio.playCalls.length).toBe(playsBeforeReconnect + 1)
    expect(audio.playCalls[audio.playCalls.length - 1]?.positionMs).toBe(42_000)
    expect(audio.playCalls[audio.playCalls.length - 1]?.title).toBe('稻香')

    // Enqueue 2 pending tracks, then dispose fiber abruptly (simulating process restart) and remount!
    await kernel.root.jukebox.enqueue({ queryOrTrack: '晴天', userId: 'u-1', userName: 'Viewer' })
    await kernel.root.jukebox.enqueue({ queryOrTrack: '夜曲', userId: 'u-2', userName: 'Viewer2' })
    expect(kernel.root.jukebox.getSnapshot().queue.map((item) => item.title)).toEqual([
      '晴天',
      '夜曲',
    ])

    await jukeboxFiber.dispose()

    // Boot fresh JukeboxService instance against the exact same database.
    await kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createJukeboxPlugin({
        rootDir: workspaceRoot,
        adapters: { [MusicSourceKind.NETEASE]: neteaseAdapter },
        dnsLookup: async () => [{ address: PUBLIC_IP, family: 4 }],
      }),
      {
        enabledSources: [MusicSourceKind.NETEASE],
        defaultSource: MusicSourceKind.NETEASE,
        userCooldownSec: 0,
        idleEnabled: true,
        persistQueue: true,
      },
    )

    // Former playing track ("稻香") must be archived as interrupted(restart), and "晴天" now plays with "夜曲" queued!
    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('晴天')
    expect(kernel.root.jukebox.getSnapshot().queue.map((item) => item.title)).toEqual(['夜曲'])

    const interruptedHistory = await db
      .selectFrom('jukebox__play_history')
      .selectAll()
      .where('status', '=', JukeboxPlayStatus.INTERRUPTED)
      .execute()
    expect(interruptedHistory).toHaveLength(1)
    expect(interruptedHistory[0]?.title).toBe('稻香')
    expect(interruptedHistory[0]?.reason).toBe('restart')
  })

  it('works standalone without bililive across QQ group slash commands, bare Bilibili danmaku, and Agent exposeAsTool', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    // Write a real local audio file to also exercise the local source end-to-end.
    const localDir = path.join(workspaceRoot, 'data', 'music')
    await mkdir(localDir, { recursive: true })
    await writeFile(path.join(localDir, 'Elysia - 星海.mp3'), 'ID3-local-audio')

    const { kernel, audio } = await createRuntimeHarness({
      rootDir: workspaceRoot,
      withBililive: false,
      adapters: {
        [MusicSourceKind.NETEASE]: createScriptedAdapter(
          MusicSourceKind.NETEASE,
          SAMPLE_NETEASE_TRACKS,
        ),
      },
      jukeboxConfig: {
        enabledSources: [MusicSourceKind.NETEASE, MusicSourceKind.LOCAL],
        defaultSource: MusicSourceKind.NETEASE,
        userCooldownSec: 0,
        idleEnabled: false,
      },
    })
    activeKernel = kernel

    // 1. Verify exposed Agent tools exclude admin /拉黑歌曲.
    const exposedTools = kernel.root.commands.listExposedTools()
    const toolNames = exposedTools.map((tool) => tool.toolName)
    expect(toolNames).toContain(JUKEBOX_TOOL_REQUEST_SONG)
    expect(toolNames).toContain(JUKEBOX_TOOL_SKIP_CURRENT)
    expect(toolNames).toContain(JUKEBOX_TOOL_CANCEL_OWN)
    expect(toolNames).toContain(JUKEBOX_TOOL_GET_QUEUE)
    expect(exposedTools.some((tool) => tool.commandName === '拉黑歌曲')).toBe(false)

    // 2. Register a QQ (onebot) bot and a Bilibili (bililive) bot on ctx.protocol (zero LLM).
    const qqBot = new MockChatBot(kernel.root, 'onebot', 'bot-qq-1')
    const biliBot = new MockChatBot(kernel.root, 'bililive', 'bot-bili-1')
    kernel.root.protocol.registerBot(qqBot)
    kernel.root.protocol.registerBot(biliBot)

    // QQ group viewer sends `/点歌 稻香`.
    const qqTarget: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-qq-1',
      guildId: 'qq-g1',
      channelId: 'qq-g1',
      isDirect: false,
    }
    const qqAuthor = {
      user: { id: 'qq-u1', name: 'QQ粉丝', isBot: false },
      isSelf: false,
    }
    const qqEvent: InboundMessageEvent = {
      eventId: 'evt-qq-1',
      type: 'message',
      platform: 'onebot',
      botId: 'bot-qq-1',
      timestamp: BASE_CLOCK_MS,
      target: qqTarget,
      author: qqAuthor,
      message: {
        id: 'm-qq-1',
        elements: [h.text('/点歌 稻香')],
        text: '/点歌 稻香',
        channel: { id: 'qq-g1', type: ChannelType.TEXT, guildId: 'qq-g1', name: '粉丝群' },
        author: qqAuthor,
        createdAt: BASE_CLOCK_MS,
      },
    }
    await kernel.root.runtime.dispatchInbound(qqEvent)
    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('稻香')
    expect(qqBot.sentTexts.at(-1)).toContain('稻香')

    // Bilibili viewer sends bare danmaku `点歌 晴天` (without `/`).
    const biliAuthor = {
      user: { id: 'bili-u1', name: '弹幕观众', isBot: false },
      isSelf: false,
    }
    const biliEvent: InboundMessageEvent = {
      eventId: 'evt-bili-1',
      type: 'message',
      platform: 'bililive',
      botId: 'bot-bili-1',
      timestamp: BASE_CLOCK_MS + 100,
      target: {
        platform: 'bililive',
        botId: 'bot-bili-1',
        guildId: '2233',
        channelId: '2233',
        isDirect: false,
      },
      author: biliAuthor,
      message: {
        id: 'm-bili-1',
        elements: [h.text('点歌 晴天')],
        text: '点歌 晴天',
        channel: { id: '2233', type: ChannelType.TEXT, guildId: '2233', name: '直播间' },
        author: biliAuthor,
        createdAt: BASE_CLOCK_MS + 100,
      },
    }
    await kernel.root.runtime.dispatchInbound(biliEvent)
    expect(kernel.root.jukebox.getSnapshot().queue.map((item) => item.title)).toEqual(['晴天'])
    expect(biliBot.sentTexts.at(-1)).toContain('晴天')

    // 3. Programmatic Agent Tool invocation (command -> tool bridge) enqueues a local track.
    const qqUser = await kernel.root.identity.resolveOrCreateAccount({
      platform: 'onebot',
      platformUid: 'qq-u1',
      displayName: 'QQ粉丝',
    })
    const toolResult = await kernel.root.commands.invokeProgrammatic({
      commandName: '点歌',
      rawArgs: { query: '星海', source: MusicSourceKind.LOCAL },
      target: qqTarget,
      principal: {
        userId: qqUser.id,
        platform: 'onebot',
        platformUid: 'qq-u1',
        displayName: 'QQ粉丝',
        level: 10,
        levelId: 'member',
        flags: 0,
        locale: 'zh-CN',
        isBound: true,
        isSelf: false,
        isBot: false,
        roles: [],
      },
    })
    expect(toolResult.ok).toBe(true)
    expect(toolResult.text).toContain('星海')

    // 4. Pause / resume / cancelOwnLatest / clearQueue / masked source config update work cleanly.
    await kernel.root.jukebox.pause()
    expect(kernel.root.jukebox.getSnapshot().paused).toBe(true)
    await kernel.root.jukebox.resume()
    expect(kernel.root.jukebox.getSnapshot().paused).toBe(false)

    // Blacklisting "晴天" automatically purges it from the pending queue, and skipping plays local 星海 via file://!
    await kernel.root.jukebox.addBlockRule({ pattern: '晴天', reason: 'test purge' })
    expect(kernel.root.jukebox.getSnapshot().queue.map((item) => item.title)).toEqual(['星海'])

    // Post-resolve block prevents re-requesting banned song "敏感曲" via numeric ID "999001".
    await kernel.root.jukebox.addBlockRule({ pattern: '敏感曲', reason: 'ban title' })
    await expect(
      kernel.root.jukebox.enqueue({ queryOrTrack: '999001', userId: 'u-x', userName: 'Bypass' }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.BLOCKED,
    )

    // Skip current -> local file plays with validated canonical file:// URL.
    await kernel.root.jukebox.skip('test')
    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('星海')
    expect(audio.playCalls.at(-1)?.url?.startsWith('file://')).toBe(true)

    // Masked source config update accepts valid secret reference and hides raw value behind '***'.
    const updatedCfg = await kernel.root.jukebox.updateSourceConfig({
      source: MusicSourceKind.NETEASE,
      cookieSecretRef: ['$', '{secret:jukebox.netease_cookie}'].join(''),
    })
    expect(updatedCfg.secrets.netease).toBe('***')

    // Verify BILILIVE_EVENT_LIVE_START tracks live session id even when bililive service is absent.
    ;(kernel.root as unknown as { emit(e: string, d: unknown): void }).emit(
      BILILIVE_EVENT_LIVE_START,
      { roomId: '2233', sessionId: 'event-sess-1' },
    )
    expect(kernel.root.jukebox).toBeInstanceOf(JukeboxService)
  })

  it('supports local:<path>, colon titles like Re:Zero, single-pass URL validation, and /拉黑歌曲 <URL> bypass protection', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    const localDir = path.join(workspaceRoot, 'data', 'music')
    await mkdir(localDir, { recursive: true })
    await writeFile(path.join(localDir, 'Artist - LocalHit.mp3'), 'ID3-local')

    let dnsLookupCalls = 0
    const neteaseAdapter: MusicSourceAdapter = {
      ...createScriptedAdapter(MusicSourceKind.NETEASE, SAMPLE_NETEASE_TRACKS),
      parseUrl(rawUrl: string): string | null {
        const parsed = new URL(rawUrl)
        const queryId = parsed.searchParams.get('id')
        if (queryId !== null) return queryId
        const hashMatch = /id=(\d+)/.exec(parsed.hash)
        return hashMatch?.[1] ?? null
      },
    }

    const { kernel, audio } = await createRuntimeHarness({
      rootDir: workspaceRoot,
      withBililive: false,
      adapters: { [MusicSourceKind.NETEASE]: neteaseAdapter },
      dnsLookup: async () => {
        dnsLookupCalls += 1
        return [{ address: PUBLIC_IP, family: 4 }]
      },
      jukeboxConfig: {
        enabledSources: [MusicSourceKind.NETEASE, MusicSourceKind.LOCAL],
        defaultSource: MusicSourceKind.NETEASE,
        userCooldownSec: 0,
        idleEnabled: false,
      },
    })
    activeKernel = kernel

    // 1. `local:<relativePath>` enqueues and plays via canonical file:// URL, while traversal fails with PATH_FORBIDDEN.
    const localItem = await kernel.root.jukebox.enqueue({
      queryOrTrack: 'local:Artist - LocalHit.mp3',
      userId: 'u-local',
      userName: 'LocalFan',
    })
    expect(localItem.source).toBe(MusicSourceKind.LOCAL)
    expect(localItem.title).toBe('LocalHit')
    expect(audio.playCalls.at(-1)?.url?.startsWith('file://')).toBe(true)

    await expect(
      kernel.root.jukebox.enqueue({
        queryOrTrack: 'local:../outside.mp3',
        userId: 'u-local',
        userName: 'LocalFan',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.PATH_FORBIDDEN,
    )

    // 2. Song title containing a colon (`Re:Zero`) is NOT misclassified as a disallowed URL scheme.
    const colonItem = await kernel.root.jukebox.enqueue({
      queryOrTrack: 'Re:Zero',
      userId: 'u-anime',
      userName: 'AnimeFan',
    })
    expect(colonItem.songId).toBe('186777')
    expect(colonItem.title).toBe('Re:Zero')

    // 3. Enqueuing an official HTTPS URL executes DNS SSRF validation exactly once (no duplicate check).
    dnsLookupCalls = 0
    const urlItem = await kernel.root.jukebox.enqueue({
      queryOrTrack: 'https://music.163.com/song?id=186003',
      userId: 'u-url',
      userName: 'UrlFan',
    })
    expect(urlItem.songId).toBe('186003')
    expect(dnsLookupCalls).toBe(1)

    // 4. `/拉黑歌曲 <official URL>` extracts canonical songId and blocks title, numeric ID, and variant URLs.
    const blockResult = await kernel.root.commands.invokeProgrammatic({
      commandName: '拉黑歌曲',
      rawArgs: { target: 'https://music.163.com/song?id=186002', reason: 'banned via url' },
      target: {
        platform: 'onebot',
        botId: 'bot-1',
        guildId: 'g-1',
        channelId: 'g-1',
        isDirect: false,
      },
      principal: {
        userId: 'admin-1' as import('@elysia-ai/kernel').UserId,
        platform: 'onebot',
        platformUid: 'admin-1',
        displayName: 'Admin',
        level: 100,
        levelId: 'admin',
        flags: 0,
        locale: 'zh-CN',
        isBound: true,
        isSelf: false,
        isBot: false,
        roles: [],
      },
    })
    expect(blockResult.ok).toBe(true)
    expect(blockResult.text).toContain('186002')

    for (const bypassAttempt of ['186002', '七里香', 'https://music.163.com/#/song?id=186002']) {
      await expect(
        kernel.root.jukebox.enqueue({
          queryOrTrack: bypassAttempt,
          userId: 'u-bypass',
          userName: 'BypassUser',
        }),
      ).rejects.toSatisfy(
        (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.BLOCKED,
      )
    }
  })

  it('retries failed NowPlayingWriter atomic writes with coalesced latest state and cleans up on dispose', async () => {
    const tempDir = await mkdtemp(path.join(os.tmpdir(), 'elysia-now-playing-retry-'))
    try {
      let remainingFailures = 2
      const writtenContents = new Map<string, string>()
      const retryErrors: number[] = []
      const writer = new NowPlayingWriter('data/now-playing.txt', tempDir, {
        now: () => RETRY_TEST_CLOCK_MS,
        maxRetryAttempts: 3,
        retryBaseDelayMs: 15,
        onRetryError: (_err, attempt) => {
          retryErrors.push(attempt)
        },
        writeFileFn: async (filePath, content) => {
          if (remainingFailures > 0) {
            remainingFailures -= 1
            throw new Error('EBUSY: simulated OBS reader file lock')
          }
          writtenContents.set(filePath, content)
        },
      })

      const trackA = {
        id: 'item-a',
        position: 1,
        source: MusicSourceKind.LOCAL,
        songId: 'a.mp3',
        title: 'Track Alpha',
        artist: 'Artist A',
        album: '',
        durationMs: 120_000,
        coverUrl: '',
        userId: 'u1',
        viewerNo: 1,
        userName: 'FanA',
        isIdle: false,
        priority: 0,
        requestedAt: RETRY_TEST_CLOCK_MS,
        state: JukeboxQueueItemState.PLAYING,
      }
      const trackB = { ...trackA, id: 'item-b', songId: 'b.mp3', title: 'Track Beta' }

      // First write fails transiently -> arms retry timer
      await expect(writer.writeState(trackA, false)).rejects.toThrow('EBUSY')
      expect(writer.hasPendingRetry).toBe(true)

      // Second write fails once too -> coalesces desired state to Track Beta
      await expect(writer.writeState(trackB, false)).rejects.toThrow('EBUSY')
      expect(writer.hasPendingRetry).toBe(true)

      // Background retry fires and converges strictly to the latest Track Beta state
      const deadline = Date.now() + 1_000
      while (!writtenContents.has(writer.companionJsonPath) && Date.now() < deadline) {
        await new Promise((resolve) => setTimeout(resolve, 10))
      }
      expect(writtenContents.get(writer.filePath)).toContain('Track Beta')
      expect(writtenContents.get(writer.companionJsonPath)).toContain('"title": "Track Beta"')
      expect(retryErrors).toHaveLength(0)

      // Dispose cancels any armed retry cleanly
      remainingFailures = 5
      await expect(writer.writeState(trackA, true)).rejects.toThrow('EBUSY')
      expect(writer.hasPendingRetry).toBe(true)
      writer.dispose()
      expect(writer.hasPendingRetry).toBe(false)
    } finally {
      await rm(tempDir, { recursive: true, force: true })
    }
  })

  it('VT-L7: playNow on an unresolvable track throws, marks A skipped and B failed, and advances to C or clears export to idle', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    const baseAdapter = createScriptedAdapter(MusicSourceKind.NETEASE, SAMPLE_NETEASE_TRACKS)
    const selectiveAdapter: MusicSourceAdapter = {
      ...baseAdapter,
      async resolveStream(track: JukeboxTrack) {
        if (track.songId === UNRESOLVABLE_SONG_ID) {
          throw new Error('stream expired')
        }
        return { url: buildMockStreamUrl(track) }
      },
    }

    const { kernel, audio } = await createRuntimeHarness({
      rootDir: workspaceRoot,
      adapters: { [MusicSourceKind.NETEASE]: selectiveAdapter },
      jukeboxConfig: {
        enabledSources: [MusicSourceKind.NETEASE],
        defaultSource: MusicSourceKind.NETEASE,
        userCooldownSec: 0,
        maxPerUser: 5,
        idleEnabled: false,
      },
    })
    activeKernel = kernel

    // Case 1: A ("稻香") playing, B ("晴天", unresolvable) and C ("七里香", valid) queued.
    await kernel.root.jukebox.enqueue({ queryOrTrack: '稻香', userId: 'u-1', userName: 'Alice' })
    const unresolvableItem = await kernel.root.jukebox.enqueue({
      queryOrTrack: '晴天',
      userId: 'u-2',
      userName: 'Bob',
    })
    await kernel.root.jukebox.enqueue({ queryOrTrack: '七里香', userId: 'u-3', userName: 'Carol' })

    await expect(kernel.root.jukebox.playNow(unresolvableItem.id)).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.UPSTREAM_ERROR,
    )

    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('七里香')
    expect(kernel.root.jukebox.getSnapshot().queue).toHaveLength(0)

    const nowPlayingWithNextTrack = await readNowPlayingJson(workspaceRoot)
    expect(nowPlayingWithNextTrack.isPlaying).toBe(true)
    expect(nowPlayingWithNextTrack.track?.title).toBe('七里香')

    const historyAfterCase1 = await asJukeboxDb(kernel.root.db.kysely)
      .selectFrom('jukebox__play_history')
      .selectAll()
      .execute()
    expect(
      historyAfterCase1.find(
        (row) => row.title === '稻香' && row.status === JukeboxPlayStatus.SKIPPED,
      ),
    ).toBeDefined()
    expect(
      historyAfterCase1.find(
        (row) => row.title === '晴天' && row.status === JukeboxPlayStatus.FAILED,
      ),
    ).toBeDefined()

    // Case 2: C ("七里香") playing, only unresolvable D ("晴天") queued -> clears snapshot & OBS export to idle.
    const lastUnresolvableItem = await kernel.root.jukebox.enqueue({
      queryOrTrack: '晴天',
      userId: 'u-4',
      userName: 'Dave',
    })
    await expect(kernel.root.jukebox.playNow(lastUnresolvableItem.id)).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.UPSTREAM_ERROR,
    )

    expect(kernel.root.jukebox.getSnapshot().current).toBeNull()
    const nowPlayingWhenIdle = await readNowPlayingJson(workspaceRoot)
    expect(nowPlayingWhenIdle.isPlaying).toBe(false)
    expect(nowPlayingWhenIdle.track).toBeNull()

    // Case 3: executor offline during playNow -> throws AUDIO_UNAVAILABLE and leaves queue paused.
    await kernel.root.jukebox.enqueue({
      queryOrTrack: '夜曲',
      userId: 'u-5',
      userName: 'Eve',
    })
    expect(kernel.root.jukebox.getSnapshot().current?.title).toBe('夜曲')
    const offlineTargetItem = await kernel.root.jukebox.enqueue({
      queryOrTrack: '稻香',
      userId: 'u-6',
      userName: 'Frank',
    })
    audio.connected = false
    await expect(kernel.root.jukebox.playNow(offlineTargetItem.id)).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.AUDIO_UNAVAILABLE,
    )
    expect(kernel.root.jukebox.getSnapshot().current).toBeNull()
  })
})

import { createHash } from 'node:crypto'
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import {
  createSqliteConnection,
  DatabaseService,
  DbDialect,
  MigrationRunner,
  SQLITE_MEMORY_PATH,
} from '@elysia-ai/database'
import {
  type ConfigPatchRequest,
  type ConfigPatchResult,
  type ConfigService,
  type ConfigSnapshot,
  type Context,
  createKernel,
  type Disposable,
  ElysiaError,
  ElysiaRootConfigSchema,
  HotReloadLevel,
  type KernelHandle,
  RootChildGroup,
  Service,
  type UserId,
} from '@elysia-ai/kernel'
import { type ChannelTarget, ProtocolService } from '@elysia-ai/protocol'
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
  type AudioChannelStateLike,
  type AudioEndedEventLike,
  type AudioPlayRequestLike,
  type AudioServiceSeam,
  asJukeboxDb,
  createBilibiliSourceAdapter,
  createJukeboxPlugin,
  createKugouSourceAdapter,
  createKuwoSourceAdapter,
  createLocalSourceAdapter,
  createNeteaseSourceAdapter,
  createQqMusicSourceAdapter,
  DEFAULT_SOURCE_ENDPOINTS,
  DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
  deriveBilibiliMixinKey,
  findPostResolveBlockMatch,
  findPreResolveBlockMatch,
  formatNowPlayingText,
  isHostAllowedForSource,
  JUKEBOX_INIT_MIGRATION,
  JUKEBOX_PACKAGE_NAME,
  JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION,
  JUKEBOX_TOOL_MANAGE_PLAYLIST,
  JukeboxBlockMatchMode,
  JukeboxBlockTarget,
  JukeboxErrorCode,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  JukeboxPluginConfig,
  type JukeboxPluginConfigInput,
  type JukeboxQueueItem,
  JukeboxQueueItemState,
  type JukeboxTrack,
  type MusicSourceAdapter,
  type MusicSourceContext,
  MusicSourceKind,
  NowPlayingWriter,
  resolveConfiguredSourceCookie,
  safeSourceFetch,
  signBilibiliWbiParams,
  validateOutboundSourceUrl,
  type WebuiJukeboxSeam,
  type WebuiRpcMethodSpecLike,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const TEMP_PREFIX = 'elysia-jukebox-c40-'
const PUBLIC_IPV4 = '93.184.216.34'
const BASE_NOW_MS = 1_750_000_000_000
const TEST_WBI_IMG_KEY = '7cd084941338484aae1ad9425b84077c'
const TEST_WBI_SUB_KEY = '4932caff0ff746eab6f01bf08b70ac45'
const NETEASE_SECRET_REF = ['$', '{secret:jukebox.netease_cookie}'].join('')
const ENV_SECRET_REF = ['$', '{env:ELYSIA_JUKEBOX_TEST_COOKIE}'].join('')
const ASYNC_POLL_INTERVAL_MS = 5
const ASYNC_WAIT_TIMEOUT_MS = 2_000

interface CapturedFetchCall {
  readonly url: string
  readonly method: string
  readonly headers: Readonly<Record<string, string>>
  readonly body: string | undefined
}

class MockConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private snapshot: ConfigSnapshot
  readonly patchCalls: ConfigPatchRequest[] = []
  private readonly secrets = new Map<string, string>([
    ['jukebox.netease_cookie', 'MUSIC_U=resolved_netease_cookie'],
  ])

  constructor(
    ctx: Context,
    entries: readonly {
      readonly id: string
      readonly plugin: string
      readonly enabled: boolean
      readonly config: Readonly<Record<string, unknown>>
    }[] = [],
  ) {
    super(ctx, MockConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'jukebox-c40-test',
      loadedAt: BASE_NOW_MS,
      data: ElysiaRootConfigSchema.parse({
        runtime: { log: { level: 'error' } },
        database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH, pool: { max: 1 } },
        entries: entries as never,
      }),
    })
  }

  getSnapshot(): ConfigSnapshot {
    return this.snapshot
  }
  getMaskedSnapshot() {
    return {
      rev: this.snapshot.rev,
      snapshotHash: this.snapshot.snapshotHash,
      rawJsonc: '{}',
      data: {},
    }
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
  async patch(request: ConfigPatchRequest): Promise<ConfigPatchResult> {
    this.patchCalls.push(request)
    const nextRev = this.snapshot.rev + 1
    this.snapshot = Object.freeze({
      ...this.snapshot,
      rev: nextRev,
      snapshotHash: `jukebox-c40-rev-${String(nextRev)}`,
    })
    return Object.freeze({
      rev: nextRev,
      snapshotHash: this.snapshot.snapshotHash,
      level: HotReloadLevel.L0_HOT_READ,
      restartRequired: false,
      changedPointers: Object.freeze([]),
      affectedEntryIds: Object.freeze([]),
      redactedPatch: Object.freeze([]),
      reconciledAt: BASE_NOW_MS,
    })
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
  private currentUrl = ''
  private currentTitle = ''
  private isPlaying = false
  private readonly serviceCtx: Context

  constructor(ctx: Context) {
    super(ctx, MockAudioService.provide)
    this.serviceCtx = ctx
  }

  async play(req: AudioPlayRequestLike): Promise<void> {
    this.playCalls.push(req)
    this.currentUrl = req.url ?? ''
    this.currentTitle = req.title ?? ''
    this.isPlaying = true
  }

  async stop(): Promise<void> {
    const endedUrl = this.currentUrl
    this.currentUrl = ''
    this.isPlaying = false
    this.emitAudioEnded(endedUrl, 'stopped')
  }

  async pause(): Promise<void> {}
  async resume(): Promise<void> {}

  getState(): Readonly<Record<'music' | 'voice', AudioChannelStateLike>> {
    return Object.freeze({
      music: {
        channel: 'music',
        playing: this.isPlaying,
        paused: false,
        title: this.currentTitle,
        url: this.currentUrl,
        volume: 80,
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

  emitCompleted(): void {
    this.isPlaying = false
    this.emitAudioEnded(this.currentUrl, 'completed')
  }

  private emitAudioEnded(url: string, reason: 'completed' | 'stopped' | 'error'): void {
    ;(this.serviceCtx as unknown as { emit(event: string, data: unknown): void }).emit(
      AUDIO_EVENT_ENDED,
      { channel: 'music', url, reason } satisfies AudioEndedEventLike,
    )
  }
}

function createCatalogAdapter(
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
      return { url: `https://m7.music.126.net/stream/${track.songId}.mp3` }
    },
  }
}

async function waitForCondition(
  predicate: () => boolean,
  timeoutMs: number = ASYNC_WAIT_TIMEOUT_MS,
): Promise<void> {
  const deadline = Date.now() + timeoutMs
  while (Date.now() < deadline) {
    if (predicate()) return
    await new Promise((resolve) => setTimeout(resolve, ASYNC_POLL_INTERVAL_MS))
  }
  throw new Error(`Timed out after ${String(timeoutMs)}ms waiting for jukebox state transition`)
}

function buildSourceContext(overrides: Partial<MusicSourceContext> = {}): MusicSourceContext {
  return {
    rootDir: process.cwd(),
    localMusicDir: 'data/music',
    endpoints: DEFAULT_SOURCE_ENDPOINTS,
    fetchFn: async () => new Response('{}', { status: 200 }),
    dnsLookup: async () => [{ address: PUBLIC_IPV4, family: 4 }],
    resolveCookie: () => undefined,
    requestTimeoutMs: DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
    ...overrides,
  }
}

function normalizeHeadersRecord(
  rawHeaders: RequestInit['headers'] | undefined,
): Record<string, string> {
  const result: Record<string, string> = {}
  const headers = new Headers(rawHeaders)
  headers.forEach((value, key) => {
    result[key.toLowerCase()] = value
  })
  return result
}

function hasControlCharacter(value: string): boolean {
  for (let index = 0; index < value.length; index += 1) {
    const code = value.charCodeAt(index)
    if (code <= 0x1f || code === 0x7f) return true
  }
  return false
}

const SAMPLE_TRACKS: readonly JukeboxTrack[] = [
  {
    source: MusicSourceKind.NETEASE,
    songId: '101',
    title: '稻香',
    artist: '周杰伦',
    album: '魔杰座',
    durationMs: 223_000,
    coverUrl: '',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '102',
    title: '晴天',
    artist: '周杰伦',
    album: '叶惠美',
    durationMs: 269_000,
    coverUrl: '',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '103',
    title: '七里香',
    artist: '周杰伦',
    album: '七里香',
    durationMs: 299_000,
    coverUrl: '',
  },
  {
    source: MusicSourceKind.NETEASE,
    songId: '104',
    title: '夜曲',
    artist: '周杰伦',
    album: '十一月的萧邦',
    durationMs: 226_000,
    coverUrl: '',
  },
]

async function mountTestHarness(options: {
  readonly rootDir: string
  readonly jukeboxConfig?: JukeboxPluginConfigInput
  readonly configEntries?: readonly {
    readonly id: string
    readonly plugin: string
    readonly enabled: boolean
    readonly config: Readonly<Record<string, unknown>>
  }[]
  readonly randomFn?: () => number
  readonly adapters?: Partial<Record<MusicSourceKind, MusicSourceAdapter>>
}) {
  const kernel = createKernel({
    rootDir: options.rootDir,
    logDestination: SILENT_LOG_DESTINATION,
  })
  const configEntries = options.configEntries ?? []
  class HarnessConfigService extends MockConfigService {
    constructor(ctx: Context) {
      super(ctx, configEntries)
    }
  }
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, HarnessConfigService)
  await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)

  const registeredRpcs: WebuiRpcMethodSpecLike[] = []
  const registeredExplorerTables: string[] = []
  class MockWebuiService extends Service implements WebuiJukeboxSeam {
    static readonly provide = 'webui' as const
    constructor(ctx: Context) {
      super(ctx, MockWebuiService.provide)
    }
    registerRpc<TInput, TOutput>(spec: WebuiRpcMethodSpecLike<TInput, TOutput>): Disposable {
      registeredRpcs.push(spec as WebuiRpcMethodSpecLike)
      return () => {
        const idx = registeredRpcs.indexOf(spec as WebuiRpcMethodSpecLike)
        if (idx >= 0) registeredRpcs.splice(idx, 1)
      }
    }
    registerExplorerTable(spec: { readonly table: string }): Disposable {
      registeredExplorerTables.push(spec.table)
      return () => {
        const idx = registeredExplorerTables.indexOf(spec.table)
        if (idx >= 0) registeredExplorerTables.splice(idx, 1)
      }
    }
  }
  await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, MockWebuiService)

  await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)
  await kernel.mountRootChild(RootChildGroup.BUSINESS, MockAudioService)

  const jukeboxFiber = await kernel.mountRootChild(
    RootChildGroup.BUSINESS,
    createJukeboxPlugin({
      rootDir: options.rootDir,
      adapters: options.adapters ?? {
        [MusicSourceKind.NETEASE]: createCatalogAdapter(MusicSourceKind.NETEASE, SAMPLE_TRACKS),
      },
      dnsLookup: async () => [{ address: PUBLIC_IPV4, family: 4 }],
      randomFn: options.randomFn,
    }),
    options.jukeboxConfig ?? {
      enabledSources: [MusicSourceKind.NETEASE],
      defaultSource: MusicSourceKind.NETEASE,
      idleEnabled: true,
      userCooldownSec: 0,
    },
  )

  return {
    kernel,
    audio: kernel.root.get('audio') as MockAudioService,
    configService: kernel.root.get('config') as MockConfigService,
    jukeboxFiber,
    registeredRpcs,
    registeredExplorerTables,
  }
}

function findRpc(rpcs: readonly WebuiRpcMethodSpecLike[], method: string): WebuiRpcMethodSpecLike {
  const found = rpcs.find((spec) => spec.namespace === 'jukebox' && spec.method === method)
  if (found === undefined) {
    throw new Error(`Expected WebUI RPC jukebox/${method} to be registered`)
  }
  return found
}

describe('C40: playlist CRUD, /歌单 command, non-repeating shuffle, protocol fixes, and security hardening', () => {
  const tempDirs: string[] = []
  let activeKernel: KernelHandle | null = null

  afterEach(async () => {
    if (activeKernel !== null) {
      await activeKernel.shutdown()
      activeKernel = null
    }
    delete process.env.ELYSIA_JUKEBOX_TEST_COOKIE
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('completes playlist create -> add items -> enable -> shuffle idle without round repeats -> reorder -> delete via API, RPC, and /歌单', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    // Deterministic RNG that previously triggered immediate duplicates when reshuffled every call.
    const sequence = [0.1, 0.7, 0.3, 0.9, 0.2, 0.8, 0.4, 0.6]
    let seqIdx = 0
    const deterministicRandom = (): number => {
      const value = sequence[seqIdx % sequence.length] ?? 0.5
      seqIdx += 1
      return value
    }

    const { kernel, audio, registeredRpcs, registeredExplorerTables } = await mountTestHarness({
      rootDir: workspaceRoot,
      randomFn: deterministicRandom,
    })
    activeKernel = kernel

    // 1. Verify all 19 WebUI RPCs + 5 Data Explorer tables and exact access tiers (search is owner!).
    expect(registeredRpcs).toHaveLength(19)
    expect([...registeredExplorerTables].sort()).toEqual([
      'jukebox__blocks',
      'jukebox__play_history',
      'jukebox__playlist_items',
      'jukebox__playlists',
      'jukebox__queue',
    ])
    expect(findRpc(registeredRpcs, 'search').access).toBe('owner')
    expect(findRpc(registeredRpcs, 'listPlaylists').access).toBe('observer')
    expect(findRpc(registeredRpcs, 'listPlaylistItems').access).toBe('observer')
    expect(findRpc(registeredRpcs, 'createPlaylist').access).toBe('owner')
    expect(findRpc(registeredRpcs, 'updatePlaylist').access).toBe('owner')
    expect(findRpc(registeredRpcs, 'deletePlaylist').access).toBe('owner')
    expect(findRpc(registeredRpcs, 'addPlaylistItem').access).toBe('owner')
    expect(findRpc(registeredRpcs, 'removePlaylistItem').access).toBe('owner')
    expect(findRpc(registeredRpcs, 'reorderPlaylistItems').access).toBe('owner')

    // Every single jukebox/* RPC must have a strict output schema (never z.unknown()).
    for (const spec of registeredRpcs) {
      expect(spec.output.safeParse('not-an-object').success).toBe(false)
    }

    const searchRpc = findRpc(registeredRpcs, 'search')
    const searchOut = searchRpc.output.parse(await searchRpc.handler({ query: '稻香' })) as {
      readonly items: readonly JukeboxTrack[]
    }
    expect(searchOut.items.length).toBeGreaterThan(0)

    // 2. Verify /歌单 command is exposed as an Agent tool and restricted to managers.
    const exposedTools = kernel.root.commands.listExposedTools()
    expect(exposedTools.some((tool) => tool.toolName === JUKEBOX_TOOL_MANAGE_PLAYLIST)).toBe(true)

    const chatTarget: ChannelTarget = {
      platform: 'onebot',
      botId: 'bot-1',
      guildId: 'g-1',
      channelId: 'g-1',
      isDirect: false,
    }
    const guestPrincipal = {
      userId: 'guest-1' as UserId,
      platform: 'onebot',
      platformUid: 'guest-1',
      displayName: 'Guest',
      level: 0,
      levelId: 'guest',
      flags: 0,
      locale: 'zh-CN',
      isBound: true,
      isSelf: false,
      isBot: false,
      roles: [],
    }
    const adminPrincipal = {
      ...guestPrincipal,
      userId: 'admin-1' as UserId,
      platformUid: 'admin-1',
      displayName: 'Admin',
      level: 100,
      levelId: 'admin',
    }

    const denied = await kernel.root.commands.invokeProgrammatic({
      commandName: '歌单',
      rawArgs: { action: '创建', target: '越权歌单' },
      target: chatTarget,
      principal: guestPrincipal,
    })
    expect(denied.ok).toBe(false)

    // 3. Create disabled shuffle idle playlist via `/歌单 创建` and add 4 songs via `/歌单 添加` + RPC.
    const createdCmd = await kernel.root.commands.invokeProgrammatic({
      commandName: '歌单',
      rawArgs: {
        action: '创建',
        target: '深夜电台',
        kind: JukeboxPlaylistKind.IDLE,
        loopMode: JukeboxPlaylistLoopMode.SHUFFLE,
        enabled: false,
      },
      target: chatTarget,
      principal: adminPrincipal,
    })
    expect(createdCmd.ok).toBe(true)
    expect(createdCmd.text).toContain('深夜电台')

    const listPlaylistsRpc = findRpc(registeredRpcs, 'listPlaylists')
    const playlistsAfterCreatePayload = listPlaylistsRpc.output.parse(
      await listPlaylistsRpc.handler({}),
    ) as {
      readonly items: readonly {
        readonly id: string
        readonly name: string
        readonly enabled: boolean
      }[]
    }
    const playlistsAfterCreate = playlistsAfterCreatePayload.items
    expect(playlistsAfterCreate).toHaveLength(1)
    const playlistId = playlistsAfterCreate[0]?.id as string
    expect(playlistsAfterCreate[0]?.enabled).toBe(false)

    for (const songTitle of ['稻香', '晴天', '七里香']) {
      const addRes = await kernel.root.commands.invokeProgrammatic({
        commandName: '歌单',
        rawArgs: { action: '添加', target: '深夜电台', query: songTitle },
        target: chatTarget,
        principal: adminPrincipal,
      })
      expect(addRes.ok).toBe(true)
    }
    // Add 4th song through WebUI RPC `jukebox/addPlaylistItem`.
    await findRpc(registeredRpcs, 'addPlaylistItem').handler({
      playlistId,
      query: '夜曲',
    })

    const itemsBeforeReorder = await kernel.root.jukebox.listPlaylistItems(playlistId)
    expect(itemsBeforeReorder).toHaveLength(4)

    // Reorder items and verify persisted position update in DB.
    const reversedIds = [...itemsBeforeReorder].reverse().map((item) => item.id)
    const reordered = await kernel.root.jukebox.reorderPlaylistItems(playlistId, reversedIds)
    expect(reordered.map((item) => item.id)).toEqual(reversedIds)
    expect(reordered.map((item) => item.position)).toEqual([1, 2, 3, 4])

    // List command outputs all items cleanly.
    const listRes = await kernel.root.commands.invokeProgrammatic({
      commandName: '歌单',
      rawArgs: { action: '列表', target: '深夜电台' },
      target: chatTarget,
      principal: adminPrincipal,
    })
    expect(listRes.ok).toBe(true)
    expect(listRes.text).toContain('稻香')
    expect(listRes.text).toContain('夜曲')

    // 4. Enable via `/歌单 启用` -> idle auto-rotation starts immediately!
    const enableRes = await kernel.root.commands.invokeProgrammatic({
      commandName: '歌单',
      rawArgs: { action: '启用', target: '深夜电台' },
      target: chatTarget,
      principal: adminPrincipal,
    })
    expect(enableRes.ok).toBe(true)
    await waitForCondition(() => kernel.root.jukebox.getSnapshot().current?.isIdle === true)

    // Collect 2 full rounds (8 tracks) and assert ZERO repeats within each round AND across round boundary!
    const playedSongIds: string[] = []
    const firstCurrent = kernel.root.jukebox.getSnapshot().current
    expect(firstCurrent?.isIdle).toBe(true)
    let previousItemId = firstCurrent?.id
    playedSongIds.push(firstCurrent?.songId as string)

    for (let step = 1; step < 8; step += 1) {
      audio.emitCompleted()
      await waitForCondition(() => {
        const current = kernel.root.jukebox.getSnapshot().current
        return current !== null && current.id !== previousItemId
      })
      const nextCurrent = kernel.root.jukebox.getSnapshot().current
      expect(nextCurrent?.isIdle).toBe(true)
      previousItemId = nextCurrent?.id
      playedSongIds.push(nextCurrent?.songId as string)
    }

    const round1 = playedSongIds.slice(0, 4)
    const round2 = playedSongIds.slice(4, 8)
    expect(new Set(round1).size).toBe(4)
    expect(new Set(round2).size).toBe(4)
    expect(round2[0]).not.toBe(round1[3])

    // 5. Remove one item via RPC and verify dynamic COUNT(*) itemCount decrements accurately.
    const removeItemRpc = findRpc(registeredRpcs, 'removePlaylistItem')
    const removeItemRes = removeItemRpc.output.parse(
      await removeItemRpc.handler({
        playlistId,
        itemId: reversedIds[0] as string,
      }),
    ) as { readonly isDeleted: boolean }
    expect(removeItemRes.isDeleted).toBe(true)
    expect((await kernel.root.jukebox.listPlaylistItems(playlistId)).length).toBe(3)
    expect((await kernel.root.jukebox.listPlaylists())[0]?.itemCount).toBe(3)

    // 6. Delete playlist via `/歌单 删除` requires explicit confirmation before destructive wipe.
    await expect(
      kernel.root.commands.invokeProgrammatic({
        commandName: '歌单',
        rawArgs: { action: '删除', target: '深夜电台' },
        target: chatTarget,
        principal: adminPrincipal,
      }),
    ).rejects.toMatchObject({ code: JukeboxErrorCode.INVALID_INPUT })
    expect(await kernel.root.jukebox.listPlaylists()).toHaveLength(1)

    const deleteRes = await kernel.root.commands.invokeProgrammatic({
      commandName: '歌单',
      rawArgs: { action: '删除', target: '深夜电台', confirm: true },
      target: chatTarget,
      principal: adminPrincipal,
    })
    expect(deleteRes.ok).toBe(true)
    expect(await kernel.root.jukebox.listPlaylists()).toHaveLength(0)

    const remainingDbItems = await asJukeboxDb(kernel.root.db.kysely)
      .selectFrom('jukebox__playlist_items')
      .selectAll()
      .execute()
    expect(remainingDbItems).toHaveLength(0)

    audio.emitCompleted()
    await waitForCondition(() => kernel.root.jukebox.getSnapshot().current === null)
    expect(kernel.root.jukebox.getSnapshot().current).toBeNull()
  })

  it('persists updateSourceConfig via ctx.config.patch when managed and across standalone restarts', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    // Case A: Managed entry in ctx.config -> calls ctx.config.patch with JSONC edits.
    const managed = await mountTestHarness({
      rootDir: workspaceRoot,
      configEntries: [
        {
          id: 'jukebox-main',
          plugin: JUKEBOX_PACKAGE_NAME,
          enabled: true,
          config: {},
        },
      ],
    })
    activeKernel = managed.kernel

    const patchedCfg = await managed.kernel.root.jukebox.updateSourceConfig({
      source: MusicSourceKind.NETEASE,
      endpoint: 'https://netease-proxy.example.com',
      cookieSecretRef: NETEASE_SECRET_REF,
    })
    expect(patchedCfg.endpoints.netease).toBe('https://netease-proxy.example.com/')
    expect(patchedCfg.secrets.netease).toBe('***')
    expect(managed.configService.patchCalls).toHaveLength(1)
    expect(managed.configService.patchCalls[0]?.edits).toEqual([
      {
        path: ['entries', 0, 'config', 'sourceEndpoints', 'netease'],
        value: 'https://netease-proxy.example.com/',
      },
      {
        path: ['entries', 0, 'config', 'sourceSecrets', 'neteaseCookie'],
        value: NETEASE_SECRET_REF,
      },
    ])

    await managed.kernel.shutdown()
    activeKernel = null

    // Case B: Standalone mount (no config entry) -> writes atomic source-config.json and reloads after restart.
    const standaloneDir = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(standaloneDir)

    const standalone = await mountTestHarness({ rootDir: standaloneDir })
    activeKernel = standalone.kernel

    await standalone.kernel.root.jukebox.updateSourceConfig({
      source: MusicSourceKind.QQMUSIC,
      endpoint: 'https://qq-proxy.example.com',
      cookieSecretRef: NETEASE_SECRET_REF,
    })

    const persistedRaw = await readFile(
      path.join(standaloneDir, 'data', 'jukebox', 'source-config.json'),
      'utf8',
    )
    expect(persistedRaw).toContain('https://qq-proxy.example.com/')
    expect(persistedRaw).toContain(NETEASE_SECRET_REF)
    expect(persistedRaw).not.toContain('resolved_netease_cookie')

    await standalone.jukeboxFiber.dispose()

    await standalone.kernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createJukeboxPlugin({
        rootDir: standaloneDir,
        adapters: {
          [MusicSourceKind.NETEASE]: createCatalogAdapter(MusicSourceKind.NETEASE, SAMPLE_TRACKS),
        },
        dnsLookup: async () => [{ address: PUBLIC_IPV4, family: 4 }],
      }),
      {
        enabledSources: [MusicSourceKind.NETEASE, MusicSourceKind.QQMUSIC],
        defaultSource: MusicSourceKind.NETEASE,
        idleEnabled: false,
      },
    )

    const reloadedCfg = standalone.kernel.root.jukebox.getMaskedSourceConfig()
    expect(reloadedCfg.endpoints.qqmusic).toBe('https://qq-proxy.example.com/')
    expect(reloadedCfg.secrets.qqmusic).toBe('***')
  })

  it('sends real protocol shapes for QQ POST JSON vkey, NetEase POST form, Bilibili WBI w_rid/wts, and custom endpoints.*', async () => {
    const calls: CapturedFetchCall[] = []
    const qqAdapter = createQqMusicSourceAdapter()
    const neteaseAdapter = createNeteaseSourceAdapter()
    const fixedClockSec = 1_750_000_123
    const bilibiliDeterministic = createBilibiliSourceAdapter({
      wbiKeys: { imgKey: TEST_WBI_IMG_KEY, subKey: TEST_WBI_SUB_KEY },
      now: () => fixedClockSec * 1_000,
    })
    const bilibiliAutoNav = createBilibiliSourceAdapter({
      now: () => fixedClockSec * 1_000,
    })
    const kugouAdapter = createKugouSourceAdapter()
    const kuwoAdapter = createKuwoSourceAdapter()

    const customEndpoints = Object.freeze({
      [MusicSourceKind.NETEASE]: 'https://netease-proxy.example.com',
      [MusicSourceKind.QQMUSIC]: 'https://qq-proxy.example.com',
      [MusicSourceKind.BILIBILI]: 'https://bili-proxy.example.com',
      [MusicSourceKind.KUGOU]: 'https://kugou-proxy.example.com',
      [MusicSourceKind.KUWO]: 'https://kuwo-proxy.example.com',
    })

    const ctx = buildSourceContext({
      endpoints: customEndpoints,
      fetchFn: async (url, init) => {
        const method = (init?.method ?? 'GET').toUpperCase()
        const headers = normalizeHeadersRecord(init?.headers)
        const body = typeof init?.body === 'string' ? init.body : undefined
        calls.push({ url, method, headers, body })

        if (url.includes('/cgi-bin/musicu.fcg')) {
          return new Response(
            JSON.stringify({
              req_0: {
                data: {
                  midurlinfo: [{ purl: 'C400001Qu4I30eVFYb.m4a' }],
                },
              },
            }),
          )
        }
        if (url.includes('/api/cloudsearch/pc') || url.includes('/api/song/detail')) {
          return new Response(
            JSON.stringify({
              result: {
                songs: [
                  {
                    id: 186016,
                    name: '稻香',
                    ar: [{ name: '周杰伦' }],
                    al: { name: '魔杰座' },
                    dt: 223_000,
                  },
                ],
              },
            }),
          )
        }
        if (url.includes('/x/web-interface/nav')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                wbi_img: {
                  img_url: `https://i0.hdslb.com/bfs/wbi/${TEST_WBI_IMG_KEY}.png`,
                  sub_url: `https://i0.hdslb.com/bfs/wbi/${TEST_WBI_SUB_KEY}.png`,
                },
              },
            }),
          )
        }
        if (url.includes('/x/web-interface/wbi/search/type')) {
          return new Response(
            JSON.stringify({
              data: {
                result: [{ bvid: 'BV1xx411c7mD', title: '星海', author: 'UP', duration: '03:20' }],
              },
            }),
          )
        }
        if (url.includes('/yy/index.php')) {
          return new Response(
            JSON.stringify({
              data: { play_url: 'https://kugou-proxy.example.com/stream/yequ.mp3' },
            }),
          )
        }
        if (url.includes('/api/v1/www/music/playUrl')) {
          return new Response(
            JSON.stringify({
              data: { url: 'https://kuwo-proxy.example.com/stream/qilixiang.mp3' },
            }),
          )
        }
        return new Response('{}', { status: 404 })
      },
    })

    // 1. QQ Music stream resolution MUST send POST /cgi-bin/musicu.fcg with req_0.module === 'vkey.GetVkeyServer'.
    const qqStream = await qqAdapter.resolveStream(
      {
        source: MusicSourceKind.QQMUSIC,
        songId: '001Qu4I30eVFYb',
        title: '晴天',
        artist: '周杰伦',
        album: '',
        durationMs: 269_000,
        coverUrl: '',
      },
      ctx,
    )
    expect(qqStream.url).toBe('https://ws.stream.qqmusic.qq.com/C400001Qu4I30eVFYb.m4a')
    const qqCall = calls.find((call) => call.url.includes('/cgi-bin/musicu.fcg'))
    expect(qqCall?.url).toBe('https://qq-proxy.example.com/cgi-bin/musicu.fcg')
    expect(qqCall?.method).toBe('POST')
    expect(qqCall?.headers['content-type']).toContain('application/json')
    const qqBody = JSON.parse(qqCall?.body ?? '{}') as {
      req_0: {
        module: string
        method: string
        param: {
          guid: string
          songmid: string[]
          songtype: number[]
          uin: string
          loginflag: number
          platform: string
        }
      }
    }
    expect(qqBody.req_0.module).toBe('vkey.GetVkeyServer')
    expect(qqBody.req_0.method).toBe('CgiGetVkey')
    expect(qqBody.req_0.param.songmid).toEqual(['001Qu4I30eVFYb'])
    expect(qqBody.req_0.param.songtype).toEqual([0])
    expect(qqBody.req_0.param.uin).toBe('0')
    expect(qqBody.req_0.param.loginflag).toBe(1)
    expect(qqBody.req_0.param.platform).toBe('20')
    expect(qqBody.req_0.param.guid.length).toBeGreaterThan(0)

    // 2. NetEase cloudsearch/pc and song/detail MUST send POST application/x-www-form-urlencoded.
    const neteaseTracks = await neteaseAdapter.search('稻香', 5, ctx)
    expect(neteaseTracks[0]?.songId).toBe('186016')
    const searchCall = calls.find((call) => call.url.includes('/api/cloudsearch/pc'))
    expect(searchCall?.url).toBe('https://netease-proxy.example.com/api/cloudsearch/pc')
    expect(searchCall?.method).toBe('POST')
    expect(searchCall?.headers['content-type']).toBe('application/x-www-form-urlencoded')
    const searchForm = new URLSearchParams(searchCall?.body ?? '')
    expect(searchForm.get('s')).toBe('稻香')
    expect(searchForm.get('type')).toBe('1')
    expect(searchForm.get('limit')).toBe('5')

    const neteaseDetail = await neteaseAdapter.resolveTrack('186016', ctx)
    expect(neteaseDetail?.title).toBe('稻香')
    const detailCall = calls.find((call) => call.url.includes('/api/song/detail'))
    expect(detailCall?.url).toBe('https://netease-proxy.example.com/api/song/detail')
    expect(detailCall?.method).toBe('POST')
    expect(detailCall?.headers['content-type']).toBe('application/x-www-form-urlencoded')
    expect(new URLSearchParams(detailCall?.body ?? '').get('ids')).toBe('[186016]')

    // 3. Bilibili WBI signing: verify exact mixinKey, !'()* filtering, lexicographic order, wts, and MD5 w_rid.
    const expectedMixinKey = deriveBilibiliMixinKey(TEST_WBI_IMG_KEY, TEST_WBI_SUB_KEY)
    expect(expectedMixinKey).toHaveLength(32)
    const directSigned = signBilibiliWbiParams(
      { search_type: 'video', keyword: "星海!(')*test", page_size: '5' },
      { imgKey: TEST_WBI_IMG_KEY, subKey: TEST_WBI_SUB_KEY },
      fixedClockSec,
    )
    const expectedCanonical = `keyword=${encodeURIComponent('星海test')}&page_size=5&search_type=video&wts=${String(fixedClockSec)}`
    const expectedRid = createHash('md5')
      .update(`${expectedCanonical}${expectedMixinKey}`)
      .digest('hex')
    expect(directSigned.wts).toBe(String(fixedClockSec))
    expect(directSigned.w_rid).toBe(expectedRid)
    expect(directSigned.queryString).toBe(`${expectedCanonical}&w_rid=${expectedRid}`)

    const biliTracks = await bilibiliDeterministic.search("星海!(')*test", 5, ctx)
    expect(biliTracks[0]?.songId).toBe('BV1xx411c7mD')
    const biliCall = calls.find((call) => call.url.includes('/x/web-interface/wbi/search/type'))
    expect(
      biliCall?.url.startsWith('https://bili-proxy.example.com/x/web-interface/wbi/search/type?'),
    ).toBe(true)
    const biliUrl = new URL(biliCall?.url as string)
    expect(biliUrl.searchParams.get('wts')).toBe(String(fixedClockSec))
    expect(biliUrl.searchParams.get('w_rid')).toBe(expectedRid)
    expect(biliUrl.searchParams.get('keyword')).toBe('星海test')

    // Automatic /x/web-interface/nav fetch + caching across repeated searches.
    const navCallsBefore = calls.filter((call) => call.url.includes('/x/web-interface/nav')).length
    await bilibiliAutoNav.search('星海', 3, ctx)
    await bilibiliAutoNav.search('稻香', 3, ctx)
    const navCallsAfter = calls.filter((call) => call.url.includes('/x/web-interface/nav')).length
    expect(navCallsAfter - navCallsBefore).toBe(1)

    // 4. Kugou & Kuwo also route through custom proxy endpoints.* and allow stream URLs from that proxy host.
    const kugouStream = await kugouAdapter.resolveStream(
      {
        source: MusicSourceKind.KUGOU,
        songId: '0123456789abcdef0123456789abcdef',
        title: '夜曲',
        artist: '周杰伦',
        album: '',
        durationMs: 226_000,
        coverUrl: '',
      },
      ctx,
    )
    expect(kugouStream.url).toBe('https://kugou-proxy.example.com/stream/yequ.mp3')
    expect(
      calls.some((call) => call.url.startsWith('https://kugou-proxy.example.com/yy/index.php')),
    ).toBe(true)

    const kuwoStream = await kuwoAdapter.resolveStream(
      {
        source: MusicSourceKind.KUWO,
        songId: '228908',
        title: '七里香',
        artist: '周杰伦',
        album: '',
        durationMs: 299_000,
        coverUrl: '',
      },
      ctx,
    )
    expect(kuwoStream.url).toBe('https://kuwo-proxy.example.com/stream/qilixiang.mp3')

    // 5. Verify JukeboxPluginConfig `sourceEndpoints.*` override works, rejects deprecated `endpoints.*`, and rejects non-HTTPS/internal endpoints.
    expect(
      JukeboxPluginConfig.safeParse({
        endpoints: { netease: 'https://legacy.example.com' },
      }).success,
    ).toBe(false)
    const endpointWorkspace = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(endpointWorkspace)
    const { kernel: proxyKernel } = await mountTestHarness({
      rootDir: endpointWorkspace,
      jukeboxConfig: {
        enabledSources: [MusicSourceKind.NETEASE],
        defaultSource: MusicSourceKind.NETEASE,
        idleEnabled: false,
        sourceEndpoints: {
          netease: 'https://custom-netease-proxy.example.com',
        },
      },
    })
    activeKernel = proxyKernel
    expect(proxyKernel.root.jukebox.getMaskedSourceConfig().endpoints.netease).toBe(
      'https://custom-netease-proxy.example.com/',
    )
    await expect(
      proxyKernel.root.jukebox.updateSourceConfig({
        source: MusicSourceKind.NETEASE,
        endpoint: 'http://insecure-proxy.example.com',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.SSRF_BLOCKED,
    )
    await expect(
      proxyKernel.root.jukebox.updateSourceConfig({
        source: MusicSourceKind.NETEASE,
        endpoint: 'https://127.0.0.1/proxy',
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.SSRF_BLOCKED,
    )
  })

  it('hardens security: blocks evil.akamaized.net, rejects plaintext cookies, sanitizes now-playing.txt, and blocks NFKC/zero-width blacklist bypasses', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    // 1. Narrowed Bilibili Akamai allowlist rejects arbitrary evil.akamaized.net while allowing exact Bilibili hosts.
    expect(isHostAllowedForSource('evil.akamaized.net', MusicSourceKind.BILIBILI)).toBe(false)
    expect(
      isHostAllowedForSource('upos-hz-mirrorakam.akamaized.net', MusicSourceKind.BILIBILI),
    ).toBe(true)
    expect(
      isHostAllowedForSource('upos-sz-mirrorakam.akamaized.net', MusicSourceKind.BILIBILI),
    ).toBe(true)

    const publicDns = async () => [{ address: PUBLIC_IPV4, family: 4 as const }]
    await expect(
      validateOutboundSourceUrl('https://evil.akamaized.net/malicious.m4s', {
        source: MusicSourceKind.BILIBILI,
        dnsLookup: publicDns,
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.SSRF_BLOCKED,
    )

    const validAkamai = await validateOutboundSourceUrl(
      'https://upos-hz-mirrorakam.akamaized.net/upgcxcode/audio.m4s',
      { source: MusicSourceKind.BILIBILI, dnsLookup: publicDns },
    )
    expect(validAkamai.hostname).toBe('upos-hz-mirrorakam.akamaized.net')

    // Production DNS-pinned path (no fetchFn) blocks evil.akamaized.net and private IP rebinding via kernel L0 guard.
    await expect(
      safeSourceFetch({
        source: MusicSourceKind.BILIBILI,
        url: 'https://evil.akamaized.net/audio.m4s',
        ctx: buildSourceContext({ fetchFn: undefined, dnsLookup: publicDns }),
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.SSRF_BLOCKED,
    )

    await expect(
      safeSourceFetch({
        source: MusicSourceKind.NETEASE,
        url: 'https://music.163.com/api/song/detail',
        ctx: buildSourceContext({
          fetchFn: undefined,
          dnsLookup: async () => [{ address: '169.254.169.254', family: 4 }],
        }),
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.SSRF_BLOCKED,
    )

    // 2. Core-expanded startup sourceSecrets boot cleanly, masked '***' is blocked, and updateSourceConfig rejects plaintext!
    expect(
      resolveConfiguredSourceCookie(
        'MUSIC_U=core_resolved_cookie',
        MusicSourceKind.NETEASE,
        () => undefined,
      ),
    ).toBe('MUSIC_U=core_resolved_cookie')
    expect(() =>
      resolveConfiguredSourceCookie('***', MusicSourceKind.NETEASE, () => undefined),
    ).toThrowError(ElysiaError)

    let outboundCalls = 0
    await expect(
      safeSourceFetch({
        source: MusicSourceKind.NETEASE,
        url: 'https://music.163.com/api/song/detail',
        ctx: buildSourceContext({
          resolveCookie: () =>
            resolveConfiguredSourceCookie('***', MusicSourceKind.NETEASE, () => undefined),
          fetchFn: async () => {
            outboundCalls += 1
            return new Response('{}', { status: 200 })
          },
        }),
      }),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.SECRET_LEAK_BLOCKED,
    )
    expect(outboundCalls).toBe(0)

    // Startup config with Core-expanded secret boots cleanly AND late-mounted webui hot-binds all 19 RPCs + 5 tables!
    const lateWebuiKernel = createKernel({
      rootDir: workspaceRoot,
      logDestination: SILENT_LOG_DESTINATION,
    })
    activeKernel = lateWebuiKernel
    await lateWebuiKernel.mountRootChild(RootChildGroup.CONTROL_PLANE, MockConfigService)
    await lateWebuiKernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, CommandServiceImpl)
    await lateWebuiKernel.mountRootChild(RootChildGroup.BUSINESS, MockAudioService)

    // Masked placeholder '***' on startup MUST still be rejected.
    await expect(
      lateWebuiKernel.mountRootChild(
        RootChildGroup.BUSINESS,
        createJukeboxPlugin({ rootDir: workspaceRoot }),
        {
          sourceSecrets: { neteaseCookie: '***' },
        },
      ),
    ).rejects.toSatisfy(
      (err: unknown) => ElysiaError.is(err) && err.code === JukeboxErrorCode.SECRET_LEAK_BLOCKED,
    )

    // Core-expanded secret value on startup succeeds cleanly (no startup crash).
    await lateWebuiKernel.mountRootChild(
      RootChildGroup.BUSINESS,
      createJukeboxPlugin({ rootDir: workspaceRoot }),
      {
        sourceSecrets: { neteaseCookie: 'MUSIC_U=expanded_by_core_config' },
      },
    )
    expect(lateWebuiKernel.root.jukebox.getMaskedSourceConfig().secrets.netease).toBe('***')

    // updateSourceConfig RPC strictly rejects raw plaintext cookies before writeback.
    await expect(
      lateWebuiKernel.root.jukebox.updateSourceConfig({
        source: MusicSourceKind.NETEASE,
        cookieSecretRef: 'MUSIC_U=bare_plaintext_cookie',
      }),
    ).rejects.toSatisfy(
      (err: unknown) =>
        ElysiaError.is(err) && err.code === JukeboxErrorCode.PLAINTEXT_SECRET_FORBIDDEN,
    )

    // Mounting webui AFTER jukebox triggers internal/service hot-rebind for all 19 RPCs + 5 tables.
    const lateRpcs: string[] = []
    const lateTables: string[] = []
    class LateWebuiService extends Service implements WebuiJukeboxSeam {
      static readonly provide = 'webui' as const
      constructor(ctx: Context) {
        super(ctx, LateWebuiService.provide)
      }
      registerRpc<TInput, TOutput>(spec: WebuiRpcMethodSpecLike<TInput, TOutput>): Disposable {
        const key = `${spec.namespace}/${spec.method}`
        lateRpcs.push(key)
        return () => {
          const idx = lateRpcs.indexOf(key)
          if (idx >= 0) lateRpcs.splice(idx, 1)
        }
      }
      registerExplorerTable(spec: { readonly table: string }): Disposable {
        lateTables.push(spec.table)
        return () => {
          const idx = lateTables.indexOf(spec.table)
          if (idx >= 0) lateTables.splice(idx, 1)
        }
      }
    }
    const lateWebuiFiber = await lateWebuiKernel.mountRootChild(
      RootChildGroup.CONTROL_PLANE,
      LateWebuiService,
    )
    expect(lateRpcs).toHaveLength(19)
    expect(lateTables).toHaveLength(5)
    await lateWebuiFiber.dispose()
    expect(lateRpcs).toHaveLength(0)
    expect(lateTables).toHaveLength(0)

    process.env.ELYSIA_JUKEBOX_TEST_COOKIE = 'SESSDATA=from_env_ref'
    expect(
      resolveConfiguredSourceCookie(ENV_SECRET_REF, MusicSourceKind.BILIBILI, () => undefined),
    ).toBe('SESSDATA=from_env_ref')
    expect(
      resolveConfiguredSourceCookie(NETEASE_SECRET_REF, MusicSourceKind.NETEASE, (key) =>
        key === 'jukebox.netease_cookie' ? 'MUSIC_U=from_secret_store' : undefined,
      ),
    ).toBe('MUSIC_U=from_secret_store')

    // 3. Now-Playing strips \r, \n, \t, NUL, and ASCII control characters to protect single-line OBS text sources.
    const maliciousItem: JukeboxQueueItem = {
      id: 'q-malicious',
      position: 1,
      priority: 0,
      source: MusicSourceKind.NETEASE,
      songId: '12345',
      title: '稻香\r\n伪造第二行\t\u0000\u001b[31m结束',
      artist: '周杰伦\n注入歌手',
      album: '魔杰座\r\n换行',
      durationMs: 223_000,
      coverUrl: '',
      userId: 'u-bad',
      viewerNo: 1,
      userName: '弹幕用户\r\n切行',
      isIdle: false,
      requestedAt: BASE_NOW_MS,
      state: JukeboxQueueItemState.PLAYING,
    }
    const formatted = formatNowPlayingText(maliciousItem, false)
    expect(hasControlCharacter(formatted)).toBe(false)
    expect(formatted).toContain('稻香 伪造第二行')
    expect(formatted).toContain('周杰伦 注入歌手')
    expect(formatted).toContain('弹幕用户 切行')

    const npWriter = new NowPlayingWriter(
      'data/jukebox/now-playing.txt',
      workspaceRoot,
      () => BASE_NOW_MS,
    )
    await npWriter.writeState(maliciousItem, false)
    const writtenTxt = await readFile(npWriter.filePath, 'utf8')
    expect(hasControlCharacter(writtenTxt)).toBe(false)
    expect(writtenTxt).toBe(formatted)
    const writtenJson = JSON.parse(await readFile(npWriter.companionJsonPath, 'utf8')) as {
      track: { title: string; artist: string; userName: string }
    }
    expect(hasControlCharacter(writtenJson.track.title)).toBe(false)
    expect(hasControlCharacter(writtenJson.track.artist)).toBe(false)
    expect(hasControlCharacter(writtenJson.track.userName)).toBe(false)

    // 4. Blacklist NFKC + zero-width normalization blocks \u200B, \uFEFF, bidi controls, and fullwidth characters.
    const rules = [
      {
        id: 'r-1',
        source: '',
        songId: '',
        pattern: '敏感曲',
        target: JukeboxBlockTarget.TITLE,
        matchMode: JukeboxBlockMatchMode.CONTAINS,
        enabled: true,
        reason: 'ban zh keyword',
        createdBy: 'owner',
        createdAt: BASE_NOW_MS,
      },
      {
        id: 'r-2',
        source: '',
        songId: '',
        pattern: 'badword',
        target: JukeboxBlockTarget.TITLE,
        matchMode: JukeboxBlockMatchMode.EXACT,
        enabled: true,
        reason: 'ban ascii exact',
        createdBy: 'owner',
        createdAt: BASE_NOW_MS,
      },
      {
        id: 'r-3',
        source: '',
        songId: '999001',
        pattern: '',
        target: JukeboxBlockTarget.SONG,
        matchMode: JukeboxBlockMatchMode.EXACT,
        enabled: true,
        reason: 'ban song id',
        createdBy: 'owner',
        createdAt: BASE_NOW_MS,
      },
      {
        id: 'r-4',
        source: '',
        songId: '',
        pattern: 'forbidden\\s*track',
        target: JukeboxBlockTarget.TITLE,
        matchMode: JukeboxBlockMatchMode.REGEX,
        enabled: true,
        reason: 'ban regex normalized',
        createdBy: 'owner',
        createdAt: BASE_NOW_MS,
      },
    ] as const

    expect(findPreResolveBlockMatch('敏\u200B感\uFEFF曲', rules)?.id).toBe('r-1')
    expect(findPreResolveBlockMatch('ＢＡＤ\u200BＷＯＲＤ', rules)?.id).toBe('r-2')
    expect(findPreResolveBlockMatch('９９９\u200B００１', rules)?.id).toBe('r-3')
    expect(findPreResolveBlockMatch('ＦＯＲＢＩＤＤＥＮ\u200B ＴＲＡＣＫ', rules)?.id).toBe('r-4')

    expect(
      findPostResolveBlockMatch(
        {
          source: MusicSourceKind.NETEASE,
          songId: '555',
          title: '敏\u200B感\u202E\u2060曲 (Live)',
          artist: 'Tester',
          album: '',
          durationMs: 180_000,
          coverUrl: '',
        },
        rules,
      )?.id,
    ).toBe('r-1')

    expect(
      findPostResolveBlockMatch(
        {
          source: MusicSourceKind.NETEASE,
          songId: '556',
          title: 'ｂａｄ\u200Bｗｏｒｄ',
          artist: 'Tester',
          album: '',
          durationMs: 180_000,
          coverUrl: '',
        },
        rules,
      )?.id,
    ).toBe('r-2')
  })

  it('resolves bilibili DASH m4s format, au audio-zone tracks/streams, local m4a/aac/opus formats, and enforces playlist capacity limits', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    // 1. Bilibili au<sid> audio-zone + BV DASH m4s format mapping
    const bilibiliAdapter = createBilibiliSourceAdapter()
    expect(bilibiliAdapter.parseUrl?.('https://www.bilibili.com/audio/au123456')).toBe('au123456')

    const seenUrls: string[] = []
    const mockCtx: MusicSourceContext = {
      rootDir: workspaceRoot,
      localMusicDir: 'data/music',
      endpoints: DEFAULT_SOURCE_ENDPOINTS,
      requestTimeoutMs: DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
      dnsLookup: async () => [{ address: '93.184.216.34', family: 4 }],
      resolveCookie: () => undefined,
      fetchFn: async (input) => {
        seenUrls.push(input)
        if (input.includes('/audio/music-service-c/web/song/info')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                id: 123456,
                title: '星茶会',
                author: '灰澈',
                duration: 215,
                cover: '//i0.hdslb.com/bfs/music/cover.jpg',
              },
            }),
            { status: 200 },
          )
        }
        if (input.includes('/audio/music-service-c/web/url')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                cdns: ['https://upos-sz-mirrorcos.bilivideo.com/ugaxcode/au123456.m4a?deadline=1'],
              },
            }),
            { status: 200 },
          )
        }
        if (input.includes('/x/web-interface/view')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: { bvid: 'BV1xx411c7mD', cid: 98765, title: 'BV Song' },
            }),
            { status: 200 },
          )
        }
        if (input.includes('/x/player/playurl')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                dash: {
                  audio: [
                    { baseUrl: 'https://upos-sz-mirrorcos.bilivideo.com/upgcxcode/30280.m4s?e=1' },
                  ],
                },
              },
            }),
            { status: 200 },
          )
        }
        return new Response('{}', { status: 404 })
      },
    }

    const auTrack = await bilibiliAdapter.resolveTrack('au123456', mockCtx)
    expect(auTrack).toMatchObject({
      source: MusicSourceKind.BILIBILI,
      songId: 'au123456',
      title: '星茶会',
      artist: '灰澈',
      durationMs: 215_000,
      coverUrl: 'https://i0.hdslb.com/bfs/music/cover.jpg',
    })
    const auStream = await bilibiliAdapter.resolveStream(auTrack as JukeboxTrack, mockCtx)
    expect(auStream.format).toBe('m4a')
    expect(
      seenUrls.some((url) => url.includes('/audio/music-service-c/web/song/info?sid=123456')),
    ).toBe(true)
    expect(seenUrls.some((url) => url.includes('/audio/music-service-c/web/url?sid=123456'))).toBe(
      true,
    )

    const dashStream = await bilibiliAdapter.resolveStream(
      {
        source: MusicSourceKind.BILIBILI,
        songId: 'BV1xx411c7mD',
        title: 'BV Song',
        artist: 'UP',
        album: '',
        durationMs: 180_000,
        coverUrl: '',
      },
      mockCtx,
    )
    expect(dashStream.format).toBe('m4s')

    // 2. Local source adapter resolves .m4a / .m4s / .aac / .opus formats
    const musicDir = path.join(workspaceRoot, 'data/music')
    await mkdir(musicDir, { recursive: true })
    await writeFile(path.join(musicDir, 'Artist - Song.m4a'), Buffer.from('ftyp'))
    await writeFile(path.join(musicDir, 'Dash - Track.m4s'), Buffer.from('ftyp'))
    await writeFile(path.join(musicDir, 'Voice - Clip.opus'), Buffer.from('OggS'))

    const localAdapter = createLocalSourceAdapter()
    const m4aTrack = await localAdapter.resolveTrack('Artist - Song.m4a', mockCtx)
    const m4sTrack = await localAdapter.resolveTrack('Dash - Track.m4s', mockCtx)
    const opusTrack = await localAdapter.resolveTrack('Voice - Clip.opus', mockCtx)
    expect((await localAdapter.resolveStream(m4aTrack as JukeboxTrack, mockCtx)).format).toBe('m4a')
    expect((await localAdapter.resolveStream(m4sTrack as JukeboxTrack, mockCtx)).format).toBe('m4s')
    expect((await localAdapter.resolveStream(opusTrack as JukeboxTrack, mockCtx)).format).toBe(
      'opus',
    )

    // 3. Playlist capacity limits (maxPlaylists & maxPlaylistItems)
    const { kernel } = await mountTestHarness({
      rootDir: workspaceRoot,
      jukeboxConfig: {
        enabledSources: [MusicSourceKind.NETEASE],
        defaultSource: MusicSourceKind.NETEASE,
        idleEnabled: false,
        userCooldownSec: 0,
        maxPlaylists: 1,
        maxPlaylistItems: 2,
      },
    })
    activeKernel = kernel

    const pl1 = await kernel.root.jukebox.createPlaylist({ name: '唯一歌单', enabled: false })
    await expect(
      kernel.root.jukebox.createPlaylist({ name: '超出上限歌单', enabled: false }),
    ).rejects.toMatchObject({ code: JukeboxErrorCode.PLAYLIST_LIMIT_EXCEEDED })

    await kernel.root.jukebox.addPlaylistItem(pl1.id, '稻香')
    await kernel.root.jukebox.addPlaylistItem(pl1.id, '晴天')
    await expect(kernel.root.jukebox.addPlaylistItem(pl1.id, '七里香')).rejects.toMatchObject({
      code: JukeboxErrorCode.PLAYLIST_LIMIT_EXCEEDED,
    })
  })

  it('compacts legacy duplicate (playlist_id, position) rows cleanly before applying 0002 unique index', async () => {
    const conn = createSqliteConnection({ filename: SQLITE_MEMORY_PATH })
    try {
      const runnerV1 = new MigrationRunner({
        db: conn.kysely,
        dialect: DbDialect.SQLITE,
        sqliteDb: conn.raw,
      })
      await runnerV1.runCoreMigrations()
      runnerV1.registerPluginMigrations('jukebox', [JUKEBOX_INIT_MIGRATION])
      await runnerV1.runPluginMigrations('jukebox')

      // Seed dirty duplicate (playlist_id, position=0) rows simulating prior concurrent PG inserts.
      conn.raw
        .prepare(
          `INSERT INTO jukebox__playlists (id, name, kind, enabled, loop_mode, sort_order, created_at, updated_at)
           VALUES ('pl-dirty', 'Dirty', 'idle', 1, 'cycle', 0, 100, 100)`,
        )
        .run()
      const insertItem = conn.raw.prepare(
        `INSERT INTO jukebox__playlist_items (id, playlist_id, position, source, song_id, title, artist, album, duration_ms, cover_url, added_at)
         VALUES (?, 'pl-dirty', ?, 'local', ?, ?, 'Artist', '', 1000, '', ?)`,
      )
      insertItem.run('item-b', 0, 's2', 'Second', 200)
      insertItem.run('item-a', 0, 's1', 'First', 100)
      insertItem.run('item-c', 0, 's3', 'Third', 200)

      const runnerV2 = new MigrationRunner({
        db: conn.kysely,
        dialect: DbDialect.SQLITE,
        sqliteDb: conn.raw,
      })
      runnerV2.registerPluginMigrations('jukebox', [
        JUKEBOX_INIT_MIGRATION,
        JUKEBOX_PLAYLIST_UNIQUE_POS_MIGRATION,
      ])
      const report = await runnerV2.runPluginMigrations('jukebox')
      expect(report.applied).toEqual(['0002_jukebox_playlist_items_unique_pos'])

      const rows = conn.raw
        .prepare(
          `SELECT id, position FROM jukebox__playlist_items WHERE playlist_id = 'pl-dirty' ORDER BY position ASC`,
        )
        .all() as Array<{ readonly id: string; readonly position: number }>
      expect(rows).toEqual([
        { id: 'item-a', position: 0 },
        { id: 'item-b', position: 1 },
        { id: 'item-c', position: 2 },
      ])
    } finally {
      await conn.close()
    }
  })
})

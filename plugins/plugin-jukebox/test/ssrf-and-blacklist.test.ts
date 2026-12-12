import { mkdir, mkdtemp, rm, symlink, writeFile } from 'node:fs/promises'
import os from 'node:os'
import path from 'node:path'
import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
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
import { afterEach, describe, expect, it } from 'vitest'
import {
  assertSafeSecretUpdate,
  assertSecretReferenceOnly,
  assertUsableOutboundCredential,
  createBilibiliSourceAdapter,
  createKugouSourceAdapter,
  createKuwoSourceAdapter,
  createLocalSourceAdapter,
  createNeteaseSourceAdapter,
  createQqMusicSourceAdapter,
  DEFAULT_SOURCE_ENDPOINTS,
  DEFAULT_SOURCE_REQUEST_TIMEOUT_MS,
  findPostResolveBlockMatch,
  findPreResolveBlockMatch,
  isHostAllowedForSource,
  isPrivateOrReservedIp,
  isUrlLikeQuery,
  JUKEBOX_MIGRATIONS,
  JUKEBOX_PLUGIN_SHORT_NAME,
  JukeboxBlacklistStore,
  JukeboxBlockMatchMode,
  JukeboxBlockTarget,
  JukeboxErrorCode,
  MASKED_SECRET_VALUE,
  type MusicSourceContext,
  MusicSourceKind,
  safeSourceFetch,
  validateLocalMusicFilePath,
  validateOutboundSourceUrl,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const PUBLIC_IPV4 = '93.184.216.34'
const TEMP_PREFIX = 'elysia-jukebox-sec-'
const NETEASE_SECRET_REF = ['$', '{secret:jukebox.netease_cookie}'].join('')

class StubConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'jukebox-security-test',
      loadedAt: Date.now(),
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
    return { rev: 1, snapshotHash: 'jukebox-security-test', rawJsonc: '{}', data: {} }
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

function expectJukeboxErrorCode(fn: () => unknown, expectedCode: JukeboxErrorCode): void {
  try {
    fn()
    expect.unreachable(`Expected error ${expectedCode}`)
  } catch (error: unknown) {
    expect(ElysiaError.is(error)).toBe(true)
    if (ElysiaError.is(error)) {
      expect(error.code).toBe(expectedCode)
    }
  }
}

async function expectAsyncJukeboxErrorCode(
  promise: Promise<unknown>,
  expectedCode: JukeboxErrorCode,
): Promise<void> {
  try {
    await promise
    expect.unreachable(`Expected async error ${expectedCode}`)
  } catch (error: unknown) {
    expect(ElysiaError.is(error)).toBe(true)
    if (ElysiaError.is(error)) {
      expect(error.code).toBe(expectedCode)
    }
  }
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

describe('plugin-jukebox SSRF guard, local path isolation, anti-masked secret leak, and dual blacklist', () => {
  const tempDirs: string[] = []
  let kernel: KernelHandle | null = null

  afterEach(async () => {
    if (kernel !== null) {
      await kernel.shutdown()
      kernel = null
    }
    for (const dir of tempDirs.splice(0)) {
      await rm(dir, { recursive: true, force: true })
    }
  })

  it('blocks non-HTTPS schemes, private/metadata IPs, IPv4-mapped IPv6, DNS rebinding, and redirect escapes', async () => {
    const privateIps = [
      '127.0.0.1',
      '10.0.0.5',
      '172.16.0.1',
      '192.168.1.10',
      '169.254.169.254',
      '100.64.0.1',
      '0.0.0.0',
      '::1',
      '::',
      '::ffff:127.0.0.1',
      '::ffff:169.254.169.254',
      'fe80::1',
      'fc00::1',
      '2002:7f00:0001::1',
      '64:ff9b::169.254.169.254',
      'fe80::1%eth0',
    ]
    for (const ip of privateIps) {
      expect(isPrivateOrReservedIp(ip)).toBe(true)
    }
    expect(isPrivateOrReservedIp(PUBLIC_IPV4)).toBe(false)
    expect(isHostAllowedForSource('.kugou.com', MusicSourceKind.KUGOU)).toBe(false)
    expect(isHostAllowedForSource('.music.126.net', MusicSourceKind.NETEASE)).toBe(false)
    expect(isHostAllowedForSource('m7.music.126.net', MusicSourceKind.NETEASE)).toBe(true)
    expect(isUrlLikeQuery('local:Artist - Song.mp3')).toBe(false)
    expect(isUrlLikeQuery('Re:Zero')).toBe(false)
    expect(isUrlLikeQuery('Fate:Stay Night')).toBe(false)
    expect(isUrlLikeQuery('file:///etc/passwd')).toBe(true)
    expect(isUrlLikeQuery('gopher://127.0.0.1:6379/')).toBe(true)
    expect(isUrlLikeQuery('javascript:alert(1)')).toBe(true)

    const publicDns = async () => [{ address: PUBLIC_IPV4, family: 4 as const }]
    const forbiddenUrls = [
      'http://music.163.com/song?id=186016',
      'file:///etc/passwd',
      'ftp://music.163.com/song.mp3',
      'gopher://127.0.0.1:6379/',
      'javascript:alert(1)',
      'https://127.0.0.1/song?id=1',
      'https://169.254.169.254/latest/meta-data/',
      'https://[::1]/song?id=1',
      'https://[::ffff:127.0.0.1]/song?id=1',
      'https://localhost/song?id=1',
      'https://metadata.google.internal/computeMetadata/v1/',
      'https://evil.example.com/song?id=1',
      'https://evilmusic.163.com/song?id=1',
      'https://music.163.com.evil.com/song?id=1',
      'https://user:pass@music.163.com/song?id=1',
      'https://music.163.com/song%00?id=1',
    ]
    for (const url of forbiddenUrls) {
      await expectAsyncJukeboxErrorCode(
        validateOutboundSourceUrl(url, { dnsLookup: publicDns }),
        JukeboxErrorCode.SSRF_BLOCKED,
      )
    }

    // DNS rebinding to cloud metadata IP on an allowlisted official domain must be blocked.
    await expectAsyncJukeboxErrorCode(
      validateOutboundSourceUrl('https://music.163.com/api/song/detail?ids=[1]', {
        source: MusicSourceKind.NETEASE,
        dnsLookup: async () => [
          { address: PUBLIC_IPV4, family: 4 },
          { address: '169.254.169.254', family: 4 },
        ],
      }),
      JukeboxErrorCode.SSRF_BLOCKED,
    )

    // Redirect to evil/internal host must be blocked AND cross-origin official redirect must strip Cookie.
    let fetchCalls = 0
    await expectAsyncJukeboxErrorCode(
      safeSourceFetch({
        source: MusicSourceKind.NETEASE,
        url: 'https://music.163.com/api/song/detail?ids=[1]',
        ctx: buildSourceContext({
          fetchFn: async () => {
            fetchCalls += 1
            return new Response(null, {
              status: 302,
              headers: { Location: 'https://169.254.169.254/latest/meta-data/' },
            })
          },
        }),
      }),
      JukeboxErrorCode.SSRF_BLOCKED,
    )
    expect(fetchCalls).toBe(1)

    const seenCookies: (string | null)[] = []
    const redirectedResp = await safeSourceFetch({
      source: MusicSourceKind.NETEASE,
      url: 'https://music.163.com/api/song/detail?ids=[1]',
      ctx: buildSourceContext({
        resolveCookie: () => 'MUSIC_U=valid_token_value',
        fetchFn: async (url, init) => {
          const headers = new Headers(init?.headers)
          seenCookies.push(headers.get('Cookie'))
          if (url.startsWith('https://music.163.com/')) {
            return new Response(null, {
              status: 302,
              headers: { Location: 'https://interface.music.163.com/api/song/detail?ids=[1]' },
            })
          }
          return new Response('{"ok":true}', { status: 200 })
        },
      }),
    })
    expect(redirectedResp.status).toBe(200)
    expect(seenCookies).toEqual(['MUSIC_U=valid_token_value', null])

    // Upstream API returning a non-whitelisted/internal audio stream URL must be blocked before audio.play.
    const netease = createNeteaseSourceAdapter()
    await expectAsyncJukeboxErrorCode(
      netease.resolveStream(
        {
          source: MusicSourceKind.NETEASE,
          songId: '186016',
          title: '稻香',
          artist: '周杰伦',
          album: '魔杰座',
          durationMs: 223_000,
          coverUrl: '',
        },
        buildSourceContext({
          fetchFn: async () =>
            new Response(
              JSON.stringify({ data: [{ url: 'http://127.0.0.1:19277/internal.mp3' }] }),
              { status: 200 },
            ),
        }),
      ),
      JukeboxErrorCode.SSRF_BLOCKED,
    )
  })

  it('blocks local path traversal, non-audio extensions, and live/dangling symlink escapes', async () => {
    const workspaceRoot = await mkdtemp(path.join(os.tmpdir(), TEMP_PREFIX))
    tempDirs.push(workspaceRoot)

    const musicDir = path.join(workspaceRoot, 'data', 'music')
    const outsideDir = path.join(workspaceRoot, 'outside')
    await mkdir(musicDir, { recursive: true })
    await mkdir(outsideDir, { recursive: true })

    const safeSongPath = path.join(musicDir, 'Jay Chou - 稻香.mp3')
    const outsideSongPath = path.join(outsideDir, 'secret.mp3')
    const textFilePath = path.join(musicDir, 'notes.txt')
    await writeFile(safeSongPath, 'ID3-safe')
    await writeFile(outsideSongPath, 'ID3-outside')
    await writeFile(textFilePath, 'not audio')

    const valid = await validateLocalMusicFilePath(
      'Jay Chou - 稻香.mp3',
      'data/music',
      workspaceRoot,
    )
    expect(valid.relativePosixPath).toBe('Jay Chou - 稻香.mp3')
    expect(valid.fileUrl.startsWith('file://')).toBe(true)

    const forbiddenPaths = [
      '../outside/secret.mp3',
      '../../outside/secret.mp3',
      'Jay Chou - 稻香.mp3\0.txt',
      'notes.txt',
      '\\\\evil-host\\share\\track.mp3',
      outsideSongPath,
    ]
    for (const candidate of forbiddenPaths) {
      await expectAsyncJukeboxErrorCode(
        validateLocalMusicFilePath(candidate, 'data/music', workspaceRoot),
        JukeboxErrorCode.PATH_FORBIDDEN,
      )
    }

    const symlinkEscapePath = path.join(musicDir, 'escape-link.mp3')
    const danglingLinkPath = path.join(musicDir, 'dangling-link.mp3')
    let hasCreatedSymlinks = false
    try {
      await symlink(outsideSongPath, symlinkEscapePath, 'file')
      await symlink(path.join(outsideDir, 'missing.mp3'), danglingLinkPath, 'file')
      hasCreatedSymlinks = true
    } catch {
      // Unprivileged Windows environments without Developer Mode may forbid file symlinks; try directory junction.
      const junctionDirPath = path.join(musicDir, 'escape-junction')
      await symlink(outsideDir, junctionDirPath, 'junction')
      await expectAsyncJukeboxErrorCode(
        validateLocalMusicFilePath('escape-junction/secret.mp3', 'data/music', workspaceRoot),
        JukeboxErrorCode.PATH_FORBIDDEN,
      )
    }

    if (hasCreatedSymlinks) {
      await expectAsyncJukeboxErrorCode(
        validateLocalMusicFilePath('escape-link.mp3', 'data/music', workspaceRoot),
        JukeboxErrorCode.PATH_FORBIDDEN,
      )
      await expectAsyncJukeboxErrorCode(
        validateLocalMusicFilePath('dangling-link.mp3', 'data/music', workspaceRoot),
        JukeboxErrorCode.PATH_FORBIDDEN,
      )
    }

    // Local search returns only the legitimate track and never leaks escaped targets.
    const localAdapter = createLocalSourceAdapter()
    const results = await localAdapter.search(
      '',
      10,
      buildSourceContext({ rootDir: workspaceRoot, localMusicDir: 'data/music' }),
    )
    expect(results).toHaveLength(1)
    expect(results[0]?.title).toBe('稻香')
    expect(results[0]?.artist).toBe('Jay Chou')
  })

  it('enforces anti-masked credential leak guard and secret-reference-only storage', async () => {
    // 1. Submitting masked placeholder while changing endpoint host MUST be blocked.
    expectJukeboxErrorCode(
      () =>
        assertSafeSecretUpdate({
          source: MusicSourceKind.NETEASE,
          currentEndpoint: 'https://music.163.com',
          nextEndpoint: 'https://interface.music.163.com',
          currentSecretRef: NETEASE_SECRET_REF,
          submittedSecretRef: MASKED_SECRET_VALUE,
        }),
      JukeboxErrorCode.SECRET_LEAK_BLOCKED,
    )

    // 2. Changing origin while implicitly retaining existing credential MUST be blocked.
    expectJukeboxErrorCode(
      () =>
        assertSafeSecretUpdate({
          source: MusicSourceKind.NETEASE,
          currentEndpoint: 'https://music.163.com',
          nextEndpoint: 'https://interface.music.163.com',
          currentSecretRef: NETEASE_SECRET_REF,
        }),
      JukeboxErrorCode.SECRET_LEAK_BLOCKED,
    )

    // 3. Plaintext cookie submission is forbidden; only secret/env references allowed.
    expectJukeboxErrorCode(
      () => assertSecretReferenceOnly('MUSIC_U=raw_plaintext_secret', 'neteaseCookie'),
      JukeboxErrorCode.PLAINTEXT_SECRET_FORBIDDEN,
    )
    expectJukeboxErrorCode(
      () => assertSecretReferenceOnly('***', 'neteaseCookie'),
      JukeboxErrorCode.SECRET_LEAK_BLOCKED,
    )
    expect(assertSecretReferenceOnly(NETEASE_SECRET_REF, 'neteaseCookie')).toBe(NETEASE_SECRET_REF)

    // 4. Keeping masked placeholder on UNCHANGED endpoint safely preserves existing secret ref.
    const unchanged = assertSafeSecretUpdate({
      source: MusicSourceKind.NETEASE,
      currentEndpoint: 'https://music.163.com',
      nextEndpoint: 'https://music.163.com',
      currentSecretRef: NETEASE_SECRET_REF,
      submittedSecretRef: MASKED_SECRET_VALUE,
    })
    expect(unchanged.secretRef).toBe(NETEASE_SECRET_REF)

    // 5. Outbound HTTP fetch MUST refuse sending any masked/redacted placeholder over the wire.
    for (const maskedCandidate of [
      '***',
      '[REDACTED]',
      '<redacted>',
      'REDACTED',
      'Bearer [REDACTED]',
    ]) {
      expectJukeboxErrorCode(
        () => assertUsableOutboundCredential(maskedCandidate, MusicSourceKind.NETEASE),
        JukeboxErrorCode.SECRET_LEAK_BLOCKED,
      )
    }
    let outboundAttemptCount = 0
    await expectAsyncJukeboxErrorCode(
      safeSourceFetch({
        source: MusicSourceKind.NETEASE,
        url: 'https://music.163.com/api/song/detail?ids=[1]',
        ctx: buildSourceContext({
          resolveCookie: () => '***',
          fetchFn: async () => {
            outboundAttemptCount += 1
            return new Response('{}', { status: 200 })
          },
        }),
      }),
      JukeboxErrorCode.SECRET_LEAK_BLOCKED,
    )
    expect(outboundAttemptCount).toBe(0)
  })

  it('parses official URLs, searches, and resolves verified streams across all 5 online sources', async () => {
    const netease = createNeteaseSourceAdapter()
    const qqmusic = createQqMusicSourceAdapter()
    const bilibili = createBilibiliSourceAdapter()
    const kugou = createKugouSourceAdapter()
    const kuwo = createKuwoSourceAdapter()

    expect(netease.parseUrl?.('https://music.163.com/#/song?id=186016')).toBe('186016')
    expect(qqmusic.parseUrl?.('https://y.qq.com/n/ryqq/songDetail/001Qu4I30eVFYb')).toBe(
      '001Qu4I30eVFYb',
    )
    expect(bilibili.parseUrl?.('https://www.bilibili.com/video/BV1xx411c7mD')).toBe('BV1xx411c7mD')
    expect(
      kugou.parseUrl?.('https://www.kugou.com/song/#hash=0123456789abcdef0123456789abcdef'),
    ).toBeNull()
    expect(
      kugou.parseUrl?.('https://www.kugou.com/song/?hash=0123456789abcdef0123456789abcdef'),
    ).toBe('0123456789abcdef0123456789abcdef')
    expect(kuwo.parseUrl?.('https://www.kuwo.cn/play_detail/228908')).toBe('228908')

    const ctx = buildSourceContext({
      fetchFn: async (url) => {
        if (url.includes('/api/cloudsearch/pc')) {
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
        if (url.includes('/api/song/enhance/player/url')) {
          return new Response(
            JSON.stringify({ data: [{ url: 'https://m7.music.126.net/daoxiang.mp3' }] }),
          )
        }
        if (url.includes('client_search_cp')) {
          return new Response(
            JSON.stringify({
              data: {
                song: {
                  list: [
                    {
                      songmid: '001Qu4I30eVFYb',
                      songname: '晴天',
                      singer: [{ name: '周杰伦' }],
                      interval: 269,
                    },
                  ],
                },
              },
            }),
          )
        }
        if (url.includes('musicu.fcg')) {
          return new Response(
            JSON.stringify({
              req_0: { data: { midurlinfo: [{ purl: 'C400001Qu4I30eVFYb.m4a' }] } },
            }),
          )
        }
        if (url.includes('/x/web-interface/nav')) {
          return new Response(
            JSON.stringify({
              code: 0,
              data: {
                wbi_img: {
                  img_url: 'https://i0.hdslb.com/bfs/wbi/7cd084941338484aae1ad9425b84077c.png',
                  sub_url: 'https://i0.hdslb.com/bfs/wbi/4932caff0ff746eab6f01bf08b70ac45.png',
                },
              },
            }),
          )
        }
        if (url.includes('/x/web-interface/wbi/search/type')) {
          return new Response(
            JSON.stringify({
              data: {
                result: [
                  { bvid: 'BV1xx411c7mD', title: '<em>星海</em>', author: 'UP', duration: '03:20' },
                ],
              },
            }),
          )
        }
        if (url.includes('/x/web-interface/view')) {
          return new Response(
            JSON.stringify({
              data: {
                bvid: 'BV1xx411c7mD',
                cid: 999,
                title: '星海',
                owner: { name: 'UP' },
                duration: 200,
              },
            }),
          )
        }
        if (url.includes('/x/player/playurl')) {
          return new Response(
            JSON.stringify({
              data: { dash: { audio: [{ baseUrl: 'https://upos.bilivideo.com/audio.m4s' }] } },
            }),
          )
        }
        if (url.includes('song_search_v2')) {
          return new Response(
            JSON.stringify({
              data: {
                lists: [
                  {
                    FileHash: '0123456789abcdef0123456789abcdef',
                    SongName: '夜曲',
                    SingerName: '周杰伦',
                    Duration: 226,
                  },
                ],
              },
            }),
          )
        }
        if (url.includes('getdata')) {
          return new Response(
            JSON.stringify({ data: { play_url: 'https://trackercdn.kugou.com/yequ.mp3' } }),
          )
        }
        if (url.includes('searchMusicBykeyWord')) {
          return new Response(
            JSON.stringify({
              data: { list: [{ rid: 228908, name: '七里香', artist: '周杰伦', duration: 299 }] },
            }),
          )
        }
        if (url.includes('playUrl')) {
          return new Response(
            JSON.stringify({ data: { url: 'https://er.sycdn.kuwo.cn/qilixiang.mp3' } }),
          )
        }
        return new Response('{}', { status: 404 })
      },
    })

    const [nTrack] = await netease.search('稻香', 5, ctx)
    expect(nTrack?.songId).toBe('186016')
    if (nTrack === undefined) throw new Error('expected netease track')
    expect((await netease.resolveStream(nTrack, ctx)).url).toBe(
      'https://m7.music.126.net/daoxiang.mp3',
    )

    const [qTrack] = await qqmusic.search('晴天', 5, ctx)
    expect(qTrack?.songId).toBe('001Qu4I30eVFYb')
    if (qTrack === undefined) throw new Error('expected qqmusic track')
    expect((await qqmusic.resolveStream(qTrack, ctx)).url).toContain('ws.stream.qqmusic.qq.com')

    const [bTrack] = await bilibili.search('星海', 5, ctx)
    expect(bTrack?.title).toBe('星海')
    if (bTrack === undefined) throw new Error('expected bilibili track')
    expect((await bilibili.resolveStream(bTrack, ctx)).url).toBe(
      'https://upos.bilivideo.com/audio.m4s',
    )

    const [kgTrack] = await kugou.search('夜曲', 5, ctx)
    expect(kgTrack?.title).toBe('夜曲')
    if (kgTrack === undefined) throw new Error('expected kugou track')
    expect((await kugou.resolveStream(kgTrack, ctx)).url).toBe(
      'https://trackercdn.kugou.com/yequ.mp3',
    )

    const [kwTrack] = await kuwo.search('七里香', 5, ctx)
    expect(kwTrack?.songId).toBe('228908')
    if (kwTrack === undefined) throw new Error('expected kuwo track')
    expect((await kuwo.resolveStream(kwTrack, ctx)).url).toBe(
      'https://er.sycdn.kuwo.cn/qilixiang.mp3',
    )
  })

  it('blocks songs on both pre-resolve keyword and post-resolve ID bypass while rejecting ReDoS regexes', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(JUKEBOX_PLUGIN_SHORT_NAME, JUKEBOX_MIGRATIONS)

    const store = new JukeboxBlacklistStore(kernel.root.db)
    const keywordRule = await store.addRule({
      pattern: '敏感曲',
      target: JukeboxBlockTarget.TITLE,
      matchMode: JukeboxBlockMatchMode.CONTAINS,
      reason: 'banned keyword',
      createdBy: 'owner',
    })
    const artistRule = await store.addRule({
      pattern: '违禁歌手',
      target: JukeboxBlockTarget.ARTIST,
      matchMode: JukeboxBlockMatchMode.EXACT,
      reason: 'banned artist',
      createdBy: 'owner',
    })

    // ReDoS catastrophic backtracking regex must be rejected.
    await expectAsyncJukeboxErrorCode(
      store.addRule({
        pattern: '(a+)+$',
        matchMode: JukeboxBlockMatchMode.REGEX,
      }),
      JukeboxErrorCode.INVALID_INPUT,
    )

    const rules = await store.listEnabledRules()
    // Pre-resolve blocks direct keyword.
    expect(findPreResolveBlockMatch('敏感曲 Live', rules)?.id).toBe(keywordRule.id)

    // Pre-resolve does NOT match raw numeric song ID "999001", so post-resolve catches the bypass!
    expect(findPreResolveBlockMatch('999001', rules)).toBeNull()
    const resolvedBypassTrack = {
      source: MusicSourceKind.NETEASE,
      songId: '999001',
      title: '敏感曲（现场版）',
      artist: '普通歌手',
      album: '',
      durationMs: 180_000,
      coverUrl: '',
    }
    expect(findPostResolveBlockMatch(resolvedBypassTrack, rules)?.id).toBe(keywordRule.id)

    // Post-resolve also catches exact artist match.
    const artistBlockedTrack = {
      source: MusicSourceKind.QQMUSIC,
      songId: '002abc',
      title: '普通歌名',
      artist: '违禁歌手',
      album: '',
      durationMs: 180_000,
      coverUrl: '',
    }
    expect(findPostResolveBlockMatch(artistBlockedTrack, rules)?.id).toBe(artistRule.id)
  })
})

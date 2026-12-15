import http from 'node:http'
import type { AddressInfo } from 'node:net'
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
import { sql } from 'kysely'
import { afterEach, describe, expect, it } from 'vitest'
import WebSocket from 'ws'
import {
  buildStudioSlotRegistrations,
  escapeHtml,
  extractOverlayToken,
  hashOverlayToken,
  InstantRuleEventType,
  issueOverlayTokenRecord,
  LIVE_STUDIO_MIGRATIONS,
  LIVE_STUDIO_PLUGIN_ID,
  LIVE_STUDIO_PLUGIN_SHORT_NAME,
  listOverlayTokenRecords,
  OVERLAY_TOKEN_PREFIX,
  OVERLAY_WS_CLOSE_REVOKED,
  OVERLAY_WS_PATHNAME,
  OverlayServer,
  OverlayViewKind,
  registerLiveStudioWebuiRpcs,
  registerStudioWorkspaceSlots,
  revokeOverlayTokenRecord,
  sanitizeOverlayCssValue,
  type WebuiRpcMethodSpecSeam,
  type WebuiServiceSeam,
  type WebuiSlotRegistrationSeam,
} from '../src/index.ts'

const SILENT_LOG_DESTINATION = { write: (): void => {} }
const BASE_TIME_MS = 1_736_200_000_000
const ONE_HOUR_MS = 60 * 60 * 1_000
const EXPECTED_STUDIO_SLOT_IDS = [
  'live-deck',
  'jukebox',
  'stage-mixer',
  'voice-rules',
  'overlays',
] as const

class StubOverlayConfigService extends Service implements ConfigService {
  static readonly provide = 'config' as const
  private readonly snapshot: ConfigSnapshot

  constructor(ctx: Context) {
    super(ctx, StubOverlayConfigService.provide)
    this.snapshot = Object.freeze({
      rev: 1,
      snapshotHash: 'overlay-auth-test',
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
    return { rev: 1, snapshotHash: 'overlay-auth-test', rawJsonc: '{}', data: {} }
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

  await new Promise<void>((resolve) => {
    server.listen(0, '127.0.0.1', () => resolve())
  })
  const address = server.address() as AddressInfo
  return { server, port: address.port }
}

async function closeHttpServer(server: http.Server): Promise<void> {
  await new Promise<void>((resolve) => {
    server.close(() => resolve())
    server.closeAllConnections?.()
  })
}

function waitForWsOpenAndFirstMessage(ws: WebSocket): Promise<Record<string, unknown>> {
  return new Promise((resolve, reject) => {
    ws.once('error', reject)
    ws.once('message', (raw) => {
      try {
        resolve(JSON.parse(String(raw)) as Record<string, unknown>)
      } catch (error) {
        reject(error)
      }
    })
  })
}

function waitForWsClose(
  ws: WebSocket,
): Promise<{ readonly code: number; readonly reason: string }> {
  return new Promise((resolve) => {
    if (ws.readyState === ws.CLOSED) {
      resolve({ code: 0, reason: '' })
      return
    }
    ws.once('close', (code, reasonBuf) => {
      resolve({ code, reason: reasonBuf.toString('utf8') })
    })
  })
}

describe('OBS read-only overlay authentication, allowedViews isolation, XSS protection, WS revoke, and Studio slots', () => {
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

  it('enforces independent read-only otk_* token auth (rejects admin Cookie/Bearer), allowedViews 403, expiry, and SHA-256 hash-only storage', async () => {
    let nowMs = BASE_TIME_MS
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubOverlayConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(
      LIVE_STUDIO_PLUGIN_SHORT_NAME,
      LIVE_STUDIO_MIGRATIONS,
    )

    activeOverlayServer = new OverlayServer({ db: kernel.root.db, now: () => nowMs })
    const app = activeOverlayServer.honoApp

    const subtitleOnly = await issueOverlayTokenRecord(
      kernel.root.db,
      { label: 'OBS Subtitle Source', views: [OverlayViewKind.SUBTITLE] },
      nowMs,
    )
    expect(subtitleOnly.rawToken.startsWith(OVERLAY_TOKEN_PREFIX)).toBe(true)

    // Verify raw token is NEVER persisted in DB; only SHA-256 hash is stored
    const rawRows = await sql<{ readonly token_hash: string }>`
      SELECT token_hash FROM live_studio__overlay_tokens WHERE id = ${subtitleOnly.id}
    `.execute(kernel.root.db.kysely)
    expect(rawRows.rows[0]?.token_hash).toBe(hashOverlayToken(subtitleOnly.rawToken))
    expect(rawRows.rows[0]?.token_hash).not.toContain(subtitleOnly.rawToken)

    // Missing token -> 401
    expect((await app.request('http://127.0.0.1/subtitle')).status).toBe(401)
    // Forged token -> 401
    expect((await app.request('http://127.0.0.1/subtitle?token=otk_forged_invalid')).status).toBe(
      401,
    )
    // Admin Cookie & Authorization Bearer MUST NOT grant overlay access -> 401!
    const adminCookieRes = await app.request('http://127.0.0.1/subtitle', {
      headers: {
        Cookie: 'elysia_session=super-admin-owner-cookie',
        Authorization: 'Bearer super-admin-static-token',
      },
    })
    expect(adminCookieRes.status).toBe(401)
    expect(
      extractOverlayToken('http://127.0.0.1/subtitle', {
        cookie: 'elysia_session=admin',
        authorization: 'Bearer admin-token',
      }),
    ).toBeNull()

    // Non-GET/HEAD writes are strictly forbidden -> 405
    expect(
      (
        await app.request(`http://127.0.0.1/subtitle?token=${subtitleOnly.rawToken}`, {
          method: 'POST',
        })
      ).status,
    ).toBe(405)

    // Invalid SSE view (400) & unauthorized sibling views (403) MUST NOT mutate lastUsedAt!
    expect(
      (await app.request(`http://127.0.0.1/events?token=${subtitleOnly.rawToken}`)).status,
    ).toBe(400)
    for (const forbiddenView of [
      OverlayViewKind.DANMAKU,
      OverlayViewKind.JUKEBOX,
      OverlayViewKind.STATUS,
    ]) {
      expect(
        (await app.request(`http://127.0.0.1/${forbiddenView}?token=${subtitleOnly.rawToken}`))
          .status,
      ).toBe(403)
      expect(
        (
          await app.request(
            `http://127.0.0.1/snapshot/${forbiddenView}?token=${subtitleOnly.rawToken}`,
          )
        ).status,
      ).toBe(403)
      expect(
        (
          await app.request(
            `http://127.0.0.1/events?view=${forbiddenView}&token=${subtitleOnly.rawToken}`,
          )
        ).status,
      ).toBe(403)
    }
    const beforeAuthorizedUse = (await listOverlayTokenRecords(kernel.root.db)).find(
      (item) => item.id === subtitleOnly.id,
    )
    expect(beforeAuthorizedUse?.lastUsedAt).toBeNull()

    // Authorized view -> 200 OK and now records lastUsedAt
    const allowedHtmlRes = await app.request(
      `http://127.0.0.1/subtitle?token=${subtitleOnly.rawToken}`,
    )
    expect(allowedHtmlRes.status).toBe(200)
    expect(allowedHtmlRes.headers.get('Content-Security-Policy')).toContain("default-src 'none'")
    expect(allowedHtmlRes.headers.get('X-Content-Type-Options')).toBe('nosniff')
    const afterAuthorizedUse = (await listOverlayTokenRecords(kernel.root.db)).find(
      (item) => item.id === subtitleOnly.id,
    )
    expect(afterAuthorizedUse?.lastUsedAt).toBe(nowMs)

    // Expired token -> 401
    const shortLived = await issueOverlayTokenRecord(
      kernel.root.db,
      { label: 'Expiring Token', views: [OverlayViewKind.STATUS], expiresAt: nowMs + ONE_HOUR_MS },
      nowMs,
    )
    expect((await app.request(`http://127.0.0.1/status?token=${shortLived.rawToken}`)).status).toBe(
      200,
    )
    nowMs += ONE_HOUR_MS + 1
    expect((await app.request(`http://127.0.0.1/status?token=${shortLived.rawToken}`)).status).toBe(
      401,
    )

    // Metadata list never leaks raw tokens or hashes
    const metadataList = await listOverlayTokenRecords(kernel.root.db)
    expect(metadataList).toHaveLength(2)
    expect(JSON.stringify(metadataList)).not.toContain(subtitleOnly.rawToken)
    expect(JSON.stringify(metadataList)).not.toContain(hashOverlayToken(subtitleOnly.rawToken))
  })

  it('escapes HTML/XSS payloads and sanitizes injected CSS style values across all 4 overlay views', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubOverlayConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(
      LIVE_STUDIO_PLUGIN_SHORT_NAME,
      LIVE_STUDIO_MIGRATIONS,
    )

    activeOverlayServer = new OverlayServer({ db: kernel.root.db, now: () => BASE_TIME_MS })
    const allViewsToken = await issueOverlayTokenRecord(
      kernel.root.db,
      {
        label: '<script>alert("label")</script>',
        views: [
          OverlayViewKind.DANMAKU,
          OverlayViewKind.SUBTITLE,
          OverlayViewKind.JUKEBOX,
          OverlayViewKind.STATUS,
        ],
        style: {
          fontFamily: 'bad;}</style><script>alert(1)</script>',
          color: 'url(javascript:alert(2))',
          fontSize: '20px',
        },
      },
      BASE_TIME_MS,
    )

    expect(escapeHtml('<img src=x onerror="alert(1)">')).toBe(
      '&lt;img src=x onerror=&quot;alert(1)&quot;&gt;',
    )
    expect(sanitizeOverlayCssValue('url(javascript:alert(1))', '#ffffff')).toBe('#ffffff')
    expect(sanitizeOverlayCssValue('20px', '18px')).toBe('20px')

    activeOverlayServer.pushDanmakuEvent({
      eventId: 'xss-dm',
      eventType: InstantRuleEventType.DANMAKU,
      roomId: '100',
      sessionId: null,
      timestamp: BASE_TIME_MS,
      text: '<img src=x onerror=alert(1)>',
      viewer: {
        userId: 'secret-uid-should-not-leak',
        viewerNo: 1,
        name: '<b>Evil</b>',
        guardLevel: 0,
        isAdmin: false,
        isAnchor: false,
      },
    })
    activeOverlayServer.showSubtitle('<script>evilSub()</script>', 'happy')
    activeOverlayServer.updateJukeboxSnapshot({
      current: {
        id: 'q1',
        position: 0,
        source: 'netease',
        songId: '1',
        title: '<svg onload=alert(3)>',
        artist: 'Artist & Co',
        album: 'Album',
        durationMs: 180_000,
        coverUrl: 'javascript:alert(4)',
        userId: 'secret-uid-2',
        viewerNo: 2,
        userName: 'Viewer',
        isIdle: false,
        priority: 0,
        requestedAt: BASE_TIME_MS,
        state: 'playing',
      },
      queue: [],
      paused: false,
    })

    const dmHtml = await (
      await activeOverlayServer.honoApp.request(
        `http://127.0.0.1/danmaku?token=${allViewsToken.rawToken}`,
      )
    ).text()
    expect(dmHtml).not.toContain('<script>')
    expect(dmHtml).not.toContain('<img ')
    expect(dmHtml).not.toContain('javascript:')
    expect(dmHtml).not.toContain('secret-uid-should-not-leak')
    expect(dmHtml).toContain('&lt;img src=x onerror=alert(1)&gt;')
    expect(dmHtml).toContain('&lt;b&gt;Evil&lt;/b&gt;')
    expect(dmHtml).toContain('--overlay-size:20px')

    const jukeboxSnap = (await (
      await activeOverlayServer.honoApp.request(
        `http://127.0.0.1/snapshot/jukebox?token=${allViewsToken.rawToken}`,
      )
    ).json()) as { readonly snapshot: { readonly current: { readonly coverUrl: string } } }
    expect(jukeboxSnap.snapshot.current.coverUrl).toBe('')
  })

  it('handles read-only WS upgrade on dynamic port 0, rejects unauthorized views, and immediately disconnects revoked tokens', async () => {
    kernel = createKernel({ rootDir: process.cwd(), logDestination: SILENT_LOG_DESTINATION })
    await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, StubOverlayConfigService)
    await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
    await kernel.root.db.registerPluginMigrations(
      LIVE_STUDIO_PLUGIN_SHORT_NAME,
      LIVE_STUDIO_MIGRATIONS,
    )

    activeOverlayServer = new OverlayServer({ db: kernel.root.db, now: () => BASE_TIME_MS })
    const started = await startUpgradeTestServer(activeOverlayServer)
    activeHttpServer = started.server

    const token = await issueOverlayTokenRecord(
      kernel.root.db,
      { label: 'OBS WS Subtitle', views: [OverlayViewKind.SUBTITLE] },
      BASE_TIME_MS,
    )

    // 1. Unauthorized view on WS upgrade -> HTTP 403 handshake rejection
    const forbiddenStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${String(started.port)}${OVERLAY_WS_PATHNAME}?view=danmaku&token=${token.rawToken}`,
      )
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0)
        ws.terminate()
      })
      ws.once('error', () => {})
    })
    expect(forbiddenStatus).toBe(403)
    expect(
      (await listOverlayTokenRecords(kernel.root.db)).find((item) => item.id === token.id)
        ?.lastUsedAt,
    ).toBeNull()

    // 2. Missing token on WS upgrade -> HTTP 401 handshake rejection
    const unauthStatus = await new Promise<number>((resolve) => {
      const ws = new WebSocket(
        `ws://127.0.0.1:${String(started.port)}${OVERLAY_WS_PATHNAME}?view=subtitle`,
      )
      ws.once('unexpected-response', (_req, res) => {
        resolve(res.statusCode ?? 0)
        ws.terminate()
      })
      ws.once('error', () => {})
    })
    expect(unauthStatus).toBe(401)

    // 3. Authorized WS via Sec-WebSocket-Protocol receives hello + live subtitle frames, then disconnects immediately on revoke!
    const ws = new WebSocket(
      `ws://127.0.0.1:${String(started.port)}${OVERLAY_WS_PATHNAME}?view=subtitle`,
      [`elysia-overlay.${token.rawToken}`],
    )
    const hello = await waitForWsOpenAndFirstMessage(ws)
    expect(hello.type).toBe('hello')
    expect(hello.view).toBe(OverlayViewKind.SUBTITLE)
    expect(activeOverlayServer.connectedOverlays).toBe(1)

    const nextFramePromise = waitForWsOpenAndFirstMessage(ws)
    activeOverlayServer.showSubtitle('实时 AI 字幕推送！', 'happy')
    const liveFrame = await nextFramePromise
    expect(liveFrame.type).toBe('subtitle.show')

    const closePromise = waitForWsClose(ws)
    expect(await revokeOverlayTokenRecord(kernel.root.db, token.id)).toBe(true)
    expect(activeOverlayServer.disconnectToken(token.id)).toBe(1)
    const closeInfo = await closePromise
    expect(closeInfo.code).toBe(OVERLAY_WS_CLOSE_REVOKED)
    expect(activeOverlayServer.connectedOverlays).toBe(0)
  })

  it('registers all 5 borderless Studio workspace slots with deterministic hashes and typed liveStudio/* RPCs', async () => {
    const slotsFirst = buildStudioSlotRegistrations()
    const slotsSecond = buildStudioSlotRegistrations()
    expect(slotsFirst.map((slot) => slot.slotId)).toEqual([...EXPECTED_STUDIO_SLOT_IDS])
    expect(slotsFirst.every((slot) => slot.pluginId === LIVE_STUDIO_PLUGIN_ID)).toBe(true)
    expect(slotsFirst.map((slot) => slot.assetHash)).toEqual(
      slotsSecond.map((slot) => slot.assetHash),
    )

    const registeredSlots: WebuiSlotRegistrationSeam[] = []
    const registeredRpcs: WebuiRpcMethodSpecSeam[] = []
    const webuiMock: WebuiServiceSeam = {
      registerSlot: (slot) => {
        registeredSlots.push(slot)
        return () => {
          const idx = registeredSlots.indexOf(slot)
          if (idx >= 0) registeredSlots.splice(idx, 1)
        }
      },
      registerRpc: (spec) => {
        registeredRpcs.push(spec as WebuiRpcMethodSpecSeam)
        return () => {
          const idx = registeredRpcs.indexOf(spec as WebuiRpcMethodSpecSeam)
          if (idx >= 0) registeredRpcs.splice(idx, 1)
        }
      },
    }

    const disposeSlots = registerStudioWorkspaceSlots(webuiMock)
    const disposeRpcs = registerLiveStudioWebuiRpcs(webuiMock, {
      getRuntimeStats: () => ({ aiPaused: false, pendingBatchEvents: 0, connectedOverlays: 0 }),
      pauseAiAutoReply: () => {},
      triggerManualSpeak: async () => {},
      listInstantRules: async () => [],
      upsertInstantRule: async () => {
        throw new Error('stub')
      },
      deleteInstantRule: async () => true,
      listOverlayTokens: async () => [],
      issueOverlayToken: async () => ({ id: 'id', rawToken: 'otk_stub' }),
      revokeOverlayToken: async () => true,
    })

    expect(registeredSlots).toHaveLength(5)
    expect(registeredRpcs.length).toBeGreaterThanOrEqual(10)
    expect(
      registeredRpcs
        .filter(
          (spec) => spec.method === 'issueOverlayToken' || spec.method === 'revokeOverlayToken',
        )
        .every((spec) => spec.access === 'owner'),
    ).toBe(true)

    const findRpc = (method: string) => {
      const found = registeredRpcs.find((spec) => spec.method === method)
      if (found === undefined) throw new Error(`Missing RPC ${method}`)
      return found
    }

    const rulesRes = await findRpc('listRules').handler(findRpc('listRules').input.parse(undefined))
    expect(findRpc('listRules').output.parse(rulesRes)).toEqual({ items: [] })

    const tokensRes = await findRpc('listOverlayTokens').handler(
      findRpc('listOverlayTokens').input.parse(undefined),
    )
    expect(findRpc('listOverlayTokens').output.parse(tokensRes)).toEqual({ items: [] })

    const deleteRes = await findRpc('deleteRule').handler({ id: 'r1' })
    expect(findRpc('deleteRule').output.parse(deleteRes)).toEqual({ isDeleted: true })

    const revokeRes = await findRpc('revokeOverlayToken').handler({ id: 't1' })
    expect(findRpc('revokeOverlayToken').output.parse(revokeRes)).toEqual({ isRevoked: true })

    // Unwired interrupt handlers MUST fail loudly instead of silently returning { ok: true }.
    expect(() => findRpc('interrupt').handler({})).toThrow(/interrupt handler is not wired/i)
    expect(() => findRpc('interrupt').handler({ roomId: '10001' })).toThrow(
      /interrupt handler is not wired/i,
    )

    disposeRpcs()
    disposeSlots()
    expect(registeredSlots).toHaveLength(0)
    expect(registeredRpcs).toHaveLength(0)
  })
})

/**
 * VTuber production-assembly integration suite verifying LiveStudio Mode B MCP Apps,
 * OBS `/overlay/client.js` strict zero-unsafe-inline CSP, and Live2D capability tiers
 * mounted on real `@elysia-ai/cli` `startWorkerBootstrap`.
 */

import { startWorkerBootstrap, type WorkerRuntimeHandle } from '@elysia-ai/cli'
import { type KernelHandle, LogLevel, RootChildGroup } from '@elysia-ai/kernel'
import {
  LiveStudioService,
  OVERLAY_CLIENT_SCRIPT_PATH,
  OverlayViewKind,
  STUDIO_WORKSPACE_DESCRIPTORS,
} from '@elysia-ai/plugin-live-studio'
import {
  createLive2dPermissionsAddon,
  LIVE2D_COMMAND_EXPRESS_CAPABILITY,
  LIVE2D_EXPRESS_CAPABILITY,
  LIVE2D_MANAGE_CAPABILITY,
  LIVE2D_READ_CAPABILITY,
} from '@elysia-ai/plugin-live2d'
import { createTempWorkspace, type TempWorkspace } from '@elysia-ai/test-utils'
import { type RpcResponse, WEBUI_SESSION_COOKIE_NAME } from '@elysia-ai/webui'
import type { McpAppsListOutput } from '@elysia-ai/webui/contracts'
import { afterEach, describe, expect, it } from 'vitest'

const LOOPBACK_HOST = '127.0.0.1'
const EPHEMERAL_PORT = 0
const DEFAULT_CONFIG_PORT = 5140
const ZERO_AUDIT_GRACE_MS = 0
const JSON_INDENT_SPACES = 2
const HTTP_STATUS_OK = 200
const CONFIG_FILENAME = 'elysia.config.json'
const DEFAULT_DB_RELATIVE_URL = 'file:./data/vtuber-assembly.db'
const MOCK_MODEL_ID = 'mock/elysia-vtuber'
const ADMIN_TOKEN = 'elysia-vtuber-assembly-admin-token-2026'
const LIVE_STUDIO_PLUGIN_ID = 'plugin-live-studio'
const EXPECTED_STUDIO_APP_COUNT = 5

const SILENT_LOG_DESTINATION = {
  write(): void {},
}

interface ActiveWorker {
  readonly baseUrl: string
  readonly cookieHeader: string
  readonly runtime: WorkerRuntimeHandle
  readonly workspace: TempWorkspace
  shutdown(): Promise<void>
}

const activeWorkers: ActiveWorker[] = []

afterEach(async () => {
  while (activeWorkers.length > 0) {
    const worker = activeWorkers.pop()
    await worker?.shutdown()
  }
})

function buildConfigJson(): string {
  const doc = {
    schemaVersion: 1,
    runtime: {
      prefixes: ['/'],
      nicknames: ['Elysia'],
      defaultLocale: 'zh-CN',
      strictSecrets: false,
      log: { level: 'warn', file: { enabled: false } },
    },
    database: { dialect: 'sqlite', url: DEFAULT_DB_RELATIVE_URL },
    webui: {
      enabled: true,
      host: LOOPBACK_HOST,
      port: DEFAULT_CONFIG_PORT,
      auth: { mode: 'both', adminToken: ADMIN_TOKEN },
    },
    agent: { defaultModel: MOCK_MODEL_ID },
    entries: [],
  }
  return `${JSON.stringify(doc, null, JSON_INDENT_SPACES)}\n`
}

async function loginAdminCookie(baseUrl: string): Promise<string> {
  const res = await fetch(`${baseUrl}/api/auth/login`, {
    method: 'POST',
    headers: { 'content-type': 'application/json', origin: baseUrl },
    body: JSON.stringify({ token: ADMIN_TOKEN }),
  })
  expect(res.status).toBe(HTTP_STATUS_OK)
  const setCookie = res.headers.get('set-cookie') ?? ''
  const match = new RegExp(`${WEBUI_SESSION_COOKIE_NAME}=([^;]+)`).exec(setCookie)
  if (!match?.[1]) throw new Error('Expected session cookie from WebUI login')
  return `${WEBUI_SESSION_COOKIE_NAME}=${match[1]}`
}

async function bootVtuberWorker(
  mountExtraBusiness: (kernel: KernelHandle) => Promise<void>,
): Promise<ActiveWorker> {
  const workspace = await createTempWorkspace({
    prefix: 'elysia-vtuber-asm-',
    files: { [CONFIG_FILENAME]: buildConfigJson() },
  })
  const runtime = await startWorkerBootstrap({
    configPath: workspace.resolvePath(CONFIG_FILENAME),
    webuiPort: EPHEMERAL_PORT,
    isWebuiEnabled: true,
    isSafeMode: false,
    auditGraceMs: ZERO_AUDIT_GRACE_MS,
    logLevel: LogLevel.WARN,
    logDestination: SILENT_LOG_DESTINATION,
  })
  await mountExtraBusiness(runtime.kernel)
  const baseUrl = runtime.webui?.baseUrl
  if (!baseUrl) {
    await runtime.shutdown()
    await workspace.cleanup()
    throw new Error('Expected live WebuiServiceImpl baseUrl')
  }
  const cookieHeader = await loginAdminCookie(baseUrl)
  let isStopped = false
  const worker: ActiveWorker = {
    baseUrl,
    cookieHeader,
    runtime,
    workspace,
    async shutdown(): Promise<void> {
      if (isStopped) return
      isStopped = true
      try {
        if (!runtime.kernel.isShuttingDown()) {
          await runtime.shutdown()
        }
      } finally {
        await workspace.cleanup()
      }
    },
  }
  activeWorkers.push(worker)
  return worker
}

describe('Elysia-Vtuber Production Assembly Integration', () => {
  it('serves all 5 LiveStudio Mode B MCP Apps and OBS /overlay/client.js with HTTP 200 and strict zero-unsafe-inline CSP', async () => {
    const worker = await bootVtuberWorker(async (kernel) => {
      await Promise.resolve(kernel.mountRootChild(RootChildGroup.BUSINESS, LiveStudioService, {}))
    })

    const rpcRes = await fetch(`${worker.baseUrl}/api/rpc/mcpApps/list`, {
      method: 'POST',
      headers: {
        'content-type': 'application/json',
        cookie: worker.cookieHeader,
        origin: worker.baseUrl,
      },
      body: JSON.stringify({ pluginId: LIVE_STUDIO_PLUGIN_ID }),
    })
    expect(rpcRes.status).toBe(HTTP_STATUS_OK)
    const rpcBody = (await rpcRes.json()) as RpcResponse<McpAppsListOutput>
    expect(rpcBody.ok).toBe(true)
    if (!rpcBody.ok) throw new Error('Expected mcpApps/list ok response')
    expect(rpcBody.result.items).toHaveLength(EXPECTED_STUDIO_APP_COUNT)
    expect(rpcBody.result.items.every((app) => app.bundleMode === 'esm')).toBe(true)

    for (const descriptor of STUDIO_WORKSPACE_DESCRIPTORS) {
      const htmlRes = await fetch(
        `${worker.baseUrl}/apps/${LIVE_STUDIO_PLUGIN_ID}/${descriptor.entryHtml}`,
      )
      expect(htmlRes.status).toBe(HTTP_STATUS_OK)
      const csp = htmlRes.headers.get('content-security-policy') ?? ''
      expect(csp).toContain("script-src 'self'")
      expect(csp).not.toContain('unsafe-inline')
    }

    const overlayClientRes = await fetch(`${worker.baseUrl}${OVERLAY_CLIENT_SCRIPT_PATH}`)
    expect(overlayClientRes.status).toBe(HTTP_STATUS_OK)
    expect(overlayClientRes.headers.get('content-type') ?? '').toContain('text/javascript')
    expect(await overlayClientRes.text()).toContain('WebSocket')

    const liveStudio = worker.runtime.kernel.root.get('liveStudio', true) as
      | LiveStudioService
      | undefined
    expect(liveStudio).toBeDefined()
    const issued = await liveStudio?.issueOverlayToken({
      label: 'vtuber-assembly-obs',
      views: [OverlayViewKind.DANMAKU],
    })
    expect(issued?.rawToken).toBeTruthy()

    const overlayHtmlRes = await fetch(
      `${worker.baseUrl}/overlay/${OverlayViewKind.DANMAKU}?token=${encodeURIComponent(issued?.rawToken ?? '')}`,
    )
    expect(overlayHtmlRes.status).toBe(HTTP_STATUS_OK)
    expect(overlayHtmlRes.headers.get('content-security-policy') ?? '').toContain(
      "script-src 'self'",
    )
    expect(await overlayHtmlRes.text()).toContain(OVERLAY_CLIENT_SCRIPT_PATH)
  })

  it('registers Live2D capabilities with member read/express and admin manage/command.express default tiers', async () => {
    const worker = await bootVtuberWorker(async (kernel) => {
      await Promise.resolve(
        kernel.mountRootChild(RootChildGroup.BUSINESS, createLive2dPermissionsAddon(), {}),
      )
    })

    const permissions = worker.runtime.permissions
    if (!permissions) throw new Error('Expected PermissionService')
    const capMap = new Map(permissions.listCapabilities().map((cap) => [cap.id, cap]))
    expect(capMap.get(LIVE2D_READ_CAPABILITY)?.defaultTier).toBe('member')
    expect(capMap.get(LIVE2D_EXPRESS_CAPABILITY)?.defaultTier).toBe('member')
    expect(capMap.get(LIVE2D_COMMAND_EXPRESS_CAPABILITY)?.defaultTier).toBe('admin')
    expect(capMap.get(LIVE2D_MANAGE_CAPABILITY)?.defaultTier).toBe('admin')
  })
})

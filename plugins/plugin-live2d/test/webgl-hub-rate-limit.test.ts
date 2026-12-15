import { createServer, type IncomingMessage } from 'node:http'
import type { AddressInfo } from 'node:net'
import type { Duplex } from 'node:stream'
import { createTempWorkspace } from '@elysia-ai/test-utils'
import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  Live2dRenderBackend,
  Live2dStageConfig,
  Live2dTransformConfig,
  type Live2dWebglStatePayload,
} from '../src/config.ts'
import { LIVE2D_WS_CLOSE_POLICY_VIOLATION, Live2dWebglHub } from '../src/webgl-hub.ts'

function createInitialState(): Live2dWebglStatePayload {
  return {
    backend: Live2dRenderBackend.WEBGL_PREVIEW,
    sdkAvailable: false,
    connected: true,
    clientCount: 0,
    model: {
      loaded: false,
      backend: Live2dRenderBackend.WEBGL_PREVIEW,
      path: '',
      expressions: [],
      motions: [],
      currentExpression: null,
      fps: 0,
      features: [],
      diagnostics: [],
    },
    assets: null,
    activeMotion: '',
    mouthOpenY: 0,
    transform: Live2dTransformConfig.parse({}),
    stage: Live2dStageConfig.parse({}),
    interactionLocked: false,
    subtitle: null,
    updatedAt: 0,
  }
}

async function openWs(url: string, headers?: Record<string, string>): Promise<WebSocket> {
  const ws = new WebSocket(url, ['elysia-live2d'], headers ? { headers } : undefined)
  await new Promise<void>((resolve, reject) => {
    ws.once('open', () => resolve())
    ws.once('error', reject)
  })
  return ws
}

async function closeWs(ws: WebSocket): Promise<void> {
  if (ws.readyState === WebSocket.CLOSED) return
  await new Promise<void>((resolve) => {
    ws.once('close', () => resolve())
    ws.close()
  })
}

async function startWebuiProxyUpgradeServer(hub: Live2dWebglHub): Promise<{
  readonly port: number
  close(): Promise<void>
}> {
  const server = createServer()
  server.on('upgrade', (req: IncomingMessage, socket: Duplex, head: Buffer) => {
    const parsed = new URL(req.url ?? '/', 'http://127.0.0.1')
    const simulatedRemoteAddress =
      typeof req.headers['x-test-remote-ip'] === 'string'
        ? req.headers['x-test-remote-ip']
        : undefined
    // Strip socket from request object just like WebUI's sanitized PublicAppWsUpgradeContext.
    hub.handleUpgrade({
      request: {
        url: req.url,
        method: req.method,
        headers: req.headers,
      },
      socket,
      head,
      pathname: parsed.pathname,
      remoteAddress: simulatedRemoteAddress,
    })
  })
  await new Promise<void>((resolve) => server.listen(0, '127.0.0.1', () => resolve()))
  const port = (server.address() as AddressInfo).port
  return {
    port,
    close: () => new Promise<void>((resolve) => server.close(() => resolve())),
  }
}

describe('Live2dWebglHub per-socket inbound WebSocket rate limiter (R4-N11)', () => {
  it('allows normal interactive bursts, throttles excess frames, and closes flooding clients with 1008 Policy Violation', async () => {
    const workspace = await createTempWorkspace({ prefix: 'elysia-live2d-ws-rl-' })
    let nowMs = 1_765_500_000_000
    const receivedTelemetry: number[] = []
    const hub = new Live2dWebglHub({
      token: 'ws-rate-limit-token',
      modelsDir: workspace.resolvePath('models'),
      stageBackgroundDir: workspace.resolvePath('bg'),
      sdkDir: workspace.resolvePath('sdk'),
      getState: () => createInitialState(),
      onClientTelemetry: (fps) => receivedTelemetry.push(fps),
      inboundRatePerSec: 2,
      inboundBurst: 3,
      maxInboundRateDrops: 4,
      now: () => nowMs,
    })

    try {
      const port = await hub.startStandalone('127.0.0.1', 0)
      const ws = new WebSocket(`ws://127.0.0.1:${String(port)}/ws?token=ws-rate-limit-token`, [
        'elysia-live2d',
      ])
      await new Promise<void>((resolve, reject) => {
        ws.once('open', () => resolve())
        ws.once('error', reject)
      })

      // 3 messages fit inside burst=3 and are processed normally.
      for (let i = 1; i <= 3; i += 1) {
        ws.send(JSON.stringify({ type: 'client.telemetry', fps: i * 10, backend: 'webgl-preview' }))
      }
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(receivedTelemetry).toEqual([10, 20, 30])

      // Advance clock by 1 second -> refills 2 tokens (ratePerSec=2).
      nowMs += 1_000
      ws.send(JSON.stringify({ type: 'client.telemetry', fps: 60, backend: 'webgl-preview' }))
      ws.send(JSON.stringify({ type: 'client.telemetry', fps: 59, backend: 'webgl-preview' }))
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(receivedTelemetry).toEqual([10, 20, 30, 60, 59])

      // Now bucket is empty: flooding 4+ rapid messages without clock advance closes with 1008.
      const closePromise = new Promise<{ readonly code: number; readonly reason: string }>(
        (resolve) => {
          ws.once('close', (code, reasonBuf) =>
            resolve({ code, reason: reasonBuf.toString('utf8') }),
          )
        },
      )
      for (let i = 0; i < 6; i += 1) {
        if (ws.readyState === WebSocket.OPEN) {
          ws.send(JSON.stringify({ type: 'client.telemetry', fps: 99, backend: 'webgl-preview' }))
        }
      }
      const closeEvent = await closePromise
      expect(closeEvent.code).toBe(LIVE2D_WS_CLOSE_POLICY_VIOLATION)
      expect(closeEvent.reason).toContain('rate limit')
      // Flooded frames must not have reached telemetry callback.
      expect(receivedTelemetry).toEqual([10, 20, 30, 60, 59])
      expect(hub.clientCount).toBe(0)

      // Immediate reconnect from the same client without advancing time must NOT reset burst tokens (VT5).
      const reconnectWs = new WebSocket(
        `ws://127.0.0.1:${String(port)}/ws?token=ws-rate-limit-token`,
        ['elysia-live2d'],
      )
      await new Promise<void>((resolve, reject) => {
        reconnectWs.once('open', () => resolve())
        reconnectWs.once('error', reject)
      })
      const reconnectClose = new Promise<number>((resolve) => {
        reconnectWs.once('close', (code) => resolve(code))
      })
      for (let i = 0; i < 6; i += 1) {
        if (reconnectWs.readyState === WebSocket.OPEN) {
          reconnectWs.send(
            JSON.stringify({ type: 'client.telemetry', fps: 77, backend: 'webgl-preview' }),
          )
        }
      }
      expect(await reconnectClose).toBe(LIVE2D_WS_CLOSE_POLICY_VIOLATION)
      expect(receivedTelemetry).toEqual([10, 20, 30, 60, 59])
    } finally {
      await hub.close()
      await workspace.cleanup()
    }
  })

  it('isolates per-client IP rate buckets through WebUI upgradeCtx.remoteAddress and normalizes uppercase ::FFFF: prefixes (R6-N7, R6-N18.7)', async () => {
    const workspace = await createTempWorkspace({ prefix: 'elysia-live2d-ws-webui-rl-' })
    const nowMs = 1_765_500_000_000
    const receivedTelemetry: number[] = []
    const hub = new Live2dWebglHub({
      token: 'webui-mounted-token',
      modelsDir: workspace.resolvePath('models'),
      stageBackgroundDir: workspace.resolvePath('bg'),
      sdkDir: workspace.resolvePath('sdk'),
      getState: () => createInitialState(),
      onClientTelemetry: (fps) => receivedTelemetry.push(fps),
      inboundRatePerSec: 1,
      inboundBurst: 2,
      maxInboundRateDrops: 3,
      now: () => nowMs,
    })
    const proxy = await startWebuiProxyUpgradeServer(hub)

    try {
      const wsUrl = `ws://127.0.0.1:${String(proxy.port)}/public/plugin-live2d/ws?token=webui-mounted-token`
      const wsIpA = await openWs(wsUrl, { 'x-test-remote-ip': '203.0.113.1' })
      const wsIpB = await openWs(wsUrl, { 'x-test-remote-ip': '203.0.113.2' })

      // Flood IP A until it gets evicted with 1008.
      const ipAClose = new Promise<number>((resolve) => {
        wsIpA.once('close', (code) => resolve(code))
      })
      for (let i = 0; i < 6; i += 1) {
        if (wsIpA.readyState === WebSocket.OPEN) {
          wsIpA.send(
            JSON.stringify({ type: 'client.telemetry', fps: 10 + i, backend: 'webgl-preview' }),
          )
        }
      }
      expect(await ipAClose).toBe(LIVE2D_WS_CLOSE_POLICY_VIOLATION)

      // IP B has its own isolated rate bucket and continues delivering telemetry undisturbed.
      wsIpB.send(JSON.stringify({ type: 'client.telemetry', fps: 60, backend: 'webgl-preview' }))
      wsIpB.send(JSON.stringify({ type: 'client.telemetry', fps: 61, backend: 'webgl-preview' }))
      await new Promise((resolve) => setTimeout(resolve, 40))
      expect(receivedTelemetry).toContain(60)
      expect(receivedTelemetry).toContain(61)
      await closeWs(wsIpB)

      // Reconnecting from uppercase IPv4-mapped ::FFFF:203.0.113.1 MUST map to the exhausted 203.0.113.1 bucket.
      const wsIpAMapped = await openWs(wsUrl, { 'x-test-remote-ip': '::FFFF:203.0.113.1' })
      const mappedClose = new Promise<number>((resolve) => {
        wsIpAMapped.once('close', (code) => resolve(code))
      })
      for (let i = 0; i < 4; i += 1) {
        if (wsIpAMapped.readyState === WebSocket.OPEN) {
          wsIpAMapped.send(
            JSON.stringify({ type: 'client.telemetry', fps: 88, backend: 'webgl-preview' }),
          )
        }
      }
      expect(await mappedClose).toBe(LIVE2D_WS_CLOSE_POLICY_VIOLATION)
      expect(receivedTelemetry).not.toContain(88)
    } finally {
      await proxy.close()
      await hub.close()
      await workspace.cleanup()
    }
  })

  it('uses true LRU eviction and never evicts buckets with activeConnections > 0 (R6-N18.7)', async () => {
    const workspace = await createTempWorkspace({ prefix: 'elysia-live2d-ws-lru-' })
    const nowMs = 1_765_500_000_000
    const receivedTelemetry: number[] = []
    const hub = new Live2dWebglHub({
      token: 'webui-lru-token',
      modelsDir: workspace.resolvePath('models'),
      stageBackgroundDir: workspace.resolvePath('bg'),
      sdkDir: workspace.resolvePath('sdk'),
      getState: () => createInitialState(),
      onClientTelemetry: (fps) => receivedTelemetry.push(fps),
      inboundRatePerSec: 1,
      inboundBurst: 1,
      maxInboundRateDrops: 2,
      maxTrackedRateBuckets: 2,
      now: () => nowMs,
    })
    const proxy = await startWebuiProxyUpgradeServer(hub)

    try {
      const wsUrl = `ws://127.0.0.1:${String(proxy.port)}/public/plugin-live2d/ws?token=webui-lru-token`

      // 1. Exhaust IP A and keep its connection OPEN (activeConnections === 1).
      const wsActiveA = await openWs(wsUrl, { 'x-test-remote-ip': '198.51.100.1' })
      wsActiveA.send(
        JSON.stringify({ type: 'client.telemetry', fps: 11, backend: 'webgl-preview' }),
      )
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(receivedTelemetry).toEqual([11])

      // 2. Exhaust idle IP B then disconnect it (activeConnections === 0).
      const wsIdleB = await openWs(wsUrl, { 'x-test-remote-ip': '198.51.100.2' })
      wsIdleB.send(JSON.stringify({ type: 'client.telemetry', fps: 22, backend: 'webgl-preview' }))
      await new Promise((resolve) => setTimeout(resolve, 30))
      await closeWs(wsIdleB)

      // 3. Connect IP C at capacity=2 -> MUST evict idle IP B and NEVER evict active IP A!
      const wsC = await openWs(wsUrl, { 'x-test-remote-ip': '198.51.100.3' })
      wsC.send(JSON.stringify({ type: 'client.telemetry', fps: 33, backend: 'webgl-preview' }))
      await new Promise((resolve) => setTimeout(resolve, 30))

      // Opening a second connection from IP A must still see the exhausted active bucket (closes with 1008).
      const wsSecondA = await openWs(wsUrl, { 'x-test-remote-ip': '198.51.100.1' })
      const secondAClose = new Promise<number>((resolve) => {
        wsSecondA.once('close', (code) => resolve(code))
      })
      for (let i = 0; i < 3; i += 1) {
        if (wsSecondA.readyState === WebSocket.OPEN) {
          wsSecondA.send(
            JSON.stringify({ type: 'client.telemetry', fps: 99, backend: 'webgl-preview' }),
          )
        }
      }
      expect(await secondAClose).toBe(LIVE2D_WS_CLOSE_POLICY_VIOLATION)
      expect(receivedTelemetry).not.toContain(99)

      // Meanwhile evicted IP B gets a fresh bucket on reconnect and delivers telemetry.
      const wsReconnectedB = await openWs(wsUrl, { 'x-test-remote-ip': '198.51.100.2' })
      wsReconnectedB.send(
        JSON.stringify({ type: 'client.telemetry', fps: 44, backend: 'webgl-preview' }),
      )
      await new Promise((resolve) => setTimeout(resolve, 30))
      expect(receivedTelemetry).toContain(44)

      await closeWs(wsActiveA)
      await closeWs(wsC)
      await closeWs(wsReconnectedB)
    } finally {
      await proxy.close()
      await hub.close()
      await workspace.cleanup()
    }
  })
})

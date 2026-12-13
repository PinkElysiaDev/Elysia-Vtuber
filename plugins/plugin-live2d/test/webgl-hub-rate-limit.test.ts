import { createTempWorkspace } from '@elysia-ai/test-utils'
import { describe, expect, it } from 'vitest'
import { WebSocket } from 'ws'
import {
  Live2dRenderBackend,
  Live2dStageConfig,
  Live2dTransformConfig,
  type Live2dWebglStatePayload,
  Live2dWindowConfig,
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
    window: Live2dWindowConfig.parse({}),
    subtitle: null,
    updatedAt: 0,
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
})

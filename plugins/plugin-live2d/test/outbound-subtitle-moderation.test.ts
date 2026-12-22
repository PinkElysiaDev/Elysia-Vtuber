import { DatabaseService, SQLITE_MEMORY_PATH } from '@elysia-ai/database'
import {
  type Context,
  createKernel,
  ElysiaRootConfigSchema,
  LogLevel,
  RootChildGroup,
  Service,
  ShutdownReason,
  VALUE_REDACTED_MARKER,
} from '@elysia-ai/kernel'
import { ProtocolService } from '@elysia-ai/protocol'
import {
  FilterServiceImpl,
  I18nServiceImpl,
  IdentityServiceImpl,
  PermissionServiceImpl,
  RuntimeServiceImpl,
} from '@elysia-ai/runtime'
import { createTempWorkspace } from '@elysia-ai/test-utils'
import { describe, expect, it } from 'vitest'
import { createLive2dPlugin, type Live2dService } from '../src/index.ts'

const BLOCKED_KEYWORD = 'FORBIDDEN_SUBTITLE'
const REPLACEMENT_TEXT = '[MASKED]'
const MODERATION_TOKEN = 'live2d-mod-token'
const SAMPLE_SECRET_KEY = 'sk-live1234567890abcdef'
const SUBTITLE_DURATION_MS = 5_000

describe('plugin-live2d outbound subtitle moderation path tests (R4-N9)', () => {
  it('redacts secrets and clears blocked subtitles via ctx.runtime.moderateOutboundText on showDisplay()', async () => {
    const workspace = await createTempWorkspace({ prefix: 'elysia-live2d-mod-' })
    let moderationAction: 'redact' | 'block' = 'redact'

    class OutboundConfigService extends Service {
      static readonly provide = 'config' as const
      constructor(ownerCtx: Context) {
        super(ownerCtx, 'config')
      }
      getSnapshot() {
        return Object.freeze({
          rev: 1,
          path: 'inline',
          data: ElysiaRootConfigSchema.parse({
            database: { dialect: 'sqlite', url: SQLITE_MEMORY_PATH },
            runtime: {
              outbound: {
                redactSecrets: true,
                moderationAction,
                blockedKeywords: [BLOCKED_KEYWORD],
                replacementText: REPLACEMENT_TEXT,
              },
            },
          }),
        })
      }
    }

    const kernel = await createKernel({
      rootDir: workspace.rootDir,
      logLevel: LogLevel.ERROR,
      logDestination: { write() {} },
    })
    try {
      await kernel.mountRootChild(RootChildGroup.CONTROL_PLANE, OutboundConfigService)
      await kernel.mountRootChild(RootChildGroup.DATABASE, DatabaseService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, ProtocolService)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, IdentityServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, PermissionServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, FilterServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, I18nServiceImpl)
      await kernel.mountRootChild(RootChildGroup.BUSINESS, RuntimeServiceImpl)
      await kernel.mountRootChild(
        RootChildGroup.BUSINESS,
        createLive2dPlugin({ rootDir: workspace.rootDir }),
        { standaloneEnabled: false, autoDownloadSdk: false, token: MODERATION_TOKEN },
      )

      const live2d = kernel.root.get('live2d', true) as Live2dService

      await live2d.showDisplay({
        text: `Subtitle with ${SAMPLE_SECRET_KEY} and ${BLOCKED_KEYWORD}`,
        durationMs: SUBTITLE_DURATION_MS,
      })
      const redactedSubtitle = live2d.getWebglState().subtitle
      expect(redactedSubtitle?.text).toBe(
        `Subtitle with ${VALUE_REDACTED_MARKER} and ${REPLACEMENT_TEXT}`,
      )

      // Switching to block mode must suppress the subtitle and clear previous subtitle state.
      moderationAction = 'block'
      await live2d.showDisplay({
        text: `Blocked ${BLOCKED_KEYWORD} line`,
        durationMs: SUBTITLE_DURATION_MS,
      })
      expect(live2d.getWebglState().subtitle).toBeNull()
    } finally {
      await kernel.shutdown({ reason: ShutdownReason.MANUAL })
      await workspace.cleanup()
    }
  })
})

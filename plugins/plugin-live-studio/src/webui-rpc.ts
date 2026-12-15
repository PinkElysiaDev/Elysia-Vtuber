/**
 * Typed WebUI RPC definitions (`liveStudio/*`) registered via soft-probed `ctx.webui.registerRpc`.
 *
 * Read-only diagnostics require `observer` access; rule/token/speech mutations require `owner`.
 */

import { type Disposable, ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import { z } from 'zod'
import {
  ALL_INSTANT_RULE_EVENT_TYPES,
  ALL_OVERLAY_VIEWS,
  type IssuedOverlayToken,
  type IssueOverlayTokenParams,
  LIVE_STUDIO_SERVICE_KEY,
  type LiveStudioRuntimeStats,
  type TriggerManualSpeakParams,
  type WebuiServiceSeam,
} from './config.ts'
import type { InstantRuleRecord, OverlayTokenRecord, UpsertInstantRuleInput } from './migrations.ts'

const RPC_NAMESPACE_LIVE_STUDIO = 'liveStudio' as const
const RPC_ACCESS_OBSERVER = 'observer' as const
const RPC_ACCESS_OWNER = 'owner' as const
const MIN_GUARD_LEVEL = 1
const MAX_GUARD_LEVEL = 3
const HTTP_STATUS_NOT_IMPLEMENTED = 501
const INTERRUPT_UNAVAILABLE_ERROR_CODE = 'RUNTIME_LIVE_STUDIO_INTERRUPT_UNAVAILABLE'

const EmptyRpcInputSchema = z.object({}).strict().prefault({})

const OverlayViewSchema = z.enum(ALL_OVERLAY_VIEWS as [string, ...string[]])
const InstantRuleEventTypeSchema = z.enum(ALL_INSTANT_RULE_EVENT_TYPES as [string, ...string[]])

const RuntimeStatsOutputSchema = z
  .object({
    aiPaused: z.boolean(),
    pendingBatchEvents: z.number().int().nonnegative(),
    connectedOverlays: z.number().int().nonnegative(),
  })
  .strict()

const PauseAiInputSchema = z.object({ paused: z.boolean() }).strict()
const OkOutputSchema = z.object({ ok: z.literal(true) }).strict()
const IsDeletedOutputSchema = z.object({ isDeleted: z.boolean() }).strict()
const IsRevokedOutputSchema = z.object({ isRevoked: z.boolean() }).strict()

const TriggerManualSpeakInputSchema = z
  .object({
    text: z.string().trim().min(1),
    emotion: z.string().optional(),
    sendDanmaku: z.boolean().optional(),
    roomId: z.string().optional(),
    interrupt: z.boolean().optional(),
  })
  .strict()

const InterruptInputSchema = z
  .object({
    roomId: z.string().optional(),
  })
  .strict()
  .prefault({})

const InstantRuleMatchSchema = z
  .object({
    minPriceFen: z.number().int().nonnegative().optional(),
    minGuardLevel: z.number().int().min(MIN_GUARD_LEVEL).max(MAX_GUARD_LEVEL).optional(),
    requireAdmin: z.boolean().optional(),
    requireMedal: z.boolean().optional(),
    keywords: z.array(z.string()).readonly().optional(),
    regex: z.string().optional(),
    regexIgnoreCase: z.boolean().optional(),
  })
  .strict()

const InstantRuleActionsSchema = z
  .object({
    danmakuTemplate: z.string().optional(),
    ttsTemplate: z.string().optional(),
    subtitleTemplate: z.string().optional(),
    emotion: z.string().optional(),
    motion: z.string().optional(),
    stopPropagation: z.boolean().optional(),
  })
  .strict()

const UpsertRuleInputSchema = z
  .object({
    id: z.string().optional(),
    name: z.string().trim().min(1),
    enabled: z.boolean().optional(),
    priority: z.number().int().optional(),
    eventType: InstantRuleEventTypeSchema,
    match: InstantRuleMatchSchema.prefault({}),
    actions: InstantRuleActionsSchema.prefault({}),
    globalCooldownMs: z.number().int().nonnegative().optional(),
    userCooldownMs: z.number().int().nonnegative().optional(),
  })
  .strict()

const InstantRuleRecordOutputSchema = z
  .object({
    id: z.string(),
    name: z.string(),
    enabled: z.boolean(),
    priority: z.number().int(),
    eventType: InstantRuleEventTypeSchema,
    match: InstantRuleMatchSchema,
    actions: InstantRuleActionsSchema,
    globalCooldownMs: z.number().int().nonnegative(),
    userCooldownMs: z.number().int().nonnegative(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict()

const InstantRuleListOutputSchema = z
  .object({
    items: z.array(InstantRuleRecordOutputSchema),
  })
  .strict()

const DeleteByIdInputSchema = z.object({ id: z.string().trim().min(1) }).strict()

const IssueOverlayTokenInputSchema = z
  .object({
    label: z.string().trim().min(1),
    views: z.array(OverlayViewSchema).min(1),
    expiresAt: z.number().int().nullable().optional(),
    style: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).optional(),
  })
  .strict()

const IssuedOverlayTokenOutputSchema = z
  .object({
    id: z.string(),
    rawToken: z.string(),
  })
  .strict()

const OverlayTokenRecordOutputSchema = z
  .object({
    id: z.string(),
    label: z.string(),
    allowedViews: z.array(OverlayViewSchema).readonly(),
    style: z.record(z.string(), z.union([z.string(), z.number(), z.boolean()])).readonly(),
    isRevoked: z.boolean(),
    revokedAt: z.number().int().nullable(),
    expiresAt: z.number().int().nullable(),
    lastUsedAt: z.number().int().nullable(),
    createdAt: z.number().int(),
    updatedAt: z.number().int(),
  })
  .strict()

const OverlayTokenListOutputSchema = z
  .object({
    items: z.array(OverlayTokenRecordOutputSchema),
  })
  .strict()

/**
 * Handlers bound by `LiveStudioService` to expose typed `liveStudio/*` control-plane RPCs.
 */
export interface LiveStudioRpcHandlers {
  getRuntimeStats(): LiveStudioRuntimeStats
  pauseAiAutoReply(isPaused: boolean): void
  triggerManualSpeak(params: TriggerManualSpeakParams): Promise<void>
  interruptRoom?(roomId: string): void
  interruptAll?(): void
  listInstantRules(): Promise<readonly InstantRuleRecord[]>
  upsertInstantRule(input: UpsertInstantRuleInput): Promise<InstantRuleRecord>
  deleteInstantRule(id: string): Promise<boolean>
  listOverlayTokens(): Promise<readonly OverlayTokenRecord[]>
  issueOverlayToken(params: IssueOverlayTokenParams): Promise<IssuedOverlayToken>
  revokeOverlayToken(id: string): Promise<boolean>
}

function registerReadRpcs(
  registerRpc: NonNullable<WebuiServiceSeam['registerRpc']>,
  handlers: LiveStudioRpcHandlers,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'getStats',
      summary: 'Read LiveStudio AI pause state, pending batch count, and overlay count',
      access: RPC_ACCESS_OBSERVER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: EmptyRpcInputSchema,
      output: RuntimeStatsOutputSchema,
      handler: () => handlers.getRuntimeStats(),
    }),
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'listRules',
      summary: 'List configured zero-Token LiveStudio instant rules',
      access: RPC_ACCESS_OBSERVER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: EmptyRpcInputSchema,
      output: InstantRuleListOutputSchema,
      handler: async () => ({ items: [...(await handlers.listInstantRules())] }),
    }),
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'listOverlayTokens',
      summary: 'List read-only OBS overlay token metadata (zero raw tokens or hashes)',
      access: RPC_ACCESS_OBSERVER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: EmptyRpcInputSchema,
      output: OverlayTokenListOutputSchema,
      handler: async () => ({ items: [...(await handlers.listOverlayTokens())] }),
    }),
  ]
}

function registerControlWriteRpcs(
  registerRpc: NonNullable<WebuiServiceSeam['registerRpc']>,
  handlers: LiveStudioRpcHandlers,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'pauseAiAutoReply',
      summary: 'Pause or resume LiveStudio AI batch auto-reply',
      access: RPC_ACCESS_OWNER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: PauseAiInputSchema,
      output: OkOutputSchema,
      handler: (input) => {
        handlers.pauseAiAutoReply(input.paused)
        return { ok: true }
      },
    }),
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'triggerManualSpeak',
      summary: 'Trigger manual tri-channel speech from the Studio deck',
      access: RPC_ACCESS_OWNER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: TriggerManualSpeakInputSchema,
      output: OkOutputSchema,
      handler: async (input) => {
        await handlers.triggerManualSpeak(input)
        return { ok: true }
      },
    }),
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'interrupt',
      summary: 'Synchronously interrupt tri-channel subtitle, danmaku queue, and TTS playback',
      access: RPC_ACCESS_OWNER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: InterruptInputSchema,
      output: OkOutputSchema,
      handler: (input) => {
        const roomId = input.roomId?.trim() ?? ''
        if (roomId.length > 0) {
          if (handlers.interruptRoom === undefined) {
            throw new ElysiaError({
              code: INTERRUPT_UNAVAILABLE_ERROR_CODE,
              domain: ErrorDomain.RUNTIME,
              message: 'Room interrupt handler is not wired on this LiveStudio instance',
              httpStatus: HTTP_STATUS_NOT_IMPLEMENTED,
            })
          }
          handlers.interruptRoom(roomId)
        } else {
          if (handlers.interruptAll === undefined) {
            throw new ElysiaError({
              code: INTERRUPT_UNAVAILABLE_ERROR_CODE,
              domain: ErrorDomain.RUNTIME,
              message: 'Global interrupt handler is not wired on this LiveStudio instance',
              httpStatus: HTTP_STATUS_NOT_IMPLEMENTED,
            })
          }
          handlers.interruptAll()
        }
        return { ok: true }
      },
    }),
  ]
}

function registerRuleAndTokenWriteRpcs(
  registerRpc: NonNullable<WebuiServiceSeam['registerRpc']>,
  handlers: LiveStudioRpcHandlers,
): readonly Disposable[] {
  return [
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'upsertRule',
      summary: 'Create or update a zero-Token LiveStudio instant rule',
      access: RPC_ACCESS_OWNER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: UpsertRuleInputSchema,
      output: InstantRuleRecordOutputSchema,
      handler: (input) => handlers.upsertInstantRule(input as UpsertInstantRuleInput),
    }),
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'deleteRule',
      summary: 'Delete a zero-Token LiveStudio instant rule by ID',
      access: RPC_ACCESS_OWNER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: DeleteByIdInputSchema,
      output: IsDeletedOutputSchema,
      handler: async (input) => ({ isDeleted: await handlers.deleteInstantRule(input.id) }),
    }),
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'issueOverlayToken',
      summary: 'Issue a view-scoped read-only OBS overlay token',
      access: RPC_ACCESS_OWNER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: IssueOverlayTokenInputSchema,
      output: IssuedOverlayTokenOutputSchema,
      handler: (input) => handlers.issueOverlayToken(input as IssueOverlayTokenParams),
    }),
    registerRpc({
      namespace: RPC_NAMESPACE_LIVE_STUDIO,
      method: 'revokeOverlayToken',
      summary: 'Revoke an OBS overlay token and disconnect active streams',
      access: RPC_ACCESS_OWNER,
      requiresServices: [LIVE_STUDIO_SERVICE_KEY],
      input: DeleteByIdInputSchema,
      output: IsRevokedOutputSchema,
      handler: async (input) => ({ isRevoked: await handlers.revokeOverlayToken(input.id) }),
    }),
  ]
}

/**
 * Register all typed `liveStudio/*` RPCs against a soft-probed `ctx.webui` service.
 *
 * @param webui - Soft-probed `ctx.webui` seam.
 * @param handlers - Service callbacks powering each RPC method.
 * @returns Combined {@link Disposable} unregistering all RPC methods.
 */
export function registerLiveStudioWebuiRpcs(
  webui: WebuiServiceSeam,
  handlers: LiveStudioRpcHandlers,
): Disposable {
  const registerRpc = webui.registerRpc
  if (typeof registerRpc !== 'function') return () => {}
  const boundRegister = registerRpc.bind(webui)
  const disposers = [
    ...registerReadRpcs(boundRegister, handlers),
    ...registerControlWriteRpcs(boundRegister, handlers),
    ...registerRuleAndTokenWriteRpcs(boundRegister, handlers),
  ]
  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      dispose()
    }
  }
}

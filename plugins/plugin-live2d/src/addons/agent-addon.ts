/**
 * Optional isolated Cordis sub-plugin registering controlled `live2d.*` Agent tools
 * (`live2d.express` and read-only `live2d.status`) on `ctx.agent`.
 *
 * Strictly aligns with the `@elysia-ai/agent` `ToolEntry` contract and cleans up
 * registered tools automatically via `ctx.effect` when either service unloads.
 */

import {
  ContentBlockType,
  ToolApprovalPolicy,
  type ToolEntry,
  ToolErrorCode,
  type ToolExecutionResult,
  ToolRiskLevel,
} from '@elysia-ai/agent'
import { type Context, definePlugin, type PluginDefinition } from '@elysia-ai/kernel'
import { z } from 'zod'
import { LIVE2D_SERVICE_KEY, type Live2dServiceApi } from '../config.ts'
import { LIVE2D_EXPRESS_CAPABILITY } from './commands-addon.ts'

/** Canonical sub-plugin identifier for Live2D Agent tools. */
export const LIVE2D_AGENT_ADDON_NAME = 'plugin-live2d:agent' as const

/** Registered Agent tool name for triggering Live2D emotions, expressions, and motions. */
export const LIVE2D_EXPRESS_TOOL_NAME = 'live2d.express' as const

/** Registered read-only Agent tool name for inspecting Live2D model and stage parameters. */
export const LIVE2D_STATUS_TOOL_NAME = 'live2d.status' as const

/** Permission capability required for read-only Live2D status/parameter inspection. */
export const LIVE2D_READ_CAPABILITY = 'live2d:read' as const

const AGENT_SERVICE_KEY = 'agent' as const
const AGENT_ADDON_EFFECT_LABEL = 'live2d:agent-tools'
const JSON_INDENT_SPACES = 2

const LIVE2D_TOOL_TAGS: readonly string[] = Object.freeze(['live2d', 'avatar', 'vtuber'])

/** Zod v4 input schema for {@link LIVE2D_EXPRESS_TOOL_NAME}. */
export const Live2dExpressToolInputSchema = z.object({
  emotion: z.string().trim().min(1).optional(),
  expression: z.string().trim().min(1).optional(),
  motion: z.string().trim().min(1).optional(),
})

/** Validated input shape for {@link LIVE2D_EXPRESS_TOOL_NAME}. */
export type Live2dExpressToolInput = z.infer<typeof Live2dExpressToolInputSchema>

/** Zod v4 empty input schema for {@link LIVE2D_STATUS_TOOL_NAME}. */
export const Live2dStatusToolInputSchema = z.object({})

function createTextToolResult(
  isOk: boolean,
  text: string,
  extra?: {
    readonly errorCode?: string
    readonly metadata?: Readonly<Record<string, unknown>>
  },
): ToolExecutionResult {
  return Object.freeze({
    ok: isOk,
    content: Object.freeze([Object.freeze({ type: ContentBlockType.TEXT, text })]),
    ...(extra?.errorCode !== undefined ? { errorCode: extra.errorCode } : {}),
    ...(extra?.metadata !== undefined ? { metadata: extra.metadata } : {}),
  })
}

function buildExpressTool(live2d: Live2dServiceApi): ToolEntry<Live2dExpressToolInput> {
  return {
    name: LIVE2D_EXPRESS_TOOL_NAME,
    description: '控制虚拟主播 Live2D 形象的表情或播放指定动作',
    inputSchema: Live2dExpressToolInputSchema,
    readOnly: false,
    destructive: false,
    concurrencySafe: false,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([LIVE2D_EXPRESS_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.NEVER,
    tags: LIVE2D_TOOL_TAGS,
    async execute(args): Promise<ToolExecutionResult> {
      if (
        args.emotion === undefined &&
        args.expression === undefined &&
        args.motion === undefined
      ) {
        return createTextToolResult(
          false,
          '至少需要提供 emotion、expression 或 motion 参数之一。',
          { errorCode: ToolErrorCode.INVALID_INPUT },
        )
      }

      if (args.emotion !== undefined) await live2d.applyEmotion(args.emotion)
      if (args.expression !== undefined) await live2d.setExpression(args.expression)
      if (args.motion !== undefined) await live2d.playMotion(args.motion)
      return createTextToolResult(true, '已更新 Live2D 表情/动作')
    },
  }
}

function buildStatusTool(
  live2d: Live2dServiceApi,
): ToolEntry<z.infer<typeof Live2dStatusToolInputSchema>> {
  return {
    name: LIVE2D_STATUS_TOOL_NAME,
    description: '查看当前 Live2D 模型加载状态、可用表情/动作列表及舞台/窗口参数',
    inputSchema: Live2dStatusToolInputSchema,
    readOnly: true,
    destructive: false,
    concurrencySafe: true,
    riskLevel: ToolRiskLevel.LOW,
    requiredCapabilities: Object.freeze([LIVE2D_READ_CAPABILITY]),
    needsApproval: ToolApprovalPolicy.NEVER,
    tags: LIVE2D_TOOL_TAGS,
    async execute(): Promise<ToolExecutionResult> {
      const snapshot = live2d.getParametersSnapshot()
      return createTextToolResult(true, JSON.stringify(snapshot, null, JSON_INDENT_SPACES), {
        metadata: snapshot as unknown as Readonly<Record<string, unknown>>,
      })
    },
  }
}

function mountLive2dAgentToolsEffect(ctx: Context): () => void {
  const agent = ctx.agent
  const live2d = ctx.live2d
  const disposables = [
    agent.registerTool(buildExpressTool(live2d)),
    agent.registerTool(buildStatusTool(live2d)),
  ]
  return () => {
    for (const dispose of disposables) dispose()
  }
}

function applyLive2dAgentAddon(ctx: Context): void {
  ctx.effect(() => mountLive2dAgentToolsEffect(ctx), AGENT_ADDON_EFFECT_LABEL)
}

/**
 * Create the isolated optional `agent` sub-plugin (`inject: ['live2d', 'agent']`).
 *
 * @returns Declarative Cordis {@link PluginDefinition}.
 */
export function createLive2dAgentAddon(): PluginDefinition {
  return definePlugin({
    name: LIVE2D_AGENT_ADDON_NAME,
    inject: [LIVE2D_SERVICE_KEY, AGENT_SERVICE_KEY] as const,
    apply: applyLive2dAgentAddon,
  })
}

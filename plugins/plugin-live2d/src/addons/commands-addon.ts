/**
 * Optional isolated Cordis sub-plugin registering Live2D expression, motion, costume,
 * and model switching commands on `ctx.commands`.
 *
 * Activates only when both `live2d` and `commands` services are available and
 * automatically unregisters all commands on unload via `ctx.effect`.
 */

import { type Context, definePlugin, type PluginDefinition } from '@elysia-ai/kernel'
import type { CommandService } from '@elysia-ai/runtime'
import { z } from 'zod'
import { LIVE2D_SERVICE_KEY, type Live2dServiceApi } from '../config.ts'

/** Canonical sub-plugin identifier for Live2D chat commands. */
export const LIVE2D_COMMANDS_ADDON_NAME = 'plugin-live2d:commands' as const

/** Permission capability required for AI tools to trigger Live2D expressions, motions, or emotions. */
export const LIVE2D_EXPRESS_CAPABILITY = 'live2d:express' as const

/** Permission capability required for admin chat commands controlling Live2D expressions, motions, or costumes. */
export const LIVE2D_COMMAND_EXPRESS_CAPABILITY = 'live2d:command.express' as const

/** Permission capability required to switch or reload Live2D model packages. */
export const LIVE2D_MANAGE_CAPABILITY = 'live2d:manage' as const

const COMMANDS_SERVICE_KEY = 'commands' as const
const COMMANDS_ADDON_EFFECT_LABEL = 'live2d:commands'
const ADMIN_DEFAULT_TIER = 'admin' as const
const RESET_KEYWORD = 'reset'

const ExpressionArgsSchema = z.object({
  name: z
    .string()
    .trim()
    .min(1)
    .optional()
    .meta({ positional: 0, placeholder: 'expression|reset' }),
})

const MotionArgsSchema = z.object({
  name: z.string().trim().min(1).meta({ positional: 0, placeholder: 'motion' }),
  group: z.string().trim().min(1).optional().meta({ short: 'g' }),
  index: z.number().int().min(0).optional().meta({ short: 'i' }),
})

const CostumeArgsSchema = z.object({
  name: z.string().trim().min(1).meta({ positional: 0, placeholder: 'costume' }),
})

const ModelArgsSchema = z.object({
  path: z.string().trim().min(1).optional().meta({ positional: 0, placeholder: 'model3.json' }),
})

function registerExpressionCommand(commands: CommandService, live2d: Live2dServiceApi) {
  return commands.register({
    name: 'live2d expression',
    aliases: ['表情'],
    description: '切换 Live2D 模型表情，留空或传入 reset 可恢复默认表情',
    args: ExpressionArgsSchema,
    requiredCapabilities: [LIVE2D_COMMAND_EXPRESS_CAPABILITY],
    defaultTier: ADMIN_DEFAULT_TIER,
    handler: async ({ args }) => {
      if (args.name === undefined || args.name.toLowerCase() === RESET_KEYWORD) {
        await live2d.resetExpression()
        return '已重置 Live2D 表情为默认状态。'
      }
      await live2d.setExpression(args.name)
      return `已切换 Live2D 表情：${args.name}`
    },
  })
}

function registerMotionCommand(commands: CommandService, live2d: Live2dServiceApi) {
  return commands.register({
    name: 'live2d motion',
    aliases: ['动作'],
    description: '播放指定的 Live2D 模型动作',
    args: MotionArgsSchema,
    requiredCapabilities: [LIVE2D_COMMAND_EXPRESS_CAPABILITY],
    defaultTier: ADMIN_DEFAULT_TIER,
    handler: async ({ args }) => {
      await live2d.playMotion(args.name, { group: args.group, index: args.index })
      return `已播放 Live2D 动作：${args.name}`
    },
  })
}

function registerCostumeCommand(commands: CommandService, live2d: Live2dServiceApi) {
  return commands.register({
    name: 'live2d costume',
    aliases: ['换装'],
    description: '通过服装表情切换 Live2D 形象装扮',
    args: CostumeArgsSchema,
    requiredCapabilities: [LIVE2D_COMMAND_EXPRESS_CAPABILITY],
    defaultTier: ADMIN_DEFAULT_TIER,
    handler: async ({ args }) => {
      await live2d.switchCostume(args.name)
      return `已切换 Live2D 装扮：${args.name}`
    },
  })
}

function registerModelCommand(commands: CommandService, live2d: Live2dServiceApi) {
  return commands.register({
    name: 'live2d model',
    aliases: ['切换模型'],
    description: '列出或切换白名单目录下的 Live2D 模型',
    args: ModelArgsSchema,
    requiredCapabilities: [LIVE2D_MANAGE_CAPABILITY],
    defaultTier: ADMIN_DEFAULT_TIER,
    handler: async ({ args }) => {
      if (args.path === undefined) {
        const models = await live2d.listModels()
        return models.length > 0
          ? `可用 Live2D 模型：${models.join(', ')}`
          : '模型目录下暂未找到合法的 .model3.json 模型。'
      }
      const outcome = await live2d.loadModel(args.path)
      if (!outcome.ok) {
        return `模型加载失败：${outcome.error ?? 'unknown error'}`
      }
      const diagNote =
        outcome.diagnostics.length > 0 ? `（含 ${String(outcome.diagnostics.length)} 条警告）` : ''
      return `已切换 Live2D 模型：${args.path}${diagNote}`
    },
  })
}

function mountLive2dCommandsEffect(ctx: Context): () => void {
  const commands = ctx.commands
  const live2d = ctx.live2d
  const disposables = [
    registerExpressionCommand(commands, live2d),
    registerMotionCommand(commands, live2d),
    registerCostumeCommand(commands, live2d),
    registerModelCommand(commands, live2d),
  ]
  return () => {
    for (const dispose of disposables) dispose()
  }
}

function applyLive2dCommandsAddon(ctx: Context): void {
  ctx.effect(() => mountLive2dCommandsEffect(ctx), COMMANDS_ADDON_EFFECT_LABEL)
}

/**
 * Create the isolated optional `commands` sub-plugin (`inject: ['live2d', 'commands']`).
 *
 * @returns Declarative Cordis {@link PluginDefinition}.
 */
export function createLive2dCommandsAddon(): PluginDefinition {
  return definePlugin({
    name: LIVE2D_COMMANDS_ADDON_NAME,
    inject: [LIVE2D_SERVICE_KEY, COMMANDS_SERVICE_KEY] as const,
    apply: applyLive2dCommandsAddon,
  })
}

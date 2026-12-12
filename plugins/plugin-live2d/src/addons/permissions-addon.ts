/**
 * Optional isolated Cordis sub-plugin registering all Live2D permission capabilities
 * (`live2d:read`, `live2d:express`, `live2d:command.express`, `live2d:manage`) directly
 * against `ctx.permissions` so Agent tools never fail closed when `commands` is absent.
 */

import { type Context, definePlugin, type PluginDefinition } from '@elysia-ai/kernel'
import type { PermissionService } from '@elysia-ai/runtime'
import { LIVE2D_READ_CAPABILITY } from './agent-addon.ts'
import {
  LIVE2D_COMMAND_EXPRESS_CAPABILITY,
  LIVE2D_EXPRESS_CAPABILITY,
  LIVE2D_MANAGE_CAPABILITY,
} from './commands-addon.ts'

/** Canonical sub-plugin identifier for Live2D permission capability registration. */
export const LIVE2D_PERMISSIONS_ADDON_NAME = 'plugin-live2d:permissions' as const

const PERMISSIONS_SERVICE_KEY = 'permissions' as const
const PERMISSIONS_ADDON_EFFECT_LABEL = 'live2d:permissions'
const MEMBER_DEFAULT_TIER = 'member' as const
const ADMIN_DEFAULT_TIER = 'admin' as const

const LIVE2D_CAPABILITY_SPECS = Object.freeze([
  {
    id: LIVE2D_READ_CAPABILITY,
    description: 'Inspect active Live2D model status, expressions, motions, and parameters',
    defaultTier: MEMBER_DEFAULT_TIER,
  },
  {
    id: LIVE2D_EXPRESS_CAPABILITY,
    description: 'Trigger Live2D expressions, emotions, and motions via Agent tools',
    defaultTier: MEMBER_DEFAULT_TIER,
  },
  {
    id: LIVE2D_COMMAND_EXPRESS_CAPABILITY,
    description: 'Manually control Live2D expressions, motions, and costumes via chat commands',
    defaultTier: ADMIN_DEFAULT_TIER,
  },
  {
    id: LIVE2D_MANAGE_CAPABILITY,
    description: 'Switch or reload Live2D model packages',
    defaultTier: ADMIN_DEFAULT_TIER,
  },
] as const)

/**
 * Create the isolated optional sub-plugin registering all Live2D capability specifications
 * whenever `ctx.permissions` is mounted in any startup order.
 */
export function createLive2dPermissionsAddon(): PluginDefinition {
  return definePlugin({
    name: LIVE2D_PERMISSIONS_ADDON_NAME,
    inject: [PERMISSIONS_SERVICE_KEY] as const,
    apply(ctx: Context): void {
      const permissions = ctx.get(PERMISSIONS_SERVICE_KEY, true) as PermissionService | undefined
      if (typeof permissions?.registerCapability !== 'function') return
      ctx.effect(() => {
        const disposables = LIVE2D_CAPABILITY_SPECS.map((spec) =>
          permissions.registerCapability(spec),
        )
        return () => {
          for (const dispose of disposables.splice(0).reverse()) {
            dispose()
          }
        }
      }, PERMISSIONS_ADDON_EFFECT_LABEL)
    },
  })
}

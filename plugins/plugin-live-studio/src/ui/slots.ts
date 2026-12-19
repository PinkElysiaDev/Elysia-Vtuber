/**
 * Five borderless Studio workspace slot registrations for `@elysia-ai/plugin-live-studio`
 * aligned with `66-plugin-live-studio.md` §3.4 and `WebuiSlotRegistration`.
 */

import { createHash } from 'node:crypto'
import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import type { Disposable } from '@elysia-ai/kernel'
import {
  LIVE_STUDIO_PACKAGE_NAME,
  LIVE_STUDIO_PLUGIN_ID,
  type WebuiMcpAppRegistrationSeam,
  type WebuiNavPageRegistrationSeam,
  type WebuiServiceSeam,
  type WebuiSlotRegistrationSeam,
} from '../config.ts'

/** Target SlotCore anchor hosting the 5 borderless live-streaming workspaces. */
export const STUDIO_WORKSPACES_TARGET_SLOT = 'studio.workspaces' as const

const HASH_ALGORITHM = 'sha256'
const HASH_PREFIX = 'sha256-'
const HASH_PREFIX_LENGTH = 16
const ASSETS_DIRNAME = 'assets'
const DECK_ENTRY_RELATIVE_PATH = path.join('deck', 'index.html')
const MCP_APP_BUNDLE_MODE_ESM = 'esm' as const
const STUDIO_NAV_PAGE_REGISTRATION: WebuiNavPageRegistrationSeam = Object.freeze({
  id: 'live-studio',
  pluginId: LIVE_STUDIO_PACKAGE_NAME,
  targetPlugin: LIVE_STUDIO_PACKAGE_NAME,
  title: '直播导播台',
  icon: 'radio',
  order: 50,
  section: 'workspace',
})

function createCombinedDisposable(disposers: Disposable[]): Disposable {
  return () => {
    for (const dispose of disposers.splice(0).reverse()) {
      dispose()
    }
  }
}

/**
 * Extended metadata describing one borderless Studio workspace panel.
 */
export interface StudioWorkspaceDescriptor {
  readonly slotId: string
  readonly targetSlot: string
  readonly title: string
  readonly subtitle: string
  readonly order: number
  readonly kind: 'schema-widget' | 'mcp-app'
  readonly mcpAppId: string
  readonly entryHtml: string
  readonly layout: 'split-borderless' | 'inspector-canvas'
  readonly optionalServices: readonly string[]
  readonly allowedRpcs: readonly string[]
}

/**
 * Authoritative manifest of the 5 borderless Studio workspaces defined in `66-plugin-live-studio.md`.
 */
export const STUDIO_WORKSPACE_DESCRIPTORS: readonly StudioWorkspaceDescriptor[] = Object.freeze([
  Object.freeze({
    slotId: 'live-deck',
    targetSlot: STUDIO_WORKSPACES_TARGET_SLOT,
    title: '直播导播台（Live Deck）',
    subtitle: '无边框双栏虚拟滚动实时弹幕时间线、AI 思考与三通道输出干预栏',
    order: 10,
    kind: 'mcp-app',
    mcpAppId: 'live-studio-deck',
    entryHtml: 'deck/index.html',
    layout: 'split-borderless',
    optionalServices: ['bililive', 'agent', 'tts', 'live2d'],
    allowedRpcs: [
      'liveStudio/getStats',
      'liveStudio/pauseAiAutoReply',
      'liveStudio/triggerManualSpeak',
      'liveStudio/interrupt',
      'bililive/getRooms',
      'bililive/sendDanmaku',
    ],
  }),
  Object.freeze({
    slotId: 'jukebox',
    targetSlot: STUDIO_WORKSPACES_TARGET_SLOT,
    title: '点歌台（Jukebox）',
    subtitle: '拖拽排序队列、多音源搜索直点、空闲歌单切换与黑名单侧滑 Inspector',
    order: 20,
    kind: 'mcp-app',
    mcpAppId: 'live-studio-jukebox',
    entryHtml: 'jukebox/index.html',
    layout: 'inspector-canvas',
    optionalServices: ['jukebox', 'audio'],
    allowedRpcs: [
      'liveStudio/getStats',
      'jukebox/getSnapshot',
      'jukebox/search',
      'jukebox/playNow',
      'jukebox/skip',
      'jukebox/remove',
      'jukebox/reorder',
      'jukebox/listBlocks',
      'jukebox/addBlock',
      'jukebox/removeBlock',
      'jukebox/listPlaylists',
      'jukebox/listPlaylistItems',
      'jukebox/createPlaylist',
      'jukebox/updatePlaylist',
      'jukebox/deletePlaylist',
      'jukebox/addPlaylistItem',
      'jukebox/removePlaylistItem',
      'jukebox/reorderPlaylistItems',
      'jukebox/getMaskedSourceConfig',
      'jukebox/updateSourceConfig',
    ],
  }),
  Object.freeze({
    slotId: 'stage-mixer',
    targetSlot: STUDIO_WORKSPACES_TARGET_SLOT,
    title: '形象与混音（Stage & Mixer）',
    subtitle: 'Live2D 表情/动作/换装触发矩阵、舞台物理滑杆、音乐/语音双总线推子与 30Hz 电平条',
    order: 30,
    kind: 'mcp-app',
    mcpAppId: 'live-studio-stage-mixer',
    entryHtml: 'stage-mixer/index.html',
    layout: 'split-borderless',
    optionalServices: ['live2d', 'audio'],
    allowedRpcs: [
      'liveStudio/getStats',
      'audio/getState',
      'audio/listDevices',
      'audio/setVolume',
      'audio/setDevice',
      'live2d/status',
      'live2d/listModels',
      'live2d/rendererUrl',
      'live2d/loadModel',
      'live2d/setExpression',
      'live2d/playMotion',
      'live2d/applyEmotion',
      'live2d/applyStage',
      'live2d/applyTransform',
      'live2d/setLocked',
    ],
  }),
  Object.freeze({
    slotId: 'voice-rules',
    targetSlot: STUDIO_WORKSPACES_TARGET_SLOT,
    title: 'TTS 与即时规则（Voice & Rules）',
    subtitle: '多通道试听、零 Token 规则可视化编辑器与命中冷却监测',
    order: 40,
    kind: 'mcp-app',
    mcpAppId: 'live-studio-voice-rules',
    entryHtml: 'voice-rules/index.html',
    layout: 'inspector-canvas',
    optionalServices: ['tts'],
    allowedRpcs: [
      'liveStudio/listRules',
      'liveStudio/upsertRule',
      'liveStudio/deleteRule',
      'liveStudio/triggerManualSpeak',
      'tts/listChannels',
      'tts/getActiveChannel',
      'tts/createChannel',
      'tts/updateChannel',
      'tts/deleteChannel',
      'tts/setActiveChannel',
      'tts/testChannel',
      'tts/speak',
      'tts/stopCurrent',
      'tts/clearQueue',
    ],
  }),
  Object.freeze({
    slotId: 'overlays',
    targetSlot: STUDIO_WORKSPACES_TARGET_SLOT,
    title: 'OBS 叠加层中心（Overlays）',
    subtitle: '4 路只读 Browser Source 实时预览、样式主题微调、令牌签发与一键复制 URL',
    order: 50,
    kind: 'mcp-app',
    mcpAppId: 'live-studio-overlays',
    entryHtml: 'overlays/index.html',
    layout: 'inspector-canvas',
    optionalServices: ['webui'],
    allowedRpcs: [
      'liveStudio/listOverlayTokens',
      'liveStudio/issueOverlayToken',
      'liveStudio/revokeOverlayToken',
      'liveStudio/getStats',
    ],
  }),
])

/**
 * Resolve the absolute static `assets/` directory shipped with `@elysia-ai/plugin-live-studio`
 * cleanly across both TypeScript source execution (`src/ui/slots.ts`) and bundled `dist/index.js`.
 *
 * @returns Absolute path to the package's static `assets` directory.
 */
export function resolveStudioAssetsDir(): string {
  const moduleDir = path.dirname(fileURLToPath(import.meta.url))
  const primaryCandidate = path.resolve(moduleDir, '..', ASSETS_DIRNAME)
  const candidates = [primaryCandidate, path.resolve(moduleDir, '..', '..', ASSETS_DIRNAME)]
  for (const candidate of candidates) {
    if (fs.existsSync(path.join(candidate, DECK_ENTRY_RELATIVE_PATH))) {
      return candidate
    }
  }
  return primaryCandidate
}

/**
 * Compute a deterministic content hash for a Studio slot descriptor so L1 plugin reloads
 * preserve SlotCore mounts with zero unmount flicker.
 *
 * @param descriptor - Studio workspace slot descriptor.
 * @returns Stable 16-char hex digest prefixed with `sha256-`.
 */
export function computeStudioSlotAssetHash(descriptor: StudioWorkspaceDescriptor): string {
  const digest = createHash(HASH_ALGORITHM)
    .update(JSON.stringify(descriptor), 'utf8')
    .digest('hex')
    .slice(0, HASH_PREFIX_LENGTH)
  return `${HASH_PREFIX}${digest}`
}

/**
 * Build the 5 deterministic {@link WebuiSlotRegistrationSeam} entries ready for `ctx.webui.registerSlot`.
 *
 * @returns Frozen array of 5 slot registration descriptors.
 */
export function buildStudioSlotRegistrations(): readonly WebuiSlotRegistrationSeam[] {
  return Object.freeze(
    STUDIO_WORKSPACE_DESCRIPTORS.map((descriptor) =>
      Object.freeze({
        pluginId: LIVE_STUDIO_PLUGIN_ID,
        slotId: descriptor.slotId,
        targetSlot: descriptor.targetSlot,
        title: descriptor.title,
        order: descriptor.order,
        assetHash: computeStudioSlotAssetHash(descriptor),
        kind: descriptor.kind,
        mcpAppId: descriptor.mcpAppId,
      }),
    ),
  )
}

/**
 * Build the 5 deterministic Mode B (`esm`) {@link WebuiMcpAppRegistrationSeam} descriptors
 * ready for `ctx.webui.registerMcpApp`.
 *
 * @param assetDir - Optional override for the static `assets/` directory.
 * @returns Frozen array of 5 sandboxed MCP App registration descriptors.
 */
export function buildStudioMcpAppRegistrations(
  assetDir: string = resolveStudioAssetsDir(),
): readonly WebuiMcpAppRegistrationSeam[] {
  const resolvedDir = path.resolve(assetDir)
  return Object.freeze(
    STUDIO_WORKSPACE_DESCRIPTORS.map((descriptor) =>
      Object.freeze({
        pluginId: LIVE_STUDIO_PLUGIN_ID,
        appId: descriptor.mcpAppId,
        title: descriptor.title,
        assetDir: resolvedDir,
        entryHtml: descriptor.entryHtml,
        allowedRpcs: Object.freeze([...descriptor.allowedRpcs]),
        assetHash: computeStudioSlotAssetHash(descriptor),
        bundleMode: MCP_APP_BUNDLE_MODE_ESM,
      }),
    ),
  )
}

/**
 * Register all 5 borderless Studio workspace slots on a soft-probed `ctx.webui` service.
 *
 * @param webui - Soft-probed `ctx.webui` seam.
 * @returns Combined {@link Disposable} unregistering all 5 slots.
 */
export function registerStudioWorkspaceSlots(webui: WebuiServiceSeam): Disposable {
  const disposers: Disposable[] = []
  if (typeof webui.registerSlot === 'function') {
    for (const slot of buildStudioSlotRegistrations()) {
      disposers.push(webui.registerSlot(slot))
    }
  }
  if (typeof webui.registerNavPage === 'function') {
    disposers.push(webui.registerNavPage(STUDIO_NAV_PAGE_REGISTRATION))
  }
  return createCombinedDisposable(disposers)
}

/**
 * Register all 5 sandboxed Mode B static ESM Studio MCP Apps on a soft-probed `ctx.webui` service.
 *
 * @param webui - Soft-probed `ctx.webui` seam.
 * @param assetDir - Optional override for the static `assets/` directory.
 * @returns Combined {@link Disposable} unregistering all 5 MCP Apps.
 */
export function registerStudioMcpApps(webui: WebuiServiceSeam, assetDir?: string): Disposable {
  const registerMcpApp = webui.registerMcpApp
  if (typeof registerMcpApp !== 'function') {
    return () => {}
  }
  const disposers = buildStudioMcpAppRegistrations(assetDir).map((app) =>
    registerMcpApp.call(webui, app),
  )
  return createCombinedDisposable(disposers)
}

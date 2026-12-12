/**
 * Zero-dependency Mode B static ESM postMessage JSON-RPC 2.0 bridge client
 * aligned 100% with `@elysia-ai/webui-client`'s `<McpAppSandbox />`.
 */

const JSONRPC_VERSION = '2.0'
const READY_EVENT_TYPE = 'elysia:mcp-app:ready'
const INIT_EVENT_TYPE = 'elysia:mcp-app:init'
const DEFAULT_CALL_TIMEOUT_MS = 12_000
const MIN_RESIZE_HEIGHT_PX = 240
const RESIZE_PADDING_PX = 24

/**
 * Create a DOM element safely using `textContent` and `document.createElement`.
 *
 * @param {string} tag
 * @param {{ className?: string, text?: string, type?: string, value?: string, disabled?: boolean }} [props]
 * @param {readonly (Node | string)[]} [children]
 * @returns {HTMLElement}
 */
export function createElement(tag, props = {}, children = []) {
  const node = document.createElement(tag)
  if (props.className) node.className = props.className
  if (typeof props.text === 'string') node.textContent = props.text
  if (props.type && 'type' in node) node.type = props.type
  if (typeof props.value === 'string' && 'value' in node) node.value = props.value
  if (typeof props.disabled === 'boolean' && 'disabled' in node) node.disabled = props.disabled
  for (const child of children) {
    if (typeof child === 'string') {
      node.appendChild(document.createTextNode(child))
    } else if (child instanceof Node) {
      node.appendChild(child)
    }
  }
  return node
}

/**
 * Format an unknown caught error into a readable message.
 *
 * @param {unknown} error
 * @returns {string}
 */
export function formatError(error) {
  return error instanceof Error ? error.message : String(error)
}

function applyThemeFromHandshake(theme) {
  if (!theme || typeof theme !== 'object') return
  const mode = theme.mode === 'dark' ? 'dark' : 'light'
  document.documentElement.setAttribute('data-theme', mode)
  if (theme.tokens && typeof theme.tokens === 'object') {
    for (const [key, value] of Object.entries(theme.tokens)) {
      if (key.startsWith('--') && typeof value === 'string') {
        document.documentElement.style.setProperty(key, value)
      }
    }
  }
}

/**
 * Establish the `elysia:mcp-app:ready` -> `elysia:mcp-app:init` sandbox bridge handshake
 * and expose typed `callRpc`, `toast`, `resize`, and `openRoute` helpers.
 *
 * @param {string} appId
 * @param {(initPayload: { allowedRpcs: readonly string[], scope?: Record<string, unknown> }) => void} [onInit]
 */
export function createStudioBridge(appId, onInit) {
  let nextId = 1
  let activePort = null
  let isReady = false
  let allowedRpcs = []
  const pending = new Map()
  const readyWaiters = []

  function resolveMessageFrame(data) {
    if (!data || typeof data !== 'object' || data.jsonrpc !== JSONRPC_VERSION) return
    const waiter = pending.get(data.id)
    if (!waiter) return
    pending.delete(data.id)
    window.clearTimeout(waiter.timer)
    if (data.error) {
      waiter.reject(new Error(String(data.error.message || 'Bridge RPC error')))
      return
    }
    waiter.resolve(data.result)
  }

  function resolveReadyTargetOrigin() {
    try {
      if (document.referrer) {
        const parsed = new URL(document.referrer)
        if (parsed.protocol === 'http:' || parsed.protocol === 'https:') {
          return parsed.origin
        }
      }
    } catch {
      // Referrer omitted under Referrer-Policy: no-referrer inside opaque sandbox iframe.
    }
    return '*'
  }

  function sendFrame(frame) {
    if (activePort === null) {
      throw new Error('MCP App sandbox MessagePort is not established')
    }
    activePort.postMessage(frame)
  }

  function invokeBridge(method, params) {
    const id = nextId
    nextId += 1
    return new Promise((resolve, reject) => {
      if (activePort === null) {
        reject(new Error('MCP App sandbox MessagePort is not established'))
        return
      }
      const timer = window.setTimeout(() => {
        pending.delete(id)
        reject(new Error(`Bridge call "${method}" timed out`))
      }, DEFAULT_CALL_TIMEOUT_MS)
      pending.set(id, { resolve, reject, timer })
      try {
        sendFrame({ jsonrpc: JSONRPC_VERSION, id, method, params })
      } catch (error) {
        pending.delete(id)
        window.clearTimeout(timer)
        reject(error)
      }
    })
  }

  function waitUntilReady() {
    if (isReady && activePort !== null) return Promise.resolve()
    return new Promise((resolve) => {
      readyWaiters.push(resolve)
    })
  }

  function onWindowMessage(event) {
    if (event.source !== window.parent) return
    const data = event.data
    if (!data || typeof data !== 'object') return
    if (data.type === INIT_EVENT_TYPE && data.appId === appId) {
      const transferredPort = event.ports?.[0]
      if (!transferredPort) return
      applyThemeFromHandshake(data.theme)
      allowedRpcs = Array.isArray(data.allowedRpcs) ? [...data.allowedRpcs] : []
      activePort = transferredPort
      activePort.onmessage = (portEvent) => resolveMessageFrame(portEvent.data)
      activePort.start()
      isReady = true
      while (readyWaiters.length > 0) {
        const resolve = readyWaiters.shift()
        if (resolve) resolve()
      }
      if (typeof onInit === 'function') {
        onInit({ allowedRpcs, scope: data.scope || {} })
      }
      notifyResize()
    }
  }

  function notifyResize() {
    if (!isReady || activePort === null) return
    const measured = Math.max(
      MIN_RESIZE_HEIGHT_PX,
      (document.body?.scrollHeight || MIN_RESIZE_HEIGHT_PX) + RESIZE_PADDING_PX,
    )
    void invokeBridge('ui/resize', { height: measured }).catch(() => {})
  }

  window.addEventListener('message', onWindowMessage)
  window.parent.postMessage({ type: READY_EVENT_TYPE, appId }, resolveReadyTargetOrigin())

  return {
    appId,
    getAllowedRpcs() {
      return [...allowedRpcs]
    },
    async callRpc(target, input = {}) {
      await waitUntilReady()
      return invokeBridge('rpc/call', { target, input })
    },
    async toast(message, tone = 'info') {
      await waitUntilReady()
      return invokeBridge('ui/toast', { message, tone }).catch(() => {})
    },
    async openRoute(routePath) {
      await waitUntilReady()
      return invokeBridge('ui/open-route', { path: routePath }).catch(() => {})
    },
    resize: notifyResize,
  }
}

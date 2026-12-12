/**
 * Zero-dependency RFC 6455 WebSocket test client built on Node 24 built-in modules.
 * Supports inspecting raw HTTP status codes on rejected upgrades (e.g. 401 Unauthorized)
 * as well as full masked text framing and JSON-RPC 2.0 request correlation.
 */

import crypto from 'node:crypto'
import http from 'node:http'

const WS_HANDSHAKE_GUID = '258EAFA5-E914-47DA-95CA-C5AB0DC85B11'
const WS_NONCE_BYTES = 16
const WS_MASK_KEY_BYTES = 4
const WS_FIN_TEXT_BYTE = 0x81
const WS_FIN_CLOSE_BYTE = 0x88
const WS_FIN_PONG_BYTE = 0x8a
const WS_MASK_BIT = 0x80
const WS_OPCODE_MASK = 0x0f
const WS_LEN_MASK = 0x7f
const WS_OPCODE_TEXT = 0x01
const WS_OPCODE_CLOSE = 0x08
const WS_OPCODE_PING = 0x09
const WS_LEN_7BIT_MAX = 125
const WS_LEN_16BIT_MARKER = 126
const WS_LEN_64BIT_MARKER = 127
const WS_LEN_16BIT_MAX = 65535
const BASE_HEADER_BYTES = 2
const EXT_LEN16_BYTES = 2
const EXT_LEN64_BYTES = 8
const HTTP_SWITCHING_PROTOCOLS = 101
const DEFAULT_RPC_TIMEOUT_MS = 5000

/**
 * Computes the expected RFC 6455 Sec-WebSocket-Accept header for a client key.
 *
 * @param {string} wsKey Base64-encoded 16-byte client nonce.
 * @returns {string} Expected Base64 SHA-1 accept token.
 */
function computeAcceptKey(wsKey) {
  return crypto
    .createHash('sha1')
    .update(wsKey + WS_HANDSHAKE_GUID)
    .digest('base64')
}

/**
 * Encodes a single RFC 6455 client-masked WebSocket frame.
 *
 * @param {number} firstByte Leading FIN + opcode byte.
 * @param {Buffer} payload Raw payload bytes.
 * @returns {Buffer} Wire-ready masked frame buffer.
 */
function encodeMaskedFrame(firstByte, payload) {
  const maskKey = crypto.randomBytes(WS_MASK_KEY_BYTES)
  let header
  if (payload.length <= WS_LEN_7BIT_MAX) {
    header = Buffer.from([firstByte, WS_MASK_BIT | payload.length])
  } else if (payload.length <= WS_LEN_16BIT_MAX) {
    header = Buffer.alloc(BASE_HEADER_BYTES + EXT_LEN16_BYTES)
    header[0] = firstByte
    header[1] = WS_MASK_BIT | WS_LEN_16BIT_MARKER
    header.writeUInt16BE(payload.length, BASE_HEADER_BYTES)
  } else {
    header = Buffer.alloc(BASE_HEADER_BYTES + EXT_LEN64_BYTES)
    header[0] = firstByte
    header[1] = WS_MASK_BIT | WS_LEN_64BIT_MARKER
    header.writeBigUInt64BE(BigInt(payload.length), BASE_HEADER_BYTES)
  }

  const masked = Buffer.alloc(payload.length)
  for (let idx = 0; idx < payload.length; idx += 1) {
    masked[idx] = payload[idx] ^ maskKey[idx % WS_MASK_KEY_BYTES]
  }
  return Buffer.concat([header, maskKey, masked])
}

/**
 * Attempts a WebSocket HTTP upgrade and returns the HTTP status code when rejected.
 *
 * @param {number} port Target loopback TCP port.
 * @param {Record<string, string>} headers Optional HTTP upgrade headers.
 * @returns {Promise<{ statusCode: number, socket: import('node:net').Socket | null, head?: Buffer }>}
 */
export function attemptWsUpgrade(port, headers = {}) {
  return new Promise((resolve, reject) => {
    const wsKey = crypto.randomBytes(WS_NONCE_BYTES).toString('base64')
    const expectedAccept = computeAcceptKey(wsKey)
    const request = http.request({
      host: '127.0.0.1',
      port,
      method: 'GET',
      path: '/',
      headers: {
        Connection: 'Upgrade',
        Upgrade: 'websocket',
        'Sec-WebSocket-Version': '13',
        'Sec-WebSocket-Key': wsKey,
        ...headers,
      },
    })

    request.once('response', (response) => {
      response.resume()
      resolve({ statusCode: response.statusCode ?? 0, socket: null })
    })

    request.once('upgrade', (response, socket, head) => {
      if (response.headers['sec-websocket-accept'] !== expectedAccept) {
        socket.destroy()
        reject(new Error('Server returned invalid Sec-WebSocket-Accept header'))
        return
      }
      resolve({ statusCode: HTTP_SWITCHING_PROTOCOLS, socket, head })
    })

    request.once('error', reject)
    request.end()
  })
}

/**
 * Minimal RFC 6455 JSON-RPC 2.0 WebSocket client for protocol integration testing.
 */
export class JsonRpcWsClient {
  #socket
  #rxBuffer = Buffer.alloc(0)
  #nextRequestId = 1
  #pending = new Map()
  #notifications = []
  #notificationWaiters = []
  #isClosed = false

  /**
   * @param {import('node:net').Socket} socket Upgraded TCP socket.
   * @param {Buffer} [initialHead] Any trailing bytes received during HTTP upgrade.
   */
  constructor(socket, initialHead) {
    this.#socket = socket
    if (initialHead && initialHead.length > 0) {
      this.#onSocketChunk(initialHead)
    }
    this.#socket.on('data', (chunk) => this.#onSocketChunk(chunk))
    this.#socket.on('close', () => this.#onSocketClose())
    this.#socket.on('error', () => this.#onSocketClose())
  }

  /**
   * Connects and authenticates to a loopback WebSocket server using a Bearer token.
   *
   * @param {number} port Target loopback TCP port.
   * @param {string} bearerToken Expected Bearer authentication token.
   * @returns {Promise<JsonRpcWsClient>}
   */
  static async connect(port, bearerToken) {
    const outcome = await attemptWsUpgrade(port, {
      Authorization: `Bearer ${bearerToken}`,
    })
    if (outcome.statusCode !== HTTP_SWITCHING_PROTOCOLS || !outcome.socket) {
      throw new Error(`Expected 101 Switching Protocols, received HTTP ${outcome.statusCode}`)
    }
    return new JsonRpcWsClient(outcome.socket, outcome.head)
  }

  /**
   * Sends a JSON-RPC 2.0 request and resolves with the parsed response envelope.
   *
   * @param {string} method RPC method name.
   * @param {Record<string, unknown>} [params] Optional RPC parameter object.
   * @param {number} [timeoutMs] Per-call timeout in milliseconds.
   * @returns {Promise<{ result?: unknown, error?: { code: number, message: string } }>}
   */
  call(method, params, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const id = this.#nextRequestId
    this.#nextRequestId += 1
    const envelope =
      params === undefined ? { jsonrpc: '2.0', id, method } : { jsonrpc: '2.0', id, method, params }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        this.#pending.delete(id)
        reject(new Error(`RPC timeout waiting for ${method} (id=${id})`))
      }, timeoutMs)

      this.#pending.set(id, {
        resolve: (value) => {
          clearTimeout(timer)
          resolve(value)
        },
        reject: (error) => {
          clearTimeout(timer)
          reject(error)
        },
      })

      const frame = encodeMaskedFrame(
        WS_FIN_TEXT_BYTE,
        Buffer.from(JSON.stringify(envelope), 'utf8'),
      )
      this.#socket.write(frame)
    })
  }

  /**
   * Waits for an incoming JSON-RPC 2.0 notification matching predicate.
   *
   * @param {(msg: { method: string, params: Record<string, unknown> }) => boolean} predicate
   * @param {number} [timeoutMs] Timeout in milliseconds.
   * @returns {Promise<{ method: string, params: Record<string, unknown> }>}
   */
  waitForNotification(predicate, timeoutMs = DEFAULT_RPC_TIMEOUT_MS) {
    const existingIndex = this.#notifications.findIndex(predicate)
    if (existingIndex >= 0) {
      const [matched] = this.#notifications.splice(existingIndex, 1)
      return Promise.resolve(matched)
    }

    return new Promise((resolve, reject) => {
      const timer = setTimeout(() => {
        const idx = this.#notificationWaiters.indexOf(waiter)
        if (idx >= 0) this.#notificationWaiters.splice(idx, 1)
        reject(new Error('Timed out waiting for matching JSON-RPC notification'))
      }, timeoutMs)

      const waiter = {
        predicate,
        resolve: (msg) => {
          clearTimeout(timer)
          resolve(msg)
        },
      }
      this.#notificationWaiters.push(waiter)
    })
  }

  /** Sends a WebSocket Close frame and destroys the underlying socket. */
  close() {
    if (this.#isClosed) return
    this.#isClosed = true
    if (!this.#socket.destroyed) {
      this.#socket.write(encodeMaskedFrame(WS_FIN_CLOSE_BYTE, Buffer.alloc(0)))
      this.#socket.end()
    }
  }

  #onSocketChunk(chunk) {
    this.#rxBuffer = Buffer.concat([this.#rxBuffer, chunk])
    while (this.#hasConsumedSingleFrame()) {
      // Drain all complete frames buffered in #rxBuffer.
    }
  }

  #hasConsumedSingleFrame() {
    if (this.#rxBuffer.length < BASE_HEADER_BYTES) return false
    const opcode = this.#rxBuffer[0] & WS_OPCODE_MASK
    let payloadLength = this.#rxBuffer[1] & WS_LEN_MASK
    let offset = BASE_HEADER_BYTES

    if (payloadLength === WS_LEN_16BIT_MARKER) {
      if (this.#rxBuffer.length < offset + EXT_LEN16_BYTES) return false
      payloadLength = this.#rxBuffer.readUInt16BE(offset)
      offset += EXT_LEN16_BYTES
    } else if (payloadLength === WS_LEN_64BIT_MARKER) {
      if (this.#rxBuffer.length < offset + EXT_LEN64_BYTES) return false
      payloadLength = Number(this.#rxBuffer.readBigUInt64BE(offset))
      offset += EXT_LEN64_BYTES
    }

    if (this.#rxBuffer.length < offset + payloadLength) return false
    const payload = this.#rxBuffer.subarray(offset, offset + payloadLength)
    this.#rxBuffer = this.#rxBuffer.subarray(offset + payloadLength)
    this.#handleDecodedFrame(opcode, payload)
    return true
  }

  #handleDecodedFrame(opcode, payload) {
    if (opcode === WS_OPCODE_PING) {
      this.#socket.write(encodeMaskedFrame(WS_FIN_PONG_BYTE, payload))
      return
    }
    if (opcode === WS_OPCODE_CLOSE) {
      this.#onSocketClose()
      return
    }
    if (opcode !== WS_OPCODE_TEXT) return

    const parsed = JSON.parse(payload.toString('utf8'))
    if (parsed.id !== undefined && this.#pending.has(parsed.id)) {
      const entry = this.#pending.get(parsed.id)
      this.#pending.delete(parsed.id)
      entry.resolve(parsed)
      return
    }
    if (typeof parsed.method === 'string') {
      const waiterIdx = this.#notificationWaiters.findIndex((entry) => entry.predicate(parsed))
      if (waiterIdx >= 0) {
        const [waiter] = this.#notificationWaiters.splice(waiterIdx, 1)
        waiter.resolve(parsed)
      } else {
        this.#notifications.push(parsed)
      }
    }
  }

  #onSocketClose() {
    if (this.#isClosed) return
    this.#isClosed = true
    for (const entry of this.#pending.values()) {
      entry.reject(new Error('WebSocket connection closed while RPC call was in flight'))
    }
    this.#pending.clear()
  }
}

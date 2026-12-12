/**
 * End-to-end protocol integration test for the compiled elysia-audio-executor binary.
 *
 * Verifies:
 *   1. Bare TCP readiness probes and missing/wrong Bearer tokens (HTTP 401).
 *   2. system.hello protocolVersion=1, role='audio-executor', backend='null-audio', system.ping.
 *   3. Controlled file:// loading inside --allow-dir plus traversal & outside-root rejection.
 *   4. Dual-bus (music vs voice/tts) independent play, pause, resume, seek, volume, device, stop.
 *   5. Live ~30Hz player.levels telemetry frames and player.ended completion/stopped notices.
 *   6. system.shutdown graceful exit with status code 0.
 *
 * Usage:
 *   node native/audio-executor/tests/protocol.e2e.mjs [path-to-elysia-audio-executor]
 */

import assert from 'node:assert/strict'
import { spawn } from 'node:child_process'
import crypto from 'node:crypto'
import fs from 'node:fs'
import net from 'node:net'
import os from 'node:os'
import path from 'node:path'
import { fileURLToPath, pathToFileURL } from 'node:url'

import { attemptWsUpgrade, JsonRpcWsClient } from './ws-client.mjs'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const NATIVE_DIR = path.resolve(SCRIPT_DIR, '..', '..')
const EXECUTABLE_NAME =
  process.platform === 'win32' ? 'elysia-audio-executor.exe' : 'elysia-audio-executor'

const HTTP_UNAUTHORIZED = 401
const HTTP_SERVICE_UNAVAILABLE = 503
const MAX_CONCURRENT_WS_CLIENTS = 16
const JSONRPC_PATH_FORBIDDEN = -32001
const JSONRPC_DECODE_ERROR = -32002
const JSONRPC_BACKEND_ERROR = -32003

// Minimal valid synthetic MP3 (48kHz mono, 48kbps, 4 frames), FLAC (24kHz mono 440Hz sine),
// and OGG Vorbis (48kHz mono, 6 packets) fixtures verifying ma_decoder + stb_vorbis end-to-end.
const FIXTURE_MP3_BASE64 =
  '//s0wAAAACQFiACAHgAEgLEAEAPAAQCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//s0wAAAACQFiACAHgAEgLEAEAPAGYzAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//s0wAAAACQFiACAHgAEgLEAEAPAAQCAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA//s0wAAAACQFiACAHgAEgLEAEAPAGYzAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAAA'
const FIXTURE_FLAC_BASE64 =
  'ZkxhQ4AAACIBAAEAAAAAAAAABdwA8AAAAQAAAAAAAAAAAAAAAAAAAAAA//iGCABUAgAAB1sOnRWuHHUi2yjLLjEy+jcWOnc9Ej7dP9Q/8T82PaQ7QTgVNCsvjypTJIYePhePEJAJWQID+qXzWuw55Vze2djG0znORMn3xmLDkMGLwFrAAcCCwdnEBMb6yrLPHtQx2djgAOaV7YH0q/v7A1kKrBHbGM0fayWeK1IwcjTuOLc7vz39P2g//D+3Ppk8qDnoNmQyKC1BJ8EhuRtAFGoNTgYG/qn3UfAW6RHiWtwH1i/Q5Mw5yD7FAcKLwObAF8AhwQPCvMVEyJPMn9FZ1rHcluLy6bHwvPf7/1QGsQ32FQwb2yJLKEYtujKSNr46MDzePrw/xj/3P1A90TuBOGc0jTABKtMlEx7VGC4RNgoDAq77UPQC7N3l+N9s2U/TtM6wylTGrcPJwbHAbcAAwG3BscPJxq3KVM6w07TZT99s5fjs3fQC+1ACrgoDETYYLh7VJRMq0zABNI04ZzuBPdE/UD/3P8Y+vDzeOjA2vjKSLbooRiJLG9sVDA32BrH/VPf78LzpseLy3JbWsdFZzJ/Ik8VEwrzBA8AhwBfA5sKLxQHIPsw50OTWL9wH4lrpEfAW91H+qQYGDU4UahtAIbknwS1BMig2ZDnoPKg+mT+3P/w/aD39O784tzTuMHIrUiWeH2sYzRHbCqwDWfv79KvtgeaV4ADZ2NQxzx7Kssb6W38='
const FIXTURE_OGG_BASE64 =
  'T2dnUwACAAAAAAAAAABTWUxFAAAAAF2Wa8UBHgF2b3JiaXMAAAAAAYC7AAAAAAAAAPoAAAAAAACIAU9nZ1MAAAAAAAAAAAAAU1lMRQEAAAAp3A1tAhtJA3ZvcmJpcwsAAABlbHlzaWEtdGVzdAAAAAABBXZvcmJpcwFCQ1YBAAIAAAAAQkNWAgAEAACEEEIEAACKBwCAigEBAAAgAABAAAAAAAAAAgDAAAAAABABAAAAAAAAAAAAAAAAAk9nZ1MABIACAAAAAAAAU1lMRQIAAADSM21kBgQEBAQEBHJz8w9ycwMAcnPzD3JzAwByc/MPcnMDAA=='
const READY_TIMEOUT_MS = 5000
const EXIT_TIMEOUT_MS = 5000
const TOKEN_RANDOM_BYTES = 16
const WAV_SAMPLE_RATE_HZ = 48000
const WAV_HEADER_BYTES = 44
const WAV_RIFF_PREFIX_BYTES = 8
const WAV_FMT_CHUNK_BYTES = 16
const WAV_PCM_FORMAT = 1
const WAV_MONO_CHANNELS = 1
const WAV_PCM16_FRAME_BYTES = 2
const WAV_BITS_PER_SAMPLE = 16
const WAV_OFFSET_RIFF_SIZE = 4
const WAV_OFFSET_WAVE = 8
const WAV_OFFSET_FMT = 12
const WAV_OFFSET_FMT_SIZE = 16
const WAV_OFFSET_AUDIO_FMT = 20
const WAV_OFFSET_CHANNELS = 22
const WAV_OFFSET_SAMPLE_RATE = 24
const WAV_OFFSET_BYTE_RATE = 28
const WAV_OFFSET_BLOCK_ALIGN = 32
const WAV_OFFSET_BITS = 34
const WAV_OFFSET_DATA = 36
const WAV_OFFSET_DATA_SIZE = 40
const INT16_PEAK = 32767
const MILLIS_PER_SECOND = 1000
const LONG_MUSIC_DURATION_MS = 4000
const SHORT_VOICE_DURATION_MS = 180
const MUSIC_TONE_HZ = 220
const VOICE_TONE_HZ = 880
const FULL_AMPLITUDE = 0.6
const TARGET_MUSIC_VOLUME = 30
const TARGET_VOICE_VOLUME = 85
const FRACTIONAL_DUCK_VOLUME = 21.6
const EXPECTED_ROUNDED_DUCK_VOLUME = 22
const SEEK_TARGET_MS = 1500
const MIN_ACTIVE_LEVEL = 0.05
const MIN_LEVEL_FRAMES_OBSERVED = 3
const READY_PORT_PATTERN = /listening on 127\.0\.0\.1:(\d+)(?:\s|$)/

/**
 * Generates an in-memory 16-bit mono PCM RIFF/WAVE sine wave buffer.
 *
 * @param {number} durationMs Clip duration in milliseconds.
 * @param {number} frequencyHz Sine tone frequency in Hz.
 * @param {number} amplitude Normalized amplitude in (0, 1].
 * @returns {Buffer} Complete WAV file bytes.
 */
function synthesizeSineWav(durationMs, frequencyHz, amplitude) {
  const frameCount = Math.floor((WAV_SAMPLE_RATE_HZ * durationMs) / MILLIS_PER_SECOND)
  const dataByteLength = frameCount * WAV_PCM16_FRAME_BYTES
  const wav = Buffer.alloc(WAV_HEADER_BYTES + dataByteLength)

  wav.write('RIFF', 0, 'ascii')
  wav.writeUInt32LE(WAV_HEADER_BYTES - WAV_RIFF_PREFIX_BYTES + dataByteLength, WAV_OFFSET_RIFF_SIZE)
  wav.write('WAVE', WAV_OFFSET_WAVE, 'ascii')
  wav.write('fmt ', WAV_OFFSET_FMT, 'ascii')
  wav.writeUInt32LE(WAV_FMT_CHUNK_BYTES, WAV_OFFSET_FMT_SIZE)
  wav.writeUInt16LE(WAV_PCM_FORMAT, WAV_OFFSET_AUDIO_FMT)
  wav.writeUInt16LE(WAV_MONO_CHANNELS, WAV_OFFSET_CHANNELS)
  wav.writeUInt32LE(WAV_SAMPLE_RATE_HZ, WAV_OFFSET_SAMPLE_RATE)
  wav.writeUInt32LE(WAV_SAMPLE_RATE_HZ * WAV_PCM16_FRAME_BYTES, WAV_OFFSET_BYTE_RATE)
  wav.writeUInt16LE(WAV_PCM16_FRAME_BYTES, WAV_OFFSET_BLOCK_ALIGN)
  wav.writeUInt16LE(WAV_BITS_PER_SAMPLE, WAV_OFFSET_BITS)
  wav.write('data', WAV_OFFSET_DATA, 'ascii')
  wav.writeUInt32LE(dataByteLength, WAV_OFFSET_DATA_SIZE)

  for (let idx = 0; idx < frameCount; idx += 1) {
    const radians = (2 * Math.PI * frequencyHz * idx) / WAV_SAMPLE_RATE_HZ
    const sample = Math.round(Math.sin(radians) * amplitude * INT16_PEAK)
    wav.writeInt16LE(sample, WAV_HEADER_BYTES + idx * WAV_PCM16_FRAME_BYTES)
  }
  return wav
}

/**
 * Resolves the compiled elysia-audio-executor binary path from CLI argument or build outputs.
 *
 * @returns {string} Absolute path to an existing executor executable.
 */
function resolveExecutablePath() {
  const explicitArg = process.argv[2]
  if (explicitArg) {
    const resolved = path.resolve(explicitArg)
    assert.ok(fs.existsSync(resolved), `Explicit executable does not exist: ${resolved}`)
    return resolved
  }

  const candidatePaths = [
    path.join(NATIVE_DIR, 'build', 'audio-executor', 'Release', EXECUTABLE_NAME),
    path.join(NATIVE_DIR, 'build', 'audio-executor', 'Debug', EXECUTABLE_NAME),
    path.join(NATIVE_DIR, 'build', 'audio-executor', EXECUTABLE_NAME),
    path.join(NATIVE_DIR, 'build-mingw', 'audio-executor', EXECUTABLE_NAME),
  ]
  const found = candidatePaths.find((candidate) => fs.existsSync(candidate))
  assert.ok(found, `Could not locate ${EXECUTABLE_NAME}. Build native/ first or pass its path.`)
  return found
}

/**
 * Spawns elysia-audio-executor on an OS-assigned loopback port and waits until ready.
 *
 * @param {string} executablePath Compiled binary path.
 * @param {string} token Shared Bearer token.
 * @param {string} allowDir Whitelisted directory for controlled file:// audio playback.
 * @returns {Promise<{ child: import('node:child_process').ChildProcess, port: number }>}
 */
function launchExecutor(executablePath, token, allowDir) {
  return new Promise((resolve, reject) => {
    const child = spawn(executablePath, ['--port', '0', '--allow-dir', allowDir, '--null-audio'], {
      stdio: ['ignore', 'pipe', 'pipe'],
      env: { ...process.env, ELYSIA_AUDIO_TOKEN: token },
    })

    let stderrLog = ''
    let stderrLineBuffer = ''
    let isSettled = false
    const timer = setTimeout(() => {
      if (isSettled) return
      isSettled = true
      child.kill('SIGKILL')
      reject(new Error(`Executor failed to become ready in time. stderr:\n${stderrLog}`))
    }, READY_TIMEOUT_MS)

    child.stderr.on('data', (chunk) => {
      const text = chunk.toString('utf8')
      stderrLog += text
      if (isSettled) return

      stderrLineBuffer += text
      const lines = stderrLineBuffer.split('\n')
      stderrLineBuffer = lines.pop() ?? ''
      for (const line of lines) {
        const match = READY_PORT_PATTERN.exec(line)
        if (match) {
          isSettled = true
          clearTimeout(timer)
          resolve({ child, port: Number(match[1]) })
          return
        }
      }
    })

    child.once('exit', (code) => {
      if (isSettled) return
      isSettled = true
      clearTimeout(timer)
      reject(new Error(`Executor exited prematurely with code ${code}. stderr:\n${stderrLog}`))
    })
  })
}

/**
 * Waits for a spawned child process to exit and returns its numeric exit code.
 *
 * @param {import('node:child_process').ChildProcess} child Running child process.
 * @returns {Promise<number | null>}
 */
function waitForProcessExit(child) {
  if (child.exitCode !== null) {
    return Promise.resolve(child.exitCode)
  }
  return new Promise((resolve, reject) => {
    const timer = setTimeout(() => {
      child.kill('SIGKILL')
      reject(new Error('Executor did not exit within graceful shutdown timeout'))
    }, EXIT_TIMEOUT_MS)

    child.once('exit', (code) => {
      clearTimeout(timer)
      resolve(code)
    })
  })
}

/**
 * Verifies a bare TCP port readiness probe (matching plugin-audio process-manager) does not disrupt
 * the server, and missing/wrong Bearer tokens are rejected with HTTP 401.
 *
 * @param {number} port Listening loopback port.
 */
async function verifyProbeAndAuthRejections(port) {
  await new Promise((resolve, reject) => {
    const probeSocket = net.createConnection({ host: '127.0.0.1', port })
    probeSocket.once('connect', () => {
      probeSocket.destroy()
      resolve()
    })
    probeSocket.once('error', reject)
  })

  const missingAuth = await attemptWsUpgrade(port)
  assert.equal(missingAuth.statusCode, HTTP_UNAUTHORIZED, 'Missing Bearer header must return 401')

  const wrongAuth = await attemptWsUpgrade(port, { Authorization: 'Bearer wrong-secret-value' })
  assert.equal(wrongAuth.statusCode, HTTP_UNAUTHORIZED, 'Wrong Bearer token must return 401')
}

/**
 * Verifies system.hello, system.ping, player.devices, and player.device responses.
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 */
async function verifyHandshakeAndMetadata(client) {
  const hello = await client.call('system.hello')
  assert.equal(hello.error, undefined)
  assert.equal(hello.result.protocolVersion, 1)
  assert.equal(hello.result.role, 'audio-executor')
  assert.equal(hello.result.backend, 'null-audio')
  assert.ok(typeof hello.result.platform === 'string' && hello.result.platform.length > 0)

  const ping = await client.call('system.ping')
  assert.equal(ping.result.pong, true)
  assert.ok(typeof ping.result.ts === 'number')

  const devicesReply = await client.call('player.devices')
  assert.ok(Array.isArray(devicesReply.result.devices) && devicesReply.result.devices.length >= 1)
  assert.equal(devicesReply.result.devices[0].isDefault, true)

  const okDevice = await client.call('player.device', { deviceId: 'null-default' })
  assert.equal(okDevice.result.ok, true)

  const badDevice = await client.call('player.device', { deviceId: 'nonexistent-device' })
  assert.equal(badDevice.error?.code, JSONRPC_BACKEND_ERROR)
}

/**
 * Verifies controlled file:// loading succeeds inside allowDir and rejects outside paths,
 * '..' traversal, and NTFS junction / symlink directory escapes.
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 * @param {string} allowedWavPath WAV file located inside --allow-dir.
 * @param {string} outsideWavPath WAV file located outside --allow-dir.
 * @param {string} junctionEscapeWavPath WAV path reached through an in-root junction to outside.
 */
async function verifyFilePathGuards(client, allowedWavPath, outsideWavPath, junctionEscapeWavPath) {
  const outsideUrl = pathToFileURL(outsideWavPath).href
  const outsideReply = await client.call('player.play', { channel: 'music', url: outsideUrl })
  assert.equal(outsideReply.error?.code, JSONRPC_PATH_FORBIDDEN)

  const traversalUrl = `${pathToFileURL(path.dirname(allowedWavPath)).href}/../outside.wav`
  const traversalReply = await client.call('player.play', { channel: 'music', url: traversalUrl })
  assert.equal(traversalReply.error?.code, JSONRPC_PATH_FORBIDDEN)

  const junctionUrl = pathToFileURL(junctionEscapeWavPath).href
  const junctionReply = await client.call('player.play', { channel: 'music', url: junctionUrl })
  assert.equal(
    junctionReply.error?.code,
    JSONRPC_PATH_FORBIDDEN,
    'Junction/symlink escaping --allow-dir must be rejected with -32001',
  )

  const allowedUrl = pathToFileURL(allowedWavPath).href
  const allowedReply = await client.call('player.play', {
    channel: 'music',
    url: allowedUrl,
    title: 'Allowed File Track',
  })
  assert.equal(allowedReply.error, undefined)
  assert.equal(allowedReply.result.ok, true)

  await client.call('player.stop', { channel: 'music' })
}

/**
 * Verifies simultaneous dual-bus playback emits live ~30Hz levels and voice completion.
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 */
async function verifyDualBusLevelsAndCompletion(client) {
  const musicBase64 = synthesizeSineWav(
    LONG_MUSIC_DURATION_MS,
    MUSIC_TONE_HZ,
    FULL_AMPLITUDE,
  ).toString('base64')
  const voiceBase64 = synthesizeSineWav(
    SHORT_VOICE_DURATION_MS,
    VOICE_TONE_HZ,
    FULL_AMPLITUDE,
  ).toString('base64')

  const playMusic = await client.call('player.play', {
    channel: 'music',
    audioBase64: musicBase64,
    format: 'wav',
    title: 'Background BGM',
    volume: TARGET_MUSIC_VOLUME,
  })
  assert.equal(playMusic.result.ok, true)

  const playVoice = await client.call('player.play', {
    channel: 'tts',
    audioBase64: voiceBase64,
    format: 'wav',
    title: 'TTS Greeting',
    volume: TARGET_VOICE_VOLUME,
  })
  assert.equal(playVoice.result.channel, 'voice', 'tts alias must map to voice bus')

  for (let count = 0; count < MIN_LEVEL_FRAMES_OBSERVED; count += 1) {
    const levelMsg = await client.waitForNotification(
      (msg) =>
        msg.method === 'player.levels' &&
        msg.params.music.rms > MIN_ACTIVE_LEVEL &&
        msg.params.voice.rms > MIN_ACTIVE_LEVEL,
    )
    assert.ok(levelMsg.params.music.peak >= levelMsg.params.music.rms)
    assert.ok(levelMsg.params.voice.peak >= levelMsg.params.voice.rms)
  }

  const voiceEnded = await client.waitForNotification(
    (msg) =>
      msg.method === 'player.ended' &&
      msg.params.channel === 'voice' &&
      msg.params.reason === 'completed',
  )
  assert.equal(voiceEnded.params.channel, 'voice')
}

/**
 * Verifies pause, resume, seek, fractional ducking volume, and stop on music bus independently.
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 */
async function verifyMusicControlsIsolation(client) {
  await client.call('player.pause', { channel: 'music' })
  let status = await client.call('player.status')
  assert.equal(status.result.music.playing, true)
  assert.equal(status.result.music.paused, true)
  assert.equal(status.result.music.volume, TARGET_MUSIC_VOLUME)
  assert.equal(status.result.voice.playing, false)
  assert.equal(status.result.voice.volume, TARGET_VOICE_VOLUME)

  const seekReply = await client.call('player.seek', {
    channel: 'music',
    positionMs: SEEK_TARGET_MS,
  })
  assert.equal(seekReply.result.positionMs, SEEK_TARGET_MS)

  await client.call('player.resume', { channel: 'music' })
  const duckReply = await client.call('player.volume', {
    channel: 'music',
    volume: FRACTIONAL_DUCK_VOLUME,
  })
  assert.equal(duckReply.result.volume, EXPECTED_ROUNDED_DUCK_VOLUME)

  status = await client.call('player.status')
  assert.equal(status.result.music.paused, false)
  assert.equal(status.result.music.volume, EXPECTED_ROUNDED_DUCK_VOLUME)
  assert.equal(status.result.voice.volume, TARGET_VOICE_VOLUME)

  await client.call('player.stop', { channel: 'music' })
  const musicStopped = await client.waitForNotification(
    (msg) =>
      msg.method === 'player.ended' &&
      msg.params.channel === 'music' &&
      msg.params.reason === 'stopped',
  )
  assert.equal(musicStopped.params.reason, 'stopped')
}

/**
 * Verifies multi-format MP3, FLAC, and OGG Vorbis decoding via both whitelisted file:// URLs
 * and inline audioBase64 payloads, plus safe rejection of malformed compressed bytes.
 *
 * @param {JsonRpcWsClient} client Authenticated RPC client.
 * @param {{ allowedMp3Path: string, allowedFlacPath: string, allowedOggPath: string }} mediaPaths
 */
async function verifyMultiFormatDecoders(client, mediaPaths) {
  const fileCases = [
    { label: 'mp3-file', url: pathToFileURL(mediaPaths.allowedMp3Path).href, format: 'mp3' },
    { label: 'flac-file', url: pathToFileURL(mediaPaths.allowedFlacPath).href, format: 'flac' },
    { label: 'ogg-file', url: pathToFileURL(mediaPaths.allowedOggPath).href, format: 'ogg' },
  ]
  for (const testCase of fileCases) {
    const reply = await client.call('player.play', {
      channel: 'voice',
      url: testCase.url,
      title: testCase.label,
    })
    assert.equal(reply.error, undefined, `${testCase.label} must decode without error`)
    assert.equal(reply.result.ok, true)
    assert.ok(reply.result.durationMs > 0, `${testCase.label} must report positive durationMs`)
    await client.call('player.stop', { channel: 'voice' })
  }

  const base64Cases = [
    { label: 'mp3-b64', audioBase64: FIXTURE_MP3_BASE64, format: 'mp3' },
    { label: 'flac-b64', audioBase64: FIXTURE_FLAC_BASE64, format: 'flac' },
    { label: 'ogg-b64', audioBase64: FIXTURE_OGG_BASE64, format: 'ogg' },
  ]
  for (const testCase of base64Cases) {
    const reply = await client.call('player.play', {
      channel: 'voice',
      audioBase64: testCase.audioBase64,
      format: testCase.format,
      title: testCase.label,
    })
    assert.equal(reply.error, undefined, `${testCase.label} must decode without error`)
    assert.equal(reply.result.ok, true)
    assert.ok(reply.result.durationMs > 0, `${testCase.label} must report positive durationMs`)
    await client.call('player.stop', { channel: 'voice' })
  }

  const malformedReply = await client.call('player.play', {
    channel: 'voice',
    audioBase64: Buffer.from('not-a-valid-ogg-or-mp3-stream').toString('base64'),
    format: 'ogg',
  })
  assert.equal(
    malformedReply.error?.code,
    JSONRPC_DECODE_ERROR,
    'Malformed compressed audio must return JSON-RPC decode error -32002 without crashing',
  )
}

/**
 * Verifies the shared WsServer rejects connections above MAX_CONCURRENT_WS_CLIENTS (16) with
 * HTTP 503 Service Unavailable and recovers capacity once extra clients close.
 *
 * @param {number} port Listening loopback port.
 * @param {string} token Valid Bearer authentication token.
 */
async function verifyWsConcurrencyLimit(port, token) {
  const extraClients = []
  try {
    // One primary client is already connected, so open 15 more to reach the 16-client ceiling.
    for (let idx = 1; idx < MAX_CONCURRENT_WS_CLIENTS; idx += 1) {
      extraClients.push(await JsonRpcWsClient.connect(port, token))
    }

    const overflowAttempt = await attemptWsUpgrade(port, {
      Authorization: `Bearer ${token}`,
    })
    assert.equal(
      overflowAttempt.statusCode,
      HTTP_SERVICE_UNAVAILABLE,
      '17th concurrent WS connection must be rejected with HTTP 503 Service Unavailable',
    )
  } finally {
    for (const extra of extraClients) {
      extra.close()
    }
  }
}

/**
 * Creates a temporary workspace containing an allowed WAV/MP3/FLAC/OGG, an outside WAV,
 * and an NTFS junction (or POSIX directory symlink) inside allowDir pointing outside.
 */
function createTestFixtureWorkspace() {
  const tempRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'elysia-audio-e2e-'))
  const allowDir = path.join(tempRoot, 'allowed')
  const outsideDir = path.join(tempRoot, 'outside-secret')
  fs.mkdirSync(allowDir, { recursive: true })
  fs.mkdirSync(outsideDir, { recursive: true })

  const allowedWavPath = path.join(allowDir, 'tone.wav')
  const allowedMp3Path = path.join(allowDir, 'tone.mp3')
  const allowedFlacPath = path.join(allowDir, 'tone.flac')
  const allowedOggPath = path.join(allowDir, 'tone.ogg')
  const outsideWavPath = path.join(tempRoot, 'outside.wav')
  const secretWavPath = path.join(outsideDir, 'secret.wav')
  const escapeLinkDir = path.join(allowDir, 'escape-link')
  const sampleWav = synthesizeSineWav(SHORT_VOICE_DURATION_MS, MUSIC_TONE_HZ, FULL_AMPLITUDE)
  fs.writeFileSync(allowedWavPath, sampleWav)
  fs.writeFileSync(allowedMp3Path, Buffer.from(FIXTURE_MP3_BASE64, 'base64'))
  fs.writeFileSync(allowedFlacPath, Buffer.from(FIXTURE_FLAC_BASE64, 'base64'))
  fs.writeFileSync(allowedOggPath, Buffer.from(FIXTURE_OGG_BASE64, 'base64'))
  fs.writeFileSync(outsideWavPath, sampleWav)
  fs.writeFileSync(secretWavPath, sampleWav)
  fs.symlinkSync(outsideDir, escapeLinkDir, process.platform === 'win32' ? 'junction' : 'dir')

  return {
    tempRoot,
    allowDir,
    allowedWavPath,
    allowedMp3Path,
    allowedFlacPath,
    allowedOggPath,
    outsideWavPath,
    junctionEscapeWavPath: path.join(escapeLinkDir, 'secret.wav'),
  }
}

async function main() {
  const executablePath = resolveExecutablePath()
  const token = crypto.randomBytes(TOKEN_RANDOM_BYTES).toString('hex')
  const fixture = createTestFixtureWorkspace()

  let child = null
  let client = null
  try {
    const launched = await launchExecutor(executablePath, token, fixture.allowDir)
    child = launched.child

    await verifyProbeAndAuthRejections(launched.port)
    client = await JsonRpcWsClient.connect(launched.port, token)
    await verifyHandshakeAndMetadata(client)
    await verifyFilePathGuards(
      client,
      fixture.allowedWavPath,
      fixture.outsideWavPath,
      fixture.junctionEscapeWavPath,
    )
    await verifyMultiFormatDecoders(client, fixture)
    await verifyDualBusLevelsAndCompletion(client)
    await verifyMusicControlsIsolation(client)
    await verifyWsConcurrencyLimit(launched.port, token)

    const shutdownReply = await client.call('system.shutdown')
    assert.equal(shutdownReply.result.ok, true)

    const exitCode = await waitForProcessExit(child)
    assert.equal(exitCode, 0, 'Executor must exit cleanly with status code 0 on system.shutdown')
    console.log(
      `[protocol.e2e] ALL PASSED (binary=${path.basename(executablePath)}, port=${launched.port})`,
    )
  } finally {
    if (client) client.close()
    if (child && child.exitCode === null) child.kill('SIGKILL')
    fs.rmSync(fixture.tempRoot, { recursive: true, force: true })
  }
}

await main()

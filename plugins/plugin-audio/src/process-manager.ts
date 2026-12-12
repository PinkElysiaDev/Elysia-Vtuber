/**
 * Native audio executor lifecycle manager supporting `managed` and `attach` modes.
 *
 * - `managed`: verifies the configured loopback port is not already occupied by an
 *   unmanaged process (preventing Bearer token leakage to port squatters), spawns
 *   `elysia-audio-executor` with repeatable `--allow-dir` flags and `ELYSIA_AUDIO_TOKEN`
 *   in `env` (never on the command line), supports dynamic port `0` discovery from
 *   child stderr, polls readiness every 300ms (15s timeout), restarts crashes with
 *   5s -> 60s exponential backoff, and performs `system.shutdown` (2s grace) with
 *   forced kill fallback on unload.
 * - `attach`: connects to an externally managed executor and reconnects on loss
 *   without spawning or terminating any OS child process.
 */

import { spawn } from 'node:child_process'
import { createConnection } from 'node:net'
import {
  AudioErrorCode,
  AudioExecutorMode,
  AudioExecutorState,
  type AudioExecutorStateEvent,
  createAudioError,
  DEFAULT_EXECUTOR_HOST,
  DYNAMIC_EXECUTOR_PORT,
  formatAudioErrorMessage,
  MAX_EXECUTOR_PORT,
  resolveAllowedFileRoots,
} from './config.ts'
import {
  type AudioRpcClient,
  DEFAULT_SHUTDOWN_TIMEOUT_MS,
  type ExecutorHelloInfo,
} from './rpc-client.ts'

/** Environment variable name carrying the Bearer token to `elysia-audio-executor`. */
export const AUDIO_EXECUTOR_TOKEN_ENV_VAR = 'ELYSIA_AUDIO_TOKEN' as const

/** Default readiness probe interval in milliseconds after spawning (`300ms`). */
export const DEFAULT_PROBE_INTERVAL_MS = 300

/** Default maximum startup wait time in milliseconds after spawning (`15s`). */
export const DEFAULT_STARTUP_TIMEOUT_MS = 15_000

/** Default single TCP port probe timeout in milliseconds (`250ms`). */
export const DEFAULT_PORT_PROBE_TIMEOUT_MS = 250

/** Default initial crash-recovery / reconnect backoff delay (`5s`). */
export const DEFAULT_RECONNECT_BASE_DELAY_MS = 5_000

/** Default maximum crash-recovery / reconnect backoff ceiling (`60s`). */
export const DEFAULT_RECONNECT_MAX_DELAY_MS = 60_000

const BACKOFF_MULTIPLIER = 2
const FORCE_KILL_SETTLE_MS = 500
const PORT_CLI_FLAG = '--port'
const ALLOW_DIR_CLI_FLAG = '--allow-dir'
const NULL_AUDIO_CLI_FLAG = '--null-audio'
const SIGKILL_SIGNAL = 'SIGKILL' as const
const MAX_STDERR_DISCOVERY_CHARS = 16_384
const LISTENING_PORT_PATTERN = /listening on \S+:(\d+)(?:\s|$)/

/**
 * Minimal readable stderr stream contract used to discover dynamic `--port 0` bindings.
 */
export interface ManagedChildStderrStream {
  /** Subscribe to stderr output chunks. */
  on(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  /** Unsubscribe from stderr output chunks. */
  off(event: 'data', listener: (chunk: Buffer | string) => void): unknown
  /** Keep stderr flowing so child pipes never block when no active listener is attached. */
  resume?(): unknown
}

/**
 * Minimal child-process handle contract satisfied by Node's `ChildProcess` and test doubles.
 */
export interface ManagedChildProcess {
  /** OS process identifier when spawned successfully. */
  readonly pid?: number
  /** Numeric exit code once exited, or `null` while running / terminated by signal. */
  readonly exitCode: number | null
  /** Whether a kill signal has already been dispatched. */
  readonly killed: boolean
  /** Optional readable stderr stream (required when spawning with dynamic `--port 0`). */
  readonly stderr?: ManagedChildStderrStream | null
  /** Send a termination signal to the child process. */
  kill(signal?: NodeJS.Signals | number): boolean
  /** Attach a one-shot exit listener. */
  once(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  /** Attach a one-shot spawn-error listener. */
  once(event: 'error', listener: (error: Error) => void): this
  /** Remove an exit listener. */
  off(event: 'exit', listener: (code: number | null, signal: NodeJS.Signals | null) => void): this
  /** Remove a spawn-error listener. */
  off(event: 'error', listener: (error: Error) => void): this
}

/**
 * Spawn environment options forwarded to {@link ProcessSpawnFn}.
 */
export interface ProcessSpawnOptions {
  /** Child process environment including `ELYSIA_AUDIO_TOKEN`. */
  readonly env: NodeJS.ProcessEnv
}

/** Injectable TCP port readiness probe callback. */
export type PortProbeFn = (host: string, port: number) => Promise<boolean>

/** Injectable process spawner callback. */
export type ProcessSpawnFn = (
  executablePath: string,
  args: readonly string[],
  options?: ProcessSpawnOptions,
) => ManagedChildProcess

/**
 * Construction options for {@link ExecutorProcessManager}.
 */
export interface ExecutorProcessManagerOptions {
  /** Executor hosting mode (`managed` or `attach`). */
  readonly mode: AudioExecutorMode
  /** Path to the native `elysia-audio-executor` binary for `managed` mode. */
  readonly executablePath: string
  /** Loopback host address (defaults to `'127.0.0.1'`). */
  readonly host?: string
  /** Loopback TCP port where the executor listens (`0` requests dynamic OS port in `managed` mode). */
  readonly port: number
  /** Bearer token injected into the child process via `ELYSIA_AUDIO_TOKEN` (never via CLI args). */
  readonly token: string
  /** Canonical absolute directories passed to the native executor via repeatable `--allow-dir`. */
  readonly allowedFileRoots?: readonly string[]
  /** When `true`, appends `--null-audio` when spawning `elysia-audio-executor`. */
  readonly isNullAudio?: boolean
  /** Underlying WS JSON-RPC 2.0 client managed by this lifecycle coordinator. */
  readonly rpcClient: AudioRpcClient
  /** Readiness poll interval in milliseconds after spawn (defaults to `300`). */
  readonly probeIntervalMs?: number
  /** Startup readiness timeout in milliseconds after spawn (defaults to `15000`). */
  readonly startupTimeoutMs?: number
  /** Graceful `system.shutdown` timeout before force-kill in milliseconds (defaults to `2000`). */
  readonly shutdownTimeoutMs?: number
  /** Initial crash-recovery backoff delay in milliseconds (defaults to `5000`). */
  readonly reconnectBaseDelayMs?: number
  /** Maximum crash-recovery backoff ceiling in milliseconds (defaults to `60000`). */
  readonly reconnectMaxDelayMs?: number
  /** Optional custom port probe function (defaults to loopback TCP connect probe). */
  readonly probePort?: PortProbeFn
  /** Optional custom process spawner (defaults to `child_process.spawn`). */
  readonly spawnProcess?: ProcessSpawnFn
  /** Callback invoked on every lifecycle state transition. */
  readonly onStateChange?: (event: AudioExecutorStateEvent) => void
  /** Callback invoked after each successful connect + `system.hello` handshake. */
  readonly onOnline?: (hello: ExecutorHelloInfo) => void | Promise<void>
  /** Optional injectable wall clock returning UTC milliseconds. */
  readonly now?: () => number
}

function defaultSpawnProcess(
  executablePath: string,
  args: readonly string[],
  options?: ProcessSpawnOptions,
): ManagedChildProcess {
  return spawn(executablePath, [...args], {
    windowsHide: true,
    stdio: ['ignore', 'ignore', 'pipe'],
    env: options?.env ?? process.env,
  })
}

function sleepWithAbort(durationMs: number, signal: AbortSignal): Promise<void> {
  if (signal.aborted) {
    return Promise.reject(
      createAudioError({
        code: AudioErrorCode.RPC_ABORTED,
        message: 'Executor readiness wait aborted',
        cause: signal.reason,
      }),
    )
  }

  return new Promise<void>((resolveSleep, rejectSleep) => {
    const onAbort = (): void => {
      clearTimeout(timer)
      rejectSleep(
        createAudioError({
          code: AudioErrorCode.RPC_ABORTED,
          message: 'Executor readiness wait aborted',
          cause: signal.reason,
        }),
      )
    }

    const timer = setTimeout(() => {
      signal.removeEventListener('abort', onAbort)
      resolveSleep()
    }, durationMs)

    signal.addEventListener('abort', onAbort, { once: true })
  })
}

function parseListeningPortFromLine(line: string): number | null {
  const match = LISTENING_PORT_PATTERN.exec(line.trimEnd())
  if (match?.[1] === undefined) return null
  const parsed = Number.parseInt(match[1], 10)
  if (!Number.isInteger(parsed) || parsed < 1 || parsed > MAX_EXECUTOR_PORT) {
    return null
  }
  return parsed
}

function consumeCompletedStderrLines(
  pendingLineBuffer: string,
  chunkText: string,
): { readonly port: number | null; readonly nextPendingBuffer: string } {
  const combined = pendingLineBuffer + chunkText
  const lines = combined.split('\n')
  const trailingFragment = (lines.pop() ?? '').slice(-MAX_STDERR_DISCOVERY_CHARS)

  for (const completedLine of lines) {
    const parsedPort = parseListeningPortFromLine(completedLine)
    if (parsedPort !== null) {
      return { port: parsedPort, nextPendingBuffer: trailingFragment }
    }
  }
  return { port: null, nextPendingBuffer: trailingFragment }
}

/**
 * Compute capped exponential backoff delay in milliseconds (`5s -> 10s -> 20s -> 40s -> 60s`).
 *
 * @param attempt - Zero-based consecutive retry attempt index.
 * @param baseDelayMs - Initial retry delay in milliseconds (defaults to `5000`).
 * @param maxDelayMs - Maximum retry delay ceiling in milliseconds (defaults to `60000`).
 * @returns Computed delay in milliseconds.
 */
export function computeBackoffDelayMs(
  attempt: number,
  baseDelayMs: number = DEFAULT_RECONNECT_BASE_DELAY_MS,
  maxDelayMs: number = DEFAULT_RECONNECT_MAX_DELAY_MS,
): number {
  const safeAttempt = Math.max(0, Math.floor(attempt))
  return Math.min(maxDelayMs, baseDelayMs * BACKOFF_MULTIPLIER ** safeAttempt)
}

/**
 * Probe whether a TCP server is accepting connections on `host:port`.
 *
 * @param host - Target hostname or loopback IP.
 * @param port - Target TCP port.
 * @param timeoutMs - Connection probe timeout in milliseconds (defaults to `250`).
 * @returns `true` if a TCP connection succeeds before timeout, `false` otherwise.
 */
export function isTcpPortListening(
  host: string,
  port: number,
  timeoutMs: number = DEFAULT_PORT_PROBE_TIMEOUT_MS,
): Promise<boolean> {
  return new Promise<boolean>((resolveProbe) => {
    let isSettled = false
    const socket = createConnection({ host, port })

    const finish = (isOpen: boolean): void => {
      if (isSettled) return
      isSettled = true
      socket.destroy()
      resolveProbe(isOpen)
    }

    socket.setTimeout(timeoutMs)
    socket.once('connect', () => finish(true))
    socket.once('timeout', () => finish(false))
    socket.once('error', () => finish(false))
  })
}

function waitForChildExit(child: ManagedChildProcess, timeoutMs: number): Promise<boolean> {
  if (child.exitCode !== null) return Promise.resolve(true)

  return new Promise<boolean>((resolveExit) => {
    let isSettled = false
    const finish = (hasExited: boolean): void => {
      if (isSettled) return
      isSettled = true
      clearTimeout(timer)
      child.off('exit', onExit)
      resolveExit(hasExited)
    }

    const onExit = (): void => finish(true)
    const timer = setTimeout(() => finish(false), timeoutMs)
    child.once('exit', onExit)
  })
}

/**
 * Coordinates spawning, readiness probing, WS reconnection with exponential backoff,
 * and graceful-then-forced teardown of the native `elysia-audio-executor` process.
 */
export class ExecutorProcessManager {
  private readonly mode: AudioExecutorMode
  private readonly executablePath: string
  private readonly host: string
  private readonly port: number
  private readonly token: string
  private readonly allowedFileRoots: readonly string[]
  private readonly isNullAudio: boolean
  private readonly rpcClient: AudioRpcClient
  private readonly probeIntervalMs: number
  private readonly startupTimeoutMs: number
  private readonly shutdownTimeoutMs: number
  private readonly reconnectBaseDelayMs: number
  private readonly reconnectMaxDelayMs: number
  private readonly probePort: PortProbeFn
  private readonly spawnProcess: ProcessSpawnFn
  private readonly onStateChange: ((event: AudioExecutorStateEvent) => void) | undefined
  private readonly onOnline: ((hello: ExecutorHelloInfo) => void | Promise<void>) | undefined
  private readonly now: () => number

  private currentState: AudioExecutorState = AudioExecutorState.STOPPED
  private activeBoundPort: number
  private isStopped = true
  private isConnecting = false
  private isRecoveryScheduled = false
  private reconnectAttempt = 0
  private lifecycleAbort: AbortController | null = null
  private reconnectTimer: ReturnType<typeof setTimeout> | null = null
  private managedChild: ManagedChildProcess | null = null
  private detachChildListeners: (() => void) | null = null

  /**
   * Construct an {@link ExecutorProcessManager}.
   *
   * @param options - Executor mode, binary path, allowlist dirs, timeouts, RPC client, and hooks.
   */
  constructor(options: ExecutorProcessManagerOptions) {
    this.mode = options.mode
    this.executablePath = options.executablePath
    this.host = options.host ?? DEFAULT_EXECUTOR_HOST
    this.port = options.port
    this.activeBoundPort = options.port
    this.token = options.token
    this.allowedFileRoots = resolveAllowedFileRoots(options.allowedFileRoots ?? [], process.cwd())
    this.isNullAudio = options.isNullAudio ?? false
    this.rpcClient = options.rpcClient
    this.probeIntervalMs = options.probeIntervalMs ?? DEFAULT_PROBE_INTERVAL_MS
    this.startupTimeoutMs = options.startupTimeoutMs ?? DEFAULT_STARTUP_TIMEOUT_MS
    this.shutdownTimeoutMs = options.shutdownTimeoutMs ?? DEFAULT_SHUTDOWN_TIMEOUT_MS
    this.reconnectBaseDelayMs = options.reconnectBaseDelayMs ?? DEFAULT_RECONNECT_BASE_DELAY_MS
    this.reconnectMaxDelayMs = options.reconnectMaxDelayMs ?? DEFAULT_RECONNECT_MAX_DELAY_MS
    this.probePort = options.probePort ?? isTcpPortListening
    this.spawnProcess = options.spawnProcess ?? defaultSpawnProcess
    this.onStateChange = options.onStateChange
    this.onOnline = options.onOnline
    this.now = options.now ?? Date.now
  }

  /** Latest reported {@link AudioExecutorState}. */
  get state(): AudioExecutorState {
    return this.currentState
  }

  /** Actual loopback TCP port currently bound by the executor (resolved dynamically when `port === 0`). */
  get boundPort(): number {
    return this.activeBoundPort
  }

  /** Whether this manager currently tracks a live spawned OS child process. */
  get hasManagedChild(): boolean {
    return this.managedChild !== null && this.managedChild.exitCode === null
  }

  /**
   * Start the executor (spawning a fresh child in `managed` mode) and establish the WS RPC session.
   *
   * @param signal - Optional caller cancellation signal.
   * @returns Validated {@link ExecutorHelloInfo} from `system.hello`.
   */
  async start(signal?: AbortSignal): Promise<ExecutorHelloInfo> {
    this.isStopped = false
    this.isRecoveryScheduled = false
    this.reconnectAttempt = 0
    this.lifecycleAbort = new AbortController()
    const combinedSignal =
      signal !== undefined
        ? AbortSignal.any([this.lifecycleAbort.signal, signal])
        : this.lifecycleAbort.signal

    this.transitionState(AudioExecutorState.STARTING)
    try {
      return await this.connectAndActivate(combinedSignal)
    } catch (error: unknown) {
      this.transitionState(AudioExecutorState.ERROR, formatAudioErrorMessage(error))
      throw error
    }
  }

  /**
   * Notify the process manager that the active WS transport disconnected unexpectedly.
   *
   * Transitions to `error` -> `reconnecting` and schedules exponential backoff recovery.
   *
   * @param reason - Diagnostic reason describing the disconnect.
   */
  handleTransportDisconnected(reason: string): void {
    this.triggerRecovery(reason)
  }

  /**
   * Gracefully stop the managed executor (`system.shutdown` up to 2s, force-kill on timeout),
   * cancel pending reconnect timers, and disconnect the WS RPC client.
   */
  async stop(): Promise<void> {
    this.isStopped = true
    this.isRecoveryScheduled = false
    this.clearReconnectTimer()
    this.lifecycleAbort?.abort()
    this.lifecycleAbort = null

    await this.shutdownManagedExecutor()
    this.rpcClient.disconnect()
    this.transitionState(AudioExecutorState.STOPPED)
  }

  private buildSpawnArgs(): readonly string[] {
    const args: string[] = [PORT_CLI_FLAG, String(this.port)]
    for (const allowedDir of this.allowedFileRoots) {
      args.push(ALLOW_DIR_CLI_FLAG, allowedDir)
    }
    if (this.isNullAudio) {
      args.push(NULL_AUDIO_CLI_FLAG)
    }
    return args
  }

  private buildSpawnEnv(): NodeJS.ProcessEnv {
    return {
      ...process.env,
      [AUDIO_EXECUTOR_TOKEN_ENV_VAR]: this.token,
    }
  }

  private async connectAndActivate(signal: AbortSignal): Promise<ExecutorHelloInfo> {
    this.isConnecting = true
    try {
      if (this.mode === AudioExecutorMode.ATTACH) {
        if (this.port === DYNAMIC_EXECUTOR_PORT) {
          throw createAudioError({
            code: AudioErrorCode.EXECUTOR_START_FAILED,
            message: 'Attach audio mode requires a concrete non-zero port',
            retryable: false,
            details: { host: this.host, port: this.port },
          })
        }
        this.activeBoundPort = this.port
      } else {
        const targetPort = await this.spawnAndWaitForManagedExecutor(signal)
        this.activeBoundPort = targetPort
        this.rpcClient.setPort(targetPort)
      }

      const hello = await this.rpcClient.connect(signal)
      this.reconnectAttempt = 0
      this.isRecoveryScheduled = false
      this.transitionState(AudioExecutorState.ONLINE)
      await this.onOnline?.(hello)
      return hello
    } catch (error: unknown) {
      await this.forceKillManagedChild()
      this.rpcClient.disconnect()
      throw error
    } finally {
      this.isConnecting = false
    }
  }

  private async spawnAndWaitForManagedExecutor(signal: AbortSignal): Promise<number> {
    if (this.port !== DYNAMIC_EXECUTOR_PORT) {
      const isOccupiedByExternal = await this.probePort(this.host, this.port)
      if (isOccupiedByExternal) {
        throw createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message: `Managed audio executor port ${this.host}:${String(this.port)} is already occupied by another process; refusing to send Bearer credentials to an unmanaged listener (use mode="attach" or port=0)`,
          retryable: false,
          details: { host: this.host, port: this.port },
        })
      }
    }

    const binaryPath = this.executablePath.trim()
    if (binaryPath.length === 0) {
      throw createAudioError({
        code: AudioErrorCode.EXECUTOR_START_FAILED,
        message: 'Managed audio mode requires executablePath to spawn elysia-audio-executor',
        retryable: false,
        details: { host: this.host, port: this.port },
      })
    }

    const deadlineMs = this.now() + this.startupTimeoutMs
    const child = this.spawnProcess(binaryPath, this.buildSpawnArgs(), {
      env: this.buildSpawnEnv(),
    })
    this.attachManagedChild(child)

    if (this.port === DYNAMIC_EXECUTOR_PORT) {
      const discoveredPort = await this.waitForDynamicBoundPort(child, deadlineMs, signal)
      child.stderr?.resume?.()
      await this.waitForExecutorReady(child, discoveredPort, deadlineMs, signal)
      return discoveredPort
    }

    child.stderr?.resume?.()
    await this.waitForExecutorReady(child, this.port, deadlineMs, signal)
    return this.port
  }

  private attachManagedChild(child: ManagedChildProcess): void {
    this.detachChildListeners?.()
    this.managedChild = child

    const onExit = (code: number | null, exitSignal: NodeJS.Signals | null): void => {
      if (this.managedChild !== child) return
      this.detachChildListeners?.()
      this.managedChild = null
      if (this.isStopped || this.isConnecting) return
      const detail = `Managed audio executor exited unexpectedly (code=${String(code)}, signal=${String(exitSignal)})`
      this.rpcClient.disconnect()
      this.triggerRecovery(detail)
    }

    const onError = (error: Error): void => {
      if (this.managedChild !== child) return
      this.detachChildListeners?.()
      this.managedChild = null
      if (this.isStopped || this.isConnecting) return
      this.rpcClient.disconnect()
      this.triggerRecovery(`Managed audio executor process error: ${error.message}`)
    }

    child.once('exit', onExit)
    child.once('error', onError)
    this.detachChildListeners = () => {
      child.off('exit', onExit)
      child.off('error', onError)
      this.detachChildListeners = null
    }
  }

  private waitForDynamicBoundPort(
    child: ManagedChildProcess,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<number> {
    const stderr = child.stderr
    if (stderr === undefined || stderr === null) {
      return Promise.reject(
        createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message:
            'Managed audio executor dynamic port 0 requires readable child stderr to discover bound port',
          retryable: false,
        }),
      )
    }
    if (signal.aborted) {
      return Promise.reject(
        createAudioError({
          code: AudioErrorCode.RPC_ABORTED,
          message: 'Audio executor dynamic port discovery aborted',
          cause: signal.reason,
        }),
      )
    }
    if (child.exitCode !== null || this.managedChild !== child) {
      return Promise.reject(
        createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message: 'Audio executor exited before reporting its dynamic bound port',
          details: { exitCode: child.exitCode },
        }),
      )
    }

    const remainingMs = Math.max(0, deadlineMs - this.now())
    return new Promise<number>((resolvePort, rejectPort) => {
      let isSettled = false
      let stderrBuffer = ''

      const settle = (outcome: { readonly port: number } | { readonly error: unknown }): void => {
        if (isSettled) return
        isSettled = true
        clearTimeout(timer)
        stderr.off('data', onStderrData)
        child.off('exit', onExit)
        child.off('error', onError)
        signal.removeEventListener('abort', onAbort)
        if ('port' in outcome) resolvePort(outcome.port)
        else rejectPort(outcome.error)
      }

      const onStderrData = (chunk: Buffer | string): void => {
        const text = typeof chunk === 'string' ? chunk : chunk.toString('utf8')
        const consumed = consumeCompletedStderrLines(stderrBuffer, text)
        stderrBuffer = consumed.nextPendingBuffer
        if (consumed.port !== null) {
          settle({ port: consumed.port })
        }
      }

      const onExit = (code: number | null): void => {
        settle({
          error: createAudioError({
            code: AudioErrorCode.EXECUTOR_START_FAILED,
            message: 'Audio executor exited before reporting its dynamic bound port',
            details: { exitCode: code },
          }),
        })
      }

      const onError = (error: Error): void => {
        settle({
          error: createAudioError({
            code: AudioErrorCode.EXECUTOR_START_FAILED,
            message: `Audio executor failed to spawn on dynamic port: ${error.message}`,
            cause: error,
          }),
        })
      }

      const onAbort = (): void => {
        settle({
          error: createAudioError({
            code: AudioErrorCode.RPC_ABORTED,
            message: 'Audio executor dynamic port discovery aborted',
            cause: signal.reason,
          }),
        })
      }

      const timer = setTimeout(() => {
        settle({
          error: createAudioError({
            code: AudioErrorCode.EXECUTOR_START_FAILED,
            message: `Audio executor failed to report dynamic bound port within ${String(this.startupTimeoutMs)}ms`,
            details: { timeoutMs: this.startupTimeoutMs },
          }),
        })
      }, remainingMs)

      stderr.on('data', onStderrData)
      child.once('exit', onExit)
      child.once('error', onError)
      signal.addEventListener('abort', onAbort, { once: true })
    })
  }

  private async waitForExecutorReady(
    child: ManagedChildProcess,
    targetPort: number,
    deadlineMs: number,
    signal: AbortSignal,
  ): Promise<void> {
    while (!signal.aborted) {
      if (child.exitCode !== null || this.managedChild !== child) {
        throw createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message: `Audio executor exited before listening on ${this.host}:${String(targetPort)}`,
          details: { exitCode: child.exitCode, port: targetPort },
        })
      }

      const isListening = await this.probePort(this.host, targetPort)
      if (child.exitCode !== null || this.managedChild !== child) {
        throw createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message: `Audio executor exited while probing ${this.host}:${String(targetPort)}`,
          details: { exitCode: child.exitCode, port: targetPort },
        })
      }
      if (isListening) return

      const remainingMs = deadlineMs - this.now()
      if (remainingMs <= 0) {
        throw createAudioError({
          code: AudioErrorCode.EXECUTOR_START_FAILED,
          message: `Audio executor failed to open ${this.host}:${String(targetPort)} within ${String(this.startupTimeoutMs)}ms`,
          details: { timeoutMs: this.startupTimeoutMs, port: targetPort },
        })
      }

      await sleepWithAbort(Math.min(this.probeIntervalMs, remainingMs), signal)
    }

    throw createAudioError({
      code: AudioErrorCode.RPC_ABORTED,
      message: 'Audio executor startup probe aborted',
      cause: signal.reason,
    })
  }

  private triggerRecovery(reason: string): void {
    if (this.isStopped || this.isRecoveryScheduled) return
    this.isRecoveryScheduled = true
    this.transitionState(AudioExecutorState.ERROR, reason)
    this.transitionState(AudioExecutorState.RECONNECTING, reason)
    this.scheduleReconnectAttempt()
  }

  private scheduleReconnectAttempt(): void {
    this.clearReconnectTimer()
    const delayMs = computeBackoffDelayMs(
      this.reconnectAttempt,
      this.reconnectBaseDelayMs,
      this.reconnectMaxDelayMs,
    )
    this.reconnectAttempt += 1

    this.reconnectTimer = setTimeout(() => {
      this.reconnectTimer = null
      void this.runReconnectAttempt()
    }, delayMs)
  }

  private async runReconnectAttempt(): Promise<void> {
    const signal = this.lifecycleAbort?.signal
    if (this.isStopped || signal === undefined || signal.aborted) return

    try {
      await this.connectAndActivate(signal)
    } catch (error: unknown) {
      if (this.isStopped) return
      const message = formatAudioErrorMessage(error)
      this.transitionState(AudioExecutorState.ERROR, message)
      this.transitionState(AudioExecutorState.RECONNECTING, message)
      this.scheduleReconnectAttempt()
    }
  }

  private async shutdownManagedExecutor(): Promise<void> {
    const child = this.managedChild
    this.detachChildListeners?.()
    this.managedChild = null

    if (child !== null && child.exitCode === null) {
      const exitPromise = waitForChildExit(child, this.shutdownTimeoutMs)
      if (this.rpcClient.isConnected) {
        void this.rpcClient.requestShutdown(this.shutdownTimeoutMs).catch(() => {})
      }
      const hasExitedGracefully = await exitPromise
      if (!hasExitedGracefully) {
        child.kill(SIGKILL_SIGNAL)
        await waitForChildExit(child, FORCE_KILL_SETTLE_MS)
      }
      return
    }

    if (this.mode === AudioExecutorMode.MANAGED && this.rpcClient.isConnected) {
      try {
        await this.rpcClient.requestShutdown(this.shutdownTimeoutMs)
      } catch {
        // Executor may close the transport immediately upon receiving system.shutdown.
      }
    }
  }

  private async forceKillManagedChild(): Promise<void> {
    const child = this.managedChild
    this.detachChildListeners?.()
    this.managedChild = null
    if (child === null || child.exitCode !== null) return
    child.kill(SIGKILL_SIGNAL)
    await waitForChildExit(child, FORCE_KILL_SETTLE_MS)
  }

  private clearReconnectTimer(): void {
    if (this.reconnectTimer === null) return
    clearTimeout(this.reconnectTimer)
    this.reconnectTimer = null
  }

  private transitionState(nextState: AudioExecutorState, message?: string): void {
    this.currentState = nextState
    this.onStateChange?.(
      Object.freeze(message !== undefined ? { state: nextState, message } : { state: nextState }),
    )
  }
}

/**
 * Streaming sentence-level tri-channel expression dispatcher (`TriChannelOutputDispatcher`)
 * for `@elysia-ai/plugin-live-studio`.
 *
 * Consumes streaming Agent text deltas, extracts and strips emotion tags, splits text at
 * natural sentence boundaries, and fans each complete sentence concurrently with fault
 * isolation to: (1) rate-limited Bilibili danmaku, (2) Live2D emotion/display + OBS subtitle
 * overlay, and (3) streaming TTS synthesis.
 */

import { createDefaultTimerScheduler, type TimerScheduler } from '@elysia-ai/bot-agent'
import type { LiveStudioPluginConfig } from './config.ts'

const EMOTION_TAG_PATTERN = /\[(?:emotion:)?([a-zA-Z][a-zA-Z0-9_-]{0,23})\]/g
const MULTI_WHITESPACE_PATTERN = /[ \t]{2,}/g
const WHITESPACE_COLLAPSE_PATTERN = /\s+/g
const MAX_PARTIAL_TAG_LENGTH = 32
const HIGH_SURROGATE_MIN = 0xd800
const HIGH_SURROGATE_MAX = 0xdbff
const DEFAULT_DANMAKU_PACING_MS = 1_200
const SUBTITLE_MS_PER_CHAR = 180
const MAX_SUBTITLE_DURATION_MS = 15_000
const TURN_KEY_DELIMITER = ':'
const DIGIT_ZERO_CODE = 48
const DIGIT_NINE_CODE = 57
const ASCII_MAX_CODE = 127
const GLOBAL_INTERRUPT_ROOM_SCOPE = '*'
const CHANNEL_LIVE2D_EMOTION = 'live2d.emotion'
const CHANNEL_LIVE2D_DISPLAY = 'live2d.display'
const CHANNEL_BILILIVE_DANMAKU = 'bililive.danmaku'
const CHANNEL_TTS_SPEAK = 'tts.speak'

const KNOWN_SHORTHAND_EMOTIONS: ReadonlySet<string> = new Set([
  'happy',
  'sad',
  'angry',
  'blush',
  'shy',
  'surprised',
  'love',
  'excited',
  'laugh',
  'thinking',
  'neutral',
  'wave',
  'cry',
  'wink',
  'confused',
])

const CJK_SENTENCE_TERMINATORS: ReadonlySet<string> = new Set(['。', '！', '？', '；', '…', '\n'])
const ASCII_SENTENCE_TERMINATORS: ReadonlySet<string> = new Set(['.', '!', '?', ';'])
const ASCII_BOUNDARY_FOLLOWERS: ReadonlySet<string> = new Set([
  ' ',
  '\t',
  '\n',
  '\r',
  '"',
  "'",
  ')',
])

/**
 * Extracted emotion metadata and clean spoken text produced by {@link extractEmotionTags}.
 */
export interface ExtractedEmotionResult {
  readonly cleanText: string
  readonly emotions: readonly string[]
  readonly primaryEmotion: string | null
}

/**
 * Single sentence-level chunk yielded by {@link SentenceStreamAccumulator}.
 */
export interface ParsedSentenceChunk {
  readonly text: string
  readonly emotion: string | null
  readonly emotions: readonly string[]
}

/**
 * Fault-isolated downstream sinks invoked by {@link TriChannelOutputDispatcher}.
 */
export interface TriChannelSinks {
  /** Send one bounded danmaku chunk to the target live room. */
  sendDanmaku(roomId: string, chunk: string): Promise<void>
  /** Apply a semantic emotion key on `ctx.live2d`. */
  applyEmotion(emotionKey: string): Promise<void>
  /** Display lightweight subtitle text on `ctx.live2d` window if active. */
  showLive2dDisplay(payload: {
    readonly text: string
    readonly emotion?: string
    readonly durationMs: number
  }): Promise<void>
  /** Push a `subtitle.show` frame to the OBS subtitle overlay. */
  showSubtitleOverlay(payload: {
    readonly text: string
    readonly emotion: string | null
    readonly durationMs: number
  }): void
  /** Push a `subtitle.clear` frame to the OBS subtitle overlay. */
  clearSubtitleOverlay(): void
  /** Synthesize and queue one sentence via `ctx.tts.speak`. */
  speakTts(params: {
    readonly text: string
    readonly emotion?: string
    readonly channelId?: string
    readonly interrupt?: boolean
    readonly signal?: AbortSignal
  }): Promise<void>
  /** Stop active TTS playback and clear queued utterances on global or unattributed interrupts. */
  stopTts?(): Promise<void>
}

/**
 * Configuration options accepted by {@link TriChannelOutputDispatcher}.
 */
export interface TriChannelDispatcherOptions {
  /** Output toggles and character/duration caps from {@link LiveStudioPluginConfig}. */
  readonly outputConfig: LiveStudioPluginConfig['output']
  /** Optional TTS channel override from {@link LiveStudioPluginConfig.persona}. */
  readonly ttsChannelOverride?: string | null
  /** Downstream channel sinks. */
  readonly sinks: TriChannelSinks
  /** Minimum interval in milliseconds between consecutive danmaku chunks per room. */
  readonly danmakuPacingMs?: number
  /** Injectable timer scheduler for deterministic tests. */
  readonly scheduler?: TimerScheduler
  /** Optional warning callback invoked when an isolated channel sink fails. */
  readonly onWarning?: (message: string, details?: Readonly<Record<string, unknown>>) => void
}

/**
 * Direct utterance request bypassing Agent turn tracking (used by `triggerManualSpeak`).
 */
export interface DirectSpeakInput {
  readonly roomId: string
  readonly text: string
  readonly emotion?: string
  readonly shouldSendDanmaku?: boolean
  readonly interrupt?: boolean
}

interface ActiveTurnStreamState {
  readonly roomId: string
  readonly accumulator: SentenceStreamAccumulator
  isSilent: boolean
  hasStreamedDeltas: boolean
  lastEmotion: string | null
  serialTail: Promise<void>
}

interface RoomDanmakuQueue {
  lastSentAt: number
  generation: number
  tail: Promise<void>
}

interface PendingPacingTimer {
  readonly roomId: string
  handle: unknown
  readonly resolve: () => void
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

function isDigitCode(code: number): boolean {
  return code >= DIGIT_ZERO_CODE && code <= DIGIT_NINE_CODE
}

function isExplicitOrKnownEmotionTag(fullMatch: string, rawKey: string): boolean {
  if (fullMatch.startsWith('[emotion:')) return true
  return KNOWN_SHORTHAND_EMOTIONS.has(rawKey.toLowerCase())
}

/**
 * Extract and strip `[emotion:<key>]` and known shorthand `[<emotion>]` tags from text.
 *
 * Non-emotion bracketed phrases (such as `[1]` or `[公告]`) are preserved intact.
 *
 * @param rawText - Raw model output text or sentence fragment.
 * @returns Stripped text plus ordered extracted emotion keys.
 */
export function extractEmotionTags(rawText: string): ExtractedEmotionResult {
  const emotions: string[] = []
  const cleaned = rawText
    .replace(EMOTION_TAG_PATTERN, (fullMatch, rawKey: string) => {
      if (!isExplicitOrKnownEmotionTag(fullMatch, rawKey)) {
        return fullMatch
      }
      emotions.push(rawKey.toLowerCase())
      return ''
    })
    .replace(MULTI_WHITESPACE_PATTERN, ' ')
    .trim()

  const lastEmotion = emotions.length > 0 ? (emotions[emotions.length - 1] ?? null) : null
  return Object.freeze({
    cleanText: cleaned,
    emotions: Object.freeze(emotions),
    primaryEmotion: lastEmotion,
  })
}

function adjustSurrogateBoundary(text: string, endIndex: number): number {
  if (endIndex <= 0 || endIndex >= text.length) return endIndex
  const prevCode = text.charCodeAt(endIndex - 1)
  if (prevCode >= HIGH_SURROGATE_MIN && prevCode <= HIGH_SURROGATE_MAX) {
    return endIndex - 1
  }
  return endIndex
}

/**
 * Split a danmaku utterance into bounded chunks `<= maxChars` without breaking UTF-16 surrogate pairs.
 *
 * @param text - Clean danmaku text (with emotion tags already stripped).
 * @param maxChars - Maximum characters per danmaku message.
 * @returns Frozen list of non-empty danmaku chunks.
 */
export function splitDanmakuText(text: string, maxChars: number): readonly string[] {
  const normalized = text.replace(WHITESPACE_COLLAPSE_PATTERN, ' ').trim()
  if (normalized.length === 0) return Object.freeze([])
  const limit = Math.max(1, Math.trunc(maxChars))
  const chunks: string[] = []
  let offset = 0

  while (offset < normalized.length) {
    const rawEnd = Math.min(normalized.length, offset + limit)
    const safeEnd = adjustSurrogateBoundary(normalized, rawEnd)
    const sliceEnd = safeEnd > offset ? safeEnd : rawEnd
    const piece = normalized.slice(offset, sliceEnd).trim()
    if (piece.length > 0) chunks.push(piece)
    offset = sliceEnd
  }
  return Object.freeze(chunks)
}

function isSentenceBoundary(buffer: string, index: number): boolean {
  const ch = buffer[index]
  if (ch === undefined) return false
  if (CJK_SENTENCE_TERMINATORS.has(ch)) return true
  if (!ASCII_SENTENCE_TERMINATORS.has(ch)) return false

  if (ch === '.') {
    const prevCode = index > 0 ? buffer.charCodeAt(index - 1) : -1
    const nextCode = index + 1 < buffer.length ? buffer.charCodeAt(index + 1) : -1
    if (isDigitCode(prevCode) && isDigitCode(nextCode)) {
      return false
    }
  }
  const nextChar = buffer[index + 1]
  return (
    nextChar === undefined ||
    ASCII_BOUNDARY_FOLLOWERS.has(nextChar) ||
    nextChar.charCodeAt(0) > ASCII_MAX_CODE
  )
}

function findTrailingOpenTagIndex(buffer: string): number {
  const openBracketIndex = buffer.lastIndexOf('[')
  if (openBracketIndex < 0) return -1
  if (buffer.indexOf(']', openBracketIndex + 1) !== -1) return -1
  return buffer.length - openBracketIndex <= MAX_PARTIAL_TAG_LENGTH ? openBracketIndex : -1
}

/**
 * Incremental streaming accumulator splitting LLM `text_delta` tokens into complete
 * emotion-stripped sentences while safeguarding partial `[emotion:...]` tags across chunk boundaries.
 */
export class SentenceStreamAccumulator {
  private buffer = ''
  private isInsideUnclosedTag = false

  /**
   * Append a streaming text delta and return any newly completed sentences.
   *
   * @param delta - Streaming text chunk from `llm/stream` or `agent/event-appended`.
   * @returns Ordered list of complete {@link ParsedSentenceChunk} items ready for dispatch.
   */
  push(delta: string): readonly ParsedSentenceChunk[] {
    if (delta.length === 0) return Object.freeze([])
    this.buffer += delta
    return this.drainCompleteSentences()
  }

  /**
   * Flush all remaining buffered text at turn completion.
   *
   * @returns Final {@link ParsedSentenceChunk}, or `null` if nothing remains.
   */
  flush(): ParsedSentenceChunk | null {
    const remaining = this.buffer
    this.buffer = ''
    this.isInsideUnclosedTag = false
    if (remaining.trim().length === 0) return null
    const parsed = extractEmotionTags(remaining)
    if (parsed.cleanText.length === 0 && parsed.emotions.length === 0) return null
    return Object.freeze({
      text: parsed.cleanText,
      emotion: parsed.primaryEmotion,
      emotions: parsed.emotions,
    })
  }

  /** Discard all buffered text without emitting (used when `live.stay_silent` fires). */
  reset(): void {
    this.buffer = ''
    this.isInsideUnclosedTag = false
  }

  private drainCompleteSentences(): readonly ParsedSentenceChunk[] {
    const partialTagIndex = findTrailingOpenTagIndex(this.buffer)
    this.isInsideUnclosedTag = partialTagIndex >= 0
    const searchableEnd = partialTagIndex >= 0 ? partialTagIndex : this.buffer.length
    const emitted: ParsedSentenceChunk[] = []
    let cursor = 0

    for (let idx = 0; idx < searchableEnd; idx += 1) {
      if (!isSentenceBoundary(this.buffer, idx)) continue
      const segment = this.buffer.slice(cursor, idx + 1)
      cursor = idx + 1
      const parsed = extractEmotionTags(segment)
      if (parsed.cleanText.length > 0 || parsed.emotions.length > 0) {
        emitted.push(
          Object.freeze({
            text: parsed.cleanText,
            emotion: parsed.primaryEmotion,
            emotions: parsed.emotions,
          }),
        )
      }
    }

    if (cursor > 0) {
      this.buffer = this.buffer.slice(cursor)
    }
    return Object.freeze(emitted)
  }

  /** Whether the accumulator is currently holding an incomplete `[emotion:...` prefix. */
  get hasPendingPartialTag(): boolean {
    return this.isInsideUnclosedTag
  }
}

function buildTurnKey(sessionId: string, turnId: string): string {
  return `${sessionId}${TURN_KEY_DELIMITER}${turnId}`
}

function computeSubtitleDurationMs(text: string, minDurationMs: number): number {
  const estimatedMs = text.length * SUBTITLE_MS_PER_CHAR
  return Math.min(MAX_SUBTITLE_DURATION_MS, Math.max(minDurationMs, estimatedMs))
}

/**
 * Coordinates streaming sentence-level tri-channel output across danmaku, Live2D/OBS subtitles,
 * and TTS with per-turn ordering, `live.stay_silent` suppression, and per-room danmaku pacing.
 */
export class TriChannelOutputDispatcher {
  private readonly outputConfig: LiveStudioPluginConfig['output']
  private readonly ttsChannelOverride: string | null
  private readonly sinks: TriChannelSinks
  private readonly danmakuPacingMs: number
  private readonly scheduler: TimerScheduler
  private readonly onWarning: TriChannelDispatcherOptions['onWarning']
  private readonly activeTurns = new Map<string, ActiveTurnStreamState>()
  private readonly danmakuQueues = new Map<string, RoomDanmakuQueue>()
  private readonly pendingPacingTimers = new Set<PendingPacingTimer>()
  private readonly roomTtsControllers = new Map<string, AbortController>()
  private subtitleClearTimer: unknown | null = null
  private subtitleRoomId: string | null = null
  private isDisposed = false

  /**
   * Construct a {@link TriChannelOutputDispatcher}.
   *
   * @param options - Output toggles, downstream sinks, pacing interval, and optional scheduler.
   */
  constructor(options: TriChannelDispatcherOptions) {
    this.outputConfig = options.outputConfig
    this.ttsChannelOverride = options.ttsChannelOverride ?? null
    this.sinks = options.sinks
    this.danmakuPacingMs = options.danmakuPacingMs ?? DEFAULT_DANMAKU_PACING_MS
    this.scheduler = options.scheduler ?? createDefaultTimerScheduler()
    this.onWarning = options.onWarning
  }

  /**
   * Register a LiveStudio Agent turn so incoming stream deltas route to its originating room.
   *
   * @param sessionId - Agent session identifier.
   * @param turnId - Agent turn identifier.
   * @param roomId - Bilibili live room identifier.
   */
  registerTurn(sessionId: string, turnId: string, roomId: string): void {
    const key = buildTurnKey(sessionId, turnId)
    if (this.activeTurns.has(key)) return
    this.activeTurns.set(key, {
      roomId,
      accumulator: new SentenceStreamAccumulator(),
      isSilent: false,
      hasStreamedDeltas: false,
      lastEmotion: null,
      serialTail: Promise.resolve(),
    })
  }

  /**
   * Mark an active turn as silent (invoked by `live.stay_silent`), discarding buffered output.
   *
   * @param sessionId - Agent session identifier.
   * @param turnId - Agent turn identifier.
   */
  markTurnSilent(sessionId: string, turnId: string): void {
    const state = this.activeTurns.get(buildTurnKey(sessionId, turnId))
    if (state === undefined) return
    state.isSilent = true
    state.accumulator.reset()
  }

  /**
   * Check whether a turn is currently registered with this dispatcher.
   *
   * @param sessionId - Agent session identifier.
   * @param turnId - Agent turn identifier.
   * @returns `true` if tracked.
   */
  hasTrackedTurn(sessionId: string, turnId: string): boolean {
    return this.activeTurns.has(buildTurnKey(sessionId, turnId))
  }

  /**
   * Consume one streaming `text_delta` chunk and immediately fan out any completed sentences.
   *
   * @param sessionId - Agent session identifier.
   * @param turnId - Agent turn identifier.
   * @param deltaText - Raw streaming token delta.
   */
  onTextDelta(sessionId: string, turnId: string, deltaText: string): void {
    if (this.isDisposed) return
    const state = this.activeTurns.get(buildTurnKey(sessionId, turnId))
    if (state === undefined || state.isSilent) return
    state.hasStreamedDeltas = true
    const chunks = state.accumulator.push(deltaText)
    for (const chunk of chunks) {
      this.enqueueTurnChunk(state, chunk)
    }
  }

  /**
   * Handle a committed `assistant.message` event for turns that did not stream via `llm/stream`.
   *
   * @param sessionId - Agent session identifier.
   * @param turnId - Agent turn identifier.
   * @param fullText - Full assistant message text.
   */
  onAssistantMessage(sessionId: string, turnId: string, fullText: string): void {
    if (this.isDisposed) return
    const state = this.activeTurns.get(buildTurnKey(sessionId, turnId))
    if (state === undefined || state.isSilent || state.hasStreamedDeltas) return
    const chunks = state.accumulator.push(fullText)
    for (const chunk of chunks) {
      this.enqueueTurnChunk(state, chunk)
    }
    const tail = state.accumulator.flush()
    if (tail !== null) {
      this.enqueueTurnChunk(state, tail)
    }
    state.hasStreamedDeltas = true
  }

  /**
   * Flush any trailing text for a completed turn and release its tracking entry.
   *
   * @param sessionId - Agent session identifier.
   * @param turnId - Agent turn identifier.
   */
  async onTurnEnd(sessionId: string, turnId: string): Promise<void> {
    const key = buildTurnKey(sessionId, turnId)
    const state = this.activeTurns.get(key)
    if (state === undefined) return
    if (!state.isSilent && !this.isDisposed) {
      const tail = state.accumulator.flush()
      if (tail !== null) {
        this.enqueueTurnChunk(state, tail)
      }
    }
    await state.serialTail
    this.activeTurns.delete(key)
  }

  /**
   * Broadcast a direct utterance (such as manual Studio speech) through the tri-channel pipeline.
   *
   * @param input - Room ID, text, optional emotion override, and danmaku send flag.
   */
  async dispatchDirect(input: DirectSpeakInput): Promise<void> {
    if (this.isDisposed) return
    const shouldInterrupt = input.interrupt === true
    if (shouldInterrupt) {
      this.interruptRoom(input.roomId)
    }
    const parsed = extractEmotionTags(input.text)
    const effectiveEmotion = input.emotion?.trim() || parsed.primaryEmotion
    await this.dispatchSentence(
      input.roomId,
      parsed.cleanText,
      effectiveEmotion,
      input.shouldSendDanmaku ?? this.outputConfig.enableDanmakuReply,
      shouldInterrupt,
    )
  }

  /**
   * Synchronously interrupt all three output channels for a specific room:
   * marks active turns silent, clears subtitle timers and overlay, drains queued danmaku,
   * and aborts only that room's TTS `AbortController` so other rooms keep playing.
   * Passing an empty `roomId` falls back to aborting all room controllers and calling `sinks.stopTts`.
   *
   * @param roomId - Target Bilibili live room identifier (empty string clears unattributed/global TTS).
   */
  interruptRoom(roomId: string): void {
    if (roomId.length === 0) {
      this.interruptAllRooms(roomId)
      return
    }
    this.silenceActiveTurns(roomId)
    if (this.subtitleRoomId === null || this.subtitleRoomId === roomId) {
      this.clearSubtitleStateAndOverlay()
    }
    this.clearDanmakuQueues(roomId)
    this.abortRoomTts(roomId)
  }

  /**
   * Synchronously interrupt all three output channels across every room.
   */
  interruptAll(): void {
    this.interruptAllRooms(GLOBAL_INTERRUPT_ROOM_SCOPE)
  }

  /**
   * Publish a standalone subtitle (e.g. from zero-Token instant rules) using the shared
   * auto-clear subtitle timer and optional Live2D display sink.
   *
   * Cancels any stale auto-clear timer from prior streaming/manual speech so newer subtitles
   * are never prematurely cleared and always fade out automatically.
   *
   * @param text - Rendered subtitle text.
   * @param emotion - Optional semantic emotion tag key.
   * @param durationMs - Optional explicit duration override in milliseconds.
   * @param roomId - Optional originating room identifier used to scope room-level interrupts.
   */
  async publishSubtitle(
    text: string,
    emotion: string | null = null,
    durationMs?: number,
    roomId: string | null = null,
  ): Promise<void> {
    if (this.isDisposed) return
    const cleanText = text.trim()
    if (cleanText.length === 0) return

    const effectiveDurationMs =
      durationMs ?? computeSubtitleDurationMs(cleanText, this.outputConfig.subtitleMinDurationMs)
    if (this.outputConfig.enableSubtitleOverlay) {
      this.publishSubtitleWithAutoClear(cleanText, emotion, effectiveDurationMs, roomId)
    }
    if (this.outputConfig.enableLive2dEmotion) {
      await this.sinks.showLive2dDisplay({
        text: cleanText,
        emotion: emotion ?? undefined,
        durationMs: effectiveDurationMs,
      })
    }
  }

  /**
   * Cancel active subtitle clear timers and discard in-memory tracking state.
   */
  dispose(): void {
    this.isDisposed = true
    this.clearSubtitleTimer()
    this.subtitleRoomId = null
    this.abortAllRoomTts()
    this.clearDanmakuQueues()
    this.activeTurns.clear()
    this.danmakuQueues.clear()
  }

  private interruptAllRooms(warningScope: string): void {
    this.silenceActiveTurns()
    this.clearSubtitleStateAndOverlay()
    this.clearDanmakuQueues()
    this.abortAllRoomTts()
    this.triggerStopTts(warningScope)
  }

  private silenceActiveTurns(roomId?: string): void {
    for (const state of this.activeTurns.values()) {
      if (roomId === undefined || state.roomId === roomId) {
        state.isSilent = true
        state.accumulator.reset()
      }
    }
  }

  private enqueueTurnChunk(state: ActiveTurnStreamState, chunk: ParsedSentenceChunk): void {
    if (chunk.emotion !== null) {
      state.lastEmotion = chunk.emotion
    }
    const effectiveEmotion = chunk.emotion ?? state.lastEmotion
    state.serialTail = state.serialTail
      .then(() => {
        if (state.isSilent || this.isDisposed) return
        return this.dispatchSentence(
          state.roomId,
          chunk.text,
          effectiveEmotion,
          this.outputConfig.enableDanmakuReply,
          false,
        )
      })
      .catch((error: unknown) => {
        this.onWarning?.('tri-channel turn dispatch failed (isolated)', {
          roomId: state.roomId,
          error: formatErrorMessage(error),
        })
      })
  }

  private async dispatchSentence(
    roomId: string,
    cleanText: string,
    emotion: string | null,
    shouldSendDanmaku: boolean,
    shouldInterruptTts: boolean,
  ): Promise<void> {
    const tasks = this.buildSentenceChannelTasks(
      roomId,
      cleanText,
      emotion,
      shouldSendDanmaku,
      shouldInterruptTts,
    )
    const settled = await Promise.allSettled(tasks.map((task) => task.run()))
    for (let idx = 0; idx < settled.length; idx += 1) {
      const outcome = settled[idx]
      const task = tasks[idx]
      if (outcome?.status === 'rejected' && task !== undefined) {
        this.onWarning?.('tri-channel output sink failed (isolated)', {
          channel: task.channel,
          roomId,
          error: formatErrorMessage(outcome.reason),
        })
      }
    }
  }

  private buildSentenceChannelTasks(
    roomId: string,
    cleanText: string,
    emotion: string | null,
    shouldSendDanmaku: boolean,
    shouldInterruptTts: boolean,
  ): readonly { readonly channel: string; readonly run: () => Promise<void> }[] {
    const tasks: Array<{ readonly channel: string; readonly run: () => Promise<void> }> = []
    if (emotion !== null && this.outputConfig.enableLive2dEmotion) {
      tasks.push({ channel: CHANNEL_LIVE2D_EMOTION, run: () => this.sinks.applyEmotion(emotion) })
    }
    if (cleanText.length === 0) return tasks

    const durationMs = computeSubtitleDurationMs(cleanText, this.outputConfig.subtitleMinDurationMs)
    if (this.outputConfig.enableSubtitleOverlay) {
      this.publishSubtitleWithAutoClear(cleanText, emotion, durationMs, roomId || null)
    }
    if (this.outputConfig.enableLive2dEmotion) {
      tasks.push({
        channel: CHANNEL_LIVE2D_DISPLAY,
        run: () =>
          this.sinks.showLive2dDisplay({
            text: cleanText,
            emotion: emotion ?? undefined,
            durationMs,
          }),
      })
    }
    if (shouldSendDanmaku && roomId.length > 0) {
      tasks.push({
        channel: CHANNEL_BILILIVE_DANMAKU,
        run: () => this.enqueuePacedDanmaku(roomId, cleanText),
      })
    }
    if (this.outputConfig.enableTts) {
      tasks.push({
        channel: CHANNEL_TTS_SPEAK,
        run: () =>
          this.sinks.speakTts({
            text: cleanText,
            emotion: emotion ?? undefined,
            channelId: this.ttsChannelOverride ?? undefined,
            signal: this.acquireRoomTtsSignal(roomId),
            ...(shouldInterruptTts ? { interrupt: true } : {}),
          }),
      })
    }
    return tasks
  }

  private clearSubtitleTimer(): void {
    if (this.subtitleClearTimer === null) return
    this.scheduler.clearTimeout(this.subtitleClearTimer)
    this.subtitleClearTimer = null
  }

  private clearSubtitleStateAndOverlay(): void {
    const hasActiveSubtitle = this.subtitleClearTimer !== null || this.subtitleRoomId !== null
    this.clearSubtitleTimer()
    this.subtitleRoomId = null
    if (hasActiveSubtitle || this.outputConfig.enableSubtitleOverlay) {
      this.sinks.clearSubtitleOverlay()
    }
  }

  private clearDanmakuQueues(roomId?: string): void {
    if (roomId !== undefined) {
      const queue = this.danmakuQueues.get(roomId)
      if (queue !== undefined) {
        queue.generation += 1
        queue.tail = Promise.resolve()
      }
    } else {
      for (const queue of this.danmakuQueues.values()) {
        queue.generation += 1
        queue.tail = Promise.resolve()
      }
    }

    for (const pendingTimer of [...this.pendingPacingTimers]) {
      if (roomId !== undefined && pendingTimer.roomId !== roomId) continue
      this.scheduler.clearTimeout(pendingTimer.handle)
      pendingTimer.resolve()
    }
    if (roomId === undefined) {
      this.pendingPacingTimers.clear()
    }
  }

  private acquireRoomTtsSignal(roomId: string): AbortSignal {
    let controller = this.roomTtsControllers.get(roomId)
    if (controller === undefined || controller.signal.aborted) {
      controller = new AbortController()
      this.roomTtsControllers.set(roomId, controller)
    }
    return controller.signal
  }

  private abortRoomTts(roomId: string): void {
    const controller = this.roomTtsControllers.get(roomId)
    if (controller === undefined) return
    this.roomTtsControllers.delete(roomId)
    controller.abort()
  }

  private abortAllRoomTts(): void {
    const controllers = [...this.roomTtsControllers.values()]
    this.roomTtsControllers.clear()
    for (const controller of controllers) {
      controller.abort()
    }
  }

  private triggerStopTts(roomId: string): void {
    const stopTts = this.sinks.stopTts
    if (typeof stopTts !== 'function') return
    const reportStopError = (error: unknown): void => {
      this.onWarning?.('tri-channel tts interrupt failed (isolated)', {
        roomId,
        error: formatErrorMessage(error),
      })
    }
    try {
      void Promise.resolve(stopTts()).catch(reportStopError)
    } catch (error: unknown) {
      reportStopError(error)
    }
  }

  private publishSubtitleWithAutoClear(
    text: string,
    emotion: string | null,
    durationMs: number,
    roomId: string | null,
  ): void {
    this.clearSubtitleTimer()
    this.subtitleRoomId = roomId
    this.sinks.showSubtitleOverlay({ text, emotion, durationMs })
    this.subtitleClearTimer = this.scheduler.setTimeout(() => {
      this.subtitleClearTimer = null
      this.subtitleRoomId = null
      this.sinks.clearSubtitleOverlay()
    }, durationMs)
  }

  private enqueuePacedDanmaku(roomId: string, cleanText: string): Promise<void> {
    const chunks = splitDanmakuText(cleanText, this.outputConfig.danmakuMaxChars)
    if (chunks.length === 0) return Promise.resolve()

    const queue = this.getOrCreateDanmakuQueue(roomId)
    const expectedGeneration = queue.generation
    const runTask = async (): Promise<void> => {
      for (const chunk of chunks) {
        if (this.isDisposed || queue.generation !== expectedGeneration) return
        const waitMs = Math.max(0, queue.lastSentAt + this.danmakuPacingMs - this.scheduler.now())
        if (waitMs > 0) {
          await this.delay(roomId, waitMs)
        }
        if (this.isDisposed || queue.generation !== expectedGeneration) return
        queue.lastSentAt = this.scheduler.now()
        await this.sinks.sendDanmaku(roomId, chunk)
      }
    }

    const chained = queue.tail.then(runTask)
    queue.tail = chained.catch(() => undefined)
    return chained
  }

  private getOrCreateDanmakuQueue(roomId: string): RoomDanmakuQueue {
    const existing = this.danmakuQueues.get(roomId)
    if (existing !== undefined) return existing
    const created: RoomDanmakuQueue = {
      lastSentAt: Number.NEGATIVE_INFINITY,
      generation: 0,
      tail: Promise.resolve(),
    }
    this.danmakuQueues.set(roomId, created)
    return created
  }

  private delay(roomId: string, delayMs: number): Promise<void> {
    return new Promise((resolve) => {
      const pacingTimer: PendingPacingTimer = {
        roomId,
        handle: null,
        resolve: () => {
          this.pendingPacingTimers.delete(pacingTimer)
          resolve()
        },
      }
      pacingTimer.handle = this.scheduler.setTimeout(pacingTimer.resolve, delayMs)
      this.pendingPacingTimers.add(pacingTimer)
    })
  }
}

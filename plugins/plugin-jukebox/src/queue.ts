/**
 * Authoritative jukebox playback queue state machine: priority ordering (guard/SC cut-in),
 * per-user quota & cooldown enforcement, vote-skip, idle playlist rotation, max-duration
 * guard, Kysely mirroring, crash recovery, and audio-executor disconnect self-healing.
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseService } from '@elysia-ai/database'
import { AsyncSerialMutex } from '@elysia-ai/kernel'
import {
  findPostResolveBlockMatch,
  findPreResolveBlockMatch,
  type JukeboxBlacklistStore,
  throwBlockedTrackError,
} from './blacklist.ts'
import {
  type AudioEndedEventLike,
  type AudioExecutorStateEventLike,
  type AudioProgressEventLike,
  type AudioServiceSeam,
  createJukeboxError,
  type JukeboxBlockRule,
  type JukeboxEnqueueParams,
  JukeboxErrorCode,
  JukeboxPlaylistKind,
  JukeboxPlaylistLoopMode,
  JukeboxPlayStatus,
  type JukeboxPluginConfig,
  type JukeboxQueueItem,
  JukeboxQueueItemState,
  type JukeboxSnapshot,
  type JukeboxTrack,
  type JukeboxVoteSkipResult,
  MusicSourceKind,
} from './config.ts'
import {
  asJukeboxDb,
  mapPlaylistItemRow,
  mapPlaylistRow,
  recoverInterruptedQueueOnStartup,
} from './migrations.ts'
import type { NowPlayingWriter } from './now-playing.ts'
import {
  extractLocalPrefixedPath,
  isUrlLikeQuery,
  type MusicSourceAdapter,
  type MusicSourceContext,
  parseAndValidateSongUrl,
  resolveTrackFromQuery,
} from './sources/index.ts'

const MUSIC_CHANNEL = 'music' as const
const MS_PER_SECOND = 1_000
const IDLE_USER_ID = 'system:idle'
const IDLE_USER_NAME = '空闲歌单'
const REASON_COMPLETED = 'completed'
const REASON_SKIPPED = 'skipped'
const REASON_VOTE_SKIP = 'voteSkip'
const REASON_PLAY_NOW = 'playNow'
const REASON_MAX_DURATION = 'maxDuration'
const REASON_BLOCKED = 'blocked'
const REASON_AUDIO_ERROR = 'audioError'
const REASON_STREAM_RESOLUTION_FAILED = 'stream-resolution-failed'
const REASON_RECONNECT_STREAM_FAILED = 'reconnect-stream-failed'
const AUDIO_REASON_STOPPED = 'stopped'
const AUDIO_REASON_ERROR = 'error'
const EXECUTOR_STATE_ONLINE = 'online'
const EXECUTOR_STATE_RECONNECTING = 'reconnecting'
const EXECUTOR_STATE_ERROR = 'error'
const EXECUTOR_STATE_STOPPED = 'stopped'
const BLOCK_STAGE_PRE_RESOLVE = 'pre-resolve' as const
const BLOCK_STAGE_POST_RESOLVE = 'post-resolve' as const
const SQLITE_BOOL_TRUE = 1
const SQLITE_BOOL_FALSE = 0
const MAX_CONSECUTIVE_PLAY_FAILURES = 5
const MAX_TRACKED_COOLDOWN_USERS = 1_000
const MAX_SUPPRESSED_STOP_URLS = 64
const PAID_CUT_IN_BASE_PRIORITY = 1_000
const MAX_PAID_PRIORITY_BONUS = 100_000
const GUARD_GOVERNOR_LEVEL = 1
const GUARD_ADMIRAL_LEVEL = 2
const GUARD_CAPTAIN_LEVEL = 3

const GUARD_PRIORITY_BY_LEVEL: Readonly<Record<number, number>> = Object.freeze({
  [GUARD_GOVERNOR_LEVEL]: 300,
  [GUARD_ADMIRAL_LEVEL]: 200,
  [GUARD_CAPTAIN_LEVEL]: 100,
})

const PlaybackStartStatus = {
  STARTED: 'started',
  OFFLINE: 'offline',
  FAILED: 'failed',
} as const

type PlaybackStartOutcome =
  | { readonly status: typeof PlaybackStartStatus.STARTED }
  | { readonly status: typeof PlaybackStartStatus.OFFLINE }
  | { readonly status: typeof PlaybackStartStatus.FAILED; readonly reason: string }

type ResolvedAudioStream = NonNullable<Awaited<ReturnType<MusicSourceAdapter['resolveStream']>>>

function isQualifyingPaidCutIn(priceFen: number, paidCutInMinFen: number): boolean {
  return priceFen > 0 && priceFen >= paidCutInMinFen
}

function isOfflineExecutorState(state: AudioExecutorStateEventLike['state']): boolean {
  return (
    state === EXECUTOR_STATE_RECONNECTING ||
    state === EXECUTOR_STATE_ERROR ||
    state === EXECUTOR_STATE_STOPPED
  )
}

function formatErrorMessage(error: unknown): string {
  return error instanceof Error ? error.message : String(error)
}

/**
 * Compute effective queue priority combining explicit priority, Bilibili guard rank bonus,
 * and paid SuperChat/gift cut-in priority.
 *
 * @param params - Enqueue request parameters.
 * @param config - Validated jukebox plugin configuration.
 * @returns Effective numeric queue priority (higher values play earlier).
 */
export function computeQueuePriority(
  params: Pick<JukeboxEnqueueParams, 'priority' | 'guardLevel' | 'priceFen'>,
  config: Pick<JukeboxPluginConfig, 'guardPriorityEnabled' | 'paidCutInMinFen'>,
): number {
  let priority = params.priority ?? 0
  if (config.guardPriorityEnabled && params.guardLevel !== undefined) {
    priority += GUARD_PRIORITY_BY_LEVEL[params.guardLevel] ?? 0
  }
  const priceFen = params.priceFen ?? 0
  if (isQualifyingPaidCutIn(priceFen, config.paidCutInMinFen)) {
    priority += PAID_CUT_IN_BASE_PRIORITY + Math.min(priceFen, MAX_PAID_PRIORITY_BONUS)
  }
  return priority
}

/**
 * Dependencies injected into {@link JukeboxQueueEngine}.
 */
export interface JukeboxQueueEngineDeps {
  readonly config: JukeboxPluginConfig
  readonly db: DatabaseService
  readonly audio: AudioServiceSeam
  readonly blacklistStore: JukeboxBlacklistStore
  readonly nowPlayingWriter: NowPlayingWriter
  readonly adapters: Readonly<Record<MusicSourceKind, MusicSourceAdapter>>
  readonly getSourceContext: () => MusicSourceContext
  readonly getActiveLiveSessionId: () => string | null
  readonly onQueueChanged: (snapshot: JukeboxSnapshot) => void
  readonly onTrackStarted: (item: JukeboxQueueItem) => void
  readonly onWarning: (message: string, details?: Readonly<Record<string, unknown>>) => void
  readonly now?: () => number
  readonly randomFn?: () => number
}

interface InterruptedPlaybackState {
  readonly item: JukeboxQueueItem
  readonly resumePositionMs: number
}

interface IdlePlaylistSlice {
  readonly id: string
  readonly loopMode: JukeboxPlaylistLoopMode
  readonly tracks: readonly JukeboxTrack[]
}

interface IdleRotationRound {
  readonly signature: string
  readonly tracks: readonly JukeboxTrack[]
  cursor: number
}

function buildTrackKey(track: Pick<JukeboxTrack, 'source' | 'songId'>): string {
  return `${track.source}:${track.songId}`
}

function compareQueueOrder(left: JukeboxQueueItem, right: JukeboxQueueItem): number {
  if (left.priority !== right.priority) return right.priority - left.priority
  return left.position - right.position
}

function shuffleTracks<T>(items: readonly T[], randomFn: () => number): T[] {
  const copy = [...items]
  for (let index = copy.length - 1; index > 0; index -= 1) {
    const swapIndex = Math.floor(randomFn() * (index + 1))
    const current = copy[index]
    const target = copy[swapIndex]
    if (current !== undefined && target !== undefined) {
      copy[index] = target
      copy[swapIndex] = current
    }
  }
  return copy
}

function toQueueInsertRow(item: JukeboxQueueItem) {
  return {
    id: item.id,
    position: item.position,
    priority: item.priority,
    source: item.source,
    song_id: item.songId,
    title: item.title,
    artist: item.artist,
    album: item.album,
    duration_ms: item.durationMs,
    cover_url: item.coverUrl,
    user_id: item.userId,
    viewer_no: item.viewerNo,
    user_name: item.userName,
    requested_at: item.requestedAt,
    updated_at: item.requestedAt,
    is_idle: item.isIdle ? SQLITE_BOOL_TRUE : SQLITE_BOOL_FALSE,
    state: item.state,
  }
}

/**
 * Serialized jukebox queue and playback coordinator managing in-memory state,
 * `jukebox__queue` / `jukebox__play_history` persistence, idle rotation, and reconnect healing.
 */
export class JukeboxQueueEngine {
  private readonly deps: JukeboxQueueEngineDeps
  private readonly now: () => number
  private readonly randomFn: () => number
  private readonly serialMutex = new AsyncSerialMutex()

  private currentItem: JukeboxQueueItem | null = null
  private pendingItems: JukeboxQueueItem[] = []
  private isPaused = false
  private nextPosition = 1
  private activeHistoryId: string | null = null
  private activeStartedAt = 0
  private activeStreamUrl = ''
  private lastKnownPositionMs = 0
  private playbackGeneration = 0
  private readonly suppressedStopUrls: string[] = []
  private isExecutorOffline = false
  private interruptedState: InterruptedPlaybackState | null = null
  private maxDurationTimer: ReturnType<typeof setTimeout> | null = null
  private idleRound: IdleRotationRound | null = null
  private lastIdleTrackKey: string | null = null
  private isDisposed = false
  private readonly voteSkipVoters = new Set<string>()
  private readonly lastRequestAtByUser = new Map<string, number>()

  /**
   * Construct a new {@link JukeboxQueueEngine}.
   *
   * @param deps - Configured persistence, audio, source, blacklist, and callback dependencies.
   */
  constructor(deps: JukeboxQueueEngineDeps) {
    this.deps = deps
    this.now = deps.now ?? Date.now
    this.randomFn = deps.randomFn ?? Math.random
    this.isExecutorOffline = !deps.audio.connected
  }

  /**
   * Return an immutable read-only snapshot of active playback, pending queue, and pause state.
   *
   * @returns Frozen {@link JukeboxSnapshot}.
   */
  getSnapshot(): JukeboxSnapshot {
    return Object.freeze({
      current: this.currentItem,
      queue: Object.freeze([...this.pendingItems]),
      paused: this.isPaused,
    })
  }

  /**
   * Recover persisted queue state after startup and begin playback automatically if audio is online.
   *
   * @returns Number of previously playing tracks archived as `interrupted`.
   */
  async recoverOnStartup(): Promise<number> {
    return this.serialMutex.runExclusive(async () => {
      if (!this.deps.config.persistQueue) {
        await this.syncNowPlayingSafely()
        return 0
      }

      const recovery = await recoverInterruptedQueueOnStartup(this.deps.db, this.now())
      this.pendingItems = [...recovery.pendingItems].sort(compareQueueOrder)
      this.nextPosition = this.computeNextPositionSeed()
      this.isExecutorOffline = !this.deps.audio.connected

      if (!this.isExecutorOffline) {
        await this.advanceQueueLocked()
      } else {
        await this.syncNowPlayingSafely()
        this.emitSnapshot()
      }
      return recovery.interruptedCount
    })
  }

  /**
   * Resolve, double-blacklist-check, validate quotas/cooldown, and enqueue a song request.
   *
   * @param params - Request query or pre-resolved track plus requester metadata.
   * @returns Newly enqueued {@link JukeboxQueueItem}.
   */
  async enqueue(params: JukeboxEnqueueParams): Promise<JukeboxQueueItem> {
    const resolvedTrack = await this.resolveAndCheckTrack(params)
    return this.serialMutex.runExclusive(async () => {
      this.assertQueueLimitsAndCooldown(params, resolvedTrack)

      const nowMs = this.now()
      const priority = computeQueuePriority(params, this.deps.config)
      const createdItem: JukeboxQueueItem = Object.freeze({
        ...resolvedTrack,
        id: randomUUID(),
        position: this.nextPosition,
        userId: params.userId,
        viewerNo: params.viewerNo ?? null,
        userName: params.userName,
        isIdle: false,
        priority,
        requestedAt: nowMs,
        state: JukeboxQueueItemState.PENDING,
      })
      this.nextPosition += 1
      this.recordUserRequestTimestamp(params.userId, nowMs)

      this.pendingItems.push(createdItem)
      this.pendingItems.sort(compareQueueOrder)
      await this.persistQueueRow(createdItem)

      if (this.currentItem === null && !this.isExecutorOffline) {
        await this.advanceQueueLocked()
      } else {
        this.emitSnapshot()
      }
      return this.currentItem?.id === createdItem.id ? this.currentItem : createdItem
    })
  }

  /**
   * Skip the currently playing track and advance to the next pending or idle track.
   *
   * @param reason - Optional history reason label (defaults to `'skipped'`).
   */
  async skip(reason: string = REASON_SKIPPED): Promise<void> {
    await this.serialMutex.runExclusive(async () => {
      await this.stopCurrentLocked(JukeboxPlayStatus.SKIPPED, reason)
      await this.advanceQueueLocked()
    })
  }

  /**
   * Record a viewer vote to skip the active track, skipping automatically once the configured
   * threshold of distinct voters is reached.
   *
   * @param userId - Unified voter identifier.
   * @returns Vote count and whether the skip threshold triggered.
   */
  async voteSkip(userId: string): Promise<JukeboxVoteSkipResult> {
    return this.serialMutex.runExclusive(async () => {
      const threshold = this.deps.config.voteSkipThreshold
      if (this.currentItem === null) {
        return { isSkipped: false, voteCount: 0, threshold, isDuplicateVote: false }
      }
      if (this.voteSkipVoters.has(userId)) {
        return {
          isSkipped: false,
          voteCount: this.voteSkipVoters.size,
          threshold,
          isDuplicateVote: true,
        }
      }

      this.voteSkipVoters.add(userId)
      const voteCount = this.voteSkipVoters.size
      if (voteCount < threshold) {
        return { isSkipped: false, voteCount, threshold, isDuplicateVote: false }
      }

      await this.stopCurrentLocked(JukeboxPlayStatus.SKIPPED, REASON_VOTE_SKIP)
      await this.advanceQueueLocked()
      return { isSkipped: true, voteCount, threshold, isDuplicateVote: false }
    })
  }

  /**
   * Immediately play a pending queue item by ID, interrupting any currently playing track.
   *
   * @param queueItemId - Identifier of a pending item in the queue.
   */
  async playNow(queueItemId: string): Promise<void> {
    await this.serialMutex.runExclusive(async () => {
      const index = this.pendingItems.findIndex((item) => item.id === queueItemId)
      if (index < 0) {
        throw createJukeboxError({
          code: JukeboxErrorCode.ITEM_NOT_FOUND,
          message: `Pending queue item "${queueItemId}" not found`,
          details: { queueItemId },
        })
      }
      const [selectedItem] = this.pendingItems.splice(index, 1)
      if (selectedItem === undefined) return

      if (this.currentItem !== null) {
        await this.stopCurrentLocked(JukeboxPlayStatus.SKIPPED, REASON_PLAY_NOW)
      }
      const outcome = await this.startPlaybackLocked(selectedItem, 0)
      if (outcome.status === PlaybackStartStatus.STARTED) return

      if (outcome.status === PlaybackStartStatus.OFFLINE) {
        await this.syncNowPlayingSafely()
        this.emitSnapshot()
        throw createJukeboxError({
          code: JukeboxErrorCode.AUDIO_UNAVAILABLE,
          message: `Audio executor is unavailable while starting "${selectedItem.title}"`,
          details: { queueItemId, songId: selectedItem.songId, title: selectedItem.title },
        })
      }

      await this.advanceQueueLocked()
      throw createJukeboxError({
        code: JukeboxErrorCode.UPSTREAM_ERROR,
        message: `Failed to play requested queue item "${selectedItem.title}" (${outcome.reason})`,
        details: {
          queueItemId,
          songId: selectedItem.songId,
          title: selectedItem.title,
          reason: outcome.reason,
        },
      })
    })
  }

  /**
   * Promote a pending queue item to the very front of the pending queue.
   *
   * @param queueItemId - Pending queue item ID.
   * @returns `true` if found and promoted, or `false` if absent.
   */
  async pinToTop(queueItemId: string): Promise<boolean> {
    return this.serialMutex.runExclusive(async () => {
      const index = this.pendingItems.findIndex((item) => item.id === queueItemId)
      if (index < 0) return false
      const [target] = this.pendingItems.splice(index, 1)
      if (target === undefined) return false

      const highestPriority = this.pendingItems.reduce(
        (maxPriority, item) => Math.max(maxPriority, item.priority),
        target.priority,
      )
      const earliestPosition = this.pendingItems.reduce(
        (minPosition, item) => Math.min(minPosition, item.position),
        target.position,
      )
      const promoted: JukeboxQueueItem = Object.freeze({
        ...target,
        priority: highestPriority,
        position: earliestPosition - 1,
      })

      this.pendingItems.unshift(promoted)
      await this.persistPendingOrderingLocked()
      this.emitSnapshot()
      return true
    })
  }

  /**
   * Boost the earliest pending request belonging to `userId` after a qualifying paid gift.
   *
   * @param userId - Unified viewer ID who sent the paid gift.
   * @param priceFen - Aggregated gift value in integer Fen.
   * @param guardLevel - Optional viewer guard rank.
   * @returns `true` if a pending track was promoted, or `false` if none exists.
   */
  async promoteUserPendingByPayment(
    userId: string,
    priceFen: number,
    guardLevel?: number,
  ): Promise<boolean> {
    if (!isQualifyingPaidCutIn(priceFen, this.deps.config.paidCutInMinFen)) return false
    return this.serialMutex.runExclusive(async () => {
      const targetIndex = this.pendingItems.findIndex(
        (item) => !item.isIdle && item.userId === userId,
      )
      if (targetIndex < 0) return false
      const target = this.pendingItems[targetIndex]
      if (target === undefined) return false

      const boostedPriority = Math.max(
        target.priority,
        computeQueuePriority({ priceFen, guardLevel }, this.deps.config),
      )
      this.pendingItems[targetIndex] = Object.freeze({ ...target, priority: boostedPriority })
      this.pendingItems.sort(compareQueueOrder)
      await this.persistPendingOrderingLocked()
      this.emitSnapshot()
      return true
    })
  }

  /**
   * Remove a queue item by ID from pending queue or skip it cleanly if currently playing.
   *
   * @param queueItemId - Queue item ID.
   * @returns `true` if an item was removed.
   */
  async remove(queueItemId: string): Promise<boolean> {
    return this.serialMutex.runExclusive(async () => {
      if (this.currentItem?.id === queueItemId) {
        await this.stopCurrentLocked(JukeboxPlayStatus.SKIPPED, REASON_SKIPPED)
        await this.advanceQueueLocked()
        return true
      }
      const index = this.pendingItems.findIndex((item) => item.id === queueItemId)
      if (index < 0) return false
      this.pendingItems.splice(index, 1)
      await this.deleteQueueRow(queueItemId)
      this.emitSnapshot()
      return true
    })
  }

  /**
   * Cancel the most recently requested pending item belonging to `userId`.
   *
   * @param userId - Requesting user's unified ID.
   * @returns Cancelled {@link JukeboxQueueItem}, or `null` if the user has no pending requests.
   */
  async cancelOwnLatest(userId: string): Promise<JukeboxQueueItem | null> {
    return this.serialMutex.runExclusive(async () => {
      const latestIndex = this.findLatestUserPendingIndex(userId)
      if (latestIndex < 0) return null
      const [removed] = this.pendingItems.splice(latestIndex, 1)
      if (removed === undefined) return null
      await this.deleteQueueRow(removed.id)
      this.emitSnapshot()
      return removed
    })
  }

  /**
   * Reorder pending queue items to match `orderedIds` and persist updated `position` values.
   *
   * @param orderedIds - Desired ordering of pending queue item IDs.
   */
  async reorder(orderedIds: readonly string[]): Promise<void> {
    await this.serialMutex.runExclusive(async () => {
      const byId = new Map(this.pendingItems.map((item) => [item.id, item]))
      const reordered: JukeboxQueueItem[] = []
      const seen = new Set<string>()

      for (const id of orderedIds) {
        const item = byId.get(id)
        if (item !== undefined && !seen.has(id)) {
          seen.add(id)
          reordered.push(item)
        }
      }
      for (const item of this.pendingItems) {
        if (!seen.has(item.id)) reordered.push(item)
      }

      this.pendingItems = reordered.map((item, idx) =>
        Object.freeze({ ...item, priority: 0, position: idx + 1 }),
      )
      this.nextPosition = this.computeNextPositionSeed()
      await this.persistPendingOrderingLocked()
      this.emitSnapshot()
    })
  }

  /**
   * Clear all pending items from memory and `jukebox__queue`.
   */
  async clearQueue(): Promise<void> {
    await this.serialMutex.runExclusive(async () => {
      this.pendingItems = []
      if (this.deps.config.persistQueue) {
        await asJukeboxDb(this.deps.db.kysely)
          .deleteFrom('jukebox__queue')
          .where('state', '=', JukeboxQueueItemState.PENDING)
          .execute()
      }
      this.emitSnapshot()
    })
  }

  /** Pause playback on the `music` audio bus. */
  async pause(): Promise<void> {
    await this.serialMutex.runExclusive(async () => {
      if (this.currentItem === null || this.isPaused) return
      await this.deps.audio.pause(MUSIC_CHANNEL)
      this.isPaused = true
      this.clearMaxDurationTimer()
      await this.syncNowPlayingSafely()
      this.emitSnapshot()
    })
  }

  /** Resume paused playback on the `music` audio bus. */
  async resume(): Promise<void> {
    await this.serialMutex.runExclusive(async () => {
      if (this.currentItem === null || !this.isPaused) return
      await this.deps.audio.resume(MUSIC_CHANNEL)
      this.isPaused = false
      this.armMaxDurationTimer(this.currentItem, this.lastKnownPositionMs)
      await this.syncNowPlayingSafely()
      this.emitSnapshot()
    })
  }

  /**
   * Purge any queued or playing tracks matched by a newly added blacklist rule.
   *
   * @param rule - Newly persisted {@link JukeboxBlockRule}.
   * @returns Number of removed pending/playing items.
   */
  async purgeItemsMatchingRule(rule: JukeboxBlockRule): Promise<number> {
    return this.serialMutex.runExclusive(async () => {
      let removedCount = 0
      const surviving: JukeboxQueueItem[] = []
      for (const item of this.pendingItems) {
        if (findPostResolveBlockMatch(item, [rule]) !== null) {
          removedCount += 1
          await this.deleteQueueRow(item.id)
        } else {
          surviving.push(item)
        }
      }
      this.pendingItems = surviving

      const isCurrentBlocked =
        this.currentItem !== null && findPostResolveBlockMatch(this.currentItem, [rule]) !== null
      if (isCurrentBlocked) {
        removedCount += 1
        await this.stopCurrentLocked(JukeboxPlayStatus.SKIPPED, REASON_BLOCKED)
        await this.advanceQueueLocked()
      } else if (removedCount > 0) {
        this.emitSnapshot()
      }
      return removedCount
    })
  }

  /**
   * Handle `audio/progress` notifications to keep resume cursor fresh for crash recovery.
   *
   * @param event - Progress event emitted by `ctx.audio`.
   */
  handleAudioProgress(event: AudioProgressEventLike): void {
    if (event.channel !== MUSIC_CHANNEL || this.currentItem === null) return
    if (event.positionMs >= 0) this.lastKnownPositionMs = event.positionMs
  }

  /**
   * Handle `audio/ended` notifications for the `music` bus and automatically advance the queue.
   *
   * @param event - End-of-playback event emitted by `ctx.audio`.
   */
  async handleAudioEnded(event: AudioEndedEventLike): Promise<void> {
    if (event.channel !== MUSIC_CHANNEL || this.isDisposed) return
    await this.serialMutex.runExclusive(async () => {
      if (
        (event.reason === AUDIO_REASON_STOPPED && this.shouldSuppressStoppedUrl(event.url)) ||
        this.currentItem === null ||
        (event.url.length > 0 &&
          this.activeStreamUrl.length > 0 &&
          event.url !== this.activeStreamUrl)
      ) {
        return
      }
      if (this.isExecutorOffline) {
        this.interruptedState = {
          item: this.currentItem,
          resumePositionMs: this.lastKnownPositionMs,
        }
        return
      }

      const status =
        event.reason === AUDIO_REASON_ERROR ? JukeboxPlayStatus.FAILED : JukeboxPlayStatus.COMPLETED
      const reason =
        event.reason === AUDIO_REASON_ERROR ? (event.error ?? REASON_AUDIO_ERROR) : REASON_COMPLETED
      await this.finalizeActiveTrackLocked(status, reason)
      await this.advanceQueueLocked()
    })
  }

  /**
   * Handle `audio/executor-state` transitions to self-heal playback after executor crashes.
   *
   * @param event - Executor lifecycle state event emitted by `ctx.audio`.
   */
  async handleExecutorStateChange(event: AudioExecutorStateEventLike): Promise<void> {
    if (this.isDisposed) return
    await this.serialMutex.runExclusive(async () => {
      if (isOfflineExecutorState(event.state)) {
        this.isExecutorOffline = true
        this.clearMaxDurationTimer()
        if (this.currentItem !== null && this.interruptedState === null) {
          this.interruptedState = {
            item: this.currentItem,
            resumePositionMs: this.lastKnownPositionMs,
          }
        }
        return
      }

      if (event.state !== EXECUTOR_STATE_ONLINE) return
      this.isExecutorOffline = false

      if (this.interruptedState !== null) {
        const toResume = this.interruptedState
        this.interruptedState = null
        await this.resumeInterruptedTrackLocked(toResume)
        return
      }
      if (this.currentItem === null) {
        await this.advanceQueueLocked()
      }
    })
  }

  /** Release timers and prevent further background playback actions on service teardown. */
  dispose(): void {
    this.isDisposed = true
    this.clearMaxDurationTimer()
    this.deps.nowPlayingWriter.dispose()
    this.voteSkipVoters.clear()
    this.idleRound = null
  }

  /**
   * Stop scheduling new queue operations and wait for any in-flight queue transition and
   * `now-playing` disk write to settle before completing fiber teardown.
   */
  async drainAndDispose(): Promise<void> {
    this.dispose()
    await this.serialMutex.runExclusive(async () => {})
    await this.deps.nowPlayingWriter.drainAndDispose()
  }

  /**
   * Invalidate the cached idle-playlist shuffle round after any playlist mutation so the
   * next idle selection reflects updated playlists, tracks, or loop modes immediately.
   */
  invalidateIdleRotation(): void {
    this.idleRound = null
  }

  /**
   * Kick off idle-playlist playback immediately if idle mode is enabled, audio is online,
   * nothing is currently playing, and the user queue is empty.
   */
  async tryStartIdleIfIdle(): Promise<void> {
    if (!this.deps.config.idleEnabled || this.isDisposed) return
    await this.serialMutex.runExclusive(async () => {
      if (this.currentItem === null && this.pendingItems.length === 0 && !this.isExecutorOffline) {
        await this.advanceQueueLocked()
      }
    })
  }

  /**
   * Resolve a song query, song ID, `local:<path>`, or official HTTPS URL into a canonical
   * {@link JukeboxTrack} using the jukebox's SSRF-protected source adapters and blacklist checks.
   *
   * @param query - Song title, artist, ID, `local:<path>`, or official HTTPS URL.
   * @param source - Optional explicit source override.
   * @returns Resolved canonical {@link JukeboxTrack}.
   */
  async resolveTrack(query: string, source?: MusicSourceKind): Promise<JukeboxTrack> {
    return this.resolveAndCheckTrack({
      queryOrTrack: query,
      userId: IDLE_USER_ID,
      userName: IDLE_USER_NAME,
      source,
    })
  }

  private async resolveAndCheckTrack(params: JukeboxEnqueueParams): Promise<JukeboxTrack> {
    const enabledRules = await this.deps.blacklistStore.listEnabledRules()
    if (typeof params.queryOrTrack !== 'string') {
      const directMatch = findPostResolveBlockMatch(params.queryOrTrack, enabledRules)
      if (directMatch !== null) throwBlockedTrackError(directMatch, BLOCK_STAGE_POST_RESOLVE)
      return params.queryOrTrack
    }

    const rawQuery = params.queryOrTrack.trim()
    if (rawQuery.length === 0) {
      throw createJukeboxError({
        code: JukeboxErrorCode.INVALID_INPUT,
        message: 'Song request query must be non-empty',
      })
    }

    const sourceCtx = this.deps.getSourceContext()
    const localPrefixedPath = extractLocalPrefixedPath(rawQuery)
    const validatedUrlRef =
      localPrefixedPath === null && isUrlLikeQuery(rawQuery)
        ? await parseAndValidateSongUrl(rawQuery, this.deps.adapters, sourceCtx)
        : null
    const preResolveRef =
      localPrefixedPath !== null
        ? { source: MusicSourceKind.LOCAL, songId: localPrefixedPath }
        : validatedUrlRef

    const preMatch = findPreResolveBlockMatch(rawQuery, enabledRules, preResolveRef)
    if (preMatch !== null) throwBlockedTrackError(preMatch, BLOCK_STAGE_PRE_RESOLVE)

    const orderedSources = this.resolveOrderedSources(params.source)
    const resolvedTrack = await resolveTrackFromQuery(
      rawQuery,
      orderedSources,
      this.deps.adapters,
      sourceCtx,
      undefined,
      validatedUrlRef,
    )

    const postMatch = findPostResolveBlockMatch(resolvedTrack, enabledRules)
    if (postMatch !== null) throwBlockedTrackError(postMatch, BLOCK_STAGE_POST_RESOLVE)
    return resolvedTrack
  }

  private resolveOrderedSources(explicitSource?: MusicSourceKind): readonly MusicSourceKind[] {
    const enabled = this.deps.config.enabledSources
    if (explicitSource !== undefined) {
      if (!enabled.includes(explicitSource)) {
        throw createJukeboxError({
          code: JukeboxErrorCode.SOURCE_DISABLED,
          message: `Music source "${explicitSource}" is disabled in jukebox config`,
          details: { source: explicitSource },
        })
      }
      return [explicitSource]
    }

    const defaultSource = this.deps.config.defaultSource
    if (enabled.includes(defaultSource)) {
      return [defaultSource, ...enabled.filter((item) => item !== defaultSource)]
    }
    return enabled
  }

  private assertQueueLimitsAndCooldown(params: JukeboxEnqueueParams, track: JukeboxTrack): void {
    const maxDurationMs = this.deps.config.maxDurationSec * MS_PER_SECOND
    if (track.durationMs > maxDurationMs) {
      throw createJukeboxError({
        code: JukeboxErrorCode.DURATION_EXCEEDED,
        message: `Track duration exceeds maximum limit of ${String(this.deps.config.maxDurationSec)}s`,
        details: { durationMs: track.durationMs, maxDurationMs },
      })
    }

    if (this.pendingItems.length >= this.deps.config.maxQueueLength) {
      throw createJukeboxError({
        code: JukeboxErrorCode.QUEUE_FULL,
        message: `Jukebox queue is full (max ${String(this.deps.config.maxQueueLength)})`,
      })
    }

    const isPaidCutIn = isQualifyingPaidCutIn(
      params.priceFen ?? 0,
      this.deps.config.paidCutInMinFen,
    )
    if (params.isPrivileged === true || isPaidCutIn) return

    const userPendingCount = this.pendingItems.filter(
      (item) => !item.isIdle && item.userId === params.userId,
    ).length
    if (userPendingCount >= this.deps.config.maxPerUser) {
      throw createJukeboxError({
        code: JukeboxErrorCode.USER_LIMIT_EXCEEDED,
        message: `User has reached the maximum pending limit (${String(this.deps.config.maxPerUser)})`,
        details: { userId: params.userId, maxPerUser: this.deps.config.maxPerUser },
      })
    }

    const cooldownMs = this.deps.config.userCooldownSec * MS_PER_SECOND
    const lastRequestAt = this.lastRequestAtByUser.get(params.userId)
    if (cooldownMs > 0 && lastRequestAt !== undefined) {
      const elapsedMs = this.now() - lastRequestAt
      if (elapsedMs < cooldownMs) {
        const remainingSec = Math.ceil((cooldownMs - elapsedMs) / MS_PER_SECOND)
        throw createJukeboxError({
          code: JukeboxErrorCode.COOLDOWN_ACTIVE,
          message: `Please wait ${String(remainingSec)}s before requesting another song`,
          details: { remainingSec },
        })
      }
    }
  }

  private async advanceQueueLocked(): Promise<void> {
    if (this.isDisposed || this.isExecutorOffline || this.currentItem !== null) return

    let failureCount = 0
    while (failureCount < MAX_CONSECUTIVE_PLAY_FAILURES && !this.isDisposed) {
      const nextItem = await this.dequeueNextPlayableLocked()
      if (nextItem === null) {
        await this.syncNowPlayingSafely()
        this.emitSnapshot()
        return
      }

      const outcome = await this.startPlaybackLocked(nextItem, 0)
      if (
        outcome.status === PlaybackStartStatus.STARTED ||
        outcome.status === PlaybackStartStatus.OFFLINE
      ) {
        return
      }
      failureCount += 1
    }
    await this.syncNowPlayingSafely()
    this.emitSnapshot()
  }

  private async dequeueNextPlayableLocked(): Promise<JukeboxQueueItem | null> {
    const nextPending = this.pendingItems.shift()
    if (nextPending !== undefined) return nextPending
    if (!this.deps.config.idleEnabled) return null
    return this.selectNextIdleTrackLocked()
  }

  private async loadIdlePlaylistSlicesLocked(): Promise<{
    readonly slices: readonly IdlePlaylistSlice[]
    readonly signature: string
  }> {
    const db = asJukeboxDb(this.deps.db.kysely)
    const playlists = await db
      .selectFrom('jukebox__playlists')
      .selectAll()
      .where('kind', '=', JukeboxPlaylistKind.IDLE)
      .where('enabled', '=', SQLITE_BOOL_TRUE)
      .orderBy('sort_order', 'asc')
      .orderBy('created_at', 'asc')
      .execute()
    if (playlists.length === 0) return { slices: [], signature: '' }

    const enabledRules = await this.deps.blacklistStore.listEnabledRules()
    const slices: IdlePlaylistSlice[] = []
    const signatureParts: string[] = []

    for (const rawPlaylist of playlists) {
      const playlist = mapPlaylistRow(rawPlaylist)
      const rawItems = await db
        .selectFrom('jukebox__playlist_items')
        .selectAll()
        .where('playlist_id', '=', playlist.id)
        .orderBy('position', 'asc')
        .orderBy('added_at', 'asc')
        .execute()
      const unblocked = rawItems
        .map(mapPlaylistItemRow)
        .filter((entry) => findPostResolveBlockMatch(entry, enabledRules) === null)
      if (unblocked.length === 0) continue

      slices.push({
        id: playlist.id,
        loopMode: playlist.loopMode,
        tracks: unblocked,
      })
      const itemIds = unblocked
        .map((entry) => `${entry.id}:${entry.source}:${entry.songId}`)
        .join(',')
      signatureParts.push(
        `${playlist.id}|${playlist.loopMode}|${String(playlist.sortOrder)}|${itemIds}`,
      )
    }

    return { slices, signature: signatureParts.join(';') }
  }

  private buildNextIdleRound(
    slices: readonly IdlePlaylistSlice[],
    signature: string,
  ): IdleRotationRound {
    const roundTracks: JukeboxTrack[] = []
    let isFirstSliceShuffle = false

    for (const [sliceIndex, slice] of slices.entries()) {
      if (sliceIndex === 0 && slice.loopMode === JukeboxPlaylistLoopMode.SHUFFLE) {
        isFirstSliceShuffle = true
      }
      const ordered =
        slice.loopMode === JukeboxPlaylistLoopMode.SHUFFLE
          ? shuffleTracks(slice.tracks, this.randomFn)
          : [...slice.tracks]
      roundTracks.push(...ordered)
    }

    if (isFirstSliceShuffle) {
      this.avoidBackToBackIdleRepeat(roundTracks)
    }

    return {
      signature,
      tracks: Object.freeze(roundTracks),
      cursor: 0,
    }
  }

  private avoidBackToBackIdleRepeat(roundTracks: JukeboxTrack[]): void {
    const firstTrack = roundTracks[0]
    if (
      roundTracks.length <= 1 ||
      this.lastIdleTrackKey === null ||
      firstTrack === undefined ||
      buildTrackKey(firstTrack) !== this.lastIdleTrackKey
    ) {
      return
    }
    const swapIndex = roundTracks.findIndex(
      (candidate, idx) => idx > 0 && buildTrackKey(candidate) !== this.lastIdleTrackKey,
    )
    if (swapIndex <= 0) return
    const swapTrack = roundTracks[swapIndex]
    if (swapTrack === undefined) return
    roundTracks[0] = swapTrack
    roundTracks[swapIndex] = firstTrack
  }

  private async selectNextIdleTrackLocked(): Promise<JukeboxQueueItem | null> {
    const { slices, signature } = await this.loadIdlePlaylistSlicesLocked()
    if (slices.length === 0) {
      this.idleRound = null
      return null
    }

    if (
      this.idleRound === null ||
      this.idleRound.signature !== signature ||
      this.idleRound.cursor >= this.idleRound.tracks.length
    ) {
      this.idleRound = this.buildNextIdleRound(slices, signature)
    }

    const chosen = this.idleRound.tracks[this.idleRound.cursor]
    this.idleRound.cursor += 1
    if (chosen === undefined) return null
    this.lastIdleTrackKey = buildTrackKey(chosen)

    const idleItem: JukeboxQueueItem = Object.freeze({
      source: chosen.source,
      songId: chosen.songId,
      title: chosen.title,
      artist: chosen.artist,
      album: chosen.album,
      durationMs: chosen.durationMs,
      coverUrl: chosen.coverUrl,
      id: randomUUID(),
      position: this.nextPosition,
      userId: IDLE_USER_ID,
      viewerNo: null,
      userName: IDLE_USER_NAME,
      isIdle: true,
      priority: 0,
      requestedAt: this.now(),
      state: JukeboxQueueItemState.PENDING,
    })
    this.nextPosition += 1
    await this.persistQueueRow(idleItem)
    return idleItem
  }

  private async startPlaybackLocked(
    item: JukeboxQueueItem,
    positionMs: number,
  ): Promise<PlaybackStartOutcome> {
    const playingItem: JukeboxQueueItem = Object.freeze({
      ...item,
      state: JukeboxQueueItemState.PLAYING,
    })
    const startedAt = this.now()
    const stream = await this.resolvePlayableStreamSafe(playingItem)
    if (stream === null) {
      await this.recordImmediateFailureLocked(
        playingItem,
        startedAt,
        REASON_STREAM_RESOLUTION_FAILED,
      )
      return {
        status: PlaybackStartStatus.FAILED,
        reason: REASON_STREAM_RESOLUTION_FAILED,
      }
    }

    const dispatchOutcome = await this.dispatchAudioPlayLocked(
      playingItem,
      stream,
      positionMs,
      startedAt,
    )
    if (dispatchOutcome.status !== PlaybackStartStatus.STARTED) return dispatchOutcome

    const historyId = randomUUID()
    this.currentItem = playingItem
    this.activeHistoryId = historyId
    this.activeStartedAt = startedAt
    this.activeStreamUrl = stream.url
    await this.persistPlayingStateLocked(playingItem, historyId, startedAt)
    this.armMaxDurationTimer(playingItem, positionMs)
    await this.syncNowPlayingSafely()
    this.deps.onTrackStarted(playingItem)
    this.emitSnapshot()
    return { status: PlaybackStartStatus.STARTED }
  }

  private async dispatchAudioPlayLocked(
    playingItem: JukeboxQueueItem,
    stream: ResolvedAudioStream,
    positionMs: number,
    startedAt: number,
  ): Promise<PlaybackStartOutcome> {
    this.playbackGeneration += 1
    this.voteSkipVoters.clear()
    this.isPaused = false
    this.lastKnownPositionMs = positionMs

    try {
      await this.deps.audio.play({
        channel: MUSIC_CHANNEL,
        url: stream.url,
        format: stream.format,
        title: playingItem.title,
        headers: stream.headers,
        positionMs: positionMs > 0 ? positionMs : undefined,
      })
      return { status: PlaybackStartStatus.STARTED }
    } catch (error: unknown) {
      if (!this.deps.audio.connected) {
        this.isExecutorOffline = true
        this.interruptedState = { item: playingItem, resumePositionMs: positionMs }
        return { status: PlaybackStartStatus.OFFLINE }
      }
      this.deps.onWarning('audio.play failed for jukebox track', {
        songId: playingItem.songId,
        error: formatErrorMessage(error),
      })
      await this.recordImmediateFailureLocked(playingItem, startedAt, REASON_AUDIO_ERROR)
      return { status: PlaybackStartStatus.FAILED, reason: REASON_AUDIO_ERROR }
    }
  }

  private async resumeInterruptedTrackLocked(state: InterruptedPlaybackState): Promise<void> {
    if (this.activeHistoryId === null) {
      await this.startPlaybackLocked(state.item, state.resumePositionMs)
      return
    }

    const stream = await this.resolvePlayableStreamSafe(state.item)
    if (stream === null) {
      await this.finalizeActiveTrackLocked(JukeboxPlayStatus.FAILED, REASON_RECONNECT_STREAM_FAILED)
      await this.advanceQueueLocked()
      return
    }

    this.playbackGeneration += 1
    try {
      await this.deps.audio.play({
        channel: MUSIC_CHANNEL,
        url: stream.url,
        format: stream.format,
        title: state.item.title,
        headers: stream.headers,
        positionMs: state.resumePositionMs > 0 ? state.resumePositionMs : undefined,
      })
      this.currentItem = state.item
      this.activeStreamUrl = stream.url
      this.isPaused = false
      this.armMaxDurationTimer(state.item, state.resumePositionMs)
      await this.syncNowPlayingSafely()
      this.emitSnapshot()
    } catch (error: unknown) {
      if (!this.deps.audio.connected) {
        this.isExecutorOffline = true
        this.interruptedState = state
        return
      }
      this.deps.onWarning('failed to resume interrupted jukebox track after reconnect', {
        songId: state.item.songId,
        error: formatErrorMessage(error),
      })
      await this.finalizeActiveTrackLocked(JukeboxPlayStatus.FAILED, REASON_AUDIO_ERROR)
      await this.advanceQueueLocked()
    }
  }

  private findLatestUserPendingIndex(userId: string): number {
    let latestIndex = -1
    let latestRequestedAt = -1
    for (let idx = 0; idx < this.pendingItems.length; idx += 1) {
      const item = this.pendingItems[idx]
      if (
        item === undefined ||
        item.isIdle ||
        item.userId !== userId ||
        item.requestedAt < latestRequestedAt
      ) {
        continue
      }
      latestRequestedAt = item.requestedAt
      latestIndex = idx
    }
    return latestIndex
  }

  private recordUserRequestTimestamp(userId: string, nowMs: number): void {
    const cooldownMs = this.deps.config.userCooldownSec * MS_PER_SECOND
    if (cooldownMs > 0) {
      for (const [trackedUserId, timestamp] of this.lastRequestAtByUser) {
        if (nowMs - timestamp >= cooldownMs) {
          this.lastRequestAtByUser.delete(trackedUserId)
        }
      }
    }
    this.lastRequestAtByUser.delete(userId)
    this.lastRequestAtByUser.set(userId, nowMs)
    while (this.lastRequestAtByUser.size > MAX_TRACKED_COOLDOWN_USERS) {
      const oldestUserId = this.lastRequestAtByUser.keys().next().value
      if (oldestUserId === undefined) break
      this.lastRequestAtByUser.delete(oldestUserId)
    }
  }

  private recordSuppressedStopUrl(url: string): void {
    this.suppressedStopUrls.push(url)
    if (this.suppressedStopUrls.length > MAX_SUPPRESSED_STOP_URLS) {
      this.suppressedStopUrls.splice(0, this.suppressedStopUrls.length - MAX_SUPPRESSED_STOP_URLS)
    }
  }

  private shouldSuppressStoppedUrl(url: string): boolean {
    if (this.suppressedStopUrls.length === 0) return false
    const matchIndex = url.length > 0 ? this.suppressedStopUrls.indexOf(url) : 0
    if (matchIndex < 0) return false
    this.suppressedStopUrls.splice(matchIndex, 1)
    return true
  }

  private async resolvePlayableStreamSafe(
    item: JukeboxQueueItem,
  ): Promise<ResolvedAudioStream | null> {
    try {
      return await this.deps.adapters[item.source].resolveStream(item, this.deps.getSourceContext())
    } catch (error: unknown) {
      this.deps.onWarning('failed to resolve playable audio stream', {
        source: item.source,
        songId: item.songId,
        error: formatErrorMessage(error),
      })
      return null
    }
  }

  private async stopCurrentLocked(status: JukeboxPlayStatus, reason: string): Promise<void> {
    if (this.currentItem === null) return
    this.recordSuppressedStopUrl(this.activeStreamUrl)
    this.interruptedState = null
    this.clearMaxDurationTimer()
    if (this.deps.audio.connected) {
      await this.deps.audio.stop(MUSIC_CHANNEL).catch(() => {})
    }
    await this.finalizeActiveTrackLocked(status, reason)
  }

  private async finalizeActiveTrackLocked(
    status: JukeboxPlayStatus,
    reason: string,
  ): Promise<void> {
    const finishedItem = this.currentItem
    const historyId = this.activeHistoryId
    const startedAt = this.activeStartedAt
    const endedAt = this.now()

    this.clearMaxDurationTimer()
    this.currentItem = null
    this.activeHistoryId = null
    this.activeStartedAt = 0
    this.activeStreamUrl = ''
    this.lastKnownPositionMs = 0
    this.isPaused = false
    this.voteSkipVoters.clear()

    if (finishedItem === null) return
    await this.deleteQueueRow(finishedItem.id)
    if (historyId !== null) {
      await asJukeboxDb(this.deps.db.kysely)
        .updateTable('jukebox__play_history')
        .set({
          ended_at: endedAt,
          played_ms: Math.max(0, endedAt - startedAt),
          status,
          reason,
        })
        .where('id', '=', historyId)
        .execute()
    }
  }

  private buildPlayHistoryInsertRow(
    item: JukeboxQueueItem,
    fields: {
      readonly id: string
      readonly startedAt: number
      readonly endedAt: number | null
      readonly status: JukeboxPlayStatus
      readonly reason: string
    },
  ) {
    return {
      id: fields.id,
      queue_item_id: item.id,
      live_session_id: this.deps.getActiveLiveSessionId(),
      source: item.source,
      song_id: item.songId,
      title: item.title,
      artist: item.artist,
      album: item.album,
      duration_ms: item.durationMs,
      cover_url: item.coverUrl,
      user_id: item.userId,
      viewer_no: item.viewerNo,
      user_name: item.userName,
      is_idle: item.isIdle ? SQLITE_BOOL_TRUE : SQLITE_BOOL_FALSE,
      requested_at: item.requestedAt,
      started_at: fields.startedAt,
      ended_at: fields.endedAt,
      played_ms: 0,
      status: fields.status,
      reason: fields.reason,
    }
  }

  private async recordImmediateFailureLocked(
    item: JukeboxQueueItem,
    startedAt: number,
    reason: string,
  ): Promise<void> {
    await this.deleteQueueRow(item.id)
    await asJukeboxDb(this.deps.db.kysely)
      .insertInto('jukebox__play_history')
      .values(
        this.buildPlayHistoryInsertRow(item, {
          id: randomUUID(),
          startedAt,
          endedAt: this.now(),
          status: JukeboxPlayStatus.FAILED,
          reason,
        }),
      )
      .execute()
  }

  private async persistPlayingStateLocked(
    item: JukeboxQueueItem,
    historyId: string,
    startedAt: number,
  ): Promise<void> {
    await this.deps.db.transaction(async (rawTrx) => {
      const trx = asJukeboxDb(rawTrx)
      if (this.deps.config.persistQueue) {
        await trx
          .updateTable('jukebox__queue')
          .set({ state: JukeboxQueueItemState.PLAYING, updated_at: startedAt })
          .where('id', '=', item.id)
          .execute()
      }
      await trx
        .insertInto('jukebox__play_history')
        .values(
          this.buildPlayHistoryInsertRow(item, {
            id: historyId,
            startedAt,
            endedAt: null,
            status: JukeboxPlayStatus.PLAYING,
            reason: '',
          }),
        )
        .execute()
    })
  }

  private async persistQueueRow(item: JukeboxQueueItem): Promise<void> {
    if (!this.deps.config.persistQueue) return
    await asJukeboxDb(this.deps.db.kysely)
      .insertInto('jukebox__queue')
      .values(toQueueInsertRow(item))
      .execute()
  }

  private async deleteQueueRow(queueItemId: string): Promise<void> {
    if (!this.deps.config.persistQueue) return
    await asJukeboxDb(this.deps.db.kysely)
      .deleteFrom('jukebox__queue')
      .where('id', '=', queueItemId)
      .execute()
  }

  private async persistPendingOrderingLocked(): Promise<void> {
    if (!this.deps.config.persistQueue) return
    const updatedAt = this.now()
    await this.deps.db.transaction(async (rawTrx) => {
      const trx = asJukeboxDb(rawTrx)
      for (const item of this.pendingItems) {
        await trx
          .updateTable('jukebox__queue')
          .set({ priority: item.priority, position: item.position, updated_at: updatedAt })
          .where('id', '=', item.id)
          .execute()
      }
    })
  }

  private armMaxDurationTimer(item: JukeboxQueueItem, elapsedMs: number): void {
    this.clearMaxDurationTimer()
    const maxDurationMs = this.deps.config.maxDurationSec * MS_PER_SECOND
    const remainingMs = Math.max(1, maxDurationMs - elapsedMs)
    const generation = this.playbackGeneration

    this.maxDurationTimer = setTimeout(() => {
      if (
        this.isDisposed ||
        this.playbackGeneration !== generation ||
        this.currentItem?.id !== item.id
      ) {
        return
      }
      void this.skip(REASON_MAX_DURATION).catch((error: unknown) => {
        this.deps.onWarning('maxDuration auto-skip failed', {
          error: formatErrorMessage(error),
        })
      })
    }, remainingMs)
    this.maxDurationTimer.unref?.()
  }

  private clearMaxDurationTimer(): void {
    if (this.maxDurationTimer === null) return
    clearTimeout(this.maxDurationTimer)
    this.maxDurationTimer = null
  }

  private computeNextPositionSeed(): number {
    let maxPos = 0
    for (const item of this.pendingItems) {
      if (item.position > maxPos) maxPos = item.position
    }
    return maxPos + 1
  }

  private async syncNowPlayingSafely(): Promise<void> {
    try {
      await this.deps.nowPlayingWriter.writeState(this.currentItem, this.isPaused)
    } catch (error: unknown) {
      this.deps.onWarning('failed to atomically write now-playing file', {
        error: formatErrorMessage(error),
      })
    }
  }

  private emitSnapshot(): void {
    this.deps.onQueueChanged(this.getSnapshot())
  }
}

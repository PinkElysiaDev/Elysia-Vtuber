/**
 * Sliding-window gift combo aggregator (`GiftComboTracker` / `trackGiftCombo`) merging
 * rapid consecutive `(roomId, userId, giftId, comboId)` gifts into one emitted `bililive/gift`.
 */

import { type BililiveGiftEvent, DEFAULT_COMBO_WINDOW_MS } from './config.ts'

/** Default maximum hold time in milliseconds before a continuously extended combo force-flushes. */
export const DEFAULT_MAX_COMBO_HOLD_MS = 30_000

/** Default upper ceiling on concurrently tracked pending combo buckets. */
export const DEFAULT_MAX_PENDING_COMBOS = 1_024

const COMBO_KEY_DELIMITER = ':'

/**
 * Callback invoked once a combo bucket settles or a non-combo gift arrives.
 */
export type GiftComboEmitHandler = (event: BililiveGiftEvent) => void

/**
 * Options configuring a {@link GiftComboTracker} instance.
 */
export interface GiftComboTrackerOptions {
  /** Sliding idle window in milliseconds after the latest gift in a combo (defaults to `1500ms`). */
  readonly comboWindowMs?: number
  /** Maximum total hold duration in milliseconds before force-flushing (defaults to `30_000ms`). */
  readonly maxHoldMs?: number
  /** Upper limit on concurrently tracked combo buckets (defaults to `1024`). */
  readonly maxPendingCombos?: number
  /** Injectable wall-clock function returning UTC milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
  /** Handler invoked when an aggregated gift event is ready to emit. */
  readonly onEmit: GiftComboEmitHandler
}

/**
 * Per-event tracking options accepted by {@link GiftComboTracker.track} and {@link trackGiftCombo}.
 */
export interface TrackGiftComboOptions {
  /**
   * When `true`, incoming `count` and `priceFen` represent cumulative server-side totals
   * (such as Web `COMBO_SEND`) rather than incremental deltas (such as `SEND_GIFT`).
   */
  readonly isCumulative?: boolean
}

interface PendingGiftBucket {
  readonly key: string
  readonly firstSeenAt: number
  event: BililiveGiftEvent
  timer: ReturnType<typeof setTimeout>
}

/**
 * Compute the canonical deduplication bucket key `(roomId, userId, giftId, comboId)`
 * for a gift carrying a non-empty `comboId`, or `null` for standalone non-combo gifts.
 *
 * @param event - Incoming normalized gift event.
 * @returns Escaped composite key or `null` when `comboId` is absent/empty.
 */
export function buildGiftComboKey(event: BililiveGiftEvent): string | null {
  const comboId = event.comboId?.trim()
  if (comboId === undefined || comboId.length === 0) return null
  return [
    encodeURIComponent(event.roomId),
    encodeURIComponent(event.viewer.userId),
    String(event.giftId),
    encodeURIComponent(comboId),
  ].join(COMBO_KEY_DELIMITER)
}

function mergeGiftEvent(
  existing: BililiveGiftEvent,
  incoming: BililiveGiftEvent,
  isCumulative: boolean,
): BililiveGiftEvent {
  const nextCount = isCumulative
    ? Math.max(existing.count, incoming.count)
    : existing.count + incoming.count
  const nextPriceFen = isCumulative
    ? Math.max(existing.priceFen, incoming.priceFen)
    : existing.priceFen + incoming.priceFen

  return Object.freeze({
    eventId: existing.eventId,
    roomId: existing.roomId,
    sessionId: incoming.sessionId ?? existing.sessionId,
    timestamp: Math.max(existing.timestamp, incoming.timestamp),
    viewer: incoming.viewer,
    giftId: existing.giftId,
    giftName: incoming.giftName.length > 0 ? incoming.giftName : existing.giftName,
    count: nextCount,
    paid: existing.paid || incoming.paid,
    priceFen: nextPriceFen,
    comboId: existing.comboId,
  })
}

/**
 * Sliding-window gift combo tracker collapsing rapid gifts sharing
 * `(roomId, viewer.userId, giftId, comboId)` into a single aggregated {@link BililiveGiftEvent}.
 */
export class GiftComboTracker {
  private readonly comboWindowMs: number
  private readonly maxHoldMs: number
  private readonly maxPendingCombos: number
  private readonly now: () => number
  private readonly onEmit: GiftComboEmitHandler
  private readonly buckets = new Map<string, PendingGiftBucket>()

  /**
   * Construct a {@link GiftComboTracker}.
   *
   * @param options - Window duration, bounds, clock, and emission callback.
   */
  constructor(options: GiftComboTrackerOptions) {
    this.comboWindowMs = options.comboWindowMs ?? DEFAULT_COMBO_WINDOW_MS
    this.maxHoldMs = options.maxHoldMs ?? DEFAULT_MAX_COMBO_HOLD_MS
    this.maxPendingCombos = options.maxPendingCombos ?? DEFAULT_MAX_PENDING_COMBOS
    this.now = options.now ?? (() => Date.now())
    this.onEmit = options.onEmit
  }

  /** Number of combo buckets currently awaiting window expiration. */
  get pendingCount(): number {
    return this.buckets.size
  }

  /**
   * Feed an incoming normalized gift event into the sliding-window aggregator.
   *
   * Gifts without a `comboId` are emitted synchronously without window delay.
   *
   * @param event - Incoming normalized {@link BililiveGiftEvent}.
   * @param options - Optional cumulative-mode flag.
   */
  track(event: BililiveGiftEvent, options: TrackGiftComboOptions = {}): void {
    const key = buildGiftComboKey(event)
    if (key === null) {
      this.onEmit(event)
      return
    }

    const currentMs = this.now()
    const existing = this.buckets.get(key)
    if (existing !== undefined) {
      this.updateExistingBucket(existing, event, options.isCumulative === true, currentMs)
      return
    }

    if (this.buckets.size >= this.maxPendingCombos) {
      this.flushOldestBucket()
    }
    this.createBucket(key, event, currentMs)
  }

  /**
   * Immediately emit all pending aggregated gift combos and cancel their timers.
   */
  flushAll(): void {
    for (const key of [...this.buckets.keys()]) {
      this.flushBucket(key)
    }
  }

  /**
   * Cancel all pending combo timers without emitting (invoked during LIFO teardown).
   */
  cancelAll(): void {
    for (const bucket of this.buckets.values()) {
      clearTimeout(bucket.timer)
    }
    this.buckets.clear()
  }

  private createBucket(key: string, event: BililiveGiftEvent, currentMs: number): void {
    const timer = this.scheduleBucketFlush(key, this.comboWindowMs)
    this.buckets.set(key, {
      key,
      firstSeenAt: currentMs,
      event: Object.freeze({ ...event }),
      timer,
    })
  }

  private updateExistingBucket(
    bucket: PendingGiftBucket,
    incoming: BililiveGiftEvent,
    isCumulative: boolean,
    currentMs: number,
  ): void {
    clearTimeout(bucket.timer)
    bucket.event = mergeGiftEvent(bucket.event, incoming, isCumulative)

    const elapsedMs = currentMs - bucket.firstSeenAt
    if (elapsedMs >= this.maxHoldMs) {
      this.flushBucket(bucket.key)
      return
    }

    const remainingHoldMs = this.maxHoldMs - elapsedMs
    const nextDelayMs = Math.min(this.comboWindowMs, remainingHoldMs)
    bucket.timer = this.scheduleBucketFlush(bucket.key, nextDelayMs)
  }

  private scheduleBucketFlush(key: string, delayMs: number): ReturnType<typeof setTimeout> {
    const timer = setTimeout(() => {
      this.flushBucket(key)
    }, delayMs)
    timer.unref?.()
    return timer
  }

  private flushOldestBucket(): void {
    const firstKey = this.buckets.keys().next().value
    if (firstKey !== undefined) {
      this.flushBucket(firstKey)
    }
  }

  private flushBucket(key: string): void {
    const bucket = this.buckets.get(key)
    if (bucket === undefined) return
    clearTimeout(bucket.timer)
    this.buckets.delete(key)
    this.onEmit(bucket.event)
  }
}

/**
 * Functional helper tracking a gift event inside a {@link GiftComboTracker}.
 *
 * @param tracker - Owning sliding-window combo tracker.
 * @param event - Incoming normalized gift event.
 * @param options - Optional cumulative-mode flag.
 */
export function trackGiftCombo(
  tracker: GiftComboTracker,
  event: BililiveGiftEvent,
  options?: TrackGiftComboOptions,
): void {
  tracker.track(event, options)
}

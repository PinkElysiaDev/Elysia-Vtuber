/**
 * Three-layer anti-echo guard (`BililiveEchoGuard`) accurately determining `author.isSelf`
 * across `open`, `hybrid` (where inbound `open_id` differs from outbound Web `uid`), and `web` modes.
 */

import { DEFAULT_ECHO_WINDOW_MS } from './config.ts'

/** Default bounded capacity for tracked recent outbound danmaku entries. */
export const DEFAULT_MAX_ECHO_ENTRIES = 256

const ZERO_WIDTH_CHARS_PATTERN = /[\u200B-\u200D\uFEFF]/g
const COLLAPSE_WHITESPACE_PATTERN = /\s+/g

/**
 * Diagnostic layer that classified an inbound danmaku as self-authored.
 */
export const EchoMatchLayer = {
  NONE: 'none',
  UID: 'uid',
  OPEN_ID: 'open_id',
  OUTBOUND_WINDOW: 'outbound_window',
} as const

/** Union of all valid {@link EchoMatchLayer} values. */
export type EchoMatchLayer = (typeof EchoMatchLayer)[keyof typeof EchoMatchLayer]

/**
 * Configuration options for {@link BililiveEchoGuard}.
 */
export interface BililiveEchoGuardOptions {
  /** Sliding dedupe window in milliseconds for outbound fingerprints (defaults to `8_000ms`). */
  readonly windowMs?: number
  /** Maximum tracked outbound entries before oldest eviction (defaults to `256`). */
  readonly maxEntries?: number
  /** Injectable wall-clock function returning UTC milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
}

/**
 * Inbound danmaku attributes evaluated by {@link BililiveEchoGuard.evaluateInbound}.
 */
export interface EchoCheckInput {
  /** Canonical live room identifier. */
  readonly roomId: string
  /** Raw danmaku text payload. */
  readonly text: string
  /** Optional Web protocol numeric sender UID (or stringified UID). */
  readonly senderUid?: string | number | null
  /** Optional Open Platform encrypted sender `open_id`. */
  readonly senderOpenId?: string | null
}

/**
 * Result produced by {@link BililiveEchoGuard.evaluateInbound}.
 */
export interface EchoEvaluationResult {
  /** Strict self-authorship verdict written onto `InboundMessageEvent.author.isSelf`. */
  readonly isSelf: boolean
  /** Exact guard layer that produced the match (`'none'` when authored by a viewer). */
  readonly matchedBy: EchoMatchLayer
}

interface TrackedOutboundDanmaku {
  readonly roomId: string
  readonly normalizedText: string
  readonly expiresAt: number
}

/**
 * Normalize danmaku text into a canonical fingerprint resistant to width/whitespace mutations
 * applied by Bilibili upstream relays.
 *
 * @param text - Raw danmaku string.
 * @returns NFKC-normalized, trimmed, whitespace-collapsed lowercase fingerprint.
 */
export function normalizeDanmakuText(text: string): string {
  return text
    .normalize('NFKC')
    .replace(ZERO_WIDTH_CHARS_PATTERN, '')
    .trim()
    .replace(COLLAPSE_WHITESPACE_PATTERN, ' ')
    .toLowerCase()
}

function normalizeOptionalId(raw: string | number | null | undefined): string | null {
  if (raw === null || raw === undefined) return null
  const normalized = String(raw).trim()
  return normalized.length > 0 ? normalized : null
}

/**
 * Three-layer anti-echo guard for Bilibili Live danmaku streams:
 * 1. Exact stringified Web `uid` equality (`senderUid === selfUid`).
 * 2. Exact Open Platform `open_id` equality (`senderOpenId === selfOpenId`).
 * 3. Bounded 8-second outbound fingerprint sliding window with 1-for-1 FIFO consumption,
 *    resolving `hybrid` mode where inbound `open_id` cannot be compared directly to Web `uid`.
 */
export class BililiveEchoGuard {
  private readonly windowMs: number
  private readonly maxEntries: number
  private readonly now: () => number
  private readonly recentOutbound: TrackedOutboundDanmaku[] = []
  private selfUid: string | null = null
  private selfOpenId: string | null = null

  /**
   * Construct a {@link BililiveEchoGuard}.
   *
   * @param options - Optional window duration, capacity ceiling, and injectable clock.
   */
  constructor(options: BililiveEchoGuardOptions = {}) {
    this.windowMs = options.windowMs ?? DEFAULT_ECHO_WINDOW_MS
    this.maxEntries = options.maxEntries ?? DEFAULT_MAX_ECHO_ENTRIES
    this.now = options.now ?? (() => Date.now())
  }

  /** Register or clear the authenticated outbound Web account numeric `uid`. */
  setSelfUid(uid: string | number | null | undefined): void {
    this.selfUid = normalizeOptionalId(uid)
  }

  /** Register or clear the authenticated Open Platform `open_id`. */
  setSelfOpenId(openId: string | null | undefined): void {
    this.selfOpenId = normalizeOptionalId(openId)
  }

  /** Return the currently configured outbound Web `uid`, if known. */
  getSelfUid(): string | null {
    return this.selfUid
  }

  /** Return the currently configured Open Platform `open_id`, if known. */
  getSelfOpenId(): string | null {
    return this.selfOpenId
  }

  /** Return the number of currently tracked unexpired outbound danmaku entries. */
  get trackedCount(): number {
    this.pruneExpired(this.now())
    return this.recentOutbound.length
  }

  /**
   * Record an outbound danmaku fingerprint BEFORE dispatching the HTTP send request
   * so ultra-fast WebSocket echoes are caught deterministically.
   *
   * @param roomId - Target live room ID.
   * @param text - Outbound danmaku text being sent.
   */
  recordOutbound(roomId: string, text: string): void {
    const normalizedText = normalizeDanmakuText(text)
    if (normalizedText.length === 0) return

    const currentMs = this.now()
    this.pruneExpired(currentMs)

    if (this.recentOutbound.length >= this.maxEntries) {
      this.recentOutbound.shift()
    }
    this.recentOutbound.push({
      roomId,
      normalizedText,
      expiresAt: currentMs + this.windowMs,
    })
  }

  /**
   * Evaluate whether an inbound danmaku was authored by this bot across all three guard layers.
   *
   * @param input - Room ID, message text, and optional sender `uid` / `open_id`.
   * @returns Frozen {@link EchoEvaluationResult} indicating `isSelf` and matching layer.
   */
  evaluateInbound(input: EchoCheckInput): EchoEvaluationResult {
    const currentMs = this.now()
    this.pruneExpired(currentMs)
    const normalizedText = normalizeDanmakuText(input.text)

    const senderUid = normalizeOptionalId(input.senderUid)
    if (this.selfUid !== null && senderUid !== null && senderUid === this.selfUid) {
      // Consume any matching outbound entry so it cannot falsely match a later viewer message.
      this.consumeMatchingEntry(input.roomId, normalizedText)
      return Object.freeze({ isSelf: true, matchedBy: EchoMatchLayer.UID })
    }

    const senderOpenId = normalizeOptionalId(input.senderOpenId)
    if (this.selfOpenId !== null && senderOpenId !== null && senderOpenId === this.selfOpenId) {
      this.consumeMatchingEntry(input.roomId, normalizedText)
      return Object.freeze({ isSelf: true, matchedBy: EchoMatchLayer.OPEN_ID })
    }

    if (this.consumeMatchingEntry(input.roomId, normalizedText)) {
      return Object.freeze({ isSelf: true, matchedBy: EchoMatchLayer.OUTBOUND_WINDOW })
    }

    return Object.freeze({ isSelf: false, matchedBy: EchoMatchLayer.NONE })
  }

  /** Clear all tracked outbound fingerprints (used during room stop/teardown). */
  clear(): void {
    this.recentOutbound.length = 0
  }

  private pruneExpired(currentMs: number): void {
    while (true) {
      const oldest = this.recentOutbound[0]
      if (oldest === undefined || oldest.expiresAt > currentMs) break
      this.recentOutbound.shift()
    }
  }

  private consumeMatchingEntry(roomId: string, normalizedText: string): boolean {
    if (normalizedText.length === 0) return false
    const matchIndex = this.recentOutbound.findIndex(
      (entry) => entry.roomId === roomId && entry.normalizedText === normalizedText,
    )
    if (matchIndex === -1) return false
    this.recentOutbound.splice(matchIndex, 1)
    return true
  }
}

/**
 * Pre-resolve and post-resolve dual-stage blacklist engine backed by `jukebox__blocks`
 * with ReDoS-safe linear regular expression validation.
 */

import { randomUUID } from 'node:crypto'
import type { DatabaseService } from '@elysia-ai/database'
import { compileSafeRegex, validateLinearRegex } from '@elysia-ai/runtime'
import {
  createJukeboxError,
  type JukeboxAddBlockInput,
  JukeboxBlockMatchMode,
  type JukeboxBlockRule,
  JukeboxBlockTarget,
  JukeboxErrorCode,
  type JukeboxTrack,
  type MusicSourceKind,
} from './config.ts'
import { asJukeboxDb, mapBlockRow } from './migrations.ts'

/** Canonical `(source, songId)` reference passed to pre-resolve blacklist evaluation. */
export interface ExtractedBlockTrackRef {
  readonly source: MusicSourceKind
  readonly songId: string
}

const REGEX_IGNORE_CASE_FLAG = 'i' as const
const EMPTY_STRING = ''
const ZERO_WIDTH_AND_BIDI_PATTERN = /[\u200B-\u200F\u202A-\u202E\u2060\uFEFF]/g

/**
 * Normalize text for blacklist comparison using NFKC compatibility folding,
 * zero-width/bidi control character stripping, whitespace trimming, and case folding.
 *
 * Prevents bypassing keyword or song-ID blacklists via fullwidth ASCII characters
 * (e.g. `ＢＡＤ`) or invisible zero-width joiners/spaces (e.g. `\u200B`, `\uFEFF`).
 *
 * @param value - Raw song title, artist, query, or rule text.
 * @returns Canonical normalized comparison string.
 */
export function normalizeBlacklistText(value: string): string {
  return value.normalize('NFKC').replace(ZERO_WIDTH_AND_BIDI_PATTERN, '').trim().toLowerCase()
}

function isPatternMatched(
  pattern: string,
  candidateText: string,
  matchMode: JukeboxBlockMatchMode,
): boolean {
  const normalizedCandidate = normalizeBlacklistText(candidateText)
  if (normalizedCandidate.length === 0 || pattern.trim().length === 0) return false

  if (matchMode === JukeboxBlockMatchMode.EXACT) {
    const normalizedPattern = normalizeBlacklistText(pattern)
    return normalizedPattern.length > 0 && normalizedCandidate === normalizedPattern
  }
  if (matchMode === JukeboxBlockMatchMode.REGEX) {
    const regex = compileSafeRegex(pattern, REGEX_IGNORE_CASE_FLAG)
    return regex.test(normalizedCandidate)
  }
  const normalizedPattern = normalizeBlacklistText(pattern)
  return normalizedPattern.length > 0 && normalizedCandidate.includes(normalizedPattern)
}

function isRuleSongIdMatched(rule: JukeboxBlockRule, source: string, songId: string): boolean {
  if (rule.songId.length === 0 || songId.length === 0) return false
  if (rule.source.length > 0 && rule.source !== source) return false
  return normalizeBlacklistText(rule.songId) === normalizeBlacklistText(songId)
}

function collectPostResolveTargets(
  track: JukeboxTrack,
  target: JukeboxBlockTarget,
): readonly string[] {
  if (target === JukeboxBlockTarget.TITLE) return [track.title]
  if (target === JukeboxBlockTarget.ARTIST) return [track.artist]
  if (target === JukeboxBlockTarget.SONG) return [track.songId, `${track.source}:${track.songId}`]
  return [
    track.title,
    track.artist,
    track.album,
    track.songId,
    `${track.title} ${track.artist}`,
    `${track.source}:${track.songId}`,
  ]
}

/**
 * Stage 1 (pre-resolve) blacklist evaluation against raw user query text and any URL-extracted
 * `(source, songId)` pair prior to calling upstream music source APIs.
 *
 * @param rawQuery - Raw user query, song ID, or URL.
 * @param rules - Active blacklist rules loaded from `jukebox__blocks`.
 * @param extractedRef - Optional `(source, songId)` extracted from an official song URL.
 * @returns First matching {@link JukeboxBlockRule}, or `null` if permitted.
 */
export function findPreResolveBlockMatch(
  rawQuery: string,
  rules: readonly JukeboxBlockRule[],
  extractedRef?: ExtractedBlockTrackRef | null,
): JukeboxBlockRule | null {
  const trimmedQuery = rawQuery.trim()
  for (const rule of rules) {
    if (!rule.enabled) continue

    if (
      extractedRef != null &&
      isRuleSongIdMatched(rule, extractedRef.source, extractedRef.songId)
    ) {
      return rule
    }
    if (
      rule.songId.length > 0 &&
      normalizeBlacklistText(rule.songId) === normalizeBlacklistText(trimmedQuery)
    ) {
      return rule
    }
    if (rule.pattern.length > 0 && isPatternMatched(rule.pattern, trimmedQuery, rule.matchMode)) {
      return rule
    }
  }
  return null
}

/**
 * Stage 2 (post-resolve) blacklist evaluation against canonical resolved track metadata
 * (`source`, `songId`, `title`, `artist`, `album`) to prevent bypassing keyword blocks via
 * numeric song IDs or direct song URLs.
 *
 * @param track - Canonical resolved track metadata.
 * @param rules - Active blacklist rules loaded from `jukebox__blocks`.
 * @returns First matching {@link JukeboxBlockRule}, or `null` if permitted.
 */
export function findPostResolveBlockMatch(
  track: JukeboxTrack,
  rules: readonly JukeboxBlockRule[],
): JukeboxBlockRule | null {
  for (const rule of rules) {
    if (!rule.enabled) continue
    if (rule.source.length > 0 && rule.source !== track.source) continue

    if (isRuleSongIdMatched(rule, track.source, track.songId)) {
      return rule
    }
    if (rule.pattern.length === 0) continue

    const targets = collectPostResolveTargets(track, rule.target)
    if (targets.some((candidate) => isPatternMatched(rule.pattern, candidate, rule.matchMode))) {
      return rule
    }
  }
  return null
}

/**
 * Throw a structured {@link JukeboxErrorCode.BLOCKED} error describing why a request was blocked.
 *
 * @param rule - Matched blacklist rule.
 * @param stage - Whether the rule matched before or after metadata resolution.
 */
export function throwBlockedTrackError(
  rule: JukeboxBlockRule,
  stage: 'pre-resolve' | 'post-resolve',
): never {
  const reasonSuffix = rule.reason.length > 0 ? `: ${rule.reason}` : ''
  throw createJukeboxError({
    code: JukeboxErrorCode.BLOCKED,
    message: `Song request blocked by jukebox blacklist (${stage})${reasonSuffix}`,
    details: {
      stage,
      ruleId: rule.id,
      target: rule.target,
      reason: rule.reason,
    },
  })
}

/**
 * Persistent `jukebox__blocks` repository enforcing non-empty rule validation and linear-time
 * regex safety checks before inserting rules into the database.
 */
export class JukeboxBlacklistStore {
  private readonly db: DatabaseService
  private readonly now: () => number

  /**
   * Construct a {@link JukeboxBlacklistStore} backed by `ctx.db`.
   *
   * @param db - Active `DatabaseService` owning `jukebox__blocks`.
   * @param now - Optional clock function returning UTC milliseconds.
   */
  constructor(db: DatabaseService, now: () => number = Date.now) {
    this.db = db
    this.now = now
  }

  /**
   * Load all enabled blacklist rules ordered deterministically by creation time.
   *
   * @returns Frozen array of enabled {@link JukeboxBlockRule} records.
   */
  async listEnabledRules(): Promise<readonly JukeboxBlockRule[]> {
    const rows = await asJukeboxDb(this.db.kysely)
      .selectFrom('jukebox__blocks')
      .selectAll()
      .where('enabled', '=', 1)
      .orderBy('created_at', 'asc')
      .execute()
    return Object.freeze(rows.map(mapBlockRow))
  }

  /**
   * List all blacklist rules (enabled and disabled) ordered newest first.
   *
   * @returns Frozen array of {@link JukeboxBlockRule} records.
   */
  async listAllRules(): Promise<readonly JukeboxBlockRule[]> {
    const rows = await asJukeboxDb(this.db.kysely)
      .selectFrom('jukebox__blocks')
      .selectAll()
      .orderBy('created_at', 'desc')
      .execute()
    return Object.freeze(rows.map(mapBlockRow))
  }

  /**
   * Validate and persist a new blacklist rule in `jukebox__blocks`.
   *
   * Rejects empty rules (mirroring the table-level `CHECK (song_id <> '' OR pattern <> '')`)
   * and rejects superlinear/unsafe regular expressions before writing.
   *
   * @param input - Rule specification.
   * @returns Persisted {@link JukeboxBlockRule}.
   */
  async addRule(input: JukeboxAddBlockInput): Promise<JukeboxBlockRule> {
    const songId = (input.songId ?? EMPTY_STRING).trim()
    const pattern = (input.pattern ?? EMPTY_STRING).trim()
    if (songId.length === 0 && pattern.length === 0) {
      throw createJukeboxError({
        code: JukeboxErrorCode.INVALID_INPUT,
        message: 'Blacklist rule requires at least one of songId or pattern',
      })
    }

    const matchMode = input.matchMode ?? JukeboxBlockMatchMode.CONTAINS
    if (matchMode === JukeboxBlockMatchMode.REGEX && pattern.length > 0) {
      const safety = validateLinearRegex(pattern, REGEX_IGNORE_CASE_FLAG)
      if (!safety.isSafe) {
        throw createJukeboxError({
          code: JukeboxErrorCode.INVALID_INPUT,
          message: `Unsafe blacklist regex rejected: ${safety.reason}`,
          details: { pattern, reason: safety.reason },
        })
      }
    }

    const timestamp = this.now()
    const row = {
      id: randomUUID(),
      source: (input.source ?? EMPTY_STRING).trim(),
      song_id: songId,
      pattern,
      target: input.target ?? JukeboxBlockTarget.ANY,
      match_mode: matchMode,
      enabled: 1,
      reason: (input.reason ?? EMPTY_STRING).trim(),
      created_by: (input.createdBy ?? EMPTY_STRING).trim(),
      created_at: timestamp,
      updated_at: timestamp,
    }

    await asJukeboxDb(this.db.kysely).insertInto('jukebox__blocks').values(row).execute()
    return mapBlockRow(row)
  }

  /**
   * Delete a blacklist rule by ID from `jukebox__blocks`.
   *
   * @param ruleId - Primary key of the rule to remove.
   * @returns `true` if a row was deleted, or `false` if not found.
   */
  async removeRule(ruleId: string): Promise<boolean> {
    const result = await asJukeboxDb(this.db.kysely)
      .deleteFrom('jukebox__blocks')
      .where('id', '=', ruleId)
      .executeTakeFirst()
    return Number(result.numDeletedRows) > 0
  }
}

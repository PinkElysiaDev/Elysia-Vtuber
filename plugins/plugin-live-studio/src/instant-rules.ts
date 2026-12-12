/**
 * Zero-Token in-memory instant rule engine (`InstantRuleEngine`) for `@elysia-ai/plugin-live-studio`.
 *
 * Matches live events (danmaku, gift, SuperChat, guard, enter, follow, share, like, liveStart)
 * against compiled priority-ordered rules with ReDoS-safe linear regular expressions,
 * global and per-user cooldowns, single-pass template interpolation, and fault-isolated
 * zero-LLM multi-channel action dispatch.
 */

import {
  compileSafeRegex,
  isSafeRegexMatch,
  type SafeRegexFlags,
  validateLinearRegex,
} from '@elysia-ai/runtime'
import {
  formatGuardLevelName,
  InstantRuleEventType,
  type LiveNormalizedEvent,
  type LiveStudioPluginConfig,
} from './config.ts'
import type {
  InstantRuleActions,
  InstantRuleMatchCondition,
  InstantRuleRecord,
} from './migrations.ts'

const TEMPLATE_PLACEHOLDER_PATTERN = /\{\{\s*([a-zA-Z0-9_.]+)\s*\}\}/g
const FEN_PER_YUAN = 100
const YUAN_DECIMAL_PLACES = 2
const MAX_USER_COOLDOWN_ENTRIES = 8_192
const COOLDOWN_KEY_DELIMITER = ':'

/**
 * Multi-channel side-effect targets invoked by {@link InstantRuleEngine} with zero LLM usage.
 */
export interface InstantRuleActionDispatcher {
  /** Send a rendered danmaku reply to the room if outbound danmaku is available. */
  sendDanmaku(roomId: string, text: string): Promise<void>
  /** Speak rendered text through TTS without invoking any LLM. */
  speakTts(params: { readonly text: string; readonly emotion?: string }): Promise<void>
  /** Trigger a Live2D semantic emotion key. */
  applyEmotion(emotionKey: string): Promise<void>
  /** Trigger a Live2D named motion. */
  playMotion(motionName: string): Promise<void>
  /** Broadcast a subtitle frame to the OBS subtitle overlay and optional Live2D display. */
  showSubtitle(params: { readonly text: string; readonly emotion?: string }): Promise<void>
}

/**
 * Options configuring {@link InstantRuleEngine}.
 */
export interface InstantRuleEngineOptions {
  /** Injectable wall-clock returning UTC epoch milliseconds (defaults to `Date.now`). */
  readonly now?: () => number
  /** Optional warning callback invoked when an invalid persisted rule or action fails. */
  readonly onWarning?: (message: string, details?: Readonly<Record<string, unknown>>) => void
}

/**
 * Result returned by {@link InstantRuleEngine.evaluate} describing rule match and propagation control.
 */
export interface InstantRuleEvaluationOutcome {
  readonly isMatched: boolean
  readonly matchedRuleId: string | null
  readonly matchedRuleName: string | null
  readonly shouldStopPropagation: boolean
  readonly dispatchedActions: readonly string[]
}

interface CompiledInstantRule {
  readonly record: InstantRuleRecord
  readonly normalizedKeywords: readonly string[]
  readonly compiledRegex: RegExp | null
}

/**
 * Format an integer Chinese Fen price into a clean Yuan display string (e.g. `19800` -> `'198'`, `550` -> `'5.50'`).
 *
 * @param priceFen - Non-negative price in integer Fen.
 * @returns Formatted Yuan string.
 */
export function formatFenAsYuan(priceFen: number): string {
  const safeFen = Number.isFinite(priceFen) && priceFen > 0 ? Math.trunc(priceFen) : 0
  if (safeFen % FEN_PER_YUAN === 0) {
    return String(safeFen / FEN_PER_YUAN)
  }
  return (safeFen / FEN_PER_YUAN).toFixed(YUAN_DECIMAL_PLACES)
}

/**
 * Validate a rule's optional regex condition against linear-time ReDoS safety rules.
 *
 * @param match - Rule match condition to validate.
 * @throws {ElysiaError} `FILTER_UNSAFE_REGEX` (400) if `match.regex` is unsafe or malformed.
 */
export function assertInstantRuleMatchSafe(match: InstantRuleMatchCondition): void {
  if (match.regex === undefined || match.regex.length === 0) return
  const flags: SafeRegexFlags = match.regexIgnoreCase === false ? '' : 'i'
  compileSafeRegex(match.regex, flags)
}

/**
 * Check whether a regex pattern satisfies linear-time ReDoS safety guarantees without throwing.
 *
 * @param pattern - Candidate regular expression pattern.
 * @param isIgnoreCase - Whether case-insensitive matching is enabled (defaults to `true`).
 * @returns Validation summary indicating safety or failure reason.
 */
export function checkInstantRuleRegexSafety(
  pattern: string,
  isIgnoreCase: boolean = true,
): { readonly isSafe: true } | { readonly isSafe: false; readonly reason: string } {
  const flags: SafeRegexFlags = isIgnoreCase ? 'i' : ''
  return validateLinearRegex(pattern, flags)
}

function buildTemplateVariables(event: LiveNormalizedEvent): Readonly<Record<string, string>> {
  const guardLevel = event.guardLevel ?? event.viewer?.guardLevel ?? 0
  const formattedYuan = formatFenAsYuan(event.priceFen ?? 0)
  return {
    'user.name': event.viewer?.name ?? '',
    'user.viewerNo': event.viewer !== undefined ? String(event.viewer.viewerNo) : '',
    'gift.name': event.giftName ?? '',
    'gift.count': String(event.giftCount ?? 0),
    'gift.priceYuan': formattedYuan,
    'sc.priceYuan': formattedYuan,
    'sc.message': event.text ?? '',
    'guard.levelName': formatGuardLevelName(guardLevel),
    'guard.count': String(event.guardCount ?? 0),
    'danmaku.text': event.text ?? '',
    'room.id': event.roomId,
    'live.title': event.liveTitle ?? '',
  }
}

/**
 * Interpolate `{{placeholder}}` variables against a normalized live event in a single pass.
 *
 * Never recursively expands substituted user text, eliminating template injection.
 *
 * @param template - Template string containing `{{...}}` placeholders.
 * @param event - Normalized live event providing substitution values.
 * @returns Rendered output string.
 */
export function renderInstantRuleTemplate(template: string, event: LiveNormalizedEvent): string {
  const variables = buildTemplateVariables(event)
  return template.replace(TEMPLATE_PLACEHOLDER_PATTERN, (_match, key: string) => {
    return Object.hasOwn(variables, key) ? (variables[key] ?? '') : ''
  })
}

function extractMatchableText(event: LiveNormalizedEvent): string {
  if (event.eventType === InstantRuleEventType.GIFT) {
    return event.giftName ?? event.text ?? ''
  }
  if (event.eventType === InstantRuleEventType.LIVE_START) {
    return event.liveTitle ?? event.text ?? ''
  }
  return event.text ?? ''
}

function isGuardLevelSufficient(actualGuardLevel: number, minGuardLevel: 1 | 2 | 3): boolean {
  // Bilibili guard tiers: 1 (Governor) > 2 (Admiral) > 3 (Captain) > 0 (None).
  return actualGuardLevel > 0 && actualGuardLevel <= minGuardLevel
}

function isRuleConditionMatched(
  compiled: CompiledInstantRule,
  event: LiveNormalizedEvent,
): boolean {
  const { match } = compiled.record
  if (match.minPriceFen !== undefined && (event.priceFen ?? 0) < match.minPriceFen) {
    return false
  }
  if (match.minGuardLevel !== undefined) {
    const actualGuard = event.guardLevel ?? event.viewer?.guardLevel ?? 0
    if (!isGuardLevelSufficient(actualGuard, match.minGuardLevel)) return false
  }
  if (match.requireAdmin === true && !event.viewer?.isAdmin && !event.viewer?.isAnchor) {
    return false
  }
  if (match.requireMedal === true && event.viewer?.medal?.wearing !== true) {
    return false
  }
  return isTextConditionMatched(compiled, extractMatchableText(event))
}

function isTextConditionMatched(compiled: CompiledInstantRule, text: string): boolean {
  if (compiled.normalizedKeywords.length > 0) {
    const lowerText = text.toLowerCase()
    const hasKeyword = compiled.normalizedKeywords.some((keyword) => lowerText.includes(keyword))
    if (!hasKeyword) return false
  }
  if (compiled.compiledRegex !== null && !isSafeRegexMatch(compiled.compiledRegex, text)) {
    return false
  }
  return true
}

function compileRuleRecord(record: InstantRuleRecord): CompiledInstantRule {
  const normalizedKeywords = (record.match.keywords ?? [])
    .map((keyword) => keyword.trim().toLowerCase())
    .filter((keyword) => keyword.length > 0)

  let compiledRegex: RegExp | null = null
  if (record.match.regex !== undefined && record.match.regex.length > 0) {
    const flags: SafeRegexFlags = record.match.regexIgnoreCase === false ? '' : 'i'
    compiledRegex = compileSafeRegex(record.match.regex, flags)
  }

  return Object.freeze({
    record,
    normalizedKeywords: Object.freeze(normalizedKeywords),
    compiledRegex,
  })
}

function buildUserCooldownKey(ruleId: string, userId: string): string {
  return `${ruleId}${COOLDOWN_KEY_DELIMITER}${userId}`
}

function buildActionTasks(
  actions: InstantRuleActions,
  event: LiveNormalizedEvent,
  dispatcher: InstantRuleActionDispatcher,
  outputConfig: LiveStudioPluginConfig['output'],
): readonly { readonly name: string; readonly run: () => Promise<void> }[] {
  const tasks: Array<{ readonly name: string; readonly run: () => Promise<void> }> = []
  const emotion = actions.emotion?.trim()
  const motion = actions.motion?.trim()

  if (emotion && outputConfig.enableLive2dEmotion) {
    tasks.push({ name: 'live2d.emotion', run: () => dispatcher.applyEmotion(emotion) })
  }
  if (motion && outputConfig.enableLive2dEmotion) {
    tasks.push({ name: 'live2d.motion', run: () => dispatcher.playMotion(motion) })
  }

  const danmakuText = actions.danmakuTemplate
    ? renderInstantRuleTemplate(actions.danmakuTemplate, event).trim()
    : ''
  if (danmakuText.length > 0 && outputConfig.enableDanmakuReply) {
    tasks.push({ name: 'danmaku', run: () => dispatcher.sendDanmaku(event.roomId, danmakuText) })
  }

  const ttsText = actions.ttsTemplate
    ? renderInstantRuleTemplate(actions.ttsTemplate, event).trim()
    : ''
  if (ttsText.length > 0 && outputConfig.enableTts) {
    tasks.push({ name: 'tts', run: () => dispatcher.speakTts({ text: ttsText, emotion }) })
  }

  const subtitleSource = actions.subtitleTemplate ?? actions.ttsTemplate ?? actions.danmakuTemplate
  const subtitleText = subtitleSource ? renderInstantRuleTemplate(subtitleSource, event).trim() : ''
  if (subtitleText.length > 0 && outputConfig.enableSubtitleOverlay) {
    tasks.push({
      name: 'subtitle',
      run: () => dispatcher.showSubtitle({ text: subtitleText, emotion }),
    })
  }
  return tasks
}

/**
 * Pure in-memory compiled zero-Token instant rule engine.
 *
 * Evaluates normalized live events in deterministic priority order, enforces global and
 * per-user cooldowns, and executes matched zero-LLM actions in parallel with fault isolation.
 */
export class InstantRuleEngine {
  private readonly now: () => number
  private readonly onWarning: InstantRuleEngineOptions['onWarning']
  private readonly rulesByEventType = new Map<InstantRuleEventType, CompiledInstantRule[]>()
  private readonly globalCooldownByRuleId = new Map<string, number>()
  private readonly userCooldownByKey = new Map<string, number>()
  private totalLoadedCount = 0

  /**
   * Construct an {@link InstantRuleEngine}.
   *
   * @param options - Optional wall-clock and warning callback overrides.
   */
  constructor(options: InstantRuleEngineOptions = {}) {
    this.now = options.now ?? (() => Date.now())
    this.onWarning = options.onWarning
  }

  /** Total number of enabled compiled rules currently loaded in memory. */
  get ruleCount(): number {
    return this.totalLoadedCount
  }

  /**
   * Replace the in-memory compiled rule set from persisted {@link InstantRuleRecord} rows.
   *
   * Unsafe persisted regex rules are skipped with a warning instead of crashing boot;
   * callers mutating rules via RPC/API should validate eagerly with {@link assertInstantRuleMatchSafe}.
   *
   * @param records - Persisted rule records to compile.
   */
  loadRules(records: readonly InstantRuleRecord[]): void {
    this.rulesByEventType.clear()
    this.totalLoadedCount = 0

    const sorted = [...records]
      .filter((record) => record.enabled)
      .sort((left, right) => left.priority - right.priority || left.createdAt - right.createdAt)

    for (const record of sorted) {
      try {
        const compiled = compileRuleRecord(record)
        const bucket = this.rulesByEventType.get(record.eventType) ?? []
        bucket.push(compiled)
        this.rulesByEventType.set(record.eventType, bucket)
        this.totalLoadedCount += 1
      } catch (error: unknown) {
        this.onWarning?.('skipped instant rule with unsafe regex pattern', {
          ruleId: record.id,
          ruleName: record.name,
          error: error instanceof Error ? error.message : String(error),
        })
      }
    }
  }

  /** Clear all tracked global and per-user cooldown timestamps. */
  clearCooldowns(): void {
    this.globalCooldownByRuleId.clear()
    this.userCooldownByKey.clear()
  }

  /**
   * Evaluate a live event against compiled zero-Token rules and dispatch actions on the
   * highest-priority matching rule whose cooldowns allow execution.
   *
   * @param event - Normalized live stream event.
   * @param dispatcher - Zero-LLM multi-channel action executor.
   * @param outputConfig - Active tri-channel output toggles.
   * @returns Match status, propagation decision, and executed action list.
   */
  async evaluate(
    event: LiveNormalizedEvent,
    dispatcher: InstantRuleActionDispatcher,
    outputConfig: LiveStudioPluginConfig['output'],
  ): Promise<InstantRuleEvaluationOutcome> {
    const candidates = this.rulesByEventType.get(event.eventType)
    if (candidates === undefined || candidates.length === 0) {
      return Object.freeze({
        isMatched: false,
        matchedRuleId: null,
        matchedRuleName: null,
        shouldStopPropagation: false,
        dispatchedActions: Object.freeze([]),
      })
    }

    const nowMs = this.now()
    const userId = event.viewer?.userId ?? ''
    const matched = candidates.find(
      (rule) =>
        isRuleConditionMatched(rule, event) && !this.isRuleInCooldown(rule.record, userId, nowMs),
    )

    if (matched === undefined) {
      return Object.freeze({
        isMatched: false,
        matchedRuleId: null,
        matchedRuleName: null,
        shouldStopPropagation: false,
        dispatchedActions: Object.freeze([]),
      })
    }

    this.recordRuleCooldown(matched.record, userId, nowMs)
    const dispatchedActions = await this.executeActions(
      matched.record,
      event,
      dispatcher,
      outputConfig,
    )

    return Object.freeze({
      isMatched: true,
      matchedRuleId: matched.record.id,
      matchedRuleName: matched.record.name,
      shouldStopPropagation: matched.record.actions.stopPropagation === true,
      dispatchedActions,
    })
  }

  private isRuleInCooldown(rule: InstantRuleRecord, userId: string, nowMs: number): boolean {
    if (rule.globalCooldownMs > 0) {
      const lastGlobal = this.globalCooldownByRuleId.get(rule.id)
      if (lastGlobal !== undefined && nowMs - lastGlobal < rule.globalCooldownMs) {
        return true
      }
    }
    if (rule.userCooldownMs > 0 && userId.length > 0) {
      const lastUser = this.userCooldownByKey.get(buildUserCooldownKey(rule.id, userId))
      if (lastUser !== undefined && nowMs - lastUser < rule.userCooldownMs) {
        return true
      }
    }
    return false
  }

  private recordRuleCooldown(rule: InstantRuleRecord, userId: string, nowMs: number): void {
    if (rule.globalCooldownMs > 0) {
      this.globalCooldownByRuleId.set(rule.id, nowMs)
    }
    if (rule.userCooldownMs > 0 && userId.length > 0) {
      const key = buildUserCooldownKey(rule.id, userId)
      if (
        !this.userCooldownByKey.has(key) &&
        this.userCooldownByKey.size >= MAX_USER_COOLDOWN_ENTRIES
      ) {
        const oldestKey = this.userCooldownByKey.keys().next().value
        if (oldestKey !== undefined) this.userCooldownByKey.delete(oldestKey)
      }
      this.userCooldownByKey.set(key, nowMs)
    }
  }

  private async executeActions(
    rule: InstantRuleRecord,
    event: LiveNormalizedEvent,
    dispatcher: InstantRuleActionDispatcher,
    outputConfig: LiveStudioPluginConfig['output'],
  ): Promise<readonly string[]> {
    const tasks = buildActionTasks(rule.actions, event, dispatcher, outputConfig)
    if (tasks.length === 0) return Object.freeze([])

    const results = await Promise.allSettled(tasks.map((task) => task.run()))
    const succeeded: string[] = []
    for (let idx = 0; idx < results.length; idx += 1) {
      const outcome = results[idx]
      const task = tasks[idx]
      if (outcome === undefined || task === undefined) continue
      if (outcome.status === 'fulfilled') {
        succeeded.push(task.name)
        continue
      }
      this.onWarning?.('instant rule action failed (isolated)', {
        ruleId: rule.id,
        action: task.name,
        error: outcome.reason instanceof Error ? outcome.reason.message : String(outcome.reason),
      })
    }
    return Object.freeze(succeeded)
  }
}

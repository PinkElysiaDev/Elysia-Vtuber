/**
 * Isolated Kysely schema, dual-dialect forward-only migrations (`scope = 'plugin:live_studio'`),
 * and repository operations for `live_studio__instant_rules` and `live_studio__overlay_tokens`.
 *
 * Strictly zero cross-domain foreign keys and zero plaintext overlay tokens persisted on disk.
 */

import { createHash, randomBytes, randomUUID, timingSafeEqual } from 'node:crypto'
import {
  type DatabaseSchema,
  type DatabaseService,
  DbDialect,
  type DialectColumnTypes,
  getDialectColumnTypes,
  type PluginMigrationContext,
  type PluginMigrationDefinition,
} from '@elysia-ai/database'
import { ElysiaError, ErrorDomain } from '@elysia-ai/kernel'
import type { Kysely } from 'kysely'
import {
  ALL_OVERLAY_VIEWS,
  type InstantRuleEventType,
  type IssuedOverlayToken,
  type IssueOverlayTokenParams,
  LIVE_STUDIO_PLUGIN_SHORT_NAME,
  type OverlayViewKind,
} from './config.ts'

/** Canonical initial migration version for `@elysia-ai/plugin-live-studio`. */
export const LIVE_STUDIO_INIT_MIGRATION_VERSION = '0001_init_live_studio' as const

/** Canonical migration scope written to `schema_migrations.scope`. */
export const LIVE_STUDIO_MIGRATION_SCOPE = `plugin:${LIVE_STUDIO_PLUGIN_SHORT_NAME}` as const

/** Canonical list of the 2 plugin tables owned exclusively by `@elysia-ai/plugin-live-studio`. */
export const LIVE_STUDIO_TABLE_NAMES = Object.freeze([
  'live_studio__instant_rules',
  'live_studio__overlay_tokens',
] as const)

/** Prefix prepended to all issued read-only OBS overlay tokens. */
export const OVERLAY_TOKEN_PREFIX = 'otk_'

const LIVE_STUDIO_INIT_MIGRATION_NAME = 'Initialize live_studio instant rules and overlay tokens'
const OVERLAY_TOKEN_RANDOM_BYTES = 32
const DEFAULT_RULE_PRIORITY = 100
const EMPTY_JSON_OBJECT = '{}'
const EMPTY_JSON_ARRAY = '[]'
const HTTP_STATUS_BAD_REQUEST = 400
const INVALID_TOKEN_ERROR_CODE = 'LIVE_STUDIO_INVALID_OVERLAY_TOKEN_INPUT'

const VALID_OVERLAY_VIEW_SET: ReadonlySet<string> = new Set(ALL_OVERLAY_VIEWS)

/**
 * Kysely row definition for `live_studio__instant_rules`.
 */
export interface LiveStudioInstantRulesTable {
  id: string
  name: string
  enabled: number
  priority: number
  event_type: InstantRuleEventType
  match_json: string
  actions_json: string
  global_cooldown_ms: number
  user_cooldown_ms: number
  created_at: number
  updated_at: number
}

/**
 * Kysely row definition for `live_studio__overlay_tokens`.
 */
export interface LiveStudioOverlayTokensTable {
  id: string
  label: string
  token_hash: string
  views_json: string
  style_json: string
  revoked: number
  revoked_at: number | null
  expires_at: number | null
  last_used_at: number | null
  created_at: number
  updated_at: number
}

/**
 * Strongly typed Kysely schema covering the 2 tables owned by `@elysia-ai/plugin-live-studio`.
 */
export interface LiveStudioDatabaseSchema {
  live_studio__instant_rules: LiveStudioInstantRulesTable
  live_studio__overlay_tokens: LiveStudioOverlayTokensTable
}

/**
 * Structured match condition stored in `live_studio__instant_rules.match_json`.
 */
export interface InstantRuleMatchCondition {
  readonly minPriceFen?: number
  readonly minGuardLevel?: 1 | 2 | 3
  readonly requireAdmin?: boolean
  readonly requireMedal?: boolean
  readonly keywords?: readonly string[]
  readonly regex?: string
  readonly regexIgnoreCase?: boolean
}

/**
 * Structured zero-Token actions stored in `live_studio__instant_rules.actions_json`.
 */
export interface InstantRuleActions {
  readonly danmakuTemplate?: string
  readonly ttsTemplate?: string
  readonly subtitleTemplate?: string
  readonly emotion?: string
  readonly motion?: string
  readonly stopPropagation?: boolean
}

/**
 * Domain model for a persisted zero-Token instant rule.
 */
export interface InstantRuleRecord {
  readonly id: string
  readonly name: string
  readonly enabled: boolean
  readonly priority: number
  readonly eventType: InstantRuleEventType
  readonly match: InstantRuleMatchCondition
  readonly actions: InstantRuleActions
  readonly globalCooldownMs: number
  readonly userCooldownMs: number
  readonly createdAt: number
  readonly updatedAt: number
}

/**
 * Input payload accepted when creating or updating an instant rule.
 */
export interface UpsertInstantRuleInput {
  readonly id?: string
  readonly name: string
  readonly enabled?: boolean
  readonly priority?: number
  readonly eventType: InstantRuleEventType
  readonly match: InstantRuleMatchCondition
  readonly actions: InstantRuleActions
  readonly globalCooldownMs?: number
  readonly userCooldownMs?: number
}

/**
 * Domain projection for an OBS read-only overlay token (never includes raw plaintext token).
 */
export interface OverlayTokenRecord {
  readonly id: string
  readonly label: string
  readonly allowedViews: readonly OverlayViewKind[]
  readonly style: Readonly<Record<string, string | number | boolean>>
  readonly isRevoked: boolean
  readonly revokedAt: number | null
  readonly expiresAt: number | null
  readonly lastUsedAt: number | null
  readonly createdAt: number
  readonly updatedAt: number
}

function buildInstantRulesDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS live_studio__instant_rules (
      id                 TEXT PRIMARY KEY,
      name               TEXT NOT NULL,
      enabled            ${types.intBool} NOT NULL DEFAULT 1 CHECK (enabled IN (0, 1)),
      priority           INTEGER NOT NULL DEFAULT 100,
      event_type         TEXT NOT NULL CHECK (
        event_type IN ('danmaku', 'gift', 'superchat', 'guard', 'enter', 'follow', 'share', 'like', 'liveStart')
      ),
      match_json         ${types.json} NOT NULL DEFAULT '${EMPTY_JSON_OBJECT}'${types.jsonDefaultSuffix},
      actions_json       ${types.json} NOT NULL DEFAULT '${EMPTY_JSON_OBJECT}'${types.jsonDefaultSuffix},
      global_cooldown_ms INTEGER NOT NULL DEFAULT 0 CHECK (global_cooldown_ms >= 0),
      user_cooldown_ms   INTEGER NOT NULL DEFAULT 0 CHECK (user_cooldown_ms >= 0),
      created_at         ${types.bigInt} NOT NULL,
      updated_at         ${types.bigInt} NOT NULL
    )`,
  ]
}

function buildOverlayTokensDdl(types: DialectColumnTypes): readonly string[] {
  return [
    `CREATE TABLE IF NOT EXISTS live_studio__overlay_tokens (
      id           TEXT PRIMARY KEY,
      label        TEXT NOT NULL,
      token_hash   TEXT NOT NULL UNIQUE,
      views_json   ${types.json} NOT NULL DEFAULT '${EMPTY_JSON_ARRAY}'${types.jsonDefaultSuffix},
      style_json   ${types.json} NOT NULL DEFAULT '${EMPTY_JSON_OBJECT}'${types.jsonDefaultSuffix},
      revoked      ${types.intBool} NOT NULL DEFAULT 0 CHECK (revoked IN (0, 1)),
      revoked_at   ${types.bigInt},
      expires_at   ${types.bigInt},
      last_used_at ${types.bigInt},
      created_at   ${types.bigInt} NOT NULL,
      updated_at   ${types.bigInt} NOT NULL
    )`,
  ]
}

/**
 * Build SQLite and PostgreSQL compatible DDL statements for the 2 `live_studio__*` tables
 * with zero cross-domain foreign keys.
 *
 * @param dialect - Target SQL dialect (`sqlite` or `postgres`).
 * @returns Ordered DDL statements ready for execution.
 */
export function buildLiveStudioDdlStatements(dialect: DbDialect): readonly string[] {
  const types = getDialectColumnTypes(dialect)
  return [...buildInstantRulesDdl(types), ...buildOverlayTokensDdl(types)]
}

const CANONICAL_CHECKSUM_SOURCE = buildLiveStudioDdlStatements(DbDialect.SQLITE).join(';\n')

/**
 * Initial forward-only migration (`0001_init_live_studio`) registered under `plugin:live_studio`.
 */
export const LIVE_STUDIO_INIT_MIGRATION: PluginMigrationDefinition = {
  version: LIVE_STUDIO_INIT_MIGRATION_VERSION,
  name: LIVE_STUDIO_INIT_MIGRATION_NAME,
  checksumSource: CANONICAL_CHECKSUM_SOURCE,
  async up(context: PluginMigrationContext): Promise<void> {
    const statements = buildLiveStudioDdlStatements(context.dialect)
    for (const statement of statements) {
      await context.executeSql(statement)
    }
  },
}

/**
 * Ordered migration list registered via `ctx.db.registerPluginMigrations('live_studio', ...)`.
 */
export const LIVE_STUDIO_MIGRATIONS: readonly PluginMigrationDefinition[] = [
  LIVE_STUDIO_INIT_MIGRATION,
]

/**
 * Narrow a core {@link Kysely} handle to the plugin-owned {@link LiveStudioDatabaseSchema}.
 *
 * @param db - Active Kysely handle from `ctx.db.kysely` or `ctx.db.transaction(...)`.
 * @returns Typed Kysely instance targeting `live_studio__*` tables.
 */
export function asLiveStudioDb(db: Kysely<DatabaseSchema>): Kysely<LiveStudioDatabaseSchema> {
  return db as unknown as Kysely<LiveStudioDatabaseSchema>
}

/**
 * Hash a raw overlay token string into its lowercase hex SHA-256 digest.
 *
 * @param rawToken - Plaintext `otk_*` token string.
 * @returns 64-character lowercase hex SHA-256 digest.
 */
export function hashOverlayToken(rawToken: string): string {
  return createHash('sha256').update(rawToken, 'utf8').digest('hex')
}

function parseJsonObjectSafe<TResult extends object>(rawValue: unknown): TResult {
  if (rawValue !== null && typeof rawValue === 'object' && !Array.isArray(rawValue)) {
    return rawValue as TResult
  }
  if (typeof rawValue !== 'string') return {} as TResult
  try {
    const parsed: unknown = JSON.parse(rawValue)
    if (parsed !== null && typeof parsed === 'object' && !Array.isArray(parsed)) {
      return parsed as TResult
    }
  } catch {
    // Malformed persisted JSON falls back to an empty object so boot stays resilient.
  }
  return {} as TResult
}

function parseOverlayViewsJson(rawValue: unknown): readonly OverlayViewKind[] {
  let parsed: unknown = rawValue
  if (typeof rawValue === 'string') {
    try {
      parsed = JSON.parse(rawValue)
    } catch {
      return Object.freeze([])
    }
  }
  if (!Array.isArray(parsed)) return Object.freeze([])
  const valid = parsed.filter(
    (item): item is OverlayViewKind => typeof item === 'string' && VALID_OVERLAY_VIEW_SET.has(item),
  )
  return Object.freeze([...new Set(valid)])
}

function mapInstantRuleRow(row: LiveStudioInstantRulesTable): InstantRuleRecord {
  return Object.freeze({
    id: row.id,
    name: row.name,
    enabled: Number(row.enabled) !== 0,
    priority: Number(row.priority),
    eventType: row.event_type,
    match: Object.freeze(parseJsonObjectSafe<InstantRuleMatchCondition>(row.match_json)),
    actions: Object.freeze(parseJsonObjectSafe<InstantRuleActions>(row.actions_json)),
    globalCooldownMs: Number(row.global_cooldown_ms),
    userCooldownMs: Number(row.user_cooldown_ms),
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

function mapOverlayTokenRow(row: LiveStudioOverlayTokensTable): OverlayTokenRecord {
  return Object.freeze({
    id: row.id,
    label: row.label,
    allowedViews: parseOverlayViewsJson(row.views_json),
    style: Object.freeze(
      parseJsonObjectSafe<Record<string, string | number | boolean>>(row.style_json),
    ),
    isRevoked: Number(row.revoked) !== 0,
    revokedAt: row.revoked_at !== null ? Number(row.revoked_at) : null,
    expiresAt: row.expires_at !== null ? Number(row.expires_at) : null,
    lastUsedAt: row.last_used_at !== null ? Number(row.last_used_at) : null,
    createdAt: Number(row.created_at),
    updatedAt: Number(row.updated_at),
  })
}

function validateIssueOverlayParams(params: IssueOverlayTokenParams): readonly OverlayViewKind[] {
  if (params.label.trim().length === 0) {
    throw new ElysiaError({
      code: INVALID_TOKEN_ERROR_CODE,
      domain: ErrorDomain.RUNTIME,
      message: 'Overlay token label must be non-empty',
      httpStatus: HTTP_STATUS_BAD_REQUEST,
    })
  }
  const dedupedViews = [...new Set(params.views)]
  if (dedupedViews.length === 0 || dedupedViews.some((view) => !VALID_OVERLAY_VIEW_SET.has(view))) {
    throw new ElysiaError({
      code: INVALID_TOKEN_ERROR_CODE,
      domain: ErrorDomain.RUNTIME,
      message: 'Overlay token must authorize at least one valid view',
      httpStatus: HTTP_STATUS_BAD_REQUEST,
      details: { views: params.views },
    })
  }
  return Object.freeze(dedupedViews)
}

/**
 * List persisted instant rules ordered by `priority ASC, created_at ASC`.
 *
 * @param dbService - Active `ctx.db` service.
 * @returns Frozen array of {@link InstantRuleRecord} entries.
 */
export async function listInstantRuleRecords(
  dbService: DatabaseService,
): Promise<readonly InstantRuleRecord[]> {
  const rows = await asLiveStudioDb(dbService.kysely)
    .selectFrom('live_studio__instant_rules')
    .selectAll()
    .orderBy('priority', 'asc')
    .orderBy('created_at', 'asc')
    .execute()
  return Object.freeze(rows.map(mapInstantRuleRow))
}

function buildInstantRuleRowPayload(
  id: string,
  input: UpsertInstantRuleInput,
  nowMs: number,
): LiveStudioInstantRulesTable {
  return {
    id,
    name: input.name.trim(),
    enabled: input.enabled === false ? 0 : 1,
    priority: input.priority ?? DEFAULT_RULE_PRIORITY,
    event_type: input.eventType,
    match_json: JSON.stringify(input.match),
    actions_json: JSON.stringify(input.actions),
    global_cooldown_ms: Math.max(0, Math.trunc(input.globalCooldownMs ?? 0)),
    user_cooldown_ms: Math.max(0, Math.trunc(input.userCooldownMs ?? 0)),
    created_at: nowMs,
    updated_at: nowMs,
  }
}

/**
 * Insert or update an instant rule in `live_studio__instant_rules`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param input - Rule definition to persist.
 * @param nowMs - Current UTC epoch milliseconds.
 * @returns Persisted {@link InstantRuleRecord}.
 */
export async function upsertInstantRuleRecord(
  dbService: DatabaseService,
  input: UpsertInstantRuleInput,
  nowMs: number = Date.now(),
): Promise<InstantRuleRecord> {
  const id = input.id !== undefined && input.id.trim().length > 0 ? input.id.trim() : randomUUID()
  const payload = buildInstantRuleRowPayload(id, input, nowMs)
  const { id: _id, created_at: _createdAt, ...updateFields } = payload

  const row = await dbService.transaction(async (rawTrx) => {
    const trx = asLiveStudioDb(rawTrx)
    await trx
      .insertInto('live_studio__instant_rules')
      .values(payload)
      .onConflict((oc) => oc.column('id').doUpdateSet(updateFields))
      .execute()

    return trx
      .selectFrom('live_studio__instant_rules')
      .selectAll()
      .where('id', '=', id)
      .executeTakeFirstOrThrow()
  })

  return mapInstantRuleRow(row)
}

/**
 * Delete an instant rule by ID from `live_studio__instant_rules`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param id - Rule identifier.
 * @returns `true` if a row was deleted.
 */
export async function deleteInstantRuleRecord(
  dbService: DatabaseService,
  id: string,
): Promise<boolean> {
  const result = await asLiveStudioDb(dbService.kysely)
    .deleteFrom('live_studio__instant_rules')
    .where('id', '=', id)
    .executeTakeFirst()
  return Number(result.numDeletedRows) > 0
}

/**
 * Issue and persist a new read-only OBS overlay token (storing only its SHA-256 hash).
 *
 * @param dbService - Active `ctx.db` service.
 * @param params - Label, allowed view whitelist, optional expiry, and optional style overrides.
 * @param nowMs - Current UTC epoch milliseconds.
 * @returns Token identifier and one-time raw `otk_*` token string.
 */
export async function issueOverlayTokenRecord(
  dbService: DatabaseService,
  params: IssueOverlayTokenParams,
  nowMs: number = Date.now(),
): Promise<IssuedOverlayToken> {
  const allowedViews = validateIssueOverlayParams(params)
  const id = randomUUID()
  const rawToken = `${OVERLAY_TOKEN_PREFIX}${randomBytes(OVERLAY_TOKEN_RANDOM_BYTES).toString('base64url')}`
  const tokenHash = hashOverlayToken(rawToken)

  await asLiveStudioDb(dbService.kysely)
    .insertInto('live_studio__overlay_tokens')
    .values({
      id,
      label: params.label.trim(),
      token_hash: tokenHash,
      views_json: JSON.stringify(allowedViews),
      style_json: JSON.stringify(params.style ?? {}),
      revoked: 0,
      revoked_at: null,
      expires_at: params.expiresAt ?? null,
      last_used_at: null,
      created_at: nowMs,
      updated_at: nowMs,
    })
    .execute()

  return Object.freeze({ id, rawToken })
}

/**
 * Options controlling {@link verifyOverlayTokenRecord}.
 */
export interface VerifyOverlayTokenOptions {
  /** Whether to update `last_used_at` upon verification (defaults to `true`). */
  readonly shouldTouchLastUsed?: boolean
}

/**
 * Update `last_used_at` for an authorized overlay token after both token validity and view-scope
 * checks succeed.
 *
 * @param dbService - Active `ctx.db` service.
 * @param id - Verified overlay token identifier.
 * @param nowMs - Current UTC epoch milliseconds.
 */
export async function touchOverlayTokenLastUsed(
  dbService: DatabaseService,
  id: string,
  nowMs: number = Date.now(),
): Promise<void> {
  await asLiveStudioDb(dbService.kysely)
    .updateTable('live_studio__overlay_tokens')
    .set({ last_used_at: nowMs, updated_at: nowMs })
    .where('id', '=', id)
    .execute()
}

/**
 * Verify a raw `otk_*` overlay token against `live_studio__overlay_tokens`.
 *
 * Enforces SHA-256 hash comparison via `timingSafeEqual`, rejects revoked or expired tokens,
 * and updates `last_used_at` unless `options.shouldTouchLastUsed` is `false`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param rawToken - Raw candidate overlay token.
 * @param nowMs - Current UTC epoch milliseconds.
 * @param options - Optional verification behavior flags.
 * @returns Active {@link OverlayTokenRecord}, or `null` if missing, invalid, revoked, or expired.
 */
export async function verifyOverlayTokenRecord(
  dbService: DatabaseService,
  rawToken: string,
  nowMs: number = Date.now(),
  options: VerifyOverlayTokenOptions = {},
): Promise<OverlayTokenRecord | null> {
  if (
    !rawToken.startsWith(OVERLAY_TOKEN_PREFIX) ||
    rawToken.length <= OVERLAY_TOKEN_PREFIX.length
  ) {
    return null
  }
  const candidateHash = hashOverlayToken(rawToken)
  const db = asLiveStudioDb(dbService.kysely)
  const row = await db
    .selectFrom('live_studio__overlay_tokens')
    .selectAll()
    .where('token_hash', '=', candidateHash)
    .executeTakeFirst()

  if (row === undefined || Number(row.revoked) !== 0) return null
  if (row.expires_at !== null && Number(row.expires_at) <= nowMs) return null

  const expectedBuf = Buffer.from(row.token_hash, 'utf8')
  const candidateBuf = Buffer.from(candidateHash, 'utf8')
  if (expectedBuf.length !== candidateBuf.length || !timingSafeEqual(expectedBuf, candidateBuf)) {
    return null
  }

  if (options.shouldTouchLastUsed !== false) {
    await touchOverlayTokenLastUsed(dbService, row.id, nowMs)
    return mapOverlayTokenRow({ ...row, last_used_at: nowMs, updated_at: nowMs })
  }
  return mapOverlayTokenRow(row)
}

/**
 * Mark an overlay token as revoked in `live_studio__overlay_tokens`.
 *
 * @param dbService - Active `ctx.db` service.
 * @param id - Token identifier to revoke.
 * @param nowMs - Current UTC epoch milliseconds.
 * @returns `true` if an active token was revoked.
 */
export async function revokeOverlayTokenRecord(
  dbService: DatabaseService,
  id: string,
  nowMs: number = Date.now(),
): Promise<boolean> {
  const result = await asLiveStudioDb(dbService.kysely)
    .updateTable('live_studio__overlay_tokens')
    .set({ revoked: 1, revoked_at: nowMs, updated_at: nowMs })
    .where('id', '=', id)
    .where('revoked', '=', 0)
    .executeTakeFirst()
  return Number(result.numUpdatedRows) > 0
}

/**
 * List persisted overlay token metadata records (never exposing token hashes or plaintext).
 *
 * @param dbService - Active `ctx.db` service.
 * @returns Frozen array of {@link OverlayTokenRecord} items sorted newest first.
 */
export async function listOverlayTokenRecords(
  dbService: DatabaseService,
): Promise<readonly OverlayTokenRecord[]> {
  const rows = await asLiveStudioDb(dbService.kysely)
    .selectFrom('live_studio__overlay_tokens')
    .selectAll()
    .orderBy('created_at', 'desc')
    .execute()
  return Object.freeze(rows.map(mapOverlayTokenRow))
}

/**
 * Idempotent identity-domain migration moving legacy non-numeric Open Live `open_id`
 * rows created under `platform = 'bililive'` to `platform = 'bililive-open'`.
 *
 * Delegates all core `users` / `identities` / `permission_policies` writes to the
 * authoritative sole-writer `ctx.identity.migratePlatformDomain()` service in `@elysia-ai/runtime`.
 */

import type { IdentityService, MigratePlatformDomainResult } from '@elysia-ai/runtime'
import { BILILIVE_OPEN_IDENTITY_PLATFORM, BILILIVE_PLATFORM } from './config.ts'

const NUMERIC_WEB_UID_PATTERN = /^\d+$/

/** Summary returned by {@link migrateLegacyBililiveOpenIdentities}. */
export type BililiveIdentityMigrationReport = MigratePlatformDomainResult

/**
 * Determine whether a `platform_uid` represents a Bilibili Open Live `open_id` rather than
 * a decimal numeric Bilibili Web UID.
 *
 * @param platformUid - Stored `identities.platform_uid` value.
 * @returns `true` when `platformUid` is non-empty and not strictly numeric digits.
 */
export function isLegacyBililiveOpenId(platformUid: string): boolean {
  const trimmed = platformUid.trim()
  return trimmed.length > 0 && !NUMERIC_WEB_UID_PATTERN.test(trimmed)
}

/** Options accepted by {@link migrateLegacyBililiveOpenIdentities}. */
export interface BililiveIdentityMigrationOptions {
  /** When `true`, compute candidate counts and merged pairs without writing to the database. */
  readonly dryRun?: boolean
}

/**
 * Idempotently migrate legacy `('bililive', non-numeric open_id)` rows in `identities`
 * to `platform = 'bililive-open'` via `ctx.identity`, preserving numeric Web UIDs and
 * merging split-brain accounts safely when conflicts exist.
 *
 * @param identity - Authoritative `ctx.identity` service.
 * @param nowMs - Current UTC epoch milliseconds used for `updated_at` / `deleted_at`.
 * @param options - Optional execution flags such as `dryRun`.
 * @returns Counts and affected pairs of in-place migrated rows and conflict-merged accounts.
 */
export async function migrateLegacyBililiveOpenIdentities(
  identity: Pick<IdentityService, 'migratePlatformDomain'>,
  nowMs: number = Date.now(),
  options?: BililiveIdentityMigrationOptions,
): Promise<BililiveIdentityMigrationReport> {
  return identity.migratePlatformDomain({
    fromPlatform: BILILIVE_PLATFORM,
    toPlatform: BILILIVE_OPEN_IDENTITY_PLATFORM,
    shouldMigrateUid: isLegacyBililiveOpenId,
    nowMs,
    dryRun: options?.dryRun,
  })
}

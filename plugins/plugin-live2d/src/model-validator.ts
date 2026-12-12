/**
 * Untrusted third-party Live2D `.model3.json` package security validator,
 * PNG/JPEG image header inspector, and safe model directory scanner.
 *
 * Enforces `realpath` + `lstat` confinement (blocking `..`, absolute/UNC/drive paths,
 * NTFS ADS colons, symlink/NTFS junction escapes, and dangling symlinks), hard byte,
 * edge, total-pixel, and asset-count caps, and strict two-tier error classification
 * (fatal security/core-asset rejection vs. tolerable optional-asset warnings).
 */

import { type FileHandle, lstat, open, readdir, realpath, stat } from 'node:fs/promises'
import path from 'node:path'
import { isPlainRecord } from '@elysia-ai/kernel'
import { Live2dErrorCode } from './config.ts'

/** Hard maximum byte size for a `.model3.json` manifest (`1 MiB`). */
export const MAX_MODEL3_JSON_BYTES = 1 * 1024 * 1024

/** Hard maximum byte size for a `.moc3` model binary (`128 MiB`). */
export const MAX_MOC3_BYTES = 128 * 1024 * 1024

/** Hard maximum number of textures per Live2D model (`16`). */
export const MAX_TEXTURE_COUNT = 16

/** Hard maximum byte size for a single texture image (`64 MiB`). */
export const MAX_TEXTURE_FILE_BYTES = 64 * 1024 * 1024

/** Hard maximum cumulative texture file bytes per Live2D model (`256 MiB`). */
export const MAX_TOTAL_TEXTURE_BYTES = 256 * 1024 * 1024

/** Hard maximum width or height for a single texture image (`8192px`). */
export const MAX_TEXTURE_EDGE_PX = 8_192

/** Hard maximum cumulative texture pixel count across all textures (`64,000,000`). */
export const MAX_TOTAL_TEXTURE_PIXELS = 64_000_000

/** Hard maximum number of motions declared in a Live2D model (`256`). */
export const MAX_MOTION_COUNT = 256

/** Hard maximum number of expressions declared in a Live2D model (`128`). */
export const MAX_EXPRESSION_COUNT = 128

/** Hard maximum recursion depth when scanning `modelsDir` (`16`). */
export const MAX_SCAN_DEPTH = 16

/** Hard maximum byte size for optional/extra JSON assets (`1 MiB`). */
export const MAX_EXTRA_JSON_BYTES = 1 * 1024 * 1024

const MODEL3_EXTENSION = '.model3.json'
const PARENT_SEGMENT = '..'
const NULL_CHAR = '\0'
const COLON_CHAR = ':'
const UNC_PREFIX = '\\\\'
const PATH_SPLIT_PATTERN = /[\\/]/
const WINDOWS_DRIVE_PREFIX_PATTERN = /^[a-zA-Z]:/
const ELOOP_ERRNO = 'ELOOP'
const UTF8_ENCODING = 'utf8'

const OPTIONAL_REF_KEYS = ['Physics', 'Pose', 'DisplayInfo', 'UserData'] as const

const PNG_SIGNATURE = Buffer.from([0x89, 0x50, 0x4e, 0x47, 0x0d, 0x0a, 0x1a, 0x0a])
const PNG_IHDR_TAG = Buffer.from('IHDR', 'ascii')
const PNG_MIN_HEADER_BYTES = 24
const PNG_IHDR_LEN_OFFSET = 8
const PNG_IHDR_TYPE_OFFSET = 12
const PNG_WIDTH_OFFSET = 16
const PNG_HEIGHT_OFFSET = 20
const PNG_IHDR_EXPECTED_LEN = 13

const JPEG_MARKER_PREFIX = 0xff
const JPEG_STUFFED_ZERO = 0x00
const JPEG_SOI_MARKER = 0xd8
const JPEG_EOI_MARKER = 0xd9
const JPEG_SOS_MARKER = 0xda
const JPEG_TEM_MARKER = 0x01
const JPEG_RST0_MARKER = 0xd0
const JPEG_RST7_MARKER = 0xd7
const JPEG_SOF_MIN = 0xc0
const JPEG_SOF_MAX = 0xcf
const JPEG_DHT_MARKER = 0xc4
const JPEG_JPG_MARKER = 0xc8
const JPEG_DAC_MARKER = 0xcc
const JPEG_MIN_SOI_BYTES = 2
const JPEG_SEG_LEN_BYTES = 2
const JPEG_MIN_SOF_SEG_LEN = 7
const JPEG_SOF_HEIGHT_OFFSET = 3
const JPEG_SOF_WIDTH_OFFSET = 5
const MAX_JPEG_SEGMENTS = 1_024
const MAX_IMAGE_HEADER_READ_BYTES = 256 * 1024

/**
 * Fatal rejection categories produced by {@link validateModelPackage} (`as const`).
 */
export const ModelValidationErrorKind = {
  PATH_ESCAPE: 'path_escape',
  RESOURCE_LIMIT: 'resource_limit',
  INVALID_MODEL: 'invalid_model',
} as const

/** Union of {@link ModelValidationErrorKind} values. */
export type ModelValidationErrorKind =
  (typeof ModelValidationErrorKind)[keyof typeof ModelValidationErrorKind]

/**
 * Tolerable diagnostic warning codes produced for optional Live2D assets (`as const`).
 */
export const ModelValidationDiagnosticCode = {
  MISSING_OPTIONAL_ASSET: 'missing_optional_asset',
  MALFORMED_OPTIONAL_ENTRY: 'malformed_optional_entry',
  MALFORMED_OPTIONAL_JSON: 'malformed_optional_json',
  MALFORMED_HIT_AREAS: 'malformed_hit_areas',
} as const

/** Union of {@link ModelValidationDiagnosticCode} values. */
export type ModelValidationDiagnosticCode =
  (typeof ModelValidationDiagnosticCode)[keyof typeof ModelValidationDiagnosticCode]

/**
 * Configurable resource caps enforced by {@link validateModelPackage}.
 */
export interface ModelValidationLimits {
  readonly maxModel3JsonBytes: number
  readonly maxMoc3Bytes: number
  readonly maxTextureCount: number
  readonly maxTextureFileBytes: number
  readonly maxTotalTextureBytes: number
  readonly maxTextureEdgePx: number
  readonly maxTotalTexturePixels: number
  readonly maxMotionCount: number
  readonly maxExpressionCount: number
  readonly maxExtraJsonBytes: number
}

/** Default hard resource limits aligned 100% with `63-plugin-live2d.md` §3.2. */
export const DEFAULT_MODEL_VALIDATION_LIMITS: ModelValidationLimits = Object.freeze({
  maxModel3JsonBytes: MAX_MODEL3_JSON_BYTES,
  maxMoc3Bytes: MAX_MOC3_BYTES,
  maxTextureCount: MAX_TEXTURE_COUNT,
  maxTextureFileBytes: MAX_TEXTURE_FILE_BYTES,
  maxTotalTextureBytes: MAX_TOTAL_TEXTURE_BYTES,
  maxTextureEdgePx: MAX_TEXTURE_EDGE_PX,
  maxTotalTexturePixels: MAX_TOTAL_TEXTURE_PIXELS,
  maxMotionCount: MAX_MOTION_COUNT,
  maxExpressionCount: MAX_EXPRESSION_COUNT,
  maxExtraJsonBytes: MAX_EXTRA_JSON_BYTES,
})

/** Parsed dimensions and format extracted from a PNG or JPEG header. */
export interface ParsedImageDimensions {
  readonly width: number
  readonly height: number
  readonly format: 'png' | 'jpeg'
}

/** Outcome returned by {@link parseImageHeaderBytes} and {@link inspectImageHeaderFile}. */
export type ImageHeaderInspectionResult =
  | { readonly isOk: true; readonly dimensions: ParsedImageDimensions }
  | { readonly isOk: false; readonly errorMessage: string }

/** Non-fatal tolerable warning collected while validating optional model assets. */
export interface ModelValidationDiagnostic {
  readonly severity: 'warning'
  readonly code: ModelValidationDiagnosticCode
  readonly message: string
  readonly assetPath?: string
}

/** Validated texture asset metadata including parsed dimensions and byte size. */
export interface ValidatedTextureAsset {
  readonly relativePath: string
  readonly canonicalPath: string
  readonly bytes: number
  readonly width: number
  readonly height: number
  readonly format: 'png' | 'jpeg'
}

/** Validated expression entry belonging to a model package. */
export interface ValidatedExpressionAsset {
  readonly name: string
  readonly relativePath: string
  readonly canonicalPath: string
}

/** Validated motion entry belonging to a model package. */
export interface ValidatedMotionAsset {
  readonly name: string
  readonly group: string
  readonly index: number
  readonly relativePath: string
  readonly canonicalPath: string
}

/** Fully validated third-party Live2D model package safe to load on the renderer. */
export interface ValidatedModelPackage {
  readonly relativeModelPath: string
  readonly canonicalModelRoot: string
  readonly canonicalModel3Path: string
  readonly canonicalMoc3Path: string
  readonly textures: readonly ValidatedTextureAsset[]
  readonly totalTextureBytes: number
  readonly totalTexturePixels: number
  readonly expressions: readonly ValidatedExpressionAsset[]
  readonly motions: readonly ValidatedMotionAsset[]
  readonly physicsPath: string | null
  readonly posePath: string | null
  readonly diagnostics: readonly string[]
}

/** Discriminated two-tier outcome returned by {@link validateModelPackage}. */
export type ModelValidationResult =
  | {
      readonly isOk: true
      readonly severity: 'ok' | 'warning'
      readonly package: ValidatedModelPackage
      readonly diagnostics: readonly ModelValidationDiagnostic[]
    }
  | {
      readonly isOk: false
      readonly severity: 'fatal'
      readonly errorKind: ModelValidationErrorKind
      readonly errorCode: Live2dErrorCode
      readonly errorMessage: string
      readonly diagnostics: readonly ModelValidationDiagnostic[]
    }

/** Discriminated outcome returned by single-asset validation helpers. */
export type ControlledAssetValidationResult =
  | { readonly isOk: true; readonly canonicalPath: string }
  | {
      readonly isOk: false
      readonly errorKind: ModelValidationErrorKind
      readonly errorCode: Live2dErrorCode
      readonly errorMessage: string
    }

interface MutablePackageState {
  readonly canonicalModelRoot: string
  readonly textures: ValidatedTextureAsset[]
  readonly expressions: ValidatedExpressionAsset[]
  readonly motions: ValidatedMotionAsset[]
  readonly diagnostics: ModelValidationDiagnostic[]
  totalTextureBytes: number
  totalTexturePixels: number
  physicsPath: string | null
  posePath: string | null
}

interface FatalValidationFailure {
  readonly errorKind: ModelValidationErrorKind
  readonly errorMessage: string
}

function mapErrorKindToCode(errorKind: ModelValidationErrorKind): Live2dErrorCode {
  if (errorKind === ModelValidationErrorKind.PATH_ESCAPE) return Live2dErrorCode.PATH_ESCAPE
  if (errorKind === ModelValidationErrorKind.RESOURCE_LIMIT) return Live2dErrorCode.RESOURCE_LIMIT
  return Live2dErrorCode.INVALID_MODEL
}

function readErrnoCode(error: unknown): string | undefined {
  if (error === null || typeof error !== 'object') return undefined
  const code = (error as { readonly code?: unknown }).code
  return typeof code === 'string' ? code : undefined
}

function normalizeForPlatformCompare(targetPath: string): string {
  const resolved = path.resolve(targetPath)
  return process.platform === 'win32' ? resolved.toLowerCase() : resolved
}

/**
 * Determine whether `canonicalTarget` resides inside (or optionally equals) `canonicalRoot`.
 *
 * Uses case-insensitive path comparison on Windows and exact byte comparison on POSIX.
 *
 * @param canonicalTarget - Realpath-resolved target path.
 * @param canonicalRoot - Realpath-resolved allowed root directory.
 * @param isEqualAllowed - When `true`, allows `canonicalTarget` to equal `canonicalRoot`.
 * @returns `true` if `canonicalTarget` stays within `canonicalRoot`.
 */
export function isCanonicalPathConfined(
  canonicalTarget: string,
  canonicalRoot: string,
  isEqualAllowed: boolean,
): boolean {
  if (canonicalTarget.startsWith(UNC_PREFIX)) return false
  const normalizedTarget = normalizeForPlatformCompare(canonicalTarget)
  const normalizedRoot = normalizeForPlatformCompare(canonicalRoot)
  if (normalizedTarget === normalizedRoot) return isEqualAllowed
  const prefix = normalizedRoot.endsWith(path.sep) ? normalizedRoot : `${normalizedRoot}${path.sep}`
  return normalizedTarget.startsWith(prefix)
}

/**
 * Perform lexical path safety checks rejecting empty paths, null bytes, absolute/UNC/drive
 * prefixes, NTFS ADS colons, and `..` traversal segments before touching the filesystem.
 *
 * @param rawPath - Untrusted relative asset path.
 * @returns Validation outcome with optional rejection message.
 */
export function validateLexicalRelativePath(
  rawPath: string,
): { readonly isSafe: true } | { readonly isSafe: false; readonly errorMessage: string } {
  if (rawPath.length === 0) {
    return { isSafe: false, errorMessage: 'Relative asset path must not be empty' }
  }
  if (rawPath.startsWith('/') || rawPath.startsWith('\\')) {
    return { isSafe: false, errorMessage: 'Absolute paths are forbidden in Live2D references' }
  }
  if (WINDOWS_DRIVE_PREFIX_PATTERN.test(rawPath)) {
    return {
      isSafe: false,
      errorMessage: 'Windows drive-prefixed paths are forbidden in Live2D references',
    }
  }

  for (const segment of rawPath.split(PATH_SPLIT_PATTERN)) {
    if (segment === PARENT_SEGMENT || segment.includes(NULL_CHAR) || segment.includes(COLON_CHAR)) {
      return {
        isSafe: false,
        errorMessage: `Path traversal or unsafe segment forbidden in Live2D reference "${rawPath}"`,
      }
    }
  }
  return { isSafe: true }
}

async function inspectExistingProbeConfinement(
  probe: string,
  canonicalRoot: string,
): Promise<'confined' | 'escaped' | 'missing'> {
  let linkStat: Awaited<ReturnType<typeof lstat>>
  try {
    linkStat = await lstat(probe)
  } catch {
    return 'missing'
  }
  try {
    const resolved = await realpath(probe)
    return isCanonicalPathConfined(resolved, canonicalRoot, true) ? 'confined' : 'escaped'
  } catch {
    return linkStat.isSymbolicLink() ? 'escaped' : 'missing'
  }
}

async function isMissingCandidateConfined(
  candidatePath: string,
  canonicalRoot: string,
): Promise<boolean> {
  let probe = candidatePath
  while (true) {
    const outcome = await inspectExistingProbeConfinement(probe, canonicalRoot)
    if (outcome !== 'missing') return outcome === 'confined'
    const parent = path.dirname(probe)
    if (parent === probe) return false
    probe = parent
  }
}

function buildAssetFailure(
  errorKind: ModelValidationErrorKind,
  errorMessage: string,
): {
  readonly isOk: false
  readonly errorKind: ModelValidationErrorKind
  readonly errorCode: Live2dErrorCode
  readonly errorMessage: string
} {
  return {
    isOk: false,
    errorKind,
    errorCode: mapErrorKindToCode(errorKind),
    errorMessage,
  }
}

async function resolveConfinedFile(
  canonicalRoot: string,
  relativePath: string,
): Promise<ControlledAssetValidationResult> {
  const lexical = validateLexicalRelativePath(relativePath)
  if (!lexical.isSafe) {
    return buildAssetFailure(ModelValidationErrorKind.PATH_ESCAPE, lexical.errorMessage)
  }

  const candidatePath = path.resolve(canonicalRoot, relativePath)
  let canonicalPath: string
  try {
    canonicalPath = await realpath(candidatePath)
  } catch (error: unknown) {
    const isConfined =
      readErrnoCode(error) !== ELOOP_ERRNO &&
      (await isMissingCandidateConfined(candidatePath, canonicalRoot))
    const errorKind = isConfined
      ? ModelValidationErrorKind.INVALID_MODEL
      : ModelValidationErrorKind.PATH_ESCAPE
    const errorMessage = isConfined
      ? `Referenced file does not exist: ${relativePath}`
      : `Symlink, junction, or dangling link escapes allowed directory: ${relativePath}`
    return buildAssetFailure(errorKind, errorMessage)
  }

  if (!isCanonicalPathConfined(canonicalPath, canonicalRoot, false)) {
    return buildAssetFailure(
      ModelValidationErrorKind.PATH_ESCAPE,
      `Resolved canonical path escapes allowed directory: ${relativePath}`,
    )
  }

  const fileStat = await stat(canonicalPath)
  if (!fileStat.isFile()) {
    return buildAssetFailure(
      ModelValidationErrorKind.INVALID_MODEL,
      `Referenced path is not a regular file: ${relativePath}`,
    )
  }
  return { isOk: true, canonicalPath }
}

async function resolveCanonicalDirectory(dirPath: string): Promise<string | null> {
  if (dirPath.trim().length === 0) return null
  try {
    const canonicalDir = await realpath(dirPath)
    if (canonicalDir.startsWith(UNC_PREFIX)) return null
    const dirStat = await stat(canonicalDir)
    return dirStat.isDirectory() ? canonicalDir : null
  } catch {
    return null
  }
}

function isJpegSofMarker(marker: number): boolean {
  return (
    marker >= JPEG_SOF_MIN &&
    marker <= JPEG_SOF_MAX &&
    marker !== JPEG_DHT_MARKER &&
    marker !== JPEG_JPG_MARKER &&
    marker !== JPEG_DAC_MARKER
  )
}

function isJpegStandaloneMarker(marker: number): boolean {
  return marker === JPEG_TEM_MARKER || (marker >= JPEG_RST0_MARKER && marker <= JPEG_RST7_MARKER)
}

function parsePngHeader(bytes: Uint8Array): ImageHeaderInspectionResult {
  if (bytes.byteLength < PNG_MIN_HEADER_BYTES) {
    return { isOk: false, errorMessage: 'Truncated PNG header' }
  }
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  const ihdrLen = view.readUInt32BE(PNG_IHDR_LEN_OFFSET)
  const hasIhdrTag = view
    .subarray(PNG_IHDR_TYPE_OFFSET, PNG_IHDR_TYPE_OFFSET + PNG_IHDR_TAG.byteLength)
    .equals(PNG_IHDR_TAG)
  if (ihdrLen !== PNG_IHDR_EXPECTED_LEN || !hasIhdrTag) {
    return { isOk: false, errorMessage: 'Invalid PNG IHDR chunk' }
  }

  const width = view.readUInt32BE(PNG_WIDTH_OFFSET)
  const height = view.readUInt32BE(PNG_HEIGHT_OFFSET)
  if (width === 0 || height === 0) {
    return { isOk: false, errorMessage: 'PNG dimensions must be positive' }
  }
  return { isOk: true, dimensions: Object.freeze({ width, height, format: 'png' }) }
}

function parseJpegSofSegment(
  view: Buffer,
  offset: number,
  segmentLength: number,
): ImageHeaderInspectionResult {
  if (segmentLength < JPEG_MIN_SOF_SEG_LEN) {
    return { isOk: false, errorMessage: 'Truncated JPEG SOF marker' }
  }
  const height = view.readUInt16BE(offset + JPEG_SOF_HEIGHT_OFFSET)
  const width = view.readUInt16BE(offset + JPEG_SOF_WIDTH_OFFSET)
  if (width === 0 || height === 0) {
    return { isOk: false, errorMessage: 'JPEG dimensions must be positive' }
  }
  return { isOk: true, dimensions: Object.freeze({ width, height, format: 'jpeg' }) }
}

function parseJpegHeader(bytes: Uint8Array): ImageHeaderInspectionResult {
  const view = Buffer.from(bytes.buffer, bytes.byteOffset, bytes.byteLength)
  let offset = JPEG_MIN_SOI_BYTES

  for (let segCount = 0; segCount < MAX_JPEG_SEGMENTS && offset < view.byteLength; segCount += 1) {
    if (view[offset] !== JPEG_MARKER_PREFIX) {
      return { isOk: false, errorMessage: 'Unexpected non-marker bytes in JPEG header' }
    }
    while (offset < view.byteLength && view[offset] === JPEG_MARKER_PREFIX) offset += 1
    if (offset >= view.byteLength) break

    const marker = view[offset] as number
    offset += 1
    if (marker === JPEG_STUFFED_ZERO || marker === JPEG_SOI_MARKER) {
      return { isOk: false, errorMessage: 'Illegal JPEG marker in header stream' }
    }
    if (marker === JPEG_EOI_MARKER || marker === JPEG_SOS_MARKER) {
      return { isOk: false, errorMessage: 'JPEG stream ended before SOF dimension marker' }
    }
    if (isJpegStandaloneMarker(marker)) continue
    if (offset + JPEG_SEG_LEN_BYTES > view.byteLength) {
      return { isOk: false, errorMessage: 'Truncated JPEG segment length' }
    }

    const segmentLength = view.readUInt16BE(offset)
    if (segmentLength < JPEG_SEG_LEN_BYTES || offset + segmentLength > view.byteLength) {
      return { isOk: false, errorMessage: 'Invalid or truncated JPEG segment' }
    }
    if (isJpegSofMarker(marker)) {
      return parseJpegSofSegment(view, offset, segmentLength)
    }
    offset += segmentLength
  }

  return {
    isOk: false,
    errorMessage: 'JPEG SOF dimension marker not found within header scan budget',
  }
}

/**
 * Parse image dimensions and magic signature from an in-memory PNG or JPEG byte prefix.
 *
 * @param bytes - Raw file bytes (at least header prefix).
 * @returns Parsed {@link ParsedImageDimensions} or a diagnostic rejection message.
 */
export function parseImageHeaderBytes(bytes: Uint8Array): ImageHeaderInspectionResult {
  if (
    bytes.byteLength >= PNG_SIGNATURE.byteLength &&
    Buffer.from(bytes.buffer, bytes.byteOffset, PNG_SIGNATURE.byteLength).equals(PNG_SIGNATURE)
  ) {
    return parsePngHeader(bytes)
  }
  if (
    bytes.byteLength >= JPEG_MIN_SOI_BYTES &&
    bytes[0] === JPEG_MARKER_PREFIX &&
    bytes[1] === JPEG_SOI_MARKER
  ) {
    return parseJpegHeader(bytes)
  }
  return {
    isOk: false,
    errorMessage: 'Unsupported or forged image signature (expected PNG or JPEG)',
  }
}

async function readBoundedBytesFromHandle(
  fileHandle: FileHandle,
  maxBytes: number,
  label: string,
): Promise<
  | { readonly isOk: true; readonly bytes: Buffer }
  | {
      readonly isOk: false
      readonly errorKind: ModelValidationErrorKind
      readonly errorMessage: string
    }
> {
  const fileStat = await fileHandle.stat()
  if (!fileStat.isFile()) {
    return {
      isOk: false,
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: `${label} is not a regular file`,
    }
  }
  if (fileStat.size === 0) {
    return {
      isOk: false,
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: `${label} is empty`,
    }
  }
  if (fileStat.size > maxBytes) {
    return {
      isOk: false,
      errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
      errorMessage: `${label} exceeds hard byte limit (${String(maxBytes)} bytes)`,
    }
  }

  // Read directly from the already-opened FileHandle with a +1 sentinel byte to prevent
  // TOCTOU growth races between fstat() and reading payload bytes.
  const buffer = Buffer.allocUnsafe(maxBytes + 1)
  let totalRead = 0
  while (totalRead <= maxBytes) {
    const { bytesRead } = await fileHandle.read(
      buffer,
      totalRead,
      buffer.byteLength - totalRead,
      totalRead,
    )
    if (bytesRead === 0) break
    totalRead += bytesRead
  }
  if (totalRead === 0) {
    return {
      isOk: false,
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: `${label} is empty`,
    }
  }
  if (totalRead > maxBytes) {
    return {
      isOk: false,
      errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
      errorMessage: `${label} exceeds hard byte limit (${String(maxBytes)} bytes)`,
    }
  }
  return { isOk: true, bytes: buffer.subarray(0, totalRead) }
}

/**
 * Safely resolve and read a regular file strictly confined inside `rootDir` using a single
 * opened `FileHandle` (`realpath` -> `open` -> `fstat` -> bounded read), eliminating TOCTOU
 * windows between size checks and file reads.
 *
 * @param rootDir - Whitelisted root directory.
 * @param relativePath - Untrusted relative file path inside `rootDir`.
 * @param maxBytes - Maximum permitted payload size in bytes.
 * @returns Confined file bytes and canonical path, or a structured failure.
 */
export async function readConfinedFileBounded(
  rootDir: string,
  relativePath: string,
  maxBytes: number,
): Promise<
  | { readonly isOk: true; readonly canonicalPath: string; readonly bytes: Buffer }
  | {
      readonly isOk: false
      readonly errorKind: ModelValidationErrorKind
      readonly errorCode: Live2dErrorCode
      readonly errorMessage: string
    }
> {
  const canonicalRoot = await resolveCanonicalDirectory(rootDir)
  if (canonicalRoot === null) {
    return buildAssetFailure(
      ModelValidationErrorKind.PATH_ESCAPE,
      'Configured asset root directory does not exist',
    )
  }
  const resolved = await resolveConfinedFile(canonicalRoot, relativePath)
  if (!resolved.isOk) return resolved

  let fileHandle: FileHandle
  try {
    fileHandle = await open(resolved.canonicalPath, 'r')
  } catch {
    return buildAssetFailure(
      ModelValidationErrorKind.INVALID_MODEL,
      `Unable to open referenced file: ${relativePath}`,
    )
  }

  try {
    const readOutcome = await readBoundedBytesFromHandle(fileHandle, maxBytes, relativePath)
    if (!readOutcome.isOk) {
      return buildAssetFailure(readOutcome.errorKind, readOutcome.errorMessage)
    }
    return { isOk: true, canonicalPath: resolved.canonicalPath, bytes: readOutcome.bytes }
  } finally {
    await fileHandle.close()
  }
}

async function inspectImageHeaderHandle(
  fileHandle: FileHandle,
): Promise<ImageHeaderInspectionResult> {
  const buffer = Buffer.allocUnsafe(MAX_IMAGE_HEADER_READ_BYTES)
  const { bytesRead } = await fileHandle.read(buffer, 0, MAX_IMAGE_HEADER_READ_BYTES, 0)
  if (bytesRead === 0) {
    return { isOk: false, errorMessage: 'Texture image file is empty' }
  }
  return parseImageHeaderBytes(buffer.subarray(0, bytesRead))
}

/**
 * Inspect the PNG or JPEG image header of a file on disk using a bounded prefix read.
 *
 * @param filePath - Canonical absolute path to a regular image file.
 * @returns Parsed {@link ParsedImageDimensions} or a diagnostic rejection message.
 */
export async function inspectImageHeaderFile(
  filePath: string,
): Promise<ImageHeaderInspectionResult> {
  const fileHandle = await open(filePath, 'r')
  try {
    return await inspectImageHeaderHandle(fileHandle)
  } finally {
    await fileHandle.close()
  }
}

async function readBoundedJsonObject(
  canonicalPath: string,
  maxBytes: number,
  label: string,
): Promise<
  | { readonly isOk: true; readonly data: Readonly<Record<string, unknown>> }
  | {
      readonly isOk: false
      readonly errorKind: ModelValidationErrorKind
      readonly errorMessage: string
    }
> {
  const fileHandle = await open(canonicalPath, 'r')
  let rawBytes: Buffer
  try {
    const readOutcome = await readBoundedBytesFromHandle(fileHandle, maxBytes, label)
    if (!readOutcome.isOk) return readOutcome
    rawBytes = readOutcome.bytes
  } finally {
    await fileHandle.close()
  }

  let parsed: unknown
  try {
    parsed = JSON.parse(rawBytes.toString(UTF8_ENCODING))
  } catch {
    return {
      isOk: false,
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: `${label} contains malformed JSON`,
    }
  }

  if (!isPlainRecord(parsed)) {
    return {
      isOk: false,
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: `${label} must be a JSON object`,
    }
  }
  return { isOk: true, data: parsed }
}

async function validateMocAsset(
  fileRefs: Readonly<Record<string, unknown>>,
  canonicalModelRoot: string,
  limits: ModelValidationLimits,
): Promise<{ readonly isOk: true; readonly canonicalMoc3Path: string } | FatalValidationFailure> {
  const mocRel = typeof fileRefs.Moc === 'string' ? fileRefs.Moc : ''
  if (mocRel.length === 0) {
    return {
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: 'model3.json missing required FileReferences.Moc',
    }
  }

  const resolved = await resolveConfinedFile(canonicalModelRoot, mocRel)
  if (!resolved.isOk) {
    return { errorKind: resolved.errorKind, errorMessage: resolved.errorMessage }
  }

  const fileHandle = await open(resolved.canonicalPath, 'r')
  try {
    const mocStat = await fileHandle.stat()
    if (!mocStat.isFile() || mocStat.size === 0) {
      return {
        errorKind: ModelValidationErrorKind.INVALID_MODEL,
        errorMessage: 'Referenced .moc3 file is empty or not a regular file',
      }
    }
    if (mocStat.size > limits.maxMoc3Bytes) {
      return {
        errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
        errorMessage: `Referenced .moc3 file exceeds ${String(limits.maxMoc3Bytes)} byte hard limit`,
      }
    }
    return { isOk: true, canonicalMoc3Path: resolved.canonicalPath }
  } finally {
    await fileHandle.close()
  }
}

async function checkTextureImageLimitsFromHandle(
  fileHandle: FileHandle,
  canonicalPath: string,
  texRel: string,
  texBytes: number,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<FatalValidationFailure | null> {
  const header = await inspectImageHeaderHandle(fileHandle)
  if (!header.isOk) {
    return {
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: `Invalid texture image "${texRel}": ${header.errorMessage}`,
    }
  }

  const { width, height, format } = header.dimensions
  if (width > limits.maxTextureEdgePx || height > limits.maxTextureEdgePx) {
    return {
      errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
      errorMessage: `Texture dimensions exceed ${String(limits.maxTextureEdgePx)}px edge limit: ${texRel}`,
    }
  }

  state.totalTexturePixels += width * height
  if (state.totalTexturePixels > limits.maxTotalTexturePixels) {
    return {
      errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
      errorMessage: `Cumulative texture pixel count exceeds ${String(limits.maxTotalTexturePixels)} limit`,
    }
  }

  state.textures.push(
    Object.freeze({
      relativePath: texRel,
      canonicalPath,
      bytes: texBytes,
      width,
      height,
      format,
    }),
  )
  return null
}

async function validateSingleTextureAsset(
  texRel: string,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<FatalValidationFailure | null> {
  const resolved = await resolveConfinedFile(state.canonicalModelRoot, texRel)
  if (!resolved.isOk) {
    return { errorKind: resolved.errorKind, errorMessage: resolved.errorMessage }
  }

  const fileHandle = await open(resolved.canonicalPath, 'r')
  try {
    const texStat = await fileHandle.stat()
    if (!texStat.isFile() || texStat.size === 0) {
      return {
        errorKind: ModelValidationErrorKind.INVALID_MODEL,
        errorMessage: `Texture file is empty: ${texRel}`,
      }
    }
    if (texStat.size > limits.maxTextureFileBytes) {
      return {
        errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
        errorMessage: `Texture file exceeds single-texture byte limit: ${texRel}`,
      }
    }

    state.totalTextureBytes += texStat.size
    if (state.totalTextureBytes > limits.maxTotalTextureBytes) {
      return {
        errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
        errorMessage: 'Cumulative texture file size exceeds hard limit',
      }
    }

    return await checkTextureImageLimitsFromHandle(
      fileHandle,
      resolved.canonicalPath,
      texRel,
      texStat.size,
      state,
      limits,
    )
  } finally {
    await fileHandle.close()
  }
}

async function validateTextureAssets(
  fileRefs: Readonly<Record<string, unknown>>,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<FatalValidationFailure | null> {
  if (!Array.isArray(fileRefs.Textures) || fileRefs.Textures.length === 0) {
    return {
      errorKind: ModelValidationErrorKind.INVALID_MODEL,
      errorMessage: 'model3.json missing required non-empty FileReferences.Textures array',
    }
  }
  if (fileRefs.Textures.length > limits.maxTextureCount) {
    return {
      errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
      errorMessage: `Texture count exceeds maximum limit of ${String(limits.maxTextureCount)}`,
    }
  }

  for (const entry of fileRefs.Textures) {
    if (typeof entry !== 'string' || entry.length === 0) {
      return {
        errorKind: ModelValidationErrorKind.INVALID_MODEL,
        errorMessage: 'Texture entry in FileReferences.Textures must be a non-empty string',
      }
    }
    const failure = await validateSingleTextureAsset(entry, state, limits)
    if (failure !== null) return failure
  }
  return null
}

function pushWarning(
  state: MutablePackageState,
  code: ModelValidationDiagnosticCode,
  message: string,
  assetPath?: string,
): void {
  state.diagnostics.push(
    Object.freeze({
      severity: 'warning',
      code,
      message,
      ...(assetPath !== undefined ? { assetPath } : {}),
    }),
  )
}

async function resolveOptionalJsonAsset(
  canonicalModelRoot: string,
  relativePath: string,
  label: string,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<
  | { readonly status: 'ok'; readonly canonicalPath: string }
  | { readonly status: 'skipped' }
  | { readonly status: 'fatal'; readonly failure: FatalValidationFailure }
> {
  const resolved = await resolveConfinedFile(canonicalModelRoot, relativePath)
  if (!resolved.isOk) {
    if (resolved.errorKind === ModelValidationErrorKind.PATH_ESCAPE) {
      return {
        status: 'fatal',
        failure: { errorKind: resolved.errorKind, errorMessage: resolved.errorMessage },
      }
    }
    pushWarning(
      state,
      ModelValidationDiagnosticCode.MISSING_OPTIONAL_ASSET,
      `Missing optional ${label}: ${relativePath}`,
      relativePath,
    )
    return { status: 'skipped' }
  }

  const parsed = await readBoundedJsonObject(
    resolved.canonicalPath,
    limits.maxExtraJsonBytes,
    label,
  )
  if (!parsed.isOk) {
    if (parsed.errorKind === ModelValidationErrorKind.RESOURCE_LIMIT) {
      return {
        status: 'fatal',
        failure: { errorKind: parsed.errorKind, errorMessage: parsed.errorMessage },
      }
    }
    pushWarning(
      state,
      ModelValidationDiagnosticCode.MALFORMED_OPTIONAL_JSON,
      `Malformed optional ${label} JSON (${parsed.errorMessage}): ${relativePath}`,
      relativePath,
    )
    return { status: 'skipped' }
  }
  return { status: 'ok', canonicalPath: resolved.canonicalPath }
}

async function validateExpressions(
  fileRefs: Readonly<Record<string, unknown>>,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<FatalValidationFailure | null> {
  if (fileRefs.Expressions === undefined) return null
  if (!Array.isArray(fileRefs.Expressions)) {
    pushWarning(
      state,
      ModelValidationDiagnosticCode.MALFORMED_OPTIONAL_ENTRY,
      'Malformed FileReferences.Expressions (expected array)',
    )
    return null
  }
  if (fileRefs.Expressions.length > limits.maxExpressionCount) {
    return {
      errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
      errorMessage: `Expression count exceeds maximum limit of ${String(limits.maxExpressionCount)}`,
    }
  }

  for (const item of fileRefs.Expressions) {
    const name = isPlainRecord(item) && typeof item.Name === 'string' ? item.Name : ''
    const fileRel = isPlainRecord(item) && typeof item.File === 'string' ? item.File : ''
    if (name.length === 0 || fileRel.length === 0) {
      pushWarning(
        state,
        ModelValidationDiagnosticCode.MALFORMED_OPTIONAL_ENTRY,
        'Skipped expression entry missing Name or File',
      )
      continue
    }

    const asset = await resolveOptionalJsonAsset(
      state.canonicalModelRoot,
      fileRel,
      `expression '${name}'`,
      state,
      limits,
    )
    if (asset.status === 'fatal') return asset.failure
    if (asset.status === 'ok') {
      state.expressions.push(
        Object.freeze({ name, relativePath: fileRel, canonicalPath: asset.canonicalPath }),
      )
    }
  }
  return null
}

function appendValidatedMotion(
  item: unknown,
  groupName: string,
  index: number,
  relativePath: string,
  canonicalPath: string,
  state: MutablePackageState,
): void {
  const explicitName = isPlainRecord(item) && typeof item.Name === 'string' ? item.Name : ''
  const name = explicitName.length > 0 ? explicitName : `${groupName}/${String(index)}`
  state.motions.push(Object.freeze({ name, group: groupName, index, relativePath, canonicalPath }))
}

async function validateMotionGroup(
  groupName: string,
  entries: readonly unknown[],
  counter: { total: number },
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<FatalValidationFailure | null> {
  for (let idx = 0; idx < entries.length; idx += 1) {
    counter.total += 1
    if (counter.total > limits.maxMotionCount) {
      return {
        errorKind: ModelValidationErrorKind.RESOURCE_LIMIT,
        errorMessage: `Motion count exceeds maximum limit of ${String(limits.maxMotionCount)}`,
      }
    }

    const item = entries[idx]
    const fileRel = isPlainRecord(item) && typeof item.File === 'string' ? item.File : ''
    if (fileRel.length === 0) {
      pushWarning(
        state,
        ModelValidationDiagnosticCode.MALFORMED_OPTIONAL_ENTRY,
        `Skipped motion entry without File in group '${groupName}'`,
      )
      continue
    }

    const asset = await resolveOptionalJsonAsset(
      state.canonicalModelRoot,
      fileRel,
      `motion '${groupName}/${String(idx)}'`,
      state,
      limits,
    )
    if (asset.status === 'fatal') return asset.failure
    if (asset.status === 'ok') {
      appendValidatedMotion(item, groupName, idx, fileRel, asset.canonicalPath, state)
    }
  }
  return null
}

async function validateMotions(
  fileRefs: Readonly<Record<string, unknown>>,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<FatalValidationFailure | null> {
  if (fileRefs.Motions === undefined) return null
  if (!isPlainRecord(fileRefs.Motions)) {
    pushWarning(
      state,
      ModelValidationDiagnosticCode.MALFORMED_OPTIONAL_ENTRY,
      'Malformed FileReferences.Motions (expected object)',
    )
    return null
  }

  const counter = { total: 0 }
  for (const [groupName, groupEntries] of Object.entries(fileRefs.Motions)) {
    if (!Array.isArray(groupEntries)) {
      pushWarning(
        state,
        ModelValidationDiagnosticCode.MALFORMED_OPTIONAL_ENTRY,
        `Skipped malformed motion group '${groupName}'`,
      )
      continue
    }
    const failure = await validateMotionGroup(groupName, groupEntries, counter, state, limits)
    if (failure !== null) return failure
  }
  return null
}

async function validateOptionalRefs(
  fileRefs: Readonly<Record<string, unknown>>,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<FatalValidationFailure | null> {
  for (const refKey of OPTIONAL_REF_KEYS) {
    const rawValue = fileRefs[refKey]
    if (typeof rawValue !== 'string' || rawValue.length === 0) continue

    const asset = await resolveOptionalJsonAsset(
      state.canonicalModelRoot,
      rawValue,
      refKey,
      state,
      limits,
    )
    if (asset.status === 'fatal') return asset.failure
    if (asset.status === 'ok') {
      if (refKey === 'Physics') state.physicsPath = asset.canonicalPath
      else if (refKey === 'Pose') state.posePath = asset.canonicalPath
    }
  }
  return null
}

function validateHitAreas(
  manifest: Readonly<Record<string, unknown>>,
  state: MutablePackageState,
): void {
  if (manifest.HitAreas === undefined) return
  if (!Array.isArray(manifest.HitAreas)) {
    pushWarning(
      state,
      ModelValidationDiagnosticCode.MALFORMED_HIT_AREAS,
      'Malformed HitAreas field (expected array)',
    )
    return
  }

  for (const [idx, entry] of manifest.HitAreas.entries()) {
    const hasValidId = isPlainRecord(entry) && typeof entry.Id === 'string' && entry.Id.length > 0
    const hasValidName =
      isPlainRecord(entry) && typeof entry.Name === 'string' && entry.Name.length > 0
    if (!hasValidId || !hasValidName) {
      pushWarning(
        state,
        ModelValidationDiagnosticCode.MALFORMED_HIT_AREAS,
        `HitAreas[${String(idx)}] missing required Id or Name`,
      )
    }
  }
}

function buildFatalResult(
  failure: FatalValidationFailure,
  diagnostics: readonly ModelValidationDiagnostic[],
): ModelValidationResult {
  return Object.freeze({
    isOk: false,
    severity: 'fatal',
    errorKind: failure.errorKind,
    errorCode: mapErrorKindToCode(failure.errorKind),
    errorMessage: failure.errorMessage,
    diagnostics: Object.freeze([...diagnostics]),
  })
}

async function validateManifestAssets(
  manifest: Readonly<Record<string, unknown>>,
  fileRefs: Readonly<Record<string, unknown>>,
  state: MutablePackageState,
  limits: ModelValidationLimits,
): Promise<
  | { readonly isOk: true; readonly canonicalMoc3Path: string }
  | { readonly isOk: false; readonly failure: FatalValidationFailure }
> {
  const mocResult = await validateMocAsset(fileRefs, state.canonicalModelRoot, limits)
  if (!('isOk' in mocResult)) return { isOk: false, failure: mocResult }

  const textureFailure = await validateTextureAssets(fileRefs, state, limits)
  if (textureFailure !== null) return { isOk: false, failure: textureFailure }

  const exprFailure = await validateExpressions(fileRefs, state, limits)
  if (exprFailure !== null) return { isOk: false, failure: exprFailure }

  const motionFailure = await validateMotions(fileRefs, state, limits)
  if (motionFailure !== null) return { isOk: false, failure: motionFailure }

  const optFailure = await validateOptionalRefs(fileRefs, state, limits)
  if (optFailure !== null) return { isOk: false, failure: optFailure }

  validateHitAreas(manifest, state)
  return { isOk: true, canonicalMoc3Path: mocResult.canonicalMoc3Path }
}

function buildManifestFailure(
  errorKind: ModelValidationErrorKind,
  errorMessage: string,
): { readonly isOk: false; readonly failure: FatalValidationFailure } {
  return { isOk: false, failure: { errorKind, errorMessage } }
}

async function resolveManifestFilePath(
  modelsRootDir: string,
  relativeModelPath: string,
): Promise<
  | { readonly isOk: true; readonly canonicalRoot: string; readonly canonicalModel3Path: string }
  | { readonly isOk: false; readonly failure: FatalValidationFailure }
> {
  const canonicalRoot = await resolveCanonicalDirectory(modelsRootDir)
  if (canonicalRoot === null) {
    return buildManifestFailure(
      ModelValidationErrorKind.PATH_ESCAPE,
      'Configured models directory does not exist or is invalid',
    )
  }
  const lexicalCheck = validateLexicalRelativePath(relativeModelPath)
  if (!lexicalCheck.isSafe) {
    return buildManifestFailure(ModelValidationErrorKind.PATH_ESCAPE, lexicalCheck.errorMessage)
  }
  if (!relativeModelPath.toLowerCase().endsWith(MODEL3_EXTENSION)) {
    return buildManifestFailure(
      ModelValidationErrorKind.INVALID_MODEL,
      `Model path must end with ${MODEL3_EXTENSION}`,
    )
  }
  const manifestFile = await resolveConfinedFile(canonicalRoot, relativeModelPath)
  if (!manifestFile.isOk) {
    return buildManifestFailure(manifestFile.errorKind, manifestFile.errorMessage)
  }
  return { isOk: true, canonicalRoot, canonicalModel3Path: manifestFile.canonicalPath }
}

async function loadConfinedManifest(
  modelsRootDir: string,
  relativeModelPath: string,
  limits: ModelValidationLimits,
): Promise<
  | {
      readonly isOk: true
      readonly canonicalRoot: string
      readonly canonicalModel3Path: string
      readonly manifest: Readonly<Record<string, unknown>>
      readonly fileRefs: Readonly<Record<string, unknown>>
    }
  | { readonly isOk: false; readonly failure: FatalValidationFailure }
> {
  const located = await resolveManifestFilePath(modelsRootDir, relativeModelPath)
  if (!located.isOk) return located

  const manifestJson = await readBoundedJsonObject(
    located.canonicalModel3Path,
    limits.maxModel3JsonBytes,
    'model3.json',
  )
  if (!manifestJson.isOk) {
    return buildManifestFailure(manifestJson.errorKind, manifestJson.errorMessage)
  }

  const fileRefs = manifestJson.data.FileReferences
  if (!isPlainRecord(fileRefs)) {
    return buildManifestFailure(
      ModelValidationErrorKind.INVALID_MODEL,
      'Invalid model3.json or missing FileReferences object',
    )
  }

  return {
    isOk: true,
    canonicalRoot: located.canonicalRoot,
    canonicalModel3Path: located.canonicalModel3Path,
    manifest: manifestJson.data,
    fileRefs,
  }
}

function buildValidatedModelResult(
  canonicalRoot: string,
  canonicalModel3Path: string,
  canonicalMoc3Path: string,
  state: MutablePackageState,
): ModelValidationResult {
  const normalizedRelPath = path
    .relative(canonicalRoot, canonicalModel3Path)
    .split(path.sep)
    .join('/')
  const frozenDiagnostics = Object.freeze([...state.diagnostics])
  const validatedPkg: ValidatedModelPackage = Object.freeze({
    relativeModelPath: normalizedRelPath,
    canonicalModelRoot: state.canonicalModelRoot,
    canonicalModel3Path,
    canonicalMoc3Path,
    textures: Object.freeze([...state.textures]),
    totalTextureBytes: state.totalTextureBytes,
    totalTexturePixels: state.totalTexturePixels,
    expressions: Object.freeze([...state.expressions]),
    motions: Object.freeze([...state.motions]),
    physicsPath: state.physicsPath,
    posePath: state.posePath,
    diagnostics: Object.freeze(state.diagnostics.map((item) => item.message)),
  })

  return Object.freeze({
    isOk: true,
    severity: frozenDiagnostics.length > 0 ? 'warning' : 'ok',
    package: validatedPkg,
    diagnostics: frozenDiagnostics,
  })
}

/**
 * Validate an untrusted third-party `.model3.json` Live2D package inside `modelsRootDir`.
 *
 * Performs:
 * 1. Strict `realpath` + `lstat` path confinement (rejecting `..`, absolute/UNC/drive paths,
 *    symlink/NTFS junction escapes, and dangling symlinks);
 * 2. Hard resource caps (`model3.json <= 1 MiB`, `.moc3 <= 128 MiB`, textures `<= 16`,
 *    single texture `<= 64 MiB` & `<= 8192px`, total textures `<= 256 MiB` & `<= 64M px`,
 *    expressions `<= 128`, motions `<= 256`);
 * 3. Two-tier error classification (fatal core/security rejection vs. tolerable optional warnings).
 *
 * @param modelsRootDir - Whitelisted root directory containing Live2D model packages.
 * @param relativeModelPath - Relative path to a `.model3.json` manifest under `modelsRootDir`.
 * @param customLimits - Optional partial resource cap overrides.
 * @returns Discriminated {@link ModelValidationResult}.
 */
export async function validateModelPackage(
  modelsRootDir: string,
  relativeModelPath: string,
  customLimits?: Partial<ModelValidationLimits>,
): Promise<ModelValidationResult> {
  const limits: ModelValidationLimits = { ...DEFAULT_MODEL_VALIDATION_LIMITS, ...customLimits }
  const loaded = await loadConfinedManifest(modelsRootDir, relativeModelPath, limits)
  if (!loaded.isOk) return buildFatalResult(loaded.failure, [])

  const state: MutablePackageState = {
    canonicalModelRoot: path.dirname(loaded.canonicalModel3Path),
    textures: [],
    expressions: [],
    motions: [],
    diagnostics: [],
    totalTextureBytes: 0,
    totalTexturePixels: 0,
    physicsPath: null,
    posePath: null,
  }

  const assetsOutcome = await validateManifestAssets(
    loaded.manifest,
    loaded.fileRefs,
    state,
    limits,
  )
  if (!assetsOutcome.isOk) return buildFatalResult(assetsOutcome.failure, state.diagnostics)

  return buildValidatedModelResult(
    loaded.canonicalRoot,
    loaded.canonicalModel3Path,
    assetsOutcome.canonicalMoc3Path,
    state,
  )
}

/**
 * Validate a relative extra expression/motion JSON file strictly confined inside a model's root.
 *
 * @param canonicalModelRoot - Canonical root directory of the active Live2D model.
 * @param relativeAssetPath - Relative path to the extra `.exp3.json` or `.motion3.json` file.
 * @returns Validated canonical path or fatal rejection outcome.
 */
export async function validateExtraModelAsset(
  canonicalModelRoot: string,
  relativeAssetPath: string,
): Promise<ControlledAssetValidationResult> {
  const canonicalRoot = await resolveCanonicalDirectory(canonicalModelRoot)
  if (canonicalRoot === null) {
    return buildAssetFailure(
      ModelValidationErrorKind.PATH_ESCAPE,
      'Active model root directory does not exist',
    )
  }

  const resolved = await resolveConfinedFile(canonicalRoot, relativeAssetPath)
  if (!resolved.isOk) return resolved

  const parsed = await readBoundedJsonObject(
    resolved.canonicalPath,
    MAX_EXTRA_JSON_BYTES,
    'Extra Live2D resource',
  )
  if (!parsed.isOk) {
    return buildAssetFailure(parsed.errorKind, parsed.errorMessage)
  }
  return resolved
}

/**
 * Validate a stage background image path strictly inside `stageBgRootDir`,
 * enforcing PNG/JPEG magic headers and single-texture byte/dimension caps.
 *
 * @param stageBgRootDir - Whitelisted stage background directory.
 * @param relativeImagePath - Relative path to the background image inside `stageBgRootDir`.
 * @returns Validated canonical path or fatal rejection outcome.
 */
export async function validateStageBackgroundImage(
  stageBgRootDir: string,
  relativeImagePath: string,
): Promise<ControlledAssetValidationResult> {
  const canonicalRoot = await resolveCanonicalDirectory(stageBgRootDir)
  if (canonicalRoot === null) {
    return buildAssetFailure(
      ModelValidationErrorKind.PATH_ESCAPE,
      'Configured stage background directory does not exist',
    )
  }

  const resolved = await resolveConfinedFile(canonicalRoot, relativeImagePath)
  if (!resolved.isOk) return resolved

  const fileHandle = await open(resolved.canonicalPath, 'r')
  try {
    const fileStat = await fileHandle.stat()
    if (!fileStat.isFile() || fileStat.size === 0 || fileStat.size > MAX_TEXTURE_FILE_BYTES) {
      return buildAssetFailure(
        ModelValidationErrorKind.RESOURCE_LIMIT,
        'Stage background image is empty or exceeds 64 MiB limit',
      )
    }

    const header = await inspectImageHeaderHandle(fileHandle)
    if (!header.isOk) {
      return buildAssetFailure(ModelValidationErrorKind.INVALID_MODEL, header.errorMessage)
    }

    const { width, height } = header.dimensions
    if (
      width > MAX_TEXTURE_EDGE_PX ||
      height > MAX_TEXTURE_EDGE_PX ||
      width * height > MAX_TOTAL_TEXTURE_PIXELS
    ) {
      return buildAssetFailure(
        ModelValidationErrorKind.RESOURCE_LIMIT,
        'Stage background image exceeds maximum dimensions',
      )
    }
    return resolved
  } finally {
    await fileHandle.close()
  }
}

async function scanDirectoryRecursive(
  currentDir: string,
  canonicalRoot: string,
  depth: number,
  visitedDirs: Set<string>,
  discoveredOut: string[],
): Promise<void> {
  if (depth > MAX_SCAN_DEPTH) return
  const canonicalDir = await resolveCanonicalDirectory(currentDir)
  if (canonicalDir === null || !isCanonicalPathConfined(canonicalDir, canonicalRoot, true)) return

  const visitKey = normalizeForPlatformCompare(canonicalDir)
  if (visitedDirs.has(visitKey)) return
  visitedDirs.add(visitKey)

  const entries = await readdir(canonicalDir, { withFileTypes: true })
  for (const entry of entries) {
    const entryPath = path.join(canonicalDir, entry.name)
    const childDir = await resolveCanonicalDirectory(entryPath)
    if (childDir !== null) {
      await scanDirectoryRecursive(childDir, canonicalRoot, depth + 1, visitedDirs, discoveredOut)
      continue
    }
    if (!entry.name.toLowerCase().endsWith(MODEL3_EXTENSION)) continue
    await collectSafeModelEntry(entryPath, canonicalRoot, discoveredOut)
  }
}

async function collectSafeModelEntry(
  entryPath: string,
  canonicalRoot: string,
  discoveredOut: string[],
): Promise<void> {
  try {
    const canonicalFile = await realpath(entryPath)
    if (!isCanonicalPathConfined(canonicalFile, canonicalRoot, false)) return
    const fileStat = await stat(canonicalFile)
    if (!fileStat.isFile()) return
    const relPosix = path.relative(canonicalRoot, canonicalFile).split(path.sep).join('/')
    discoveredOut.push(relPosix)
  } catch {
    // Ignore dangling symlinks or inaccessible files during directory discovery.
  }
}

/**
 * Recursively scan `modelsRootDir` for safe `.model3.json` manifests up to {@link MAX_SCAN_DEPTH},
 * skipping any symlinks or NTFS junctions resolving outside `modelsRootDir`.
 *
 * @param modelsRootDir - Whitelisted root directory for Live2D models.
 * @returns Sorted list of POSIX-normalized relative `.model3.json` paths.
 */
export async function scanModelsDirectory(modelsRootDir: string): Promise<readonly string[]> {
  const canonicalRoot = await resolveCanonicalDirectory(modelsRootDir)
  if (canonicalRoot === null) return Object.freeze([])

  const discovered: string[] = []
  await scanDirectoryRecursive(canonicalRoot, canonicalRoot, 0, new Set<string>(), discovered)
  discovered.sort()
  return Object.freeze(discovered)
}

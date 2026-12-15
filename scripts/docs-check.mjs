#!/usr/bin/env node
/**
 * Elysia-AI 文档一致性自动化自检脚本（零第三方依赖，纯 ESM，Node >= 24.9）
 *
 * 检查项：
 *   1. 相对 Markdown 链接与跨仓路径引用完整性（忽略外链与纯锚点；兄弟仓在盘时严格校验存在性）
 *   2. docs/40-modules/<domain>/<module>.md 全部 19 份子模块页深度与核心章节完整性
 *   3. TS 代码块语法红线（erasableSyntaxOnly / 构造函数参数属性 / Zod v4 .default({}) / 纯 ESM / 无通配符事件）
 *   4. 权威服务键（ctx.<key>）与 12 张核心数据库表名一致性校验
 *   5. 半成品占位词扫描（智能排除规则说明与上游源码引注）
 *   6. 结构化汇总输出（有 FAIL 退出码 1，全通过退出码 0）
 *
 * 用法：
 *   node scripts/docs-check.mjs
 *   node scripts/docs-check.mjs --strict-modules   # 强制要求 19 份子模块页全部存在
 *   node scripts/docs-check.mjs --require-siblings # 缺失兄弟仓跨仓引用时强制 FAIL
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'

const __filename = fileURLToPath(import.meta.url)
const __dirname = path.dirname(__filename)
const REPO_ROOT = path.resolve(__dirname, '..')
const DOCS_DIR = path.join(REPO_ROOT, 'docs')

const IS_STRICT_MODULES = process.argv.includes('--strict-modules')
const IS_REQUIRE_SIBLINGS = process.argv.includes('--require-siblings')

// ═══════════════════════════════════════════════════════════════════════════
// 权威白名单定义（单一真相来源对齐 20-plugin-and-service-api.md & 30-database-schema.md）
// ═══════════════════════════════════════════════════════════════════════════

/** 15 个核心业务服务键 */
const BUSINESS_SERVICES = new Set([
  'config',
  'loader',
  'db',
  'protocol',
  'runtime',
  'commands',
  'permissions',
  'filters',
  'identity',
  'i18n',
  'scheduler',
  'llm',
  'agent',
  'fusion',
  'webui',
])

/** 4 个 Cordis v4 内置底座服务键 */
const CORDIS_SERVICES = new Set(['events', 'logger', 'reflect', 'registry'])

/** 合法的 Context 方法与内置属性 */
const CONTEXT_METHODS = new Set([
  'on',
  'once',
  'off',
  'emit',
  'parallel',
  'serial',
  'bail',
  'waterfall',
  'effect',
  'plugin',
  'inject',
  'get',
  'set',
  'provide',
  'extend',
  'isolate',
  'intercept',
  'mixin',
  'accessor',
  'fiber',
  'baseUrl',
  'root',
  'scope',
  'state',
  'signal',
  'decline',
  'uid',
  'name',
  'id',
  'dispose',
])

/** 官方 L6 扩展插件公开服务键（与 15 核心业务服务严格分账，分布在 Elysia-Plugins / Elysia-Vtuber） */
const OFFICIAL_PLUGIN_SERVICES = new Set([
  'memory',
  'mcp',
  'bililive',
  'audio',
  'live2d',
  'jukebox',
  'tts',
  'liveStudio',
])

const ALLOWED_CTX_KEYS = new Set([
  ...BUSINESS_SERVICES,
  ...CORDIS_SERVICES,
  ...CONTEXT_METHODS,
  ...OFFICIAL_PLUGIN_SERVICES,
])

/** 明确禁止的同义词/拼写错误服务键（非反例说明语境下直接 FAIL） */
const FORBIDDEN_CTX_ALIASES = new Map([
  ['database', 'db'],
  ['cmd', 'commands'],
  ['command', 'commands'],
  ['perm', 'permissions'],
  ['permission', 'permissions'],
  ['filter', 'filters'],
  ['schedule', 'scheduler'],
  ['cron', 'scheduler'],
  ['ui', 'webui'],
  ['web', 'webui'],
  ['bot', 'protocol'],
  ['bots', 'protocol'],
  ['adapter', 'protocol'],
  ['adapters', 'protocol'],
  ['log', 'logger'],
  ['event', 'events'],
  ['model', 'llm'],
  ['models', 'llm'],
  ['provider', 'llm'],
  ['providers', 'llm'],
  ['memories', 'memory'],
  ['tool', 'agent'],
  ['tools', 'agent'],
  ['session', 'runtime'],
  ['sessions', 'agent'],
])

/** 12 张权威核心数据库表（长期记忆归属 Elysia-Plugins 的 memory__entries / memory__extraction_cursors） */
const CORE_TABLES = new Set([
  'schema_migrations',
  'users',
  'identities',
  'identity_rebind_failures',
  'channels',
  'channel_rules',
  'permission_policies',
  'scheduled_jobs',
  'agent_sessions',
  'agent_events',
  'agent_approvals',
  'config_revisions',
])

const SIBLING_REPO_NAMES = new Set(['Elysia-AI', 'Elysia-Plugins', 'Elysia-Vtuber'])
const CROSS_REPO_PATH_PATTERN =
  /(?<![A-Za-z0-9._/-])(Elysia-AI|Elysia-Plugins|Elysia-Vtuber)\/([A-Za-z0-9._/-]+\.(?:md|ts|tsx|mjs|json|yml|yaml|sql))\b/g

const EXPECTED_MODULE_COUNT = 19
const MIN_MODULE_LINES = 80
const MIN_MODULE_H2 = 3
const MIN_MODULE_DIMENSIONS = 3
const MODULE_PATH_SEGMENTS = 4
const MODULE_DIR_PREFIX = 'docs/40-modules/'
const TWO_CHAR_TOKEN_LEN = 2
const UNKNOWN_CTX_SAMPLE_LIMIT = 3
const PLACEHOLDER_PREVIEW_LIMIT = 100
const EXIT_OK = 0
const EXIT_FAIL = 1

const TS_BLOCK_LANGS = new Set(['ts', 'typescript', 'tsx'])
const SQL_BUILTIN_TABLES = new Set(['sqlite_master', 'sqlite_schema', 'pg_tables', 'dual'])

const NEWLINE_SPLIT_PATTERN = /\r?\n/
const FENCE_OPEN_PATTERN = /^\s*(`{3,}|~{3,})\s*([^\s`~]*)/
const INLINE_CODE_PATTERN = /`+[^`]*`+/g
const MD_LINK_PATTERN = /!?\[[^\]]*\]\(([^)]+)\)/g
const EXTERNAL_SCHEME_PATTERN = /^(?:https?:|mailto:|tel:|data:|file:|javascript:|conversation:)/i
const WHITESPACE_SPLIT_PATTERN = /\s+/
const H2_HEADING_PATTERN = /^##\s+/
const HEADING_L1_TO_L4_PATTERN = /^#{1,4}\s+/
const CTOR_PARAM_PROP_PATTERN =
  /^\s*(?:override\s+)?(?:public|private|protected|readonly)\s+(?:readonly\s+)?[A-Za-z_$][\w$]*(?:\s*[?:=]|\s*$)/
const CTOR_OPEN_PATTERN = /^constructor\s*\(/
const IDENTIFIER_PREFIX_PATTERN = /[A-Za-z0-9_$.]/
const NON_SPACE_PATTERN = /\S/
const ZOD_OBJECT_PATTERN = /\bz\.object\b/
const ZOD_DEFAULT_EMPTY_OBJ_PATTERN = /\.default\s*\(\s*\{\s*\}\s*\)/g
const ZOD_RECORD_SUFFIX_PATTERN = /\bz\.record\s*$/
const CTX_KEY_PATTERN = /(?<![A-Za-z0-9_$])ctx\.([A-Za-z_][A-Za-z0-9_]*)\b/g
const ANTI_EXAMPLE_HINT_PATTERN = /禁止|严禁|不要|勿写|错误写法|同义词别名|写成|替代|反例/
const SQL_LINE_COMMENT_PATTERN = /--.*$/
const SQL_TABLE_PATTERN =
  /\b(?:CREATE\s+TABLE(?:\s+IF\s+NOT\s+EXISTS)?|INSERT\s+INTO|UPDATE|DELETE\s+FROM|FROM|JOIN)\s+[`"]?([a-z][a-z0-9_]*)[`"]?/gi
const PLUGIN_TABLE_PATTERN = /^[a-z][a-z0-9_]{1,31}__[a-z][a-z0-9_]*$/
const PLACEHOLDER_PATTERN = /\b(?:TODO|TBD|FIXME)\b|待定|待补充|待完善/g
const PLACEHOLDER_EXEMPTION_PATTERN =
  /占位词|禁止遗留|无遗留|零遗留|internal\/fiber-info|上游(?:代码|源码)注释|检查.*TODO|扫描.*TODO/

const CORE_TABLE_PATTERNS = new Map(
  [...CORE_TABLES].map((table) => [table, new RegExp(`\\b${table}\\b`, 'g')]),
)

/** 子模块页核心结构维度（至少覆盖 3 个维度） */
const MODULE_DIMENSION_PATTERNS = [
  {
    name: '定位与职责',
    pattern: /职责|定位|概述|背景|简介|目标|为什么|设计理念|核心概念|一句话/,
  },
  {
    name: '架构与边界',
    pattern: /架构|边界|依赖|分层|拓扑|结构|流程|状态机|生命周期|目录/,
  },
  {
    name: 'API与契约',
    pattern: /API|接口|契约|类型|Schema|配置|事件|方法|表结构|数据模型|协议/i,
  },
  {
    name: '测试与容错',
    pattern: /测试|验收|错误|异常|容错|恢复|安全|性能|风险|门禁|降级|约束/,
  },
]

/** TS 代码块行级语法红线规则表 */
const TS_GUARDRAIL_RULES = [
  {
    id: 'NO_ENUM',
    label: '禁止 TypeScript enum / const enum（违反 erasableSyntaxOnly）',
    regex: /^\s*(?:export\s+)?(?:declare\s+)?(?:const\s+)?enum\s+[A-Za-z_$][\w$]*/,
  },
  {
    id: 'NO_DECORATOR_INJECT',
    label: '禁止装饰器 @Inject(...)（违反 erasableSyntaxOnly）',
    regex: /@Inject(?:able)?\s*\(/,
  },
  {
    id: 'NO_REQUIRE_CACHE',
    label: '禁止 CJS require.cache（违反纯 ESM 铁律）',
    regex: /\brequire\.cache\b/,
  },
  {
    id: 'NO_EVENT_WILDCARD',
    label: '禁止事件通配符订阅 ctx.on/once("...*")（Cordis v4 仅支持精确事件名）',
    regex: /(?<![A-Za-z0-9_$])ctx\.(?:on|once)\s*\(\s*(['"`])[^'"`]*\*[^'"`]*\1/,
  },
]

// ═══════════════════════════════════════════════════════════════════════════
// 工具函数
// ═══════════════════════════════════════════════════════════════════════════

function toPosixRel(absPath) {
  return path.relative(REPO_ROOT, absPath).split(path.sep).join('/')
}

function resolveCheckStatus(failures, warnings) {
  if (failures.length > 0) return 'FAIL'
  return warnings.length > 0 ? 'WARN' : 'PASS'
}

function walkMarkdownDir(dir, results) {
  if (!fs.existsSync(dir)) return
  const entries = fs.readdirSync(dir, { withFileTypes: true })
  for (const entry of entries) {
    if (entry.name.startsWith('.') || entry.name === 'node_modules') continue
    const fullPath = path.join(dir, entry.name)
    if (entry.isDirectory()) {
      walkMarkdownDir(fullPath, results)
    } else if (entry.isFile() && entry.name.toLowerCase().endsWith('.md')) {
      results.push(fullPath)
    }
  }
}

function collectMarkdownFiles() {
  const results = []
  const readmePath = path.join(REPO_ROOT, 'README.md')
  if (fs.existsSync(readmePath)) {
    results.push(readmePath)
  }
  walkMarkdownDir(DOCS_DIR, results)
  results.sort((a, b) => toPosixRel(a).localeCompare(toPosixRel(b)))
  return results
}

function tryOpenFence(line, lineNo) {
  const openMatch = line.match(FENCE_OPEN_PATTERN)
  if (!openMatch) return null
  return {
    fenceChar: openMatch[1][0],
    fenceLen: openMatch[1].length,
    lang: (openMatch[2] || '').toLowerCase(),
    startLine: lineNo + 1,
    lines: [],
  }
}

function isFenceCloseLine(line, fence) {
  const closePattern = new RegExp(`^\\s*${fence.fenceChar}{${fence.fenceLen},}\\s*$`)
  return closePattern.test(line)
}

/**
 * 解析 Markdown 中的围栏代码块，同时返回“块外正文行”（保留原始行号）
 */
function parseMarkdownStructure(content) {
  const lines = content.split(NEWLINE_SPLIT_PATTERN)
  const codeBlocks = []
  const proseLines = []
  let activeFence = null

  for (let idx = 0; idx < lines.length; idx += 1) {
    const lineNo = idx + 1
    const line = lines[idx]

    if (activeFence === null) {
      activeFence = tryOpenFence(line, lineNo)
      if (activeFence === null) proseLines.push({ lineNo, text: line })
      continue
    }

    if (isFenceCloseLine(line, activeFence)) {
      codeBlocks.push({
        lang: activeFence.lang,
        startLine: activeFence.startLine,
        lines: activeFence.lines,
      })
      activeFence = null
    } else {
      activeFence.lines.push({ lineNo, text: line })
    }
  }

  if (activeFence !== null && activeFence.lines.length > 0) {
    codeBlocks.push({
      lang: activeFence.lang,
      startLine: activeFence.startLine,
      lines: activeFence.lines,
    })
  }

  return { lines, codeBlocks, proseLines }
}

/**
 * 去除一行 Markdown 中的行内反引号片段，避免把示例语法误识别为链接
 */
function stripInlineCode(line) {
  return line.replace(INLINE_CODE_PATTERN, '')
}

function consumeQuotedStringChar(text, idx, activeQuote) {
  const ch = text[idx]
  if (ch === '\\' && idx + 1 < text.length) {
    return { chunk: ch + text[idx + 1], activeQuote, nextIndex: idx + TWO_CHAR_TOKEN_LEN }
  }
  return {
    chunk: ch,
    activeQuote: ch === activeQuote ? null : activeQuote,
    nextIndex: idx + 1,
  }
}

function stripTsCommentsInLine(text, commentState) {
  let output = ''
  let idx = 0
  let activeQuote = null

  while (idx < text.length) {
    const ch = text[idx]
    const next = text[idx + 1]

    if (commentState.isInBlockComment && ch === '*' && next === '/') {
      commentState.isInBlockComment = false
      output += '  '
      idx += TWO_CHAR_TOKEN_LEN
      continue
    }
    if (commentState.isInBlockComment) {
      output += ' '
      idx += 1
      continue
    }
    if (activeQuote !== null) {
      const step = consumeQuotedStringChar(text, idx, activeQuote)
      output += step.chunk
      activeQuote = step.activeQuote
      idx = step.nextIndex
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      activeQuote = ch
      output += ch
      idx += 1
      continue
    }
    if (ch === '/' && next === '/') break
    if (ch === '/' && next === '*') {
      commentState.isInBlockComment = true
      output += '  '
      idx += TWO_CHAR_TOKEN_LEN
      continue
    }
    output += ch
    idx += 1
  }

  return output
}

/**
 * 剥离 TS/JS 代码块中的注释（保留行号对齐），防止注释中的文字触发误报
 */
function stripTsCommentsPreservingLines(blockLines) {
  const commentState = { isInBlockComment: false }
  return blockLines.map(({ lineNo, text }) => ({
    lineNo,
    text: stripTsCommentsInLine(text, commentState),
    raw: text,
  }))
}

// ═══════════════════════════════════════════════════════════════════════════
// 五项检查实现
// ═══════════════════════════════════════════════════════════════════════════

function extractRawLinkTarget(rawMatch) {
  const trimmed = rawMatch.trim()
  if (trimmed.startsWith('<') && trimmed.includes('>')) {
    return trimmed.slice(1, trimmed.indexOf('>')).trim()
  }
  return trimmed.split(WHITESPACE_SPLIT_PATTERN)[0]
}

function isExternalOrAnchorTarget(rawTarget) {
  return !rawTarget || rawTarget.startsWith('#') || EXTERNAL_SCHEME_PATTERN.test(rawTarget)
}

function decodeLinkPath(pathWithoutHash) {
  try {
    return decodeURIComponent(pathWithoutHash)
  } catch {
    return pathWithoutHash
  }
}

function isPathInsideDir(targetPath, rootDir) {
  const rel = path.relative(rootDir, targetPath)
  return rel === '' || (!rel.startsWith('..') && !path.isAbsolute(rel))
}

function resolveSiblingRootForExternalTarget(targetPath) {
  const parentDir = path.dirname(REPO_ROOT)
  const relFromParent = path.relative(parentDir, targetPath)
  if (relFromParent.startsWith('..') || path.isAbsolute(relFromParent)) return null
  const firstSegment = relFromParent.split(path.sep)[0]
  if (!SIBLING_REPO_NAMES.has(firstSegment)) return null
  return path.join(parentDir, firstSegment)
}

function verifyRelativeLinkTarget(doc, lineNo, rawMatch, state) {
  const rawTarget = extractRawLinkTarget(rawMatch)
  if (isExternalOrAnchorTarget(rawTarget)) return false

  const pathWithoutHash = rawTarget.split('#')[0].split('?')[0]
  if (!pathWithoutHash) return false

  const decoded = decodeLinkPath(pathWithoutHash)
  const resolved = path.resolve(path.dirname(doc.absPath), decoded)
  if (!isPathInsideDir(resolved, REPO_ROOT)) {
    const siblingRoot = resolveSiblingRootForExternalTarget(resolved)
    if (siblingRoot !== null && !fs.existsSync(siblingRoot)) {
      const siblingRepoName = path.basename(siblingRoot)
      state.skippedSiblingRefs += 1
      state.missingSiblingRepos.add(siblingRepoName)
      if (IS_REQUIRE_SIBLINGS) {
        state.failures.push(
          `${doc.relPath}:${lineNo} -> 缺失兄弟仓 "${siblingRepoName}"，无法校验跨仓链接 "${rawTarget}"`,
        )
      }
      return false
    }
  }
  if (!fs.existsSync(resolved)) {
    state.failures.push(`${doc.relPath}:${lineNo} -> 断链 "${rawTarget}"`)
  }
  return true
}

function checkDocCrossRepoReferences(doc, state) {
  let checkedCount = 0
  const parentDir = path.dirname(REPO_ROOT)
  for (const { lineNo, text } of doc.proseLines) {
    for (const match of text.matchAll(CROSS_REPO_PATH_PATTERN)) {
      const repoName = match[1]
      const subPath = match[2]
      const siblingRoot = path.join(parentDir, repoName)
      if (!fs.existsSync(siblingRoot)) {
        state.skippedSiblingRefs += 1
        state.missingSiblingRepos.add(repoName)
        if (IS_REQUIRE_SIBLINGS) {
          state.failures.push(
            `${doc.relPath}:${lineNo} -> 缺失兄弟仓 "${repoName}"，无法校验跨仓路径 "${repoName}/${subPath}"`,
          )
        }
        continue
      }
      checkedCount += 1
      const targetPath = path.join(siblingRoot, subPath)
      if (!fs.existsSync(targetPath)) {
        state.failures.push(`${doc.relPath}:${lineNo} -> 跨仓断链 "${repoName}/${subPath}"`)
      }
    }
  }
  return checkedCount
}

function checkDocRelativeLinks(doc, state) {
  let checkedCount = 0
  for (const { lineNo, text } of doc.proseLines) {
    const cleaned = stripInlineCode(text)
    for (const match of cleaned.matchAll(MD_LINK_PATTERN)) {
      if (verifyRelativeLinkTarget(doc, lineNo, match[1], state)) {
        checkedCount += 1
      }
    }
  }
  checkedCount += checkDocCrossRepoReferences(doc, state)
  return checkedCount
}

/**
 * 检查 1：相对 Markdown 链接与跨仓路径引用完整性
 */
function checkRelativeLinks(docs) {
  const state = {
    failures: [],
    warnings: [],
    skippedSiblingRefs: 0,
    missingSiblingRepos: new Set(),
  }
  let checkedCount = 0

  for (const doc of docs) {
    checkedCount += checkDocRelativeLinks(doc, state)
  }

  if (state.skippedSiblingRefs > 0 && !IS_REQUIRE_SIBLINGS) {
    const missingList = [...state.missingSiblingRepos].sort().join(', ')
    state.warnings.push(
      `跳过 ${state.skippedSiblingRefs} 条跨仓链接/路径校验（缺失同级兄弟仓：${missingList}；传 --require-siblings 可强制阻断）`,
    )
  }

  const skippedSuffix =
    state.skippedSiblingRefs > 0
      ? `，跳过 ${state.skippedSiblingRefs} 条（缺失兄弟仓：${[...state.missingSiblingRepos].sort().join(', ')}）`
      : ''

  return {
    name: '1. 相对与跨仓链接完整性',
    status: resolveCheckStatus(state.failures, state.warnings),
    summary: `共校验 ${checkedCount} 条相对/跨仓链接${skippedSuffix}，发现 ${state.failures.length} 处断链`,
    failures: state.failures,
    warnings: state.warnings,
  }
}

function isModuleDoc(doc) {
  if (!doc.relPath.startsWith(MODULE_DIR_PREFIX)) return false
  const parts = doc.relPath.split('/')
  return parts.length === MODULE_PATH_SEGMENTS && parts[MODULE_PATH_SEGMENTS - 1].endsWith('.md')
}

function validateModuleDocCount(moduleCount, failures, warnings) {
  if (moduleCount < EXPECTED_MODULE_COUNT) {
    const msg = `当前检测到 ${moduleCount}/${EXPECTED_MODULE_COUNT} 份子模块页（docs/40-modules/*/*.md）`
    if (IS_STRICT_MODULES) {
      failures.push(`${msg}（--strict-modules 模式下要求 ${EXPECTED_MODULE_COUNT} 份全部就绪）`)
    } else {
      warnings.push(`${msg}；所有子模块页落盘后请以 --strict-modules 复核`)
    }
    return
  }

  if (moduleCount > EXPECTED_MODULE_COUNT) {
    warnings.push(
      `检测到 ${moduleCount} 份子模块页，多于预期基线 ${EXPECTED_MODULE_COUNT} 份，请确认索引是否同步`,
    )
  }
}

function validateSingleModuleDoc(doc, failures) {
  const lineCount = doc.lines.length
  const h2Count = doc.proseLines.filter((line) => H2_HEADING_PATTERN.test(line.text)).length

  if (lineCount < MIN_MODULE_LINES) {
    failures.push(`${doc.relPath} 深度不足：仅 ${lineCount} 行（要求 >= ${MIN_MODULE_LINES} 行）`)
  }
  if (h2Count < MIN_MODULE_H2) {
    failures.push(
      `${doc.relPath} 章节不足：仅 ${h2Count} 个二级标题（要求 >= ${MIN_MODULE_H2} 个）`,
    )
  }

  const headingsText = doc.proseLines
    .filter((line) => HEADING_L1_TO_L4_PATTERN.test(line.text))
    .map((line) => line.text)
    .join('\n')

  const matchedDimensions = MODULE_DIMENSION_PATTERNS.filter(
    (dim) => dim.pattern.test(headingsText) || dim.pattern.test(doc.content),
  )
  if (matchedDimensions.length < MIN_MODULE_DIMENSIONS) {
    const missing = MODULE_DIMENSION_PATTERNS.filter((dim) => !matchedDimensions.includes(dim)).map(
      (dim) => dim.name,
    )
    failures.push(
      `${doc.relPath} 缺少核心结构维度（仅覆盖 ${matchedDimensions.length}/${MODULE_DIMENSION_PATTERNS.length}，缺失：${missing.join('、')}）`,
    )
  }
}

/**
 * 检查 2：docs/40-modules/<domain>/<module>.md 全部 19 份子模块页结构完整性
 */
function checkModuleDocs(docs) {
  const hasCoreModulesDir = fs.existsSync(path.join(DOCS_DIR, '40-modules'))
  if (!IS_STRICT_MODULES && !hasCoreModulesDir) {
    return {
      name: '2. 子模块页结构完整性',
      status: 'PASS',
      summary: '非 Core 仓（无 docs/40-modules/），跳过 19 份核心子模块页校验',
      failures: [],
      warnings: [],
    }
  }

  const failures = []
  const warnings = []
  const moduleDocs = docs.filter(isModuleDoc)

  validateModuleDocCount(moduleDocs.length, failures, warnings)
  for (const doc of moduleDocs) {
    validateSingleModuleDoc(doc, failures)
  }

  return {
    name: '2. 子模块页结构完整性',
    status: resolveCheckStatus(failures, warnings),
    summary: `已扫描 ${moduleDocs.length}/${EXPECTED_MODULE_COUNT} 份子模块页，${failures.length} 处不达标，${warnings.length} 条提示`,
    failures,
    warnings,
  }
}

function createCtorScanState() {
  return {
    hits: [],
    seenLines: new Set(),
    isInCtor: false,
    parenDepth: 0,
    braceDepth: 0,
    bracketDepth: 0,
    angleDepth: 0,
    isInTypeAnnotation: false,
    isInDefaultValue: false,
    isAtParamStart: false,
    paramBuffer: '',
    paramStartEntry: null,
  }
}

function flushCtorParam(state) {
  if (
    state.paramStartEntry &&
    CTOR_PARAM_PROP_PATTERN.test(state.paramBuffer) &&
    !state.seenLines.has(state.paramStartEntry.lineNo)
  ) {
    state.seenLines.add(state.paramStartEntry.lineNo)
    state.hits.push(state.paramStartEntry)
  }
  state.paramBuffer = ''
  state.paramStartEntry = null
  state.isInTypeAnnotation = false
  state.isInDefaultValue = false
  state.isAtParamStart = true
}

function tryEnterConstructor(text, idx, state) {
  if (text[idx] !== 'c') return 0
  const prev = idx > 0 ? text[idx - 1] : ''
  if (IDENTIFIER_PREFIX_PATTERN.test(prev)) return 0

  const match = text.slice(idx).match(CTOR_OPEN_PATTERN)
  if (!match) return 0

  state.isInCtor = true
  state.parenDepth = 1
  state.braceDepth = 0
  state.bracketDepth = 0
  state.angleDepth = 0
  state.isInTypeAnnotation = false
  state.isInDefaultValue = false
  state.isAtParamStart = true
  state.paramBuffer = ''
  state.paramStartEntry = null
  return match[0].length
}

function updateCtorNestingDepth(ch, state) {
  switch (ch) {
    case '{':
      state.braceDepth += 1
      break
    case '}':
      state.braceDepth = Math.max(0, state.braceDepth - 1)
      break
    case '[':
      state.bracketDepth += 1
      break
    case ']':
      state.bracketDepth = Math.max(0, state.bracketDepth - 1)
      break
    case '<':
      state.angleDepth += 1
      break
    case '>':
      state.angleDepth = Math.max(0, state.angleDepth - 1)
      break
    default:
      break
  }
}

function appendCtorParamChar(ch, entry, state) {
  if (ch === ':') {
    state.paramBuffer += ch
    state.isInTypeAnnotation = true
    return
  }
  if (ch === '=') {
    state.paramBuffer += ch
    state.isInDefaultValue = true
    return
  }
  if (state.isAtParamStart && NON_SPACE_PATTERN.test(ch)) {
    state.paramStartEntry = entry
    state.isAtParamStart = false
  }
  state.paramBuffer += ch
}

function processTopLevelCtorChar(text, idx, entry, state) {
  const ch = text[idx]
  if ((state.isInTypeAnnotation || state.isInDefaultValue) && ch === '=' && text[idx + 1] === '>') {
    return idx + TWO_CHAR_TOKEN_LEN
  }

  const isAtZeroDepth = state.braceDepth === 0 && state.bracketDepth === 0 && state.angleDepth === 0
  if (ch === ',' && isAtZeroDepth) {
    flushCtorParam(state)
    return idx + 1
  }

  updateCtorNestingDepth(ch, state)
  const isNowAtZeroDepth =
    state.braceDepth === 0 && state.bracketDepth === 0 && state.angleDepth === 0
  if (isNowAtZeroDepth && !state.isInTypeAnnotation && !state.isInDefaultValue) {
    appendCtorParamChar(ch, entry, state)
  }
  return idx + 1
}

function processCtorChar(text, idx, entry, state) {
  const ch = text[idx]
  if (ch === '(') {
    state.parenDepth += 1
    return idx + 1
  }
  if (ch === ')') {
    state.parenDepth -= 1
    if (state.parenDepth === 0) {
      flushCtorParam(state)
      state.isInCtor = false
    }
    return idx + 1
  }
  if (state.parenDepth === 1) {
    return processTopLevelCtorChar(text, idx, entry, state)
  }
  return idx + 1
}

function scanCtorLine(entry, state) {
  const text = entry.text
  let idx = 0
  let activeQuote = null

  while (idx < text.length) {
    const ch = text[idx]
    if (activeQuote !== null) {
      const step = consumeQuotedStringChar(text, idx, activeQuote)
      activeQuote = step.activeQuote
      idx = step.nextIndex
      continue
    }
    if (ch === "'" || ch === '"' || ch === '`') {
      activeQuote = ch
      idx += 1
      continue
    }
    if (!state.isInCtor) {
      const consumed = tryEnterConstructor(text, idx, state)
      idx += consumed > 0 ? consumed : 1
      continue
    }
    idx = processCtorChar(text, idx, entry, state)
  }

  if (state.isInCtor && !state.isInTypeAnnotation && !state.isInDefaultValue) {
    state.paramBuffer += ' '
  }
}

/**
 * 扫描剥离注释后的 TS 行，识别 constructor(...) 参数列表中的参数属性
 * （如 private / public / protected / readonly xxx: T），违反 erasableSyntaxOnly: true。
 */
function findConstructorParamProperties(strippedLines) {
  const state = createCtorScanState()
  for (const entry of strippedLines) {
    scanCtorLine(entry, state)
  }
  return state.hits
}

function isRecordDefaultEmptyObject(prefix) {
  if (!prefix.endsWith(')')) return false
  let depth = 0
  let openIdx = -1

  for (let idx = prefix.length - 1; idx >= 0; idx -= 1) {
    const ch = prefix[idx]
    if (ch === ')') depth += 1
    else if (ch === '(') depth -= 1
    if (ch === '(' && depth === 0) {
      openIdx = idx
      break
    }
  }

  return openIdx > 0 && ZOD_RECORD_SUFFIX_PATTERN.test(prefix.slice(0, openIdx))
}

function checkTsLineRules(doc, strippedLines, failures) {
  for (const { lineNo, text, raw } of strippedLines) {
    if (!text.trim()) continue
    for (const rule of TS_GUARDRAIL_RULES) {
      if (rule.regex.test(text)) {
        failures.push(`${doc.relPath}:${lineNo} [${rule.id}] ${rule.label} -> ${raw.trim()}`)
      }
    }
  }
}

function checkZodDefaultEmptyObject(doc, strippedLines, failures) {
  const hasZodObject = strippedLines.some(({ text }) => ZOD_OBJECT_PATTERN.test(text))
  if (!hasZodObject) return

  const joinedText = strippedLines.map((line) => line.text).join('\n')
  for (const match of joinedText.matchAll(ZOD_DEFAULT_EMPTY_OBJ_PATTERN)) {
    const prefix = joinedText.slice(0, match.index).trimEnd()
    if (isRecordDefaultEmptyObject(prefix)) continue

    const lineIdx = joinedText.slice(0, match.index).split('\n').length - 1
    const hit = strippedLines[lineIdx]
    failures.push(
      `${doc.relPath}:${hit.lineNo} [NO_ZOD_DEFAULT_EMPTY_OBJECT] 禁止在 Zod v4 z.object 上下文中使用 .default({})（不会触发内层默认值，必须改为 .prefault({})） -> ${hit.raw.trim()}`,
    )
  }
}

function checkTsBlockGuardrails(doc, block, failures) {
  const strippedLines = stripTsCommentsPreservingLines(block.lines)
  checkTsLineRules(doc, strippedLines, failures)

  for (const hit of findConstructorParamProperties(strippedLines)) {
    failures.push(
      `${doc.relPath}:${hit.lineNo} [NO_CTOR_PARAM_PROPERTY] 禁止 TypeScript 构造函数参数属性（违反 erasableSyntaxOnly: true，应改为显式类字段赋值） -> ${hit.raw.trim()}`,
    )
  }

  checkZodDefaultEmptyObject(doc, strippedLines, failures)
}

/**
 * 检查 3：TypeScript 语法红线扫描（erasableSyntaxOnly + Zod v4 陷阱 + 纯 ESM + 无通配符事件）
 */
function checkTypeScriptGuardrails(docs) {
  const failures = []
  let blockCount = 0

  for (const doc of docs) {
    for (const block of doc.codeBlocks) {
      if (!TS_BLOCK_LANGS.has(block.lang)) continue
      blockCount += 1
      checkTsBlockGuardrails(doc, block, failures)
    }
  }

  return {
    name: '3. TypeScript 语法红线扫描',
    status: resolveCheckStatus(failures, []),
    summary: `共扫描 ${blockCount} 个 TS 代码块，发现 ${failures.length} 处红线违规`,
    failures,
    warnings: [],
  }
}

function classifyCtxKey(doc, lineNo, line, key, state) {
  if (BUSINESS_SERVICES.has(key)) {
    state.serviceHits.set(key, (state.serviceHits.get(key) || 0) + 1)
    return
  }
  if (ALLOWED_CTX_KEYS.has(key)) return

  if (FORBIDDEN_CTX_ALIASES.has(key)) {
    if (ANTI_EXAMPLE_HINT_PATTERN.test(line)) return
    const canonical = FORBIDDEN_CTX_ALIASES.get(key)
    state.failures.push(
      `${doc.relPath}:${lineNo} 发现非法服务键别名 "ctx.${key}"（权威键应为 "ctx.${canonical}"）`,
    )
    return
  }

  const loc = `${doc.relPath}:${lineNo}`
  if (!state.unknownCtxHits.has(key)) state.unknownCtxHits.set(key, [])
  state.unknownCtxHits.get(key).push(loc)
}

function scanDocCtxKeys(doc, state) {
  for (let idx = 0; idx < doc.lines.length; idx += 1) {
    const lineNo = idx + 1
    const line = doc.lines[idx]
    for (const match of line.matchAll(CTX_KEY_PATTERN)) {
      classifyCtxKey(doc, lineNo, line, match[1], state)
    }
  }
}

function countDocCoreTables(doc, tableHits) {
  for (const [table, pattern] of CORE_TABLE_PATTERNS.entries()) {
    const matches = doc.content.match(pattern)
    if (matches) {
      tableHits.set(table, (tableHits.get(table) || 0) + matches.length)
    }
  }
}

function scanSqlLineTables(doc, lineNo, text, warnings) {
  const codeOnly = text.replace(SQL_LINE_COMMENT_PATTERN, '')
  for (const match of codeOnly.matchAll(SQL_TABLE_PATTERN)) {
    const tableName = match[1].toLowerCase()
    const isKnownTable =
      CORE_TABLES.has(tableName) ||
      PLUGIN_TABLE_PATTERN.test(tableName) ||
      SQL_BUILTIN_TABLES.has(tableName)
    if (isKnownTable) continue

    warnings.push(
      `${doc.relPath}:${lineNo} SQL 代码块引用了非核心 11 表名 "${tableName}"（若为插件示例表建议使用 <plugin>__<table>）`,
    )
  }
}

function scanDocSqlBlocks(doc, warnings) {
  for (const block of doc.codeBlocks) {
    if (block.lang !== 'sql') continue
    for (const { lineNo, text } of block.lines) {
      scanSqlLineTables(doc, lineNo, text, warnings)
    }
  }
}

function appendServiceAndTableWarnings(state) {
  for (const [key, locs] of state.unknownCtxHits.entries()) {
    const suffix = locs.length > UNKNOWN_CTX_SAMPLE_LIMIT ? ` 等 ${locs.length} 处` : ''
    const sample = locs.slice(0, UNKNOWN_CTX_SAMPLE_LIMIT).join(', ') + suffix
    state.warnings.push(
      `未知服务键 "ctx.${key}"（未在 15 业务服务 + 4 底座服务中登记，如为自定义扩展示例可忽略）：${sample}`,
    )
  }

  const unreferencedServices = [...state.serviceHits.entries()]
    .filter(([, count]) => count === 0)
    .map(([key]) => `ctx.${key}`)
  const unreferencedTables = [...state.tableHits.entries()]
    .filter(([, count]) => count === 0)
    .map(([table]) => table)

  const hasCoreModulesDir = fs.existsSync(path.join(DOCS_DIR, '40-modules'))
  if (hasCoreModulesDir && unreferencedServices.length > 0) {
    state.warnings.push(`以下权威业务服务尚未在文档中出现引用：${unreferencedServices.join(', ')}`)
  }
  if (hasCoreModulesDir && unreferencedTables.length > 0) {
    state.warnings.push(`以下权威数据库表尚未在文档中出现引用：${unreferencedTables.join(', ')}`)
  }

  return { unreferencedServices, unreferencedTables }
}

/**
 * 检查 4：权威服务键（ctx.<key>）与 12 张核心数据库表一致性校验
 */
function checkServicesAndTables(docs) {
  const state = {
    failures: [],
    warnings: [],
    serviceHits: new Map([...BUSINESS_SERVICES].map((key) => [key, 0])),
    unknownCtxHits: new Map(),
    tableHits: new Map([...CORE_TABLES].map((table) => [table, 0])),
  }

  for (const doc of docs) {
    scanDocCtxKeys(doc, state)
    countDocCoreTables(doc, state.tableHits)
    scanDocSqlBlocks(doc, state.warnings)
  }

  const { unreferencedServices, unreferencedTables } = appendServiceAndTableWarnings(state)
  const serviceTotal = BUSINESS_SERVICES.size
  const tableTotal = CORE_TABLES.size

  return {
    name: '4. 权威服务键与核心表名一致性',
    status: resolveCheckStatus(state.failures, state.warnings),
    summary: `${serviceTotal} 业务服务覆盖 ${serviceTotal - unreferencedServices.length}/${serviceTotal}，${tableTotal} 核心表覆盖 ${tableTotal - unreferencedTables.length}/${tableTotal}，${state.failures.length} 处错误，${state.warnings.length} 条告警`,
    failures: state.failures,
    warnings: state.warnings,
  }
}

/**
 * 检查 5：半成品占位词扫描
 */
function checkPlaceholders(docs) {
  const failures = []

  for (const doc of docs) {
    for (let idx = 0; idx < doc.lines.length; idx += 1) {
      const lineNo = idx + 1
      const line = doc.lines[idx]
      const hits = [...line.matchAll(PLACEHOLDER_PATTERN)].map((match) => match[0])
      if (hits.length === 0 || PLACEHOLDER_EXEMPTION_PATTERN.test(line)) continue

      failures.push(
        `${doc.relPath}:${lineNo} 发现遗留占位词 [${[...new Set(hits)].join(', ')}] -> ${line.trim().slice(0, PLACEHOLDER_PREVIEW_LIMIT)}`,
      )
    }
  }

  return {
    name: '5. 半成品占位词扫描',
    status: resolveCheckStatus(failures, []),
    summary: `发现 ${failures.length} 处遗留占位词`,
    failures,
    warnings: [],
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// 主流程
// ═══════════════════════════════════════════════════════════════════════════

function loadMarkdownDocs() {
  return collectMarkdownFiles().map((absPath) => {
    const content = fs.readFileSync(absPath, 'utf8')
    return {
      absPath,
      relPath: toPosixRel(absPath),
      content,
      ...parseMarkdownStructure(content),
    }
  })
}

function formatStatusBadge(status) {
  if (status === 'PASS') return '[PASS]'
  return status === 'WARN' ? '[WARN]' : '[FAIL]'
}

function printCheckReport(totalDocs, totalLines, checks) {
  console.log('═══════════════════════════════════════════════════════════════')
  console.log(' Elysia-AI 文档一致性自检报告 (scripts/docs-check.mjs)')
  console.log('═══════════════════════════════════════════════════════════════')
  console.log(
    `扫描范围：${totalDocs} 份 Markdown 文档，共 ${totalLines.toLocaleString('en-US')} 行`,
  )
  console.log('')

  let failCount = 0
  let warnCount = 0

  for (const result of checks) {
    console.log(`${formatStatusBadge(result.status)} ${result.name} — ${result.summary}`)
    for (const err of result.failures) {
      failCount += 1
      console.log(`   ✖ ${err}`)
    }
    for (const warn of result.warnings) {
      warnCount += 1
      console.log(`   ⚠ ${warn}`)
    }
  }

  return { failCount, warnCount }
}

function main() {
  const docs = loadMarkdownDocs()
  const totalLines = docs.reduce((acc, doc) => acc + doc.lines.length, 0)
  const checks = [
    checkRelativeLinks(docs),
    checkModuleDocs(docs),
    checkTypeScriptGuardrails(docs),
    checkServicesAndTables(docs),
    checkPlaceholders(docs),
  ]

  const { failCount, warnCount } = printCheckReport(docs.length, totalLines, checks)
  console.log('')
  console.log('───────────────────────────────────────────────────────────────')

  if (failCount > 0) {
    console.log(`最终结论：FAIL（${failCount} 项阻断错误，${warnCount} 项告警）`)
    process.exit(EXIT_FAIL)
  }
  if (warnCount > 0) {
    console.log(`最终结论：PASS WITH WARNINGS（0 项阻断错误，${warnCount} 项告警）`)
    process.exit(EXIT_OK)
  }
  console.log('最终结论：ALL PASS（0 错误，0 告警）')
  process.exit(EXIT_OK)
}

main()

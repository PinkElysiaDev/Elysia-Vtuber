#!/usr/bin/env node
/**
 * Elysia-AI dependency boundary and erasable-TypeScript syntax gate.
 *
 * Enforces all 6 architecture red lines from docs/10-architecture/12-repo-and-file-structure.md
 * plus Node 24 erasableSyntaxOnly and Zod v4 guardrails via TypeScript Compiler API AST analysis.
 *
 * Usage:
 *   node scripts/check-deps.mjs
 *   node scripts/check-deps.mjs --root <workspace-dir>
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const SCRIPT_DIR = path.dirname(fileURLToPath(import.meta.url))
const DEFAULT_REPO_ROOT = path.resolve(SCRIPT_DIR, '..')

const CLI_ARGS_OFFSET = 2
const ROOT_FLAG = '--root'
const EXIT_OK = 0
const EXIT_VIOLATION = 1
const SCOPED_PACKAGE_SEGMENTS = 2
const NOT_FOUND_INDEX = -1
const FIRST_LINE_OFFSET = 1
const SINGLE_ARG_COUNT = 1

const EXPECTED_MODULE_TYPE = 'module'
const MANIFEST_FILENAME = 'package.json'
const ROOT_EXPORT_KEY = '.'
const WILDCARD_TOKEN = '*'
const RAW_SRC_PREFIX = './src/'
const WEBUI_CONTRACTS_SUBPATH = './contracts'
const INJECT_MEMBER_NAME = 'inject'
const DB_SERVICE_KEY = 'db'
const REQUIRE_IDENT_NAME = 'require'
const MODULE_IDENT_NAME = 'module'
const EXPORTS_PROP_NAME = 'exports'
const CACHE_PROP_NAME = 'cache'
const DEFAULT_METHOD_NAME = 'default'
const JOIN_METHOD_NAME = 'join'
const CONCAT_METHOD_NAME = 'concat'
const DEFAULT_JOIN_SEPARATOR = ','
const SQL_TAG_NAME = 'sql'
const SQL_RAW_METHOD_NAME = 'raw'
const REGEXP_CTOR_NAME = 'RegExp'
const SQL_DYNAMIC_SENTINEL = '__ELYSIA_DYNAMIC__'

const PACKAGES_DIR = 'packages'
const PLUGINS_DIR = 'plugins'
const APPS_DIR = 'apps'
const TESTS_DIR = 'tests'
const SCRIPTS_DIR = 'scripts'
const WORKSPACE_CONTAINER_DIRS = [PACKAGES_DIR, PLUGINS_DIR, APPS_DIR]
const EXTRA_ROOT_SCAN_DIRS = [TESTS_DIR, SCRIPTS_DIR]
const LIBRARY_CONTAINER_DIRS = new Set([PACKAGES_DIR, PLUGINS_DIR])
const EXCLUDED_DIRS = new Set(['node_modules', 'dist', 'coverage', '.git'])
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.js', '.mjs'])
const TYPESCRIPT_EXTENSIONS = new Set(['.ts', '.tsx', '.mts'])

const DYNAMIC_IMPORT_WHITELIST = new Set([
  'packages/kernel/src/loader/module-resolver.ts',
  'packages/webui-client/src/lib/plugin-ui-loader.ts',
])
const DYNAMIC_IMPORT_WHITELIST_LABEL =
  'packages/kernel/src/loader/module-resolver.ts, packages/webui-client/src/lib/plugin-ui-loader.ts'
const DYNAMIC_TABLE_WRITE_WHITELIST_PREFIX = 'packages/database/src/migrations/'

const DEV_DEPENDENCIES_FIELD = 'devDependencies'
const ALL_DEPENDENCY_FIELDS = [
  'dependencies',
  DEV_DEPENDENCIES_FIELD,
  'peerDependencies',
  'optionalDependencies',
]

const WORKSPACE_SCOPE = '@elysia-ai/'
const KERNEL_PACKAGE = '@elysia-ai/kernel'
const MAHESHVARA_PACKAGE = '@elysia-ai/maheshvara'
const DATABASE_PACKAGE = '@elysia-ai/database'
const PROTOCOL_PACKAGE = '@elysia-ai/protocol'
const PROTOCOL_OPENAI_PACKAGE = '@elysia-ai/protocol-openai'
const PROTOCOL_RESPONSES_PACKAGE = '@elysia-ai/protocol-responses'
const PROTOCOL_ANTHROPIC_PACKAGE = '@elysia-ai/protocol-anthropic'
const PROTOCOL_GEMINI_PACKAGE = '@elysia-ai/protocol-gemini'
const PROTOCOL_CUSTOM_PACKAGE = '@elysia-ai/protocol-custom'
const RUNTIME_PACKAGE = '@elysia-ai/runtime'
const AGENT_PACKAGE = '@elysia-ai/agent'
const BOT_AGENT_PACKAGE = '@elysia-ai/bot-agent'
const WEBUI_PACKAGE = '@elysia-ai/webui'
const WEBUI_CLIENT_PACKAGE = '@elysia-ai/webui-client'
const PLUGIN_DATABASE_PACKAGE = '@elysia-ai/plugin-database'
const PLUGIN_RUNTIME_PACKAGE = '@elysia-ai/plugin-runtime'
const PLUGIN_AGENT_PACKAGE = '@elysia-ai/plugin-agent'
const PLUGIN_BOT_AGENT_PACKAGE = '@elysia-ai/plugin-bot-agent'
const PLUGIN_WEBUI_PACKAGE = '@elysia-ai/plugin-webui'
const CLI_PACKAGE = '@elysia-ai/cli'
const STARTER_PACKAGE = '@elysia-ai/starter'
const ADAPTER_BILILIVE_PACKAGE = '@elysia-ai/plugin-adapter-bililive'
const PLUGIN_JUKEBOX_PACKAGE = '@elysia-ai/plugin-jukebox'
const PLUGIN_MEMORY_PACKAGE = '@elysia-ai/plugin-memory'
const PLUGIN_TTS_PACKAGE = '@elysia-ai/plugin-tts'
const PLUGIN_LIVE_STUDIO_PACKAGE = '@elysia-ai/plugin-live-studio'
const CORDIS_PACKAGE = 'cordis'
const CORDIS_SCOPE = '@cordisjs/'
const CORDIS_EXACT_VERSION = '4.0.0-rc.12'

const AGENT_FORBIDDEN_TARGETS = new Set([PROTOCOL_PACKAGE, RUNTIME_PACKAGE])
const PLUGIN_FORBIDDEN_TARGETS = new Set([WEBUI_PACKAGE, WEBUI_CLIENT_PACKAGE])
const STANDALONE_PROTOCOL_PACKAGES = new Set([
  MAHESHVARA_PACKAGE,
  PROTOCOL_OPENAI_PACKAGE,
  PROTOCOL_RESPONSES_PACKAGE,
  PROTOCOL_ANTHROPIC_PACKAGE,
  PROTOCOL_GEMINI_PACKAGE,
  PROTOCOL_CUSTOM_PACKAGE,
])
const PRIVATE_SUBPATH_PREFIXES = [RAW_SRC_PREFIX, './dist/', './test/']
const PRIVATE_WORKSPACE_RELATIVE_PATTERN =
  /^(?:packages|plugins|apps)\/[^/]+\/(?:src|dist|test)(?:\/|$)/
const TEST_PATH_PATTERN = /(?:^|\/)(?:test|__tests__)\//

const CORE_PACKAGE_LAYERS = new Map([
  [KERNEL_PACKAGE, 0],
  [MAHESHVARA_PACKAGE, 0],
  [DATABASE_PACKAGE, 1],
  [PLUGIN_DATABASE_PACKAGE, 1],
  [PROTOCOL_PACKAGE, 1],
  [PROTOCOL_OPENAI_PACKAGE, 1],
  [PROTOCOL_RESPONSES_PACKAGE, 1],
  [PROTOCOL_ANTHROPIC_PACKAGE, 1],
  [PROTOCOL_GEMINI_PACKAGE, 1],
  [PROTOCOL_CUSTOM_PACKAGE, 2],
  [RUNTIME_PACKAGE, 2],
  [PLUGIN_RUNTIME_PACKAGE, 2],
  [AGENT_PACKAGE, 3],
  [PLUGIN_AGENT_PACKAGE, 3],
  [BOT_AGENT_PACKAGE, 4],
  [PLUGIN_BOT_AGENT_PACKAGE, 4],
  [WEBUI_PACKAGE, 5],
  [PLUGIN_WEBUI_PACKAGE, 5],
  [WEBUI_CLIENT_PACKAGE, 5],
])
const CORE_SYSTEM_PLUGIN_WRAPPERS = new Map([
  [PLUGIN_DATABASE_PACKAGE, DATABASE_PACKAGE],
  [PLUGIN_RUNTIME_PACKAGE, RUNTIME_PACKAGE],
  [PLUGIN_AGENT_PACKAGE, AGENT_PACKAGE],
  [PLUGIN_BOT_AGENT_PACKAGE, BOT_AGENT_PACKAGE],
  [PLUGIN_WEBUI_PACKAGE, WEBUI_PACKAGE],
])
const EXTENSION_LAYER = 6

const TABLE_WRITER_OWNERS = new Map([
  // 11 core tables
  ['schema_migrations', DATABASE_PACKAGE],
  ['config_revisions', DATABASE_PACKAGE],
  ['users', RUNTIME_PACKAGE],
  ['identities', RUNTIME_PACKAGE],
  ['channels', RUNTIME_PACKAGE],
  ['channel_rules', RUNTIME_PACKAGE],
  ['permission_policies', RUNTIME_PACKAGE],
  ['scheduled_jobs', RUNTIME_PACKAGE],
  ['agent_sessions', AGENT_PACKAGE],
  ['agent_events', AGENT_PACKAGE],
  ['agent_approvals', AGENT_PACKAGE],
  // 13 plugin tables (3 Elysia-Plugins + 10 Elysia-Vtuber)
  ['bililive__sessions', ADAPTER_BILILIVE_PACKAGE],
  ['bililive__viewer_stats', ADAPTER_BILILIVE_PACKAGE],
  ['bililive__event_log', ADAPTER_BILILIVE_PACKAGE],
  ['jukebox__queue', PLUGIN_JUKEBOX_PACKAGE],
  ['jukebox__playlists', PLUGIN_JUKEBOX_PACKAGE],
  ['jukebox__playlist_items', PLUGIN_JUKEBOX_PACKAGE],
  ['jukebox__play_history', PLUGIN_JUKEBOX_PACKAGE],
  ['jukebox__blocks', PLUGIN_JUKEBOX_PACKAGE],
  ['tts__channels', PLUGIN_TTS_PACKAGE],
  ['memory__entries', PLUGIN_MEMORY_PACKAGE],
  ['memory__extraction_cursors', PLUGIN_MEMORY_PACKAGE],
  ['live_studio__instant_rules', PLUGIN_LIVE_STUDIO_PACKAGE],
  ['live_studio__overlay_tokens', PLUGIN_LIVE_STUDIO_PACKAGE],
])

const INJECT_LIST_LABEL = 'Cordis inject list'
const INJECT_MAP_LABEL = 'Cordis inject map'
const INJECT_NESTED_KEYS = new Set(['required', 'optional'])
const INJECT_PASSTHROUGH_STATIC_METHODS = new Map([
  ['Object', new Set(['freeze', 'seal', 'assign'])],
  ['Array', new Set(['from'])],
])

const KYSELY_WRITE_METHODS = new Set(['insertInto', 'updateTable', 'deleteFrom'])
const EVENT_LISTEN_METHODS = new Set(['on', 'once'])
const SQL_TEMPLATE_HELPER_METHODS = new Set(['raw', 'table', 'id', 'ref'])

const ZOD_NAMESPACE_NAMES = new Set(['z', 'zod'])
const ZOD_OBJECT_FACTORIES = new Set(['object', 'strictObject', 'looseObject'])
const ZOD_NON_OBJECT_FACTORIES = new Set([
  'record',
  'map',
  'set',
  'array',
  'tuple',
  'string',
  'number',
  'bigint',
  'boolean',
  'date',
  'symbol',
  'literal',
  'enum',
  'nativeEnum',
  'union',
  'discriminatedUnion',
  'any',
  'unknown',
  'never',
  'void',
  'null',
  'undefined',
  'custom',
  'instanceof',
])

const PARAM_PROPERTY_MODIFIER_KINDS = new Set([
  ts.SyntaxKind.PublicKeyword,
  ts.SyntaxKind.PrivateKeyword,
  ts.SyntaxKind.ProtectedKeyword,
  ts.SyntaxKind.ReadonlyKeyword,
  ts.SyntaxKind.OverrideKeyword,
])

const SQL_SCHEMA_PREFIX = '(?:(?:"[^"]+"|`[^`]+`|\\[[^\\]]+\\]|[A-Za-z_][\\w$]*)\\s*\\.\\s*)?'
const SQL_IDENT_GAP = '(?:\\s+|(?=["\'`\\[]))'
const SQL_IDENT_PATTERN = `${SQL_SCHEMA_PREFIX}(?:"([^"]+)"|\`([^\`]+)\`|\\[([^\\]]+)\\]|'([^']+)'|([A-Za-z_][\\w$]*))`
const SQL_SINGLE_TABLE_WRITE_PATTERNS = [
  {
    label: 'INSERT INTO',
    regex: new RegExp(
      `\\bINSERT\\s+(?:OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)\\s+)?INTO${SQL_IDENT_GAP}${SQL_IDENT_PATTERN}`,
      'gi',
    ),
    skipPrecedingKeywords: null,
  },
  {
    label: 'REPLACE INTO',
    regex: new RegExp(`\\bREPLACE\\s+INTO${SQL_IDENT_GAP}${SQL_IDENT_PATTERN}`, 'gi'),
    skipPrecedingKeywords: null,
  },
  {
    label: 'UPDATE',
    regex: new RegExp(
      `\\bUPDATE${SQL_IDENT_GAP}(?:OR\\s+(?:ABORT|FAIL|IGNORE|REPLACE|ROLLBACK)${SQL_IDENT_GAP})?(?:ONLY${SQL_IDENT_GAP})?${SQL_IDENT_PATTERN}\\s+(?:(?:AS\\s+)?[A-Za-z_][\\w$]*\\s+)?SET\\b`,
      'gi',
    ),
    skipPrecedingKeywords: new Set(['on', 'do', 'before', 'after', 'of', 'for']),
  },
  {
    label: 'DELETE FROM',
    regex: new RegExp(
      `\\bDELETE\\s+FROM${SQL_IDENT_GAP}(?:ONLY${SQL_IDENT_GAP})?${SQL_IDENT_PATTERN}`,
      'gi',
    ),
    skipPrecedingKeywords: null,
  },
  {
    label: 'ALTER TABLE',
    regex: new RegExp(
      `\\bALTER\\s+TABLE${SQL_IDENT_GAP}(?:IF\\s+EXISTS${SQL_IDENT_GAP})?(?:ONLY${SQL_IDENT_GAP})?${SQL_IDENT_PATTERN}`,
      'gi',
    ),
    skipPrecedingKeywords: null,
  },
  {
    label: 'TRUNCATE TABLE',
    regex: new RegExp(
      `\\bTRUNCATE(?:\\s+TABLE)?${SQL_IDENT_GAP}(?:ONLY${SQL_IDENT_GAP})?${SQL_IDENT_PATTERN}`,
      'gi',
    ),
    skipPrecedingKeywords: null,
  },
  {
    label: 'MERGE INTO',
    regex: new RegExp(`\\bMERGE\\s+INTO${SQL_IDENT_GAP}${SQL_IDENT_PATTERN}`, 'gi'),
    skipPrecedingKeywords: null,
  },
]
const SQL_DROP_TABLE_PATTERN = new RegExp(
  `\\bDROP\\s+TABLE${SQL_IDENT_GAP}(?:IF\\s+EXISTS${SQL_IDENT_GAP})?([^\\n;]+)`,
  'gi',
)
const SQL_DROP_TABLE_ITEM_PATTERN = new RegExp(`^\\s*${SQL_IDENT_PATTERN}`)
const SQL_TRAILING_WORD_PATTERN = /([A-Za-z_]+)\s*$/
const SQL_QUOTE_TRIM_PATTERN = /^["'`[]|["'`\]]$/g
const NON_SQL_LOG_METHODS = new Set(['trace', 'debug', 'info', 'warn', 'error', 'fatal', 'log'])
const NON_SQL_DIAGNOSTIC_FUNCTIONS = new Set(['writeStdout', 'writeStderr'])
const NON_SQL_DIAGNOSTIC_PROP_KEYS = new Set([
  'message',
  'detail',
  'suggestion',
  'description',
  'reason',
  'title',
  'label',
  'summary',
])
const CREATE_REQUIRE_IDENT = 'createRequire'
const BIND_METHOD_NAME = 'bind'
const DEFINE_PROPERTY_METHOD = 'defineProperty'
const DEFINE_PROPERTIES_METHOD = 'defineProperties'
const OBJECT_GLOBAL_IDENT = 'Object'
const REFLECT_GLOBAL_IDENT = 'Reflect'

/** Stable machine-readable violation codes for all architecture and syntax red lines. */
export const RULE_CODES = {
  CORDIS_ISOLATION: 'REDLINE-1/cordis-isolation',
  LAYER_CYCLE: 'REDLINE-2/layer-or-cycle',
  WEBUI_NO_DB: 'REDLINE-3/webui-no-hard-db',
  AGENT_NO_PLATFORM: 'REDLINE-4/agent-no-platform',
  PRIVATE_PATH_EXPORTS: 'REDLINE-5/exports-and-private-path',
  TABLE_SINGLE_WRITER: 'REDLINE-6/table-single-writer',
  FORBIDDEN_SYNTAX: 'SYNTAX/erasable-esm',
}

// ═══════════════════════════════════════════════════════════════════════════
// AST parsing & lexical constant scope tracking
// ═══════════════════════════════════════════════════════════════════════════

function resolveScriptKind(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.ts' || ext === '.mts') return ts.ScriptKind.TS
  if (ext === '.jsx') return ts.ScriptKind.JSX
  return ts.ScriptKind.JS
}

function parseSourceAst(filePath, rawSource) {
  return ts.createSourceFile(
    filePath,
    rawSource,
    ts.ScriptTarget.Latest,
    true,
    resolveScriptKind(filePath),
  )
}

function getNodeLine(sourceFile, node) {
  const position = node.getStart(sourceFile)
  return sourceFile.getLineAndCharacterOfPosition(position).line + FIRST_LINE_OFFSET
}

function unwrapExpression(node) {
  let cursor = node
  while (
    ts.isParenthesizedExpression(cursor) ||
    ts.isAsExpression(cursor) ||
    ts.isSatisfiesExpression(cursor) ||
    ts.isTypeAssertionExpression(cursor) ||
    ts.isNonNullExpression(cursor)
  ) {
    cursor = cursor.expression
  }
  return cursor
}

function createScopeEnv(parent = null) {
  return { bindings: new Map(), parent }
}

function lookupConstBinding(env, name) {
  let cursor = env
  while (cursor !== null) {
    if (cursor.bindings.has(name)) {
      return cursor.bindings.get(name)
    }
    cursor = cursor.parent
  }
  return undefined
}

function bindPatternShadow(env, nameNode) {
  if (ts.isIdentifier(nameNode)) {
    env.bindings.set(nameNode.text, null)
    return
  }
  if (!ts.isObjectBindingPattern(nameNode) && !ts.isArrayBindingPattern(nameNode)) return
  for (const element of nameNode.elements) {
    if (ts.isBindingElement(element)) {
      bindPatternShadow(env, element.name)
    }
  }
}

function registerObjectDestructuringBindings(env, pattern) {
  for (const element of pattern.elements) {
    if (!ts.isBindingElement(element)) continue
    if (ts.isIdentifier(element.name)) {
      const propName = element.propertyName
        ? getStaticPropertyName(element.propertyName, env)
        : element.name.text
      env.bindings.set(element.name.text, propName ? { memberName: propName, env } : null)
      continue
    }
    bindPatternShadow(env, element.name)
  }
}

function registerVariableListBindings(env, declarationList) {
  const isConst = (declarationList.flags & ts.NodeFlags.Const) !== 0
  for (const decl of declarationList.declarations) {
    if (isConst && ts.isIdentifier(decl.name) && decl.initializer) {
      env.bindings.set(decl.name.text, { node: decl.initializer, env })
      continue
    }
    if (isConst && ts.isObjectBindingPattern(decl.name) && decl.initializer) {
      registerObjectDestructuringBindings(env, decl.name)
      continue
    }
    bindPatternShadow(env, decl.name)
  }
}

function registerImportBindings(env, importClause) {
  if (importClause.name) {
    env.bindings.set(importClause.name.text, null)
  }
  const named = importClause.namedBindings
  if (!named) return
  if (ts.isNamespaceImport(named)) {
    env.bindings.set(named.name.text, null)
    return
  }
  for (const element of named.elements) {
    env.bindings.set(element.name.text, null)
  }
}

function registerStatementBindings(env, stmt) {
  if (ts.isVariableStatement(stmt)) {
    registerVariableListBindings(env, stmt.declarationList)
    return
  }
  if (ts.isFunctionDeclaration(stmt) && stmt.name) {
    env.bindings.set(stmt.name.text, { node: stmt, env })
    return
  }
  if (ts.isClassDeclaration(stmt) && stmt.name) {
    env.bindings.set(stmt.name.text, null)
    return
  }
  if (ts.isImportDeclaration(stmt) && stmt.importClause) {
    registerImportBindings(env, stmt.importClause)
  }
}

function registerStatementList(env, statements) {
  for (const stmt of statements) {
    registerStatementBindings(env, stmt)
  }
}

function isStatementContainerNode(node) {
  return (
    ts.isSourceFile(node) ||
    ts.isBlock(node) ||
    ts.isModuleBlock(node) ||
    ts.isCaseClause(node) ||
    ts.isDefaultClause(node)
  )
}

function isLoopInitializerScopeNode(node) {
  return ts.isForStatement(node) || ts.isForInStatement(node) || ts.isForOfStatement(node)
}

function buildChildScopeEnv(node, parentEnv) {
  if (isStatementContainerNode(node)) {
    const childEnv = createScopeEnv(parentEnv)
    registerStatementList(childEnv, node.statements)
    return childEnv
  }
  if (ts.isFunctionLike(node)) {
    const childEnv = createScopeEnv(parentEnv)
    for (const param of node.parameters) {
      bindPatternShadow(childEnv, param.name)
    }
    return childEnv
  }
  if (ts.isCatchClause(node) && node.variableDeclaration) {
    const childEnv = createScopeEnv(parentEnv)
    bindPatternShadow(childEnv, node.variableDeclaration.name)
    return childEnv
  }
  if (
    isLoopInitializerScopeNode(node) &&
    node.initializer &&
    ts.isVariableDeclarationList(node.initializer)
  ) {
    const childEnv = createScopeEnv(parentEnv)
    registerVariableListBindings(childEnv, node.initializer)
    return childEnv
  }
  return parentEnv
}

function walkAstWithScope(rootNode, visitor, initialEnv = null) {
  function visit(node, parentEnv) {
    const currentEnv = buildChildScopeEnv(node, parentEnv)
    const shouldDescend = visitor(node, currentEnv)
    if (shouldDescend === false) return
    ts.forEachChild(node, (child) => visit(child, currentEnv))
  }
  visit(rootNode, initialEnv)
}

// ═══════════════════════════════════════════════════════════════════════════
// Static string constant folding & property name resolution
// ═══════════════════════════════════════════════════════════════════════════

function resolveArrayLiteralNode(expr, constEnv, visited) {
  const node = unwrapExpression(expr)
  if (ts.isArrayLiteralExpression(node)) return { arrayNode: node, arrayEnv: constEnv }
  if (!ts.isIdentifier(node)) return null
  const binding = lookupConstBinding(constEnv, node.text)
  if (!binding?.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return null
  const nextVisited = new Set(visited)
  nextVisited.add(binding.node)
  return resolveArrayLiteralNode(binding.node, binding.env, nextVisited)
}

function evalArrayJoinCall(callNode, constEnv, visited) {
  if (!ts.isPropertyAccessExpression(callNode.expression)) return null
  if (callNode.expression.name.text !== JOIN_METHOD_NAME) return null
  const resolved = resolveArrayLiteralNode(callNode.expression.expression, constEnv, visited)
  if (!resolved) return null
  const sepArg = callNode.arguments[0]
  const separator = sepArg ? tryEvalStaticString(sepArg, constEnv, visited) : DEFAULT_JOIN_SEPARATOR
  if (separator === null) return null

  const parts = []
  for (const element of resolved.arrayNode.elements) {
    if (ts.isSpreadElement(element) || ts.isOmittedExpression(element)) return null
    const value = tryEvalStaticString(element, resolved.arrayEnv, visited)
    if (value === null) return null
    parts.push(value)
  }
  return parts.join(separator)
}

function evalStringConcatCall(callNode, constEnv, visited) {
  if (!ts.isPropertyAccessExpression(callNode.expression)) return null
  if (callNode.expression.name.text !== CONCAT_METHOD_NAME) return null
  const base = tryEvalStaticString(callNode.expression.expression, constEnv, visited)
  if (base === null) return null

  let result = base
  for (const arg of callNode.arguments) {
    if (ts.isSpreadElement(arg)) return null
    const part = tryEvalStaticString(arg, constEnv, visited)
    if (part === null) return null
    result += part
  }
  return result
}

function evalTemplateExpression(templateNode, constEnv, visited) {
  let result = templateNode.head.text
  for (const span of templateNode.templateSpans) {
    const part = tryEvalStaticString(span.expression, constEnv, visited)
    if (part === null) return null
    result += part + span.literal.text
  }
  return result
}

function evalIdentifierString(identNode, constEnv, visited) {
  const binding = lookupConstBinding(constEnv, identNode.text)
  if (!binding?.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return null
  const nextVisited = new Set(visited)
  nextVisited.add(binding.node)
  return tryEvalStaticString(binding.node, binding.env, nextVisited)
}

function tryEvalStaticString(expr, constEnv, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return node.text
  }
  if (ts.isTemplateExpression(node)) {
    return evalTemplateExpression(node, constEnv, visited)
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    const left = tryEvalStaticString(node.left, constEnv, visited)
    if (left === null) return null
    const right = tryEvalStaticString(node.right, constEnv, visited)
    return right === null ? null : left + right
  }
  if (ts.isIdentifier(node)) {
    return evalIdentifierString(node, constEnv, visited)
  }
  if (ts.isCallExpression(node)) {
    return (
      evalStringConcatCall(node, constEnv, visited) ?? evalArrayJoinCall(node, constEnv, visited)
    )
  }
  return null
}

function getStaticPropertyName(nameNode, constEnv) {
  if (ts.isIdentifier(nameNode) || ts.isPrivateIdentifier(nameNode)) {
    return nameNode.text
  }
  if (
    ts.isStringLiteral(nameNode) ||
    ts.isNoSubstitutionTemplateLiteral(nameNode) ||
    ts.isNumericLiteral(nameNode)
  ) {
    return nameNode.text
  }
  if (ts.isComputedPropertyName(nameNode)) {
    return tryEvalStaticString(nameNode.expression, constEnv)
  }
  return null
}

function resolveCalleeMethodName(callee, constEnv, visited = new Set()) {
  const target = unwrapExpression(callee)
  if (ts.isPropertyAccessExpression(target)) {
    return target.name.text
  }
  if (ts.isElementAccessExpression(target)) {
    return tryEvalStaticString(target.argumentExpression, constEnv)
  }
  if (ts.isCallExpression(target)) {
    const innerMethod = resolveCalleeMethodName(target.expression, constEnv, visited)
    if (innerMethod === BIND_METHOD_NAME) {
      const boundExpr = unwrapExpression(target.expression)
      if (ts.isPropertyAccessExpression(boundExpr) || ts.isElementAccessExpression(boundExpr)) {
        return resolveCalleeMethodName(boundExpr.expression, constEnv, visited)
      }
    }
    return null
  }
  if (ts.isIdentifier(target)) {
    const binding = lookupConstBinding(constEnv, target.text)
    if (!binding) return null
    if (binding.memberName) return binding.memberName
    if (!binding.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return null
    const nextVisited = new Set(visited)
    nextVisited.add(binding.node)
    return resolveCalleeMethodName(binding.node, binding.env, nextVisited)
  }
  return null
}

// ═══════════════════════════════════════════════════════════════════════════
// AST import / export extraction
// ═══════════════════════════════════════════════════════════════════════════

function isImportDeclarationTypeOnly(node) {
  const clause = node.importClause
  if (!clause) return false
  if (clause.isTypeOnly) return true
  if (clause.name || !clause.namedBindings || !ts.isNamedImports(clause.namedBindings)) {
    return false
  }
  const elements = clause.namedBindings.elements
  return elements.length > 0 && elements.every((element) => element.isTypeOnly)
}

function isExportDeclarationTypeOnly(node) {
  if (node.isTypeOnly) return true
  if (!node.exportClause || !ts.isNamedExports(node.exportClause)) return false
  const elements = node.exportClause.elements
  return elements.length > 0 && elements.every((element) => element.isTypeOnly)
}

function extractImportTypeSpecifier(node) {
  if (!ts.isLiteralTypeNode(node.argument)) return null
  const literal = node.argument.literal
  if (ts.isStringLiteral(literal) || ts.isNoSubstitutionTemplateLiteral(literal)) {
    return literal.text
  }
  return null
}

function recordDynamicImportNode(node, env, sourceFile, relFile, imports, violations) {
  const firstArg = node.arguments[0]
  const specifier = firstArg ? tryEvalStaticString(firstArg, env) : null
  const line = getNodeLine(sourceFile, node)
  if (specifier !== null) {
    imports.push({ specifier, line, isTypeOnly: false })
    return
  }
  if (DYNAMIC_IMPORT_WHITELIST.has(relFile)) return
  addViolation(
    violations,
    RULE_CODES.PRIVATE_PATH_EXPORTS,
    `${relFile}:${line}`,
    `Unanalyzable dynamic import() is forbidden outside ${DYNAMIC_IMPORT_WHITELIST_LABEL}; use a statically foldable module specifier`,
  )
}

function extractAstImports(sourceFile, relFile, violations) {
  const imports = []
  walkAstWithScope(sourceFile, (node, env) => {
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        line: getNodeLine(sourceFile, node),
        isTypeOnly: isImportDeclarationTypeOnly(node),
      })
      return
    }
    if (
      ts.isExportDeclaration(node) &&
      node.moduleSpecifier &&
      ts.isStringLiteral(node.moduleSpecifier)
    ) {
      imports.push({
        specifier: node.moduleSpecifier.text,
        line: getNodeLine(sourceFile, node),
        isTypeOnly: isExportDeclarationTypeOnly(node),
      })
      return
    }
    if (ts.isCallExpression(node) && node.expression.kind === ts.SyntaxKind.ImportKeyword) {
      recordDynamicImportNode(node, env, sourceFile, relFile, imports, violations)
      return
    }
    if (ts.isImportTypeNode(node)) {
      const specifier = extractImportTypeSpecifier(node)
      if (specifier !== null) {
        imports.push({ specifier, line: getNodeLine(sourceFile, node), isTypeOnly: true })
      }
      return
    }
    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      imports.push({
        specifier: node.moduleReference.expression.text,
        line: getNodeLine(sourceFile, node),
        isTypeOnly: node.isTypeOnly === true,
      })
    }
  })
  return imports
}

// ═══════════════════════════════════════════════════════════════════════════
// Workspace discovery & path utilities
// ═══════════════════════════════════════════════════════════════════════════

function resolvePackageLayer(pkgName, containerDir) {
  const knownLayer = CORE_PACKAGE_LAYERS.get(pkgName)
  if (knownLayer !== undefined) return knownLayer
  if (containerDir === PLUGINS_DIR || containerDir === APPS_DIR) return EXTENSION_LAYER
  return undefined
}

function discoverContainerPackages(rootDir, containerDir, packages) {
  const containerPath = path.join(rootDir, containerDir)
  if (!fs.existsSync(containerPath)) return
  for (const entry of fs.readdirSync(containerPath, { withFileTypes: true })) {
    if (!entry.isDirectory()) continue
    const pkgDir = path.join(containerPath, entry.name)
    const manifestPath = path.join(pkgDir, MANIFEST_FILENAME)
    if (!fs.existsSync(manifestPath)) continue
    const manifest = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
    packages.push({
      name: manifest.name,
      containerDir,
      dir: pkgDir,
      manifestPath,
      manifest,
      layer: resolvePackageLayer(manifest.name, containerDir),
    })
  }
}

function discoverWorkspacePackages(rootDir) {
  const packages = []
  for (const containerDir of WORKSPACE_CONTAINER_DIRS) {
    discoverContainerPackages(rootDir, containerDir, packages)
  }
  return packages
}

function collectSourceFiles(dirPath, collected = []) {
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (EXCLUDED_DIRS.has(entry.name)) continue
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, collected)
      continue
    }
    if (SOURCE_EXTENSIONS.has(path.extname(entry.name))) {
      collected.push(fullPath)
    }
  }
  return collected
}

function parseWorkspaceSpecifier(specifier) {
  if (!specifier.startsWith(WORKSPACE_SCOPE)) return null
  const segments = specifier.split('/')
  const packageName = `${segments[0]}/${segments[1]}`
  const subpath =
    segments.length > SCOPED_PACKAGE_SEGMENTS
      ? `./${segments.slice(SCOPED_PACKAGE_SEGMENTS).join('/')}`
      : ROOT_EXPORT_KEY
  return { packageName, subpath }
}

function isCordisSpecifier(specifier) {
  return (
    specifier === CORDIS_PACKAGE ||
    specifier.startsWith(`${CORDIS_PACKAGE}/`) ||
    specifier.startsWith(CORDIS_SCOPE)
  )
}

function isPathInsideDir(targetPath, baseDir) {
  const relative = path.relative(baseDir, targetPath)
  return relative !== '..' && !relative.startsWith(`..${path.sep}`) && !path.isAbsolute(relative)
}

function formatRelPath(rootDir, filePath) {
  return path.relative(rootDir, filePath).split(path.sep).join('/')
}

function addViolation(violations, rule, file, message) {
  violations.push({ rule, file, message })
}

function forEachDeclaredDependency(manifest, fields, callback) {
  for (const field of fields) {
    for (const depName of Object.keys(manifest[field] ?? {})) {
      callback(depName, field)
    }
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Manifest validators (Red Lines 1 through 5)
// ═══════════════════════════════════════════════════════════════════════════

function checkPackageManifest(pkg, rootDir, violations) {
  const relManifest = formatRelPath(rootDir, pkg.manifestPath)
  if (pkg.manifest.type !== EXPECTED_MODULE_TYPE) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      relManifest,
      `${pkg.name} must declare "type": "${EXPECTED_MODULE_TYPE}"`,
    )
  }

  checkManifestCordisRule(pkg, relManifest, violations)
  checkManifestExportsRule(pkg, relManifest, violations)
  checkManifestBoundaryRules(pkg, relManifest, violations)
}

function checkManifestCordisRule(pkg, relManifest, violations) {
  if (pkg.name === KERNEL_PACKAGE) {
    if (pkg.manifest.dependencies?.[CORDIS_PACKAGE] !== undefined) {
      addViolation(
        violations,
        RULE_CODES.CORDIS_ISOLATION,
        relManifest,
        `${KERNEL_PACKAGE} must keep "${CORDIS_PACKAGE}" in devDependencies (bundled in dist) rather than runtime dependencies`,
      )
    }
    const pinnedVersion = pkg.manifest.devDependencies?.[CORDIS_PACKAGE]
    if (pinnedVersion !== CORDIS_EXACT_VERSION) {
      addViolation(
        violations,
        RULE_CODES.CORDIS_ISOLATION,
        relManifest,
        `${KERNEL_PACKAGE} must pin "${CORDIS_PACKAGE}" to exact "${CORDIS_EXACT_VERSION}" in devDependencies`,
      )
    }
    return
  }
  forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
    if (!isCordisSpecifier(depName)) return
    addViolation(
      violations,
      RULE_CODES.CORDIS_ISOLATION,
      relManifest,
      `${pkg.name} must not declare "${depName}" in ${field} (only ${KERNEL_PACKAGE} may depend on cordis)`,
    )
  })
}

function hasWildcardExportTarget(value) {
  if (typeof value === 'string') {
    return value.includes(WILDCARD_TOKEN) || value.startsWith(RAW_SRC_PREFIX)
  }
  if (value && typeof value === 'object') {
    return Object.values(value).some(hasWildcardExportTarget)
  }
  return false
}

function checkManifestExportsRule(pkg, relManifest, violations) {
  if (!LIBRARY_CONTAINER_DIRS.has(pkg.containerDir)) return
  const exportsField = pkg.manifest.exports
  const isValidExportsMap =
    exportsField !== null &&
    typeof exportsField === 'object' &&
    !Array.isArray(exportsField) &&
    Object.keys(exportsField).length > 0

  if (!isValidExportsMap) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      relManifest,
      `${pkg.name} must define an explicit non-empty "exports" whitelist`,
    )
    return
  }

  for (const [subpathKey, target] of Object.entries(exportsField)) {
    if (subpathKey.includes(WILDCARD_TOKEN) || hasWildcardExportTarget(target)) {
      addViolation(
        violations,
        RULE_CODES.PRIVATE_PATH_EXPORTS,
        relManifest,
        `${pkg.name} exports key "${subpathKey}" exposes wildcards or raw ${RAW_SRC_PREFIX} internals`,
      )
    }
  }
}

function buildTableWriterOwners(packages, rootDir, violations) {
  const owners = new Map(TABLE_WRITER_OWNERS)
  for (const pkg of packages) {
    const ownedTables = pkg.manifest.elysia?.ownedTables
    if (!Array.isArray(ownedTables)) continue
    const relManifest = formatRelPath(rootDir, pkg.manifestPath)
    for (const rawTable of ownedTables) {
      if (typeof rawTable !== 'string') continue
      const tableName = normalizeSqlTableName(rawTable)
      if (!tableName) continue
      const existingOwner = owners.get(tableName)
      if (existingOwner && existingOwner !== pkg.name) {
        addViolation(
          violations,
          RULE_CODES.TABLE_SINGLE_WRITER,
          relManifest,
          `${pkg.name} declares elysia.ownedTables entry "${tableName}" already owned by ${existingOwner}`,
        )
        continue
      }
      owners.set(tableName, pkg.name)
    }
  }
  return owners
}

function checkManifestBoundaryRules(pkg, relManifest, violations) {
  if (pkg.containerDir === PLUGINS_DIR) {
    if (pkg.name === PLUGIN_WEBUI_PACKAGE) {
      forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
        if (depName !== DATABASE_PACKAGE) return
        addViolation(
          violations,
          RULE_CODES.WEBUI_NO_DB,
          relManifest,
          `${PLUGIN_WEBUI_PACKAGE} must not depend on ${DATABASE_PACKAGE} in ${field}`,
        )
      })
      return
    }
    forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
      if (!PLUGIN_FORBIDDEN_TARGETS.has(depName)) return
      addViolation(
        violations,
        RULE_CODES.LAYER_CYCLE,
        relManifest,
        `${pkg.name} (L6 plugin) must not depend on ${depName} in ${field}`,
      )
    })
    return
  }

  if (STANDALONE_PROTOCOL_PACKAGES.has(pkg.name)) {
    forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
      if (!depName.startsWith(WORKSPACE_SCOPE) || STANDALONE_PROTOCOL_PACKAGES.has(depName)) return
      addViolation(
        violations,
        RULE_CODES.LAYER_CYCLE,
        relManifest,
        `${pkg.name} is a standalone npm package and must not depend on ${depName} in ${field}`,
      )
    })
    return
  }

  if (pkg.name === WEBUI_PACKAGE) {
    forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
      if (depName !== DATABASE_PACKAGE) return
      addViolation(
        violations,
        RULE_CODES.WEBUI_NO_DB,
        relManifest,
        `${WEBUI_PACKAGE} must not depend on ${DATABASE_PACKAGE} in ${field}`,
      )
    })
    return
  }

  if (pkg.name === WEBUI_CLIENT_PACKAGE) {
    forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
      if (!depName.startsWith(WORKSPACE_SCOPE)) return
      const isAllowedDevTypes = depName === WEBUI_PACKAGE && field === DEV_DEPENDENCIES_FIELD
      if (isAllowedDevTypes) return
      addViolation(
        violations,
        RULE_CODES.LAYER_CYCLE,
        relManifest,
        `${WEBUI_CLIENT_PACKAGE} must not depend on server package ${depName} in ${field}`,
      )
    })
    return
  }

  if (pkg.name !== AGENT_PACKAGE) return
  forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName, field) => {
    if (!AGENT_FORBIDDEN_TARGETS.has(depName)) return
    addViolation(
      violations,
      RULE_CODES.AGENT_NO_PLATFORM,
      relManifest,
      `${AGENT_PACKAGE} must not depend on ${depName} in ${field}`,
    )
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// Import & boundary validators (packages + root tests/ and scripts/)
// ═══════════════════════════════════════════════════════════════════════════

function isLayerDirectionAllowed(sourcePkg, targetPkg) {
  if (sourcePkg.name === WEBUI_CLIENT_PACKAGE) return true
  if (
    sourcePkg.containerDir === PLUGINS_DIR &&
    sourcePkg.name !== PLUGIN_WEBUI_PACKAGE &&
    (PLUGIN_FORBIDDEN_TARGETS.has(targetPkg.name) || targetPkg.containerDir === APPS_DIR)
  ) {
    return false
  }
  if (
    sourcePkg.layer === undefined ||
    targetPkg.layer === undefined ||
    sourcePkg.layer > targetPkg.layer
  ) {
    return true
  }
  if (sourcePkg.layer < targetPkg.layer) return false
  return (
    CORE_SYSTEM_PLUGIN_WRAPPERS.get(sourcePkg.name) === targetPkg.name ||
    (sourcePkg.name === WEBUI_PACKAGE && targetPkg.name === WEBUI_CLIENT_PACKAGE) ||
    sourcePkg.name === STARTER_PACKAGE ||
    (sourcePkg.name === CLI_PACKAGE && targetPkg.containerDir === PLUGINS_DIR)
  )
}

function checkPrivateSubpathExport(relFile, line, specifier, subpath, targetPkg, violations) {
  if (PRIVATE_SUBPATH_PREFIXES.some((prefix) => subpath.startsWith(prefix))) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      `${relFile}:${line}`,
      `Forbidden private internal path import "${specifier}"`,
    )
    return
  }
  const exportsField = targetPkg?.manifest.exports
  if (subpath === ROOT_EXPORT_KEY || typeof exportsField !== 'object' || exportsField === null) {
    return
  }
  if (!Object.hasOwn(exportsField, subpath)) {
    addViolation(
      violations,
      RULE_CODES.PRIVATE_PATH_EXPORTS,
      `${relFile}:${line}`,
      `Subpath "${subpath}" is not exported by ${targetPkg.name}`,
    )
  }
}

function checkPackageImportTargetRules(
  pkg,
  relFile,
  line,
  specifier,
  parsed,
  isTypeOnly,
  violations,
) {
  const { packageName: targetName, subpath } = parsed
  if (
    pkg.containerDir === PLUGINS_DIR &&
    pkg.name !== PLUGIN_WEBUI_PACKAGE &&
    PLUGIN_FORBIDDEN_TARGETS.has(targetName)
  ) {
    addViolation(
      violations,
      RULE_CODES.LAYER_CYCLE,
      `${relFile}:${line}`,
      `${pkg.name} (L6 plugin) must not import "${specifier}"`,
    )
  }
  if (pkg.name === PLUGIN_WEBUI_PACKAGE && targetName === DATABASE_PACKAGE) {
    addViolation(
      violations,
      RULE_CODES.WEBUI_NO_DB,
      `${relFile}:${line}`,
      `${PLUGIN_WEBUI_PACKAGE} must not import ${DATABASE_PACKAGE}`,
    )
  }
  if (pkg.name === AGENT_PACKAGE && AGENT_FORBIDDEN_TARGETS.has(targetName)) {
    addViolation(
      violations,
      RULE_CODES.AGENT_NO_PLATFORM,
      `${relFile}:${line}`,
      `${AGENT_PACKAGE} must not import "${specifier}"`,
    )
  }
  if (STANDALONE_PROTOCOL_PACKAGES.has(pkg.name) && !STANDALONE_PROTOCOL_PACKAGES.has(targetName)) {
    addViolation(
      violations,
      RULE_CODES.LAYER_CYCLE,
      `${relFile}:${line}`,
      `${pkg.name} is a standalone npm package and must not import "${specifier}"`,
    )
  }
  if (pkg.name === WEBUI_PACKAGE && targetName === DATABASE_PACKAGE) {
    addViolation(
      violations,
      RULE_CODES.WEBUI_NO_DB,
      `${relFile}:${line}`,
      `${WEBUI_PACKAGE} must not import ${DATABASE_PACKAGE}; probe via ctx.get('db', true)`,
    )
  }

  const isTypeOnlyContracts =
    targetName === WEBUI_PACKAGE && subpath === WEBUI_CONTRACTS_SUBPATH && isTypeOnly
  if (pkg.name === WEBUI_CLIENT_PACKAGE && !isTypeOnlyContracts) {
    addViolation(
      violations,
      RULE_CODES.LAYER_CYCLE,
      `${relFile}:${line}`,
      `${WEBUI_CLIENT_PACKAGE} must not import "${specifier}" (only type-only ${WEBUI_PACKAGE}/contracts is allowed)`,
    )
  }
}

function checkWorkspaceImport(pkg, relFile, importEntry, packageByName, violations) {
  const { specifier, line, isTypeOnly } = importEntry
  if (isCordisSpecifier(specifier) && pkg.name !== KERNEL_PACKAGE) {
    addViolation(
      violations,
      RULE_CODES.CORDIS_ISOLATION,
      `${relFile}:${line}`,
      `${pkg.name} must not import "${specifier}" directly; import from ${KERNEL_PACKAGE}`,
    )
    return null
  }

  const parsed = parseWorkspaceSpecifier(specifier)
  if (!parsed) return null

  checkPackageImportTargetRules(pkg, relFile, line, specifier, parsed, isTypeOnly, violations)
  checkPrivateSubpathExport(
    relFile,
    line,
    specifier,
    parsed.subpath,
    packageByName.get(parsed.packageName),
    violations,
  )
  return parsed.packageName
}

function checkRelativeEscape(pkg, filePath, relFile, importEntry, violations) {
  if (!importEntry.specifier.startsWith('.')) return
  const resolved = path.resolve(path.dirname(filePath), importEntry.specifier)
  if (isPathInsideDir(resolved, pkg.dir)) return
  addViolation(
    violations,
    RULE_CODES.PRIVATE_PATH_EXPORTS,
    `${relFile}:${importEntry.line}`,
    `Relative import "${importEntry.specifier}" escapes package root ${pkg.name}`,
  )
}

function checkExtraRootRelativeImport(
  rootDir,
  filePath,
  relFile,
  importEntry,
  packages,
  violations,
) {
  if (!importEntry.specifier.startsWith('.')) return
  const resolved = path.resolve(path.dirname(filePath), importEntry.specifier)
  const relResolved = formatRelPath(rootDir, resolved)
  const isPrivateInternal =
    PRIVATE_WORKSPACE_RELATIVE_PATTERN.test(relResolved) ||
    packages.some((pkg) => isPathInsideDir(resolved, pkg.dir))
  if (!isPrivateInternal) return
  addViolation(
    violations,
    RULE_CODES.PRIVATE_PATH_EXPORTS,
    `${relFile}:${importEntry.line}`,
    `Forbidden private internal path import "${importEntry.specifier}" (resolves to "${relResolved}")`,
  )
}

function checkExtraRootImport(
  rootDir,
  filePath,
  relFile,
  importEntry,
  packages,
  packageByName,
  violations,
) {
  const { specifier, line } = importEntry
  if (isCordisSpecifier(specifier)) {
    addViolation(
      violations,
      RULE_CODES.CORDIS_ISOLATION,
      `${relFile}:${line}`,
      `${relFile} must not import "${specifier}" directly; import from ${KERNEL_PACKAGE}`,
    )
    return
  }
  checkExtraRootRelativeImport(rootDir, filePath, relFile, importEntry, packages, violations)
  const parsed = parseWorkspaceSpecifier(specifier)
  if (!parsed) return
  checkPrivateSubpathExport(
    relFile,
    line,
    specifier,
    parsed.subpath,
    packageByName.get(parsed.packageName),
    violations,
  )
}

// ═══════════════════════════════════════════════════════════════════════════
// Red Line 3 AST validator (@elysia-ai/webui inject 'db' guard)
// ═══════════════════════════════════════════════════════════════════════════

function collectReturnedExpressions(body, bodyEnv) {
  const returned = []
  walkAstWithScope(
    body,
    (node, env) => {
      if (node !== body && (ts.isFunctionLike(node) || ts.isClassLike(node))) {
        return false
      }
      if (ts.isReturnStatement(node) && node.expression) {
        returned.push({ expr: node.expression, env })
      }
    },
    bodyEnv,
  )
  return returned
}

function findDbInFunctionLike(fnNode, fnEnv, visited) {
  if (visited.has(fnNode) || !fnNode.body) return null
  const nextVisited = new Set(visited)
  nextVisited.add(fnNode)
  if (ts.isExpression(fnNode.body)) {
    return findDbInInjectExpr(fnNode.body, fnEnv, nextVisited)
  }
  for (const item of collectReturnedExpressions(fnNode.body, fnEnv)) {
    const label = findDbInInjectExpr(item.expr, item.env, nextVisited)
    if (label) return label
  }
  return null
}

function findDbInArrayLiteral(arrayNode, env, visited) {
  for (const element of arrayNode.elements) {
    if (ts.isOmittedExpression(element)) continue
    if (ts.isSpreadElement(element)) {
      if (findDbInInjectExpr(element.expression, env, visited)) return INJECT_LIST_LABEL
      continue
    }
    if (tryEvalStaticString(element, env) === DB_SERVICE_KEY) return INJECT_LIST_LABEL
    if (findDbInInjectExpr(element, env, visited)) return INJECT_LIST_LABEL
  }
  return null
}

function findDbInObjectLiteral(objNode, env, visited) {
  for (const prop of objNode.properties) {
    if (ts.isSpreadAssignment(prop)) {
      if (findDbInInjectExpr(prop.expression, env, visited)) return INJECT_MAP_LABEL
      continue
    }
    if (!prop.name) continue
    const key = getStaticPropertyName(prop.name, env)
    if (key === DB_SERVICE_KEY) return INJECT_MAP_LABEL
    if (
      ts.isPropertyAssignment(prop) &&
      key !== null &&
      INJECT_NESTED_KEYS.has(key) &&
      findDbInInjectExpr(prop.initializer, env, visited)
    ) {
      return INJECT_MAP_LABEL
    }
  }
  return null
}

function findDbInConcatCall(callee, callNode, env, visited) {
  if (findDbInInjectExpr(callee.expression, env, visited)) return INJECT_LIST_LABEL
  for (const arg of callNode.arguments) {
    const target = ts.isSpreadElement(arg) ? arg.expression : arg
    if (findDbInInjectExpr(target, env, visited)) return INJECT_LIST_LABEL
  }
  return null
}

function findDbInStaticMethodCall(callee, callNode, env, visited) {
  if (!ts.isIdentifier(callee.expression)) return null
  const allowedMethods = INJECT_PASSTHROUGH_STATIC_METHODS.get(callee.expression.text)
  if (!allowedMethods?.has(callee.name.text)) return null
  for (const arg of callNode.arguments) {
    const hit = findDbInInjectExpr(arg, env, visited)
    if (hit) return hit
  }
  return null
}

function findDbInCallExpression(callNode, env, visited) {
  const callee = unwrapExpression(callNode.expression)
  if (ts.isFunctionLike(callee)) {
    return findDbInFunctionLike(callee, env, visited)
  }
  if (ts.isIdentifier(callee)) {
    const binding = lookupConstBinding(env, callee.text)
    if (binding?.node && ts.isFunctionLike(binding.node)) {
      return findDbInFunctionLike(binding.node, binding.env, visited)
    }
    return null
  }
  if (!ts.isPropertyAccessExpression(callee)) return null
  if (callee.name.text === CONCAT_METHOD_NAME) {
    return findDbInConcatCall(callee, callNode, env, visited)
  }
  return findDbInStaticMethodCall(callee, callNode, env, visited)
}

function findDbInInjectExpr(expr, env, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (ts.isArrayLiteralExpression(node)) return findDbInArrayLiteral(node, env, visited)
  if (ts.isObjectLiteralExpression(node)) return findDbInObjectLiteral(node, env, visited)
  if (ts.isConditionalExpression(node)) {
    return (
      findDbInInjectExpr(node.whenTrue, env, visited) ??
      findDbInInjectExpr(node.whenFalse, env, visited)
    )
  }
  if (ts.isCallExpression(node)) return findDbInCallExpression(node, env, visited)
  if (ts.isIdentifier(node)) {
    const binding = lookupConstBinding(env, node.text)
    if (!binding?.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return null
    const nextVisited = new Set(visited)
    nextVisited.add(binding.node)
    return findDbInInjectExpr(binding.node, binding.env, nextVisited)
  }
  return tryEvalStaticString(node, env) === DB_SERVICE_KEY ? INJECT_LIST_LABEL : null
}

function isInjectAssignmentTarget(left, env) {
  const target = unwrapExpression(left)
  if (ts.isPropertyAccessExpression(target)) return target.name.text === INJECT_MEMBER_NAME
  if (ts.isElementAccessExpression(target)) {
    return tryEvalStaticString(target.argumentExpression, env) === INJECT_MEMBER_NAME
  }
  return false
}

function findDbInPropertyDescriptor(descriptorExpr, env) {
  const descriptor = unwrapExpression(descriptorExpr)
  if (!ts.isObjectLiteralExpression(descriptor)) return null
  for (const prop of descriptor.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getStaticPropertyName(prop.name, env)
      if (key === 'value') {
        const hit = findDbInInjectExpr(prop.initializer, env)
        if (hit) return hit
      }
      if (key === 'get') {
        const getter = unwrapExpression(prop.initializer)
        if (ts.isFunctionExpression(getter) || ts.isArrowFunction(getter)) {
          const hit = findDbInFunctionLike(getter, env, new Set())
          if (hit) return hit
        }
      }
    } else if (ts.isMethodDeclaration(prop) && getStaticPropertyName(prop.name, env) === 'get') {
      const hit = findDbInFunctionLike(prop, env, new Set())
      if (hit) return hit
    }
  }
  return null
}

function findDbInDefinePropertyCall(node, env) {
  const callee = unwrapExpression(node.expression)
  if (!ts.isPropertyAccessExpression(callee)) return null
  const receiver = unwrapExpression(callee.expression)
  if (!ts.isIdentifier(receiver)) return null
  const isObjectOrReflect =
    receiver.text === OBJECT_GLOBAL_IDENT || receiver.text === REFLECT_GLOBAL_IDENT
  if (!isObjectOrReflect) return null

  if (callee.name.text === DEFINE_PROPERTY_METHOD && node.arguments.length >= 3) {
    if (tryEvalStaticString(node.arguments[1], env) !== INJECT_MEMBER_NAME) return null
    return findDbInPropertyDescriptor(node.arguments[2], env)
  }
  if (
    receiver.text === OBJECT_GLOBAL_IDENT &&
    callee.name.text === DEFINE_PROPERTIES_METHOD &&
    node.arguments.length >= 2
  ) {
    const propsObj = unwrapExpression(node.arguments[1])
    if (!ts.isObjectLiteralExpression(propsObj)) return null
    for (const prop of propsObj.properties) {
      if (
        ts.isPropertyAssignment(prop) &&
        getStaticPropertyName(prop.name, env) === INJECT_MEMBER_NAME
      ) {
        const hit = findDbInPropertyDescriptor(prop.initializer, env)
        if (hit) return hit
      }
    }
  }
  return null
}

function resolveWebuiInjectViolationLabel(node, env) {
  if (
    ts.isGetAccessorDeclaration(node) &&
    getStaticPropertyName(node.name, env) === INJECT_MEMBER_NAME
  ) {
    return findDbInFunctionLike(node, env, new Set())
  }
  if (
    (ts.isPropertyDeclaration(node) || ts.isPropertyAssignment(node)) &&
    node.initializer &&
    getStaticPropertyName(node.name, env) === INJECT_MEMBER_NAME
  ) {
    return findDbInInjectExpr(node.initializer, env)
  }
  if (ts.isShorthandPropertyAssignment(node) && node.name.text === INJECT_MEMBER_NAME) {
    return findDbInInjectExpr(node.name, env)
  }
  if (
    ts.isVariableDeclaration(node) &&
    ts.isIdentifier(node.name) &&
    node.name.text === INJECT_MEMBER_NAME &&
    node.initializer
  ) {
    return findDbInInjectExpr(node.initializer, env)
  }
  if (
    ts.isBinaryExpression(node) &&
    node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
    isInjectAssignmentTarget(node.left, env)
  ) {
    return findDbInInjectExpr(node.right, env)
  }
  if (ts.isCallExpression(node)) {
    const definePropHit = findDbInDefinePropertyCall(node, env)
    if (definePropHit) return definePropHit
    if (resolveCalleeMethodName(node.expression, env) === INJECT_MEMBER_NAME && node.arguments[0]) {
      return findDbInInjectExpr(node.arguments[0], env)
    }
  }
  return null
}

function inspectWebuiInjectNode(node, env, sourceFile, relFile, violations) {
  const label = resolveWebuiInjectViolationLabel(node, env)
  if (!label) return
  addViolation(
    violations,
    RULE_CODES.WEBUI_NO_DB,
    `${relFile}:${getNodeLine(sourceFile, node)}`,
    `${WEBUI_PACKAGE} must not include '${DB_SERVICE_KEY}' in ${label}`,
  )
}

function checkWebuiInjectDb(pkg, relFile, sourceFile, violations) {
  if (pkg.name !== WEBUI_PACKAGE) return
  walkAstWithScope(sourceFile, (node, env) => {
    inspectWebuiInjectNode(node, env, sourceFile, relFile, violations)
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// Red Line 6 AST validator (single-writer table ownership + raw SQL)
// ═══════════════════════════════════════════════════════════════════════════

function normalizeSqlTableName(rawTable) {
  const cleaned = rawTable.trim()
  const segments = cleaned.split('.')
  const tableSegment = (segments[segments.length - 1] ?? cleaned).replace(
    SQL_QUOTE_TRIM_PATTERN,
    '',
  )
  if (tableSegment === SQL_DYNAMIC_SENTINEL) return SQL_DYNAMIC_SENTINEL
  return tableSegment.toLowerCase()
}

function extractCapturedSqlTable(match) {
  return match[1] ?? match[2] ?? match[3] ?? match[4] ?? match[5] ?? null
}

function reportTableWriteIfViolation(tableCtx, line, rawTable, contextLabel) {
  const { pkg, relFile, isMigrationFile, seenKeys, violations } = tableCtx
  const tableName = normalizeSqlTableName(rawTable)
  const dedupeKey = `${line}:${tableName}`
  if (seenKeys.has(dedupeKey)) return

  if (tableName === SQL_DYNAMIC_SENTINEL) {
    if (isMigrationFile) return
    seenKeys.add(dedupeKey)
    addViolation(
      violations,
      RULE_CODES.TABLE_SINGLE_WRITER,
      `${relFile}:${line}`,
      `${pkg.name} must not write dynamic table name via ${contextLabel} outside ${DYNAMIC_TABLE_WRITE_WHITELIST_PREFIX}`,
    )
    return
  }

  const owner = tableCtx.tableWriterOwners.get(tableName)
  if (!owner || owner === pkg.name) return
  seenKeys.add(dedupeKey)
  addViolation(
    violations,
    RULE_CODES.TABLE_SINGLE_WRITER,
    `${relFile}:${line}`,
    `${pkg.name} must not write table "${tableName}" via ${contextLabel} (sole writer: ${owner})`,
  )
}

function checkKyselyWriteCall(tableCtx, node, env) {
  const methodName = resolveCalleeMethodName(node.expression, env)
  if (!methodName || !KYSELY_WRITE_METHODS.has(methodName) || !node.arguments[0]) return

  const line = getNodeLine(tableCtx.sourceFile, node)
  const tableName = tryEvalStaticString(node.arguments[0], env)
  reportTableWriteIfViolation(tableCtx, line, tableName ?? SQL_DYNAMIC_SENTINEL, `.${methodName}()`)
}

function reconstructTemplatePart(expr, env) {
  const staticVal = tryEvalStaticString(expr, env)
  if (staticVal !== null) return staticVal
  const unwrapped = unwrapExpression(expr)
  if (ts.isCallExpression(unwrapped) && unwrapped.arguments[0]) {
    const helperName = resolveCalleeMethodName(unwrapped.expression, env)
    if (helperName && SQL_TEMPLATE_HELPER_METHODS.has(helperName)) {
      const innerStatic = tryEvalStaticString(unwrapped.arguments[0], env)
      if (innerStatic !== null) return innerStatic
    }
  }
  return SQL_DYNAMIC_SENTINEL
}

function reconstructSqlTemplate(templateNode, env) {
  if (ts.isNoSubstitutionTemplateLiteral(templateNode)) {
    return templateNode.text
  }
  let text = templateNode.head.text
  for (const span of templateNode.templateSpans) {
    text += reconstructTemplatePart(span.expression, env) + span.literal.text
  }
  return text
}

function reconstructSqlConcat(binaryNode, env) {
  const left = reconstructSqlExpr(binaryNode.left, env)
  const right = reconstructSqlExpr(binaryNode.right, env)
  if (left === null && right === null) return null
  return `${left ?? SQL_DYNAMIC_SENTINEL}${right ?? SQL_DYNAMIC_SENTINEL}`
}

function reconstructSqlExpr(expr, env, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (ts.isStringLiteral(node)) return node.text
  if (ts.isNoSubstitutionTemplateLiteral(node) || ts.isTemplateExpression(node)) {
    return reconstructSqlTemplate(node, env)
  }
  if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return reconstructSqlConcat(node, env)
  }
  if (ts.isIdentifier(node)) {
    const binding = lookupConstBinding(env, node.text)
    if (!binding?.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return null
    const nextVisited = new Set(visited)
    nextVisited.add(binding.node)
    return reconstructSqlExpr(binding.node, binding.env, nextVisited)
  }
  return tryEvalStaticString(node, env, visited)
}

function isSkippedSqlKeywordPrefix(sqlText, matchIndex, skipPrecedingKeywords) {
  if (!skipPrecedingKeywords) return false
  const prefixMatch = sqlText.slice(0, matchIndex).match(SQL_TRAILING_WORD_PATTERN)
  return prefixMatch !== null && skipPrecedingKeywords.has(prefixMatch[1].toLowerCase())
}

function scanSingleTableSqlPatterns(tableCtx, line, sqlText) {
  for (const patternSpec of SQL_SINGLE_TABLE_WRITE_PATTERNS) {
    for (const match of sqlText.matchAll(patternSpec.regex)) {
      if (isSkippedSqlKeywordPrefix(sqlText, match.index, patternSpec.skipPrecedingKeywords)) {
        continue
      }
      const rawTable = extractCapturedSqlTable(match)
      if (!rawTable) continue
      reportTableWriteIfViolation(tableCtx, line, rawTable, `SQL ${patternSpec.label}`)
    }
  }
}

function scanDropTableSqlPattern(tableCtx, line, sqlText) {
  for (const match of sqlText.matchAll(SQL_DROP_TABLE_PATTERN)) {
    for (const segment of match[1].split(',')) {
      const itemMatch = segment.match(SQL_DROP_TABLE_ITEM_PATTERN)
      const rawTable = itemMatch ? extractCapturedSqlTable(itemMatch) : null
      if (!rawTable) continue
      reportTableWriteIfViolation(tableCtx, line, rawTable, 'SQL DROP TABLE')
    }
  }
}

function scanSqlTextForWrites(tableCtx, line, sqlText) {
  scanSingleTableSqlPatterns(tableCtx, line, sqlText)
  scanDropTableSqlPattern(tableCtx, line, sqlText)
}

function isSqlTagExpression(tag) {
  const target = unwrapExpression(tag)
  if (ts.isIdentifier(target)) return target.text === SQL_TAG_NAME
  if (ts.isPropertyAccessExpression(target)) return target.name.text === SQL_TAG_NAME
  return false
}

function isSqlRawCallExpression(node) {
  const callee = unwrapExpression(node.expression)
  if (!ts.isPropertyAccessExpression(callee) || callee.name.text !== SQL_RAW_METHOD_NAME) {
    return false
  }
  return isSqlTagExpression(callee.expression)
}

function isRegExpConstructorArg(node) {
  const parent = node.parent
  if (!parent || (!ts.isNewExpression(parent) && !ts.isCallExpression(parent))) return false
  return ts.isIdentifier(parent.expression) && parent.expression.text === REGEXP_CTOR_NAME
}

function isStringTransformCall(node) {
  if (!ts.isCallExpression(node) || !ts.isPropertyAccessExpression(node.expression)) return false
  const methodName = node.expression.name.text
  return methodName === JOIN_METHOD_NAME || methodName === CONCAT_METHOD_NAME
}

function isNonSqlDiagnosticSink(node) {
  let cursor = node
  while (
    cursor.parent &&
    (ts.isParenthesizedExpression(cursor.parent) ||
      ts.isAsExpression(cursor.parent) ||
      ts.isSatisfiesExpression(cursor.parent))
  ) {
    cursor = cursor.parent
  }
  const parent = cursor.parent
  if (!parent) return false

  if (ts.isNewExpression(parent)) {
    const ctor = unwrapExpression(parent.expression)
    if (ts.isIdentifier(ctor) && ctor.text.endsWith('Error')) return true
  }
  if (ts.isCallExpression(parent) && parent.arguments.includes(cursor)) {
    const callee = unwrapExpression(parent.expression)
    if (ts.isIdentifier(callee) && NON_SQL_DIAGNOSTIC_FUNCTIONS.has(callee.text)) {
      return true
    }
    if (ts.isPropertyAccessExpression(callee) && NON_SQL_LOG_METHODS.has(callee.name.text)) {
      const receiver = unwrapExpression(callee.expression)
      if (
        ts.isIdentifier(receiver) &&
        (receiver.text === 'console' || /logger/i.test(receiver.text))
      ) {
        return true
      }
      if (ts.isCallExpression(receiver) && ts.isPropertyAccessExpression(receiver.expression)) {
        if (receiver.expression.name.text === 'logger') return true
      }
    }
  }
  if (ts.isPropertyAssignment(parent) && parent.initializer === cursor) {
    const keyName = ts.isIdentifier(parent.name)
      ? parent.name.text
      : ts.isStringLiteral(parent.name)
        ? parent.name.text
        : null
    if (keyName !== null && NON_SQL_DIAGNOSTIC_PROP_KEYS.has(keyName)) {
      return true
    }
  }
  return false
}

function isStandaloneSqlStringRoot(node) {
  const isCandidate =
    ts.isStringLiteral(node) ||
    ts.isNoSubstitutionTemplateLiteral(node) ||
    ts.isTemplateExpression(node) ||
    (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.PlusToken) ||
    isStringTransformCall(node)
  if (!isCandidate) return false

  const parent = node.parent
  if (!parent) return true
  if (ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.PlusToken) {
    return false
  }
  if (ts.isTaggedTemplateExpression(parent) && parent.template === node) return false
  if (
    ts.isImportDeclaration(parent) ||
    ts.isExportDeclaration(parent) ||
    ts.isLiteralTypeNode(parent)
  ) {
    return false
  }
  if (isRegExpConstructorArg(node) || isNonSqlDiagnosticSink(node)) return false
  return true
}

function checkSqlRawCall(tableCtx, node, env) {
  if (!isSqlRawCallExpression(node) || !node.arguments[0]) return
  const line = getNodeLine(tableCtx.sourceFile, node)
  const sqlText = reconstructSqlExpr(node.arguments[0], env)
  if (sqlText !== null) {
    scanSqlTextForWrites(tableCtx, line, sqlText)
    return
  }
  reportTableWriteIfViolation(tableCtx, line, SQL_DYNAMIC_SENTINEL, 'sql.raw()')
}

function inspectTableWriteNode(tableCtx, node, env) {
  const line = getNodeLine(tableCtx.sourceFile, node)
  if (ts.isCallExpression(node)) {
    checkKyselyWriteCall(tableCtx, node, env)
    checkSqlRawCall(tableCtx, node, env)
    if (!isStandaloneSqlStringRoot(node)) return
  }
  if (ts.isTaggedTemplateExpression(node) && isSqlTagExpression(node.tag)) {
    scanSqlTextForWrites(tableCtx, line, reconstructSqlTemplate(node.template, env))
    return
  }
  if (!isStandaloneSqlStringRoot(node)) return
  const sqlText = reconstructSqlExpr(node, env)
  if (sqlText !== null) {
    scanSqlTextForWrites(tableCtx, line, sqlText)
  }
}

function checkTableOwnership(pkg, relFile, sourceFile, tableWriterOwners, violations) {
  const tableCtx = {
    pkg,
    relFile,
    sourceFile,
    tableWriterOwners,
    isMigrationFile: relFile.startsWith(DYNAMIC_TABLE_WRITE_WHITELIST_PREFIX),
    seenKeys: new Set(),
    violations,
  }
  walkAstWithScope(sourceFile, (node, env) => {
    inspectTableWriteNode(tableCtx, node, env)
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// AST syntax red lines (erasableSyntaxOnly + pure ESM + wildcard + Zod v4)
// ═══════════════════════════════════════════════════════════════════════════

function isZodNamespace(expr) {
  const target = unwrapExpression(expr)
  if (ts.isIdentifier(target)) return ZOD_NAMESPACE_NAMES.has(target.text)
  if (ts.isPropertyAccessExpression(target)) return ZOD_NAMESPACE_NAMES.has(target.name.text)
  return false
}

function isZodObjectSchemaExpr(expr, env, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)) {
    const methodName = node.expression.name.text
    const receiver = node.expression.expression
    if (ZOD_OBJECT_FACTORIES.has(methodName) && isZodNamespace(receiver)) return true
    if (ZOD_NON_OBJECT_FACTORIES.has(methodName) && isZodNamespace(receiver)) return false
    return isZodObjectSchemaExpr(receiver, env, visited)
  }
  if (ts.isIdentifier(node)) {
    const binding = lookupConstBinding(env, node.text)
    if (!binding?.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return false
    const nextVisited = new Set(visited)
    nextVisited.add(binding.node)
    return isZodObjectSchemaExpr(binding.node, binding.env, nextVisited)
  }
  return false
}

function isEmptyObjectLiteral(expr, env, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (ts.isObjectLiteralExpression(node)) return node.properties.length === 0
  if (!ts.isIdentifier(node)) return false
  const binding = lookupConstBinding(env, node.text)
  if (!binding?.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return false
  const nextVisited = new Set(visited)
  nextVisited.add(binding.node)
  return isEmptyObjectLiteral(binding.node, binding.env, nextVisited)
}

function isCreateRequireCall(expr, env) {
  const node = unwrapExpression(expr)
  if (!ts.isCallExpression(node)) return false
  const callee = unwrapExpression(node.expression)
  if (ts.isIdentifier(callee) && callee.text === CREATE_REQUIRE_IDENT) return true
  return resolveCalleeMethodName(callee, env) === CREATE_REQUIRE_IDENT
}

function isRequireReference(expr, env, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (isCreateRequireCall(node, env)) return true
  if (!ts.isIdentifier(node)) return false
  if (node.text === REQUIRE_IDENT_NAME) return true
  const binding = lookupConstBinding(env, node.text)
  if (!binding?.node || !ts.isExpression(binding.node) || visited.has(binding.node)) return false
  const nextVisited = new Set(visited)
  nextVisited.add(binding.node)
  return isRequireReference(binding.node, binding.env, nextVisited)
}

function checkCjsMemberAccess(node, env, relFile, sourceFile, violations) {
  if (!ts.isPropertyAccessExpression(node) && !ts.isElementAccessExpression(node)) return
  const receiver = unwrapExpression(node.expression)
  const memberName = ts.isPropertyAccessExpression(node)
    ? node.name.text
    : tryEvalStaticString(node.argumentExpression, env)

  const isModuleExports =
    ts.isIdentifier(receiver) &&
    receiver.text === MODULE_IDENT_NAME &&
    memberName === EXPORTS_PROP_NAME
  const isRequireCache = isRequireReference(receiver, env) && memberName === CACHE_PROP_NAME
  if (!isModuleExports && !isRequireCache) return

  const token = isModuleExports
    ? `${MODULE_IDENT_NAME}.${EXPORTS_PROP_NAME}`
    : `${REQUIRE_IDENT_NAME}.${CACHE_PROP_NAME}`
  addViolation(
    violations,
    RULE_CODES.FORBIDDEN_SYNTAX,
    `${relFile}:${getNodeLine(sourceFile, node)}`,
    `Forbidden CommonJS syntax "${token}"; pure ESM is required`,
  )
}

function checkCallSyntaxNode(node, env, relFile, sourceFile, violations) {
  const line = getNodeLine(sourceFile, node)
  const callee = unwrapExpression(node.expression)

  if (isRequireReference(callee, env)) {
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${line}`,
      `Forbidden CommonJS syntax "${REQUIRE_IDENT_NAME}("; pure ESM is required`,
    )
    return
  }

  const methodName = resolveCalleeMethodName(callee, env)
  if (methodName && EVENT_LISTEN_METHODS.has(methodName) && node.arguments[0]) {
    const eventName = tryEvalStaticString(node.arguments[0], env)
    if (eventName?.includes(WILDCARD_TOKEN)) {
      addViolation(
        violations,
        RULE_CODES.FORBIDDEN_SYNTAX,
        `${relFile}:${line}`,
        `Forbidden wildcard event subscription "${eventName}"`,
      )
    }
    return
  }

  if (
    ts.isPropertyAccessExpression(callee) &&
    callee.name.text === DEFAULT_METHOD_NAME &&
    node.arguments.length === SINGLE_ARG_COUNT &&
    isEmptyObjectLiteral(node.arguments[0], env) &&
    isZodObjectSchemaExpr(callee.expression, env)
  ) {
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${line}`,
      'Forbidden Zod v4 z.object(...).default({}); use .prefault({}) so inner defaults execute',
    )
  }
}

function hasParameterPropertyModifier(param) {
  const modifiers = ts.getModifiers(param)
  if (!modifiers) return false
  return modifiers.some((modifier) => PARAM_PROPERTY_MODIFIER_KINDS.has(modifier.kind))
}

function checkTsOnlySyntaxNode(node, relFile, sourceFile, violations) {
  if (ts.isEnumDeclaration(node)) {
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${getNodeLine(sourceFile, node)}`,
      `Forbidden TypeScript enum "${node.name.text}"; use an "as const" object`,
    )
    return
  }
  if (ts.isDecorator(node)) {
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${getNodeLine(sourceFile, node)}`,
      `Forbidden decorator syntax "${node.getText(sourceFile)}" (violates erasableSyntaxOnly)`,
    )
    return
  }
  if (ts.isConstructorDeclaration(node) && node.parameters.some(hasParameterPropertyModifier)) {
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${getNodeLine(sourceFile, node)}`,
      'Forbidden constructor parameter property (violates erasableSyntaxOnly)',
    )
    return
  }
  if (ts.isImportEqualsDeclaration(node)) {
    addViolation(
      violations,
      RULE_CODES.FORBIDDEN_SYNTAX,
      `${relFile}:${getNodeLine(sourceFile, node)}`,
      'Forbidden TypeScript import = require(...) syntax; pure ESM is required',
    )
  }
}

function checkForbiddenSyntax(filePath, relFile, sourceFile, violations) {
  const isTypeScriptFile = TYPESCRIPT_EXTENSIONS.has(path.extname(filePath))
  walkAstWithScope(sourceFile, (node, env) => {
    checkCjsMemberAccess(node, env, relFile, sourceFile, violations)
    if (ts.isCallExpression(node)) {
      checkCallSyntaxNode(node, env, relFile, sourceFile, violations)
    }
    if (isTypeScriptFile) {
      checkTsOnlySyntaxNode(node, relFile, sourceFile, violations)
    }
  })
}

// ═══════════════════════════════════════════════════════════════════════════
// Graph construction & cycle detection
// ═══════════════════════════════════════════════════════════════════════════

function recordDependencyEdge(
  graph,
  sourcePkg,
  targetName,
  originLabel,
  packageByName,
  violations,
) {
  const targetPkg = targetName === sourcePkg.name ? undefined : packageByName.get(targetName)
  if (!targetPkg) return

  const edges = graph.get(sourcePkg.name)
  if (!edges.has(targetName)) {
    edges.set(targetName, originLabel)
  }

  if (!isLayerDirectionAllowed(sourcePkg, targetPkg)) {
    addViolation(
      violations,
      RULE_CODES.LAYER_CYCLE,
      originLabel,
      `Layer violation: ${sourcePkg.name} (L${sourcePkg.layer}) cannot depend on ${targetPkg.name} (L${targetPkg.layer})`,
    )
  }
}

function recordManifestEdges(pkg, relManifest, packageByName, graph, violations) {
  forEachDeclaredDependency(pkg.manifest, ALL_DEPENDENCY_FIELDS, (depName) => {
    recordDependencyEdge(graph, pkg, depName, relManifest, packageByName, violations)
  })
}

function reportCycle(activeStack, neighborName, origin, reportedCycles, violations) {
  const cycleStart = activeStack.indexOf(neighborName)
  const cyclePath = [...activeStack.slice(cycleStart), neighborName].join(' -> ')
  if (reportedCycles.has(cyclePath)) return
  reportedCycles.add(cyclePath)
  addViolation(
    violations,
    RULE_CODES.LAYER_CYCLE,
    origin,
    `Circular package dependency detected: ${cyclePath}`,
  )
}

function detectDependencyCycles(graph, violations) {
  const visiting = new Set()
  const visited = new Set()
  const activeStack = []
  const reportedCycles = new Set()

  function walk(nodeName) {
    visiting.add(nodeName)
    activeStack.push(nodeName)
    for (const [neighborName, origin] of graph.get(nodeName)) {
      if (visiting.has(neighborName)) {
        reportCycle(activeStack, neighborName, origin, reportedCycles, violations)
        continue
      }
      if (!visited.has(neighborName)) walk(neighborName)
    }
    activeStack.pop()
    visiting.delete(nodeName)
    visited.add(nodeName)
  }

  for (const nodeName of graph.keys()) {
    if (!visited.has(nodeName)) walk(nodeName)
  }
}

// ═══════════════════════════════════════════════════════════════════════════
// Orchestration & CLI entrypoint
// ═══════════════════════════════════════════════════════════════════════════

function auditPackageSources(pkg, rootDir, packageByName, tableWriterOwners, graph, violations) {
  const sourceFiles = collectSourceFiles(pkg.dir)
  for (const filePath of sourceFiles) {
    const relFile = formatRelPath(rootDir, filePath)
    const rawSource = fs.readFileSync(filePath, 'utf8')
    const sourceFile = parseSourceAst(filePath, rawSource)
    const isTestFile = TEST_PATH_PATTERN.test(relFile)

    for (const importEntry of extractAstImports(sourceFile, relFile, violations)) {
      checkRelativeEscape(pkg, filePath, relFile, importEntry, violations)
      const targetName = checkWorkspaceImport(pkg, relFile, importEntry, packageByName, violations)
      if (targetName) {
        recordDependencyEdge(
          graph,
          pkg,
          targetName,
          `${relFile}:${importEntry.line}`,
          packageByName,
          violations,
        )
      }
    }

    if (!isTestFile) {
      checkWebuiInjectDb(pkg, relFile, sourceFile, violations)
      checkTableOwnership(pkg, relFile, sourceFile, tableWriterOwners, violations)
    }
    checkForbiddenSyntax(filePath, relFile, sourceFile, violations)
  }
  return sourceFiles.length
}

function auditExtraRootFile(rootDir, filePath, packages, packageByName, violations) {
  const relFile = formatRelPath(rootDir, filePath)
  const rawSource = fs.readFileSync(filePath, 'utf8')
  const sourceFile = parseSourceAst(filePath, rawSource)

  for (const importEntry of extractAstImports(sourceFile, relFile, violations)) {
    checkExtraRootImport(
      rootDir,
      filePath,
      relFile,
      importEntry,
      packages,
      packageByName,
      violations,
    )
  }
  checkForbiddenSyntax(filePath, relFile, sourceFile, violations)
}

function auditExtraRootDirs(rootDir, packages, packageByName, violations) {
  let scannedCount = 0
  for (const extraDir of EXTRA_ROOT_SCAN_DIRS) {
    const dirPath = path.join(rootDir, extraDir)
    if (!fs.existsSync(dirPath)) continue
    const sourceFiles = collectSourceFiles(dirPath)
    for (const filePath of sourceFiles) {
      auditExtraRootFile(rootDir, filePath, packages, packageByName, violations)
    }
    scannedCount += sourceFiles.length
  }
  return scannedCount
}

/**
 * Audit a workspace directory against all 6 dependency red lines and erasable-TS syntax rules.
 *
 * @param {string} [rootDir] - Absolute path to the repository root to inspect.
 * @returns {{ packageCount: number, fileCount: number, violations: Array<{ rule: string, file: string, message: string }> }}
 */
export function auditRepository(rootDir = DEFAULT_REPO_ROOT) {
  const packages = discoverWorkspacePackages(rootDir)
  const packageByName = new Map(packages.map((pkg) => [pkg.name, pkg]))
  const graph = new Map(packages.map((pkg) => [pkg.name, new Map()]))
  const violations = []
  const tableWriterOwners = buildTableWriterOwners(packages, rootDir, violations)
  let fileCount = 0

  for (const pkg of packages) {
    const relManifest = formatRelPath(rootDir, pkg.manifestPath)
    checkPackageManifest(pkg, rootDir, violations)
    recordManifestEdges(pkg, relManifest, packageByName, graph, violations)
    fileCount += auditPackageSources(
      pkg,
      rootDir,
      packageByName,
      tableWriterOwners,
      graph,
      violations,
    )
  }

  fileCount += auditExtraRootDirs(rootDir, packages, packageByName, violations)
  detectDependencyCycles(graph, violations)
  return { packageCount: packages.length, fileCount, violations }
}

function parseRootArg(argv) {
  const flagIndex = argv.indexOf(ROOT_FLAG)
  if (flagIndex === NOT_FOUND_INDEX || flagIndex + 1 >= argv.length) {
    return DEFAULT_REPO_ROOT
  }
  return path.resolve(argv[flagIndex + 1])
}

function printAuditReport(result) {
  console.log(
    `[check:deps] Scanned ${result.packageCount} package(s), ${result.fileCount} source file(s).`,
  )
  if (result.violations.length === 0) {
    console.log('[check:deps] PASS: 0 dependency or syntax violations found.')
    return
  }
  console.error(`[check:deps] FAIL: ${result.violations.length} violation(s) found:`)
  for (const violation of result.violations) {
    console.error(`  [${violation.rule}] ${violation.file} - ${violation.message}`)
  }
}

/**
 * Execute the dependency & architecture audit CLI against parsed arguments and print its report.
 *
 * @param {readonly string[]} [argv] - CLI argument slice (defaults to `process.argv.slice(2)`).
 * @returns {number} Process exit code (`0` on pass, `1` when violations exist).
 */
export function runCheckDepsCli(argv = process.argv.slice(CLI_ARGS_OFFSET)) {
  const targetRoot = parseRootArg(argv)
  const result = auditRepository(targetRoot)
  printAuditReport(result)
  return result.violations.length === 0 ? EXIT_OK : EXIT_VIOLATION
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  process.exit(runCheckDepsCli())
}

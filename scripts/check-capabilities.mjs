#!/usr/bin/env node
/**
 * Hardened static AST capability consistency auditor (`check:capabilities`, `R3-N6` / `R4-N3` / `R5`).
 *
 * Prevents fail-closed `UNKNOWN_CAPABILITY` regressions by verifying that:
 * 1. Every `requiredCapabilities` write site across `packages/` and `plugins/` is inspected across
 *    all 5 TypeScript shapes: object literal properties (direct, shorthand, computed `[KEY]`,
 *    nested spreads), class property declarations, and property/element assignments.
 * 2. Enclosing function/method parameter forwarding (direct `caps`, destructured `{ requiredCapabilities }`,
 *    property access `meta.requiredCapabilities`, or local parameter aliases) is NOT blindly excused:
 *    it is traced interprocedurally across same-file and cross-file ESM call sites. Uncalled
 *    forwarding functions without explicit `check-capabilities: dynamic` fail closed.
 * 3. A capability ID counts as registered ONLY via:
 *    - a reachable `registerCapability(...)` call resolving its catalog symbol strictly through
 *      nearest enclosing lexical scope (never merging same-file block-shadowed declarations) or
 *      explicit ESM import/re-export edges;
 *    - a reachable command registration call (`*.register(...)` / `*.registerCommand(...)`) passing
 *      an object literal with both `requiredCapabilities` and `defaultTier` (floating objects never
 *      self-certify registration);
 *    - a valid external `--manifest <path>` JSON file (missing/malformed manifests fail closed).
 */

import fs from 'node:fs'
import path from 'node:path'
import { fileURLToPath } from 'node:url'
import ts from 'typescript'

const DEFAULT_REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..')
const ROOT_FLAG = '--root'
const MANIFEST_FLAG = '--manifest'
const WRITE_MANIFEST_FLAG = '--write-manifest'
const CLI_ARGS_OFFSET = 2
const FIRST_LINE_OFFSET = 1
const EXIT_OK = 0
const EXIT_VIOLATION = 1
const MAX_CONST_PASSES = 6
const MAX_INTERPROCEDURAL_DEPTH = 8

const SCAN_ROOT_DIRS = ['packages', 'plugins']
const SOURCE_DIR_NAME = 'src'
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts', '.cts', '.js', '.jsx', '.mjs', '.cjs'])
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'coverage'])
const REQUIRED_CAPABILITIES_PROP = 'requiredCapabilities'
const DEFAULT_TIER_PROP = 'defaultTier'
const ID_PROP = 'id'
const REGISTER_CAPABILITY_METHOD = 'registerCapability'
const COMMAND_REGISTER_METHODS = new Set(['register', 'registerCommand'])
const DYNAMIC_ALLOW_MARKER = 'check-capabilities: dynamic'
const ITERATION_ARRAY_METHODS = new Set(['map', 'forEach', 'flatMap', 'filter'])
const ARRAY_MUTATOR_METHODS = new Set(['push', 'unshift', 'splice'])
const TS_IMPORT_EXTENSIONS = [
  '.ts',
  '.tsx',
  '.mts',
  '.cts',
  '.js',
  '.jsx',
  '.mjs',
  '.cjs',
  '/index.ts',
  '/index.tsx',
  '/index.mts',
  '/index.cts',
  '/index.js',
  '/index.mjs',
]

export const CAPABILITY_RULE_CODE = 'CAPABILITY/unregistered'
export const CAPABILITY_UNANALYZABLE_CODE = 'CAPABILITY/unanalyzable'
export const CAPABILITY_MISSING_MANIFEST_CODE = 'CAPABILITY/missing-manifest'

function formatRelPath(rootDir, absPath) {
  return path.relative(rootDir, absPath).split(path.sep).join('/')
}

function getNodeLine(sourceFile, node) {
  return (
    sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line + FIRST_LINE_OFFSET
  )
}

function resolveScriptKindForFile(filePath) {
  const ext = path.extname(filePath).toLowerCase()
  if (ext === '.tsx') return ts.ScriptKind.TSX
  if (ext === '.jsx') return ts.ScriptKind.JSX
  if (ext === '.js' || ext === '.mjs' || ext === '.cjs') return ts.ScriptKind.JS
  return ts.ScriptKind.TS
}

function hasDynamicAllowComment(sourceFile, node) {
  if (node === undefined) return false
  const fullText = sourceFile.getFullText()
  const leading = ts.getLeadingCommentRanges(fullText, node.getFullStart()) ?? []
  const trailing = ts.getTrailingCommentRanges(fullText, node.getEnd()) ?? []
  for (const range of [...leading, ...trailing]) {
    if (fullText.slice(range.pos, range.end).includes(DYNAMIC_ALLOW_MARKER)) {
      return true
    }
  }
  return false
}

function hasDynamicMarkerOnSink(sourceFile, expr, sinkNode) {
  return hasDynamicAllowComment(sourceFile, expr) || hasDynamicAllowComment(sourceFile, sinkNode)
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

function collectSourceFiles(dirPath, out = []) {
  if (!fs.existsSync(dirPath)) return out
  for (const entry of fs.readdirSync(dirPath, { withFileTypes: true })) {
    if (IGNORED_DIRS.has(entry.name)) continue
    const fullPath = path.join(dirPath, entry.name)
    if (entry.isDirectory()) {
      collectSourceFiles(fullPath, out)
    } else if (entry.isFile() && SOURCE_EXTENSIONS.has(path.extname(entry.name).toLowerCase())) {
      out.push(fullPath)
    }
  }
  return out
}

function discoverPackageSourceFiles(rootDir) {
  const files = []
  for (const container of SCAN_ROOT_DIRS) {
    const containerPath = path.join(rootDir, container)
    if (!fs.existsSync(containerPath)) continue
    for (const entry of fs.readdirSync(containerPath, { withFileTypes: true })) {
      if (!entry.isDirectory()) continue
      const srcDir = path.join(containerPath, entry.name, SOURCE_DIR_NAME)
      collectSourceFiles(srcDir, files)
    }
  }
  return files
}

function getStaticPropertyKeyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) return nameNode.text
  if (ts.isNoSubstitutionTemplateLiteral(nameNode)) return nameNode.text
  return null
}

function resolvePropertyKeyName(nameNode, localBindings, globalStrings, globalObjects) {
  const direct = getStaticPropertyKeyName(nameNode)
  if (direct !== null) return direct
  if (ts.isComputedPropertyName(nameNode)) {
    const evaluated = tryEvalStringSet(
      nameNode.expression,
      localBindings,
      globalStrings,
      globalObjects,
    )
    if (evaluated.values.has(REQUIRED_CAPABILITIES_PROP)) {
      return REQUIRED_CAPABILITIES_PROP
    }
    if (evaluated.values.size === 1) {
      return [...evaluated.values][0] ?? null
    }
  }
  return null
}

function hasExportModifier(node) {
  return Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword))
}

function hasPrivateModifier(node) {
  return Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.PrivateKeyword))
}

function readObjectProps(objLiteral, localBindings, globalStrings, globalObjects) {
  const props = new Map()
  for (const prop of objLiteral.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key =
        localBindings !== undefined
          ? resolvePropertyKeyName(prop.name, localBindings, globalStrings, globalObjects)
          : getStaticPropertyKeyName(prop.name)
      if (key !== null) props.set(key, prop.initializer)
    } else if (ts.isShorthandPropertyAssignment(prop)) {
      props.set(prop.name.text, prop.name)
    }
  }
  return props
}

function unwrapFrozenArray(expr) {
  const target = unwrapExpression(expr)
  if (ts.isArrayLiteralExpression(target)) return target
  if (
    ts.isCallExpression(target) &&
    ts.isPropertyAccessExpression(target.expression) &&
    target.expression.name.text === 'freeze' &&
    target.arguments[0] !== undefined
  ) {
    const inner = unwrapExpression(target.arguments[0])
    if (ts.isArrayLiteralExpression(inner)) return inner
  }
  return null
}

function unwrapFrozenObject(expr) {
  const target = unwrapExpression(expr)
  if (ts.isObjectLiteralExpression(target)) return target
  if (
    ts.isCallExpression(target) &&
    ts.isPropertyAccessExpression(target.expression) &&
    target.expression.name.text === 'freeze' &&
    target.arguments[0] !== undefined
  ) {
    const inner = unwrapExpression(target.arguments[0])
    if (ts.isObjectLiteralExpression(inner)) return inner
  }
  return null
}

function isFunctionLikeNode(node) {
  return (
    ts.isFunctionDeclaration(node) ||
    ts.isFunctionExpression(node) ||
    ts.isArrowFunction(node) ||
    ts.isMethodDeclaration(node) ||
    ts.isConstructorDeclaration(node)
  )
}

function getFunctionCallableInfo(fnNode, filePath) {
  if (ts.isFunctionDeclaration(fnNode) && fnNode.name !== undefined) {
    return { kind: 'function', filePath, name: fnNode.name.text }
  }
  if (
    (ts.isArrowFunction(fnNode) || ts.isFunctionExpression(fnNode)) &&
    fnNode.parent !== undefined &&
    ts.isVariableDeclaration(fnNode.parent) &&
    ts.isIdentifier(fnNode.parent.name)
  ) {
    return { kind: 'function', filePath, name: fnNode.parent.name.text }
  }
  if (ts.isMethodDeclaration(fnNode) && ts.isIdentifier(fnNode.name)) {
    return { kind: 'method', filePath, name: fnNode.name.text }
  }
  return null
}

function findBindingPathInPattern(nameNode, targetName, prefix = []) {
  if (ts.isIdentifier(nameNode)) {
    return nameNode.text === targetName ? prefix : null
  }
  if (ts.isObjectBindingPattern(nameNode)) {
    for (const element of nameNode.elements) {
      if (!ts.isBindingElement(element)) continue
      const propKey =
        element.propertyName !== undefined
          ? getStaticPropertyKeyName(element.propertyName)
          : ts.isIdentifier(element.name)
            ? element.name.text
            : null
      if (propKey === null) continue
      const found = findBindingPathInPattern(element.name, targetName, [...prefix, propKey])
      if (found !== null) return found
    }
  }
  return null
}

function findEnclosingParameterBinding(startNode, identName) {
  let cursor = startNode.parent
  while (cursor !== undefined) {
    if (isFunctionLikeNode(cursor)) {
      for (let paramIndex = 0; paramIndex < cursor.parameters.length; paramIndex += 1) {
        const param = cursor.parameters[paramIndex]
        const propPath = findBindingPathInPattern(param.name, identName, [])
        if (propPath !== null) {
          return {
            fnNode: cursor,
            paramIndex,
            propPath,
            defaultInitializer: param.initializer,
          }
        }
      }
    }
    cursor = cursor.parent
  }
  return null
}

function splitPropertyChain(expr) {
  const parts = []
  let cursor = unwrapExpression(expr)
  while (ts.isPropertyAccessExpression(cursor)) {
    parts.unshift(cursor.name.text)
    cursor = unwrapExpression(cursor.expression)
  }
  if (!ts.isIdentifier(cursor)) return null
  return { rootName: cursor.text, trailingProps: parts }
}

function findLexicalDeclarationNode(usageNode, symbolName) {
  let cursor = usageNode.parent
  while (cursor !== undefined) {
    const statements =
      ts.isBlock(cursor) || ts.isSourceFile(cursor) || ts.isModuleBlock(cursor)
        ? cursor.statements
        : ts.isCaseClause(cursor) || ts.isDefaultClause(cursor)
          ? cursor.statements
          : null

    if (statements !== null) {
      for (const stmt of statements) {
        if (ts.isVariableStatement(stmt)) {
          for (const decl of stmt.declarationList.declarations) {
            if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
              return { kind: 'var', node: decl }
            }
          }
        } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === symbolName) {
          return { kind: 'fn', node: stmt }
        }
      }
    }
    if (isFunctionLikeNode(cursor)) {
      for (const param of cursor.parameters) {
        if (findBindingPathInPattern(param.name, symbolName, []) !== null) {
          return { kind: 'param', node: param, fnNode: cursor }
        }
      }
    }
    cursor = cursor.parent
  }
  return null
}

function findTopLevelDeclarationNode(sourceFile, symbolName) {
  for (const stmt of sourceFile.statements) {
    if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.name.text === symbolName) {
          return { kind: 'var', node: decl }
        }
      }
    } else if (ts.isFunctionDeclaration(stmt) && stmt.name?.text === symbolName) {
      return { kind: 'fn', node: stmt }
    }
  }
  return null
}

function resolveParameterForwardRef(expr, usageNode) {
  const target = unwrapExpression(expr)
  const chain = splitPropertyChain(target)
  if (chain === null) return null

  const lexical = findLexicalDeclarationNode(usageNode, chain.rootName)
  if (lexical?.kind === 'param') {
    const binding = findEnclosingParameterBinding(usageNode, chain.rootName)
    if (binding === null) return null
    return {
      fnNode: binding.fnNode,
      paramIndex: binding.paramIndex,
      propPath: [...binding.propPath, ...chain.trailingProps],
      defaultInitializer: binding.defaultInitializer,
    }
  }

  // Follow a single local alias referencing an enclosing parameter (e.g. `const caps = meta.requiredCapabilities`).
  if (lexical?.kind === 'var' && lexical.node.initializer !== undefined) {
    const innerRef = resolveParameterForwardRef(lexical.node.initializer, lexical.node)
    if (innerRef !== null) {
      return {
        ...innerRef,
        propPath: [...innerRef.propPath, ...chain.trailingProps],
      }
    }
  }
  return null
}

function resolveRelativeImportFile(fromFilePath, rawSpecifier, knownFiles) {
  if (!rawSpecifier.startsWith('.')) return null
  const baseDir = path.dirname(fromFilePath)
  const direct = path.resolve(baseDir, rawSpecifier)
  if (knownFiles.has(direct)) return direct
  const withoutJsExt = rawSpecifier.replace(/\.(?:[cm]?js)$/i, '')
  for (const ext of TS_IMPORT_EXTENSIONS) {
    const candidate = path.resolve(baseDir, `${withoutJsExt}${ext}`)
    if (knownFiles.has(candidate)) return candidate
  }
  return null
}

function collectFileImports(sourceFile, filePath, knownFiles) {
  const namedImports = new Map()
  const reExports = new Map()
  const starReExportFiles = []

  for (const stmt of sourceFile.statements) {
    if (
      ts.isImportDeclaration(stmt) &&
      ts.isStringLiteral(stmt.moduleSpecifier) &&
      stmt.importClause?.namedBindings !== undefined &&
      ts.isNamedImports(stmt.importClause.namedBindings)
    ) {
      const targetFile = resolveRelativeImportFile(filePath, stmt.moduleSpecifier.text, knownFiles)
      if (targetFile === null) continue
      for (const spec of stmt.importClause.namedBindings.elements) {
        const localName = spec.name.text
        const exportedName = spec.propertyName ? spec.propertyName.text : localName
        namedImports.set(localName, { sourceFile: targetFile, exportedName })
      }
    } else if (
      ts.isExportDeclaration(stmt) &&
      stmt.moduleSpecifier !== undefined &&
      ts.isStringLiteral(stmt.moduleSpecifier)
    ) {
      const targetFile = resolveRelativeImportFile(filePath, stmt.moduleSpecifier.text, knownFiles)
      if (targetFile === null) continue
      if (stmt.exportClause !== undefined && ts.isNamedExports(stmt.exportClause)) {
        for (const spec of stmt.exportClause.elements) {
          const exportedName = spec.name.text
          const origName = spec.propertyName ? spec.propertyName.text : exportedName
          reExports.set(exportedName, { sourceFile: targetFile, exportedName: origName })
        }
      } else if (stmt.exportClause === undefined) {
        starReExportFiles.push(targetFile)
      }
    }
  }

  return { namedImports, reExports, starReExportFiles }
}

function collectFileValueBindings(sourceFile) {
  const varBindings = new Map()
  const objectBindings = new Map()
  const arrayBindings = new Map()
  const topFunctions = new Map()
  const reassignedVars = new Set()
  const arrayMutationArgs = new Map()

  const recordBinding = (name, expr) => {
    if (!varBindings.has(name)) varBindings.set(name, [])
    varBindings.get(name).push(expr)
    const obj = unwrapFrozenObject(expr)
    if (obj !== null) objectBindings.set(name, readObjectProps(obj))
    const arr = unwrapFrozenArray(expr)
    if (arr !== null) arrayBindings.set(name, arr)
  }

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      recordBinding(node.name.text, node.initializer)
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      reassignedVars.add(node.left.text)
      recordBinding(node.left.text, node.right)
    } else if (
      ts.isCallExpression(node) &&
      ts.isPropertyAccessExpression(node.expression) &&
      ts.isIdentifier(node.expression.expression) &&
      ARRAY_MUTATOR_METHODS.has(node.expression.name.text)
    ) {
      const targetName = node.expression.expression.text
      const method = node.expression.name.text
      const pushedArgs = method === 'splice' ? node.arguments.slice(2) : node.arguments
      if (pushedArgs.length > 0) {
        if (!arrayMutationArgs.has(targetName)) arrayMutationArgs.set(targetName, [])
        arrayMutationArgs.get(targetName).push(...pushedArgs)
      }
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      topFunctions.set(node.name.text, node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  return {
    varBindings,
    objectBindings,
    arrayBindings,
    topFunctions,
    reassignedVars,
    arrayMutationArgs,
  }
}

function tryEvalStringSet(expr, localBindings, globalStrings, globalObjects, visited = new Set()) {
  const node = unwrapExpression(expr)
  if (ts.isStringLiteral(node) || ts.isNoSubstitutionTemplateLiteral(node)) {
    return { values: new Set([node.text]), isUnanalyzable: false }
  }
  if (ts.isTemplateExpression(node)) {
    let partials = [node.head.text]
    for (const span of node.templateSpans) {
      const spanEval = tryEvalStringSet(
        span.expression,
        localBindings,
        globalStrings,
        globalObjects,
        visited,
      )
      if (spanEval.isUnanalyzable || spanEval.values.size === 0) {
        return { values: new Set(), isUnanalyzable: true }
      }
      const next = []
      for (const prefix of partials) {
        for (const val of spanEval.values) {
          next.push(prefix + val + span.literal.text)
        }
      }
      partials = next
    }
    return { values: new Set(partials), isUnanalyzable: false }
  }
  if (ts.isConditionalExpression(node)) {
    const left = tryEvalStringSet(
      node.whenTrue,
      localBindings,
      globalStrings,
      globalObjects,
      visited,
    )
    const right = tryEvalStringSet(
      node.whenFalse,
      localBindings,
      globalStrings,
      globalObjects,
      visited,
    )
    return {
      values: new Set([...left.values, ...right.values]),
      isUnanalyzable: left.isUnanalyzable || right.isUnanalyzable,
    }
  }
  if (ts.isBinaryExpression(node)) {
    const op = node.operatorToken.kind
    if (op === ts.SyntaxKind.PlusToken) {
      const left = tryEvalStringSet(node.left, localBindings, globalStrings, globalObjects, visited)
      const right = tryEvalStringSet(
        node.right,
        localBindings,
        globalStrings,
        globalObjects,
        visited,
      )
      if (
        left.isUnanalyzable ||
        right.isUnanalyzable ||
        left.values.size === 0 ||
        right.values.size === 0
      ) {
        return { values: new Set(), isUnanalyzable: true }
      }
      const combined = new Set()
      for (const l of left.values) {
        for (const r of right.values) combined.add(l + r)
      }
      return { values: combined, isUnanalyzable: false }
    }
    if (op === ts.SyntaxKind.BarBarToken || op === ts.SyntaxKind.QuestionQuestionToken) {
      const left = tryEvalStringSet(node.left, localBindings, globalStrings, globalObjects, visited)
      const right = tryEvalStringSet(
        node.right,
        localBindings,
        globalStrings,
        globalObjects,
        visited,
      )
      return {
        values: new Set([...left.values, ...right.values]),
        isUnanalyzable: left.isUnanalyzable || right.isUnanalyzable,
      }
    }
  }
  if (ts.isPropertyAccessExpression(node) && ts.isIdentifier(node.expression)) {
    const objName = node.expression.text
    const propName = node.name.text
    const key = `${objName}.${propName}`
    if (visited.has(key)) return { values: new Set(), isUnanalyzable: true }
    const nextVisited = new Set(visited)
    nextVisited.add(key)
    const localObj = localBindings.objectBindings.get(objName)
    if (localObj?.has(propName)) {
      return tryEvalStringSet(
        localObj.get(propName),
        localBindings,
        globalStrings,
        globalObjects,
        nextVisited,
      )
    }
    const globalProp = globalObjects.get(key)
    if (globalProp !== undefined) {
      return { values: new Set(globalProp), isUnanalyzable: false }
    }
    return { values: new Set(), isUnanalyzable: true }
  }
  if (ts.isIdentifier(node)) {
    const name = node.text
    if (visited.has(name)) return { values: new Set(), isUnanalyzable: true }
    const nextVisited = new Set(visited)
    nextVisited.add(name)
    const localExprs = localBindings.varBindings.get(name)
    if (localExprs !== undefined && localExprs.length > 0) {
      const merged = new Set()
      let anyUnanalyzable = false
      for (const candidateExpr of localExprs) {
        const res = tryEvalStringSet(
          candidateExpr,
          localBindings,
          globalStrings,
          globalObjects,
          nextVisited,
        )
        for (const v of res.values) merged.add(v)
        if (res.isUnanalyzable) anyUnanalyzable = true
      }
      if (merged.size > 0 && !anyUnanalyzable) {
        return { values: merged, isUnanalyzable: false }
      }
    }
    const globalVal = globalStrings.get(name)
    if (globalVal !== undefined) {
      return { values: new Set(globalVal), isUnanalyzable: false }
    }
    return { values: new Set(), isUnanalyzable: true }
  }
  return { values: new Set(), isUnanalyzable: true }
}

function resolveGlobalSymbols(parsedFiles) {
  const globalStrings = new Map()
  const globalObjects = new Map()

  for (let pass = 0; pass < MAX_CONST_PASSES; pass += 1) {
    let changed = false
    for (const parsed of parsedFiles) {
      for (const [name, exprs] of parsed.bindings.varBindings.entries()) {
        if (globalStrings.has(name)) continue
        const merged = new Set()
        let ok = true
        for (const expr of exprs) {
          const evaluated = tryEvalStringSet(expr, parsed.bindings, globalStrings, globalObjects)
          if (evaluated.isUnanalyzable || evaluated.values.size === 0) {
            ok = false
            break
          }
          for (const val of evaluated.values) merged.add(val)
        }
        if (ok && merged.size > 0) {
          globalStrings.set(name, merged)
          changed = true
        }
      }
      for (const [objName, propMap] of parsed.bindings.objectBindings.entries()) {
        for (const [propName, propExpr] of propMap.entries()) {
          const key = `${objName}.${propName}`
          if (globalObjects.has(key)) continue
          const evaluated = tryEvalStringSet(
            propExpr,
            parsed.bindings,
            globalStrings,
            globalObjects,
          )
          if (!evaluated.isUnanalyzable && evaluated.values.size > 0) {
            globalObjects.set(key, evaluated.values)
            changed = true
          }
        }
      }
    }
    if (!changed) break
  }

  return { globalStrings, globalObjects }
}

function computeReachableUnits(sourceFile) {
  const topDeclMap = new Map()
  const reachableNodes = new Set()
  const privateMethodsByClass = new Map()

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      topDeclMap.set(stmt.name.text, stmt)
      if (hasExportModifier(stmt)) reachableNodes.add(stmt)
      continue
    }
    if (ts.isVariableStatement(stmt)) {
      const isExported = hasExportModifier(stmt)
      let hasFunctionOnlyDecl = true
      for (const decl of stmt.declarationList.declarations) {
        if (
          ts.isIdentifier(decl.name) &&
          decl.initializer !== undefined &&
          (ts.isArrowFunction(unwrapExpression(decl.initializer)) ||
            ts.isFunctionExpression(unwrapExpression(decl.initializer)))
        ) {
          topDeclMap.set(decl.name.text, decl)
          if (isExported) reachableNodes.add(decl)
        } else {
          hasFunctionOnlyDecl = false
        }
      }
      if (!hasFunctionOnlyDecl || isExported) reachableNodes.add(stmt)
      continue
    }
    if (ts.isClassDeclaration(stmt)) {
      if (stmt.name !== undefined) {
        topDeclMap.set(stmt.name.text, stmt)
        if (hasExportModifier(stmt)) reachableNodes.add(stmt)
      } else if (hasExportModifier(stmt)) {
        reachableNodes.add(stmt)
      }
      const privMethods = new Map()
      for (const member of stmt.members) {
        if (
          ts.isMethodDeclaration(member) &&
          ts.isIdentifier(member.name) &&
          hasPrivateModifier(member)
        ) {
          privMethods.set(member.name.text, member)
        }
      }
      privateMethodsByClass.set(stmt, privMethods)
      continue
    }
    reachableNodes.add(stmt)
  }

  const reachablePrivateMethods = new Set()
  const thisAliases = new Set()
  const collectThisAliases = (node) => {
    if (
      ts.isVariableDeclaration(node) &&
      ts.isIdentifier(node.name) &&
      node.initializer !== undefined &&
      unwrapExpression(node.initializer).kind === ts.SyntaxKind.ThisKeyword
    ) {
      thisAliases.add(node.name.text)
    }
    ts.forEachChild(node, collectThisAliases)
  }
  collectThisAliases(sourceFile)

  const worklist = [...reachableNodes]
  const visitedWork = new Set()
  const enqueue = (node) => {
    if (visitedWork.has(node)) return
    visitedWork.add(node)
    reachableNodes.add(node)
    worklist.push(node)
  }

  while (worklist.length > 0) {
    const current = worklist.pop()
    const scanNode = (node, enclosingClass) => {
      if (ts.isClassDeclaration(node)) {
        for (const member of node.members) {
          if (ts.isMethodDeclaration(member) && hasPrivateModifier(member)) {
            if (reachablePrivateMethods.has(member)) {
              ts.forEachChild(member, (child) => scanNode(child, node))
            }
            continue
          }
          ts.forEachChild(member, (child) => scanNode(child, node))
        }
        return
      }
      if (ts.isIdentifier(node)) {
        const target = topDeclMap.get(node.text)
        if (target !== undefined && target !== current) enqueue(target)
      }
      if (
        enclosingClass !== null &&
        ts.isPropertyAccessExpression(node) &&
        (node.expression.kind === ts.SyntaxKind.ThisKeyword ||
          (ts.isIdentifier(node.expression) && thisAliases.has(node.expression.text)))
      ) {
        const privMethod = privateMethodsByClass.get(enclosingClass)?.get(node.name.text)
        if (privMethod !== undefined && !reachablePrivateMethods.has(privMethod)) {
          reachablePrivateMethods.add(privMethod)
          enqueue(privMethod)
        }
      }
      ts.forEachChild(node, (child) => scanNode(child, enclosingClass))
    }

    const ownerClass =
      ts.isMethodDeclaration(current) && ts.isClassDeclaration(current.parent)
        ? current.parent
        : ts.isClassDeclaration(current)
          ? current
          : null
    scanNode(current, ownerClass)
  }

  return { reachableNodes, reachablePrivateMethods, privateMethodsByClass }
}

function visitReachableAst(reachability, callback) {
  const walk = (node) => {
    callback(node)
    if (ts.isClassDeclaration(node)) {
      for (const member of node.members) {
        if (
          ts.isMethodDeclaration(member) &&
          hasPrivateModifier(member) &&
          !reachability.reachablePrivateMethods.has(member)
        ) {
          continue
        }
        walk(member)
      }
      return
    }
    ts.forEachChild(node, walk)
  }

  for (const rootNode of reachability.reachableNodes) {
    walk(rootNode)
  }
}

function extractCapabilitySpecIdsFromNode(rootNode, bindings, globalStrings, globalObjects) {
  const ids = new Set()
  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const props = readObjectProps(node, bindings, globalStrings, globalObjects)
      const idExpr = props.get(ID_PROP)
      const defaultTierExpr = props.get(DEFAULT_TIER_PROP)
      if (idExpr !== undefined && defaultTierExpr !== undefined) {
        const evaluated = tryEvalStringSet(idExpr, bindings, globalStrings, globalObjects)
        for (const idVal of evaluated.values) {
          if (idVal.length > 0) ids.add(idVal)
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(rootNode)
  return ids
}

function resolveImportedSymbolTarget(filePath, symbolName, parsedByPath, visited = new Set()) {
  const key = `${filePath}::${symbolName}`
  if (visited.has(key)) return null
  visited.add(key)

  const parsed = parsedByPath.get(filePath)
  if (parsed === undefined) return null

  const localTop = findTopLevelDeclarationNode(parsed.sourceFile, symbolName)
  if (localTop !== null) {
    return { filePath, symbolName, decl: localTop, parsed }
  }

  const imported = parsed.imports.namedImports.get(symbolName)
  if (imported !== undefined) {
    return resolveImportedSymbolTarget(
      imported.sourceFile,
      imported.exportedName,
      parsedByPath,
      visited,
    )
  }

  const reExported = parsed.imports.reExports.get(symbolName)
  if (reExported !== undefined) {
    return resolveImportedSymbolTarget(
      reExported.sourceFile,
      reExported.exportedName,
      parsedByPath,
      visited,
    )
  }

  for (const starFile of parsed.imports.starReExportFiles) {
    const resolved = resolveImportedSymbolTarget(starFile, symbolName, parsedByPath, visited)
    if (resolved !== null) return resolved
  }

  return null
}

function resolveLexicalCatalogIds(
  usageNode,
  symbolName,
  filePath,
  parsedByPath,
  globalStrings,
  globalObjects,
) {
  const parsed = parsedByPath.get(filePath)
  if (parsed === undefined) return new Set()

  // Strict lexical scope lookup first: never merge inner-block shadowed declarations into outer scope.
  const localDecl = findLexicalDeclarationNode(usageNode, symbolName)
  if (localDecl !== null) {
    if (localDecl.kind === 'var' && localDecl.node.initializer !== undefined) {
      return extractCapabilitySpecIdsFromNode(
        localDecl.node.initializer,
        parsed.bindings,
        globalStrings,
        globalObjects,
      )
    }
    if (localDecl.kind === 'fn') {
      return extractCapabilitySpecIdsFromNode(
        localDecl.node,
        parsed.bindings,
        globalStrings,
        globalObjects,
      )
    }
    return new Set()
  }

  const imported = parsed.imports.namedImports.get(symbolName)
  if (imported === undefined) return new Set()
  const resolved = resolveImportedSymbolTarget(
    imported.sourceFile,
    imported.exportedName,
    parsedByPath,
  )
  if (resolved === null) return new Set()
  const targetNode =
    resolved.decl.kind === 'var' ? resolved.decl.node.initializer : resolved.decl.node
  if (targetNode === undefined) return new Set()
  return extractCapabilitySpecIdsFromNode(
    targetNode,
    resolved.parsed.bindings,
    globalStrings,
    globalObjects,
  )
}

function collectEnclosingCollectionsForArg(callNode, argIdentName) {
  const collectionRefs = []
  let cursor = callNode.parent
  while (cursor !== undefined) {
    if (ts.isForOfStatement(cursor) && ts.isVariableDeclarationList(cursor.initializer)) {
      const decl = cursor.initializer.declarations[0]
      if (decl && ts.isIdentifier(decl.name) && decl.name.text === argIdentName) {
        const expr = unwrapExpression(cursor.expression)
        if (ts.isIdentifier(expr)) collectionRefs.push({ name: expr.text, usageNode: expr })
      }
    }
    if (
      (ts.isArrowFunction(cursor) || ts.isFunctionExpression(cursor)) &&
      cursor.parameters[0] &&
      ts.isIdentifier(cursor.parameters[0].name) &&
      cursor.parameters[0].name.text === argIdentName &&
      ts.isCallExpression(cursor.parent) &&
      ts.isPropertyAccessExpression(cursor.parent.expression) &&
      ITERATION_ARRAY_METHODS.has(cursor.parent.expression.name.text)
    ) {
      const target = unwrapExpression(cursor.parent.expression.expression)
      if (ts.isIdentifier(target)) collectionRefs.push({ name: target.text, usageNode: target })
    }
    cursor = cursor.parent
  }
  return collectionRefs
}

function collectTransitiveCollectionSources(seedRefs, reachability) {
  /** @type {Map<unknown, { name: string, usageNode: ts.Node }>} */
  const resolvedRefs = new Map()
  const queue = []

  const addSource = (candidateName, usageNode) => {
    const lexicalDecl = findLexicalDeclarationNode(usageNode, candidateName)
    const key = lexicalDecl?.node ?? `symbol:${candidateName}`
    if (!resolvedRefs.has(key)) {
      resolvedRefs.set(key, { name: candidateName, usageNode })
      queue.push({ name: candidateName, usageNode, lexicalDecl })
    }
  }

  for (const seed of seedRefs) addSource(seed.name, seed.usageNode)

  const collectRefsFromExpr = (rawExpr) => {
    const expr = unwrapExpression(rawExpr)
    if (ts.isIdentifier(expr)) {
      addSource(expr.text, expr)
      return
    }
    if (ts.isCallExpression(expr)) {
      const callee = unwrapExpression(expr.expression)
      if (ts.isIdentifier(callee)) {
        addSource(callee.text, callee)
      } else if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === 'freeze' &&
        expr.arguments[0] !== undefined
      ) {
        collectRefsFromExpr(expr.arguments[0])
      }
      return
    }
    if (ts.isArrayLiteralExpression(expr)) {
      for (const el of expr.elements) {
        collectRefsFromExpr(ts.isSpreadElement(el) ? el.expression : el)
      }
    }
  }

  const paramIndexToFn = new Map()
  const fnDeclsByName = new Map()
  visitReachableAst(reachability, (node) => {
    if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      fnDeclsByName.set(node.name.text, node)
      node.parameters.forEach((param, idx) => {
        if (ts.isIdentifier(param.name)) {
          const list = paramIndexToFn.get(param.name.text) ?? []
          list.push({ fnName: node.name.text, idx })
          paramIndexToFn.set(param.name.text, list)
        }
      })
    }
  })

  while (queue.length > 0) {
    const { name, lexicalDecl } = queue.pop()
    if (lexicalDecl?.kind === 'var' && lexicalDecl.node.initializer !== undefined) {
      collectRefsFromExpr(lexicalDecl.node.initializer)
    } else if (lexicalDecl?.kind === 'fn') {
      const scanFnBody = (node) => {
        if (ts.isReturnStatement(node) && node.expression !== undefined) {
          collectRefsFromExpr(node.expression)
        }
        ts.forEachChild(node, scanFnBody)
      }
      scanFnBody(lexicalDecl.node)
    } else {
      const fnDecl = fnDeclsByName.get(name)
      if (fnDecl !== undefined) {
        const scanFnBody = (node) => {
          if (ts.isReturnStatement(node) && node.expression !== undefined) {
            collectRefsFromExpr(node.expression)
          }
          ts.forEachChild(node, scanFnBody)
        }
        scanFnBody(fnDecl)
      }
    }

    visitReachableAst(reachability, (node) => {
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === name &&
        node.expression.name.text === 'push'
      ) {
        const pushTargetDecl = findLexicalDeclarationNode(node.expression.expression, name)
        if (lexicalDecl === null || pushTargetDecl?.node === lexicalDecl.node) {
          for (const arg of node.arguments) {
            collectRefsFromExpr(ts.isSpreadElement(arg) ? arg.expression : arg)
          }
        }
      }
      const paramMetas = paramIndexToFn.get(name)
      if (
        paramMetas !== undefined &&
        ts.isCallExpression(node) &&
        ts.isIdentifier(node.expression)
      ) {
        for (const paramMeta of paramMetas) {
          if (node.expression.text === paramMeta.fnName) {
            const argExpr = node.arguments[paramMeta.idx]
            if (argExpr !== undefined) collectRefsFromExpr(argExpr)
          }
        }
      }
    })
  }

  return [...resolvedRefs.values()]
}

function buildCallSiteIndex(parsedFiles, parsedByPath) {
  /** @type {Map<string, Array<{ callerFile: object, callNode: ts.CallExpression }>>} */
  const callsByTarget = new Map()
  const recordCall = (targetKey, callerFile, callNode) => {
    if (!callsByTarget.has(targetKey)) callsByTarget.set(targetKey, [])
    callsByTarget.get(targetKey).push({ callerFile, callNode })
  }

  for (const callerFile of parsedFiles) {
    const visit = (node) => {
      if (ts.isCallExpression(node)) {
        const callee = unwrapExpression(node.expression)
        if (ts.isIdentifier(callee)) {
          const localDecl = findLexicalDeclarationNode(callee, callee.text)
          if (localDecl !== null) {
            recordCall(`fn:${callerFile.filePath}::${callee.text}`, callerFile, node)
          } else {
            const target = resolveImportedSymbolTarget(
              callerFile.filePath,
              callee.text,
              parsedByPath,
            )
            if (target !== null) {
              recordCall(`fn:${target.filePath}::${target.symbolName}`, callerFile, node)
            }
          }
        } else if (ts.isPropertyAccessExpression(callee)) {
          recordCall(`method:${callerFile.filePath}::${callee.name.text}`, callerFile, node)
        }
      }
      ts.forEachChild(node, visit)
    }
    visit(callerFile.sourceFile)
  }

  return callsByTarget
}

function resolvePropertyPathOnExpr(
  rawExpr,
  propPath,
  callerFile,
  globalStrings,
  globalObjects,
  visited = new Set(),
) {
  let cursor = unwrapExpression(rawExpr)
  for (const propName of propPath) {
    const objLiteral = unwrapFrozenObject(cursor)
    if (objLiteral !== null) {
      const props = readObjectProps(objLiteral, callerFile.bindings, globalStrings, globalObjects)
      const next = props.get(propName)
      if (next === undefined) return null
      cursor = unwrapExpression(next)
      continue
    }
    if (ts.isIdentifier(cursor)) {
      const key = `${cursor.text}.${propName}`
      if (visited.has(key)) return null
      visited.add(key)
      const lexical = findLexicalDeclarationNode(cursor, cursor.text)
      if (lexical?.kind === 'var' && lexical.node.initializer !== undefined) {
        const initObj = unwrapFrozenObject(lexical.node.initializer)
        if (initObj !== null) {
          const props = readObjectProps(initObj, callerFile.bindings, globalStrings, globalObjects)
          const next = props.get(propName)
          if (next === undefined) return null
          cursor = unwrapExpression(next)
          continue
        }
      }
    }
    return null
  }
  return cursor
}

function tryResolveLocalObjectArrayProp(propAccess, bindings) {
  if (!ts.isIdentifier(propAccess.expression)) return null
  const objProps = bindings.objectBindings.get(propAccess.expression.text)
  const propExpr = objProps?.get(propAccess.name.text)
  return propExpr ? unwrapFrozenArray(propExpr) : null
}

function resolveIdentifierArrayCandidates(identNode, bindings) {
  const name = identNode.text
  const lexical = findLexicalDeclarationNode(identNode, name)
  const mutatedArgs = bindings.arrayMutationArgs.get(name) ?? []
  const isReassigned = bindings.reassignedVars.has(name)

  if (!isReassigned && lexical?.kind === 'var' && lexical.node.initializer !== undefined) {
    const arr = unwrapFrozenArray(lexical.node.initializer)
    if (arr !== null) {
      return { arrays: [arr], mutatedArgs, hasUnanalyzableWrite: false }
    }
    return null
  }

  if (isReassigned) {
    const allWrites = bindings.varBindings.get(name) ?? []
    if (allWrites.length === 0) return null
    const arrays = []
    let hasUnanalyzableWrite = false
    for (const writeExpr of allWrites) {
      const arr = unwrapFrozenArray(writeExpr)
      if (arr !== null) {
        arrays.push(arr)
      } else {
        hasUnanalyzableWrite = true
      }
    }
    return { arrays, mutatedArgs, hasUnanalyzableWrite }
  }

  return null
}

function extractRequiredCapabilities(expr, sinkNode, parsedFile, context, depth = 0) {
  const { sourceFile, relFile, bindings } = parsedFile
  const { globalStrings, globalObjects } = context
  const target = unwrapExpression(expr)
  const line = getNodeLine(sourceFile, expr)
  const isSinkDynamicAllowed = hasDynamicMarkerOnSink(sourceFile, expr, sinkNode)

  const arrayNodes = []
  const extraMutatedArgs = []
  let hasUnanalyzableBindingWrite = false

  const directArray = unwrapFrozenArray(target)
  if (directArray !== null) {
    arrayNodes.push(directArray)
  } else if (ts.isIdentifier(target)) {
    const resolvedIdent = resolveIdentifierArrayCandidates(target, bindings)
    if (resolvedIdent !== null) {
      arrayNodes.push(...resolvedIdent.arrays)
      extraMutatedArgs.push(...resolvedIdent.mutatedArgs)
      hasUnanalyzableBindingWrite = resolvedIdent.hasUnanalyzableWrite
    }
  } else if (ts.isPropertyAccessExpression(target)) {
    const propArray = tryResolveLocalObjectArrayProp(target, bindings)
    if (propArray !== null) arrayNodes.push(propArray)
  }

  if (arrayNodes.length === 0 && !hasUnanalyzableBindingWrite) {
    if (isSinkDynamicAllowed) {
      return { capabilities: [], unanalyzable: [] }
    }
    const paramRef = resolveParameterForwardRef(target, expr)
    if (paramRef !== null && depth < MAX_INTERPROCEDURAL_DEPTH) {
      return resolveForwardedParameterAtCallSites(paramRef, expr, parsedFile, context, depth + 1)
    }
    return {
      capabilities: [],
      unanalyzable: [{ file: relFile, line, snippet: expr.getText(sourceFile) }],
    }
  }

  const capabilities = []
  const unanalyzable = []
  if (hasUnanalyzableBindingWrite && !isSinkDynamicAllowed) {
    unanalyzable.push({ file: relFile, line, snippet: expr.getText(sourceFile) })
  }

  const inspectElement = (element) => {
    if (ts.isSpreadElement(element)) {
      const spreadTarget = unwrapExpression(element.expression)
      const spreadArrays = []
      const spreadMutated = []
      let spreadUnanalyzableWrite = false
      const directSpread = unwrapFrozenArray(spreadTarget)
      if (directSpread !== null) {
        spreadArrays.push(directSpread)
      } else if (ts.isIdentifier(spreadTarget)) {
        const resolvedIdent = resolveIdentifierArrayCandidates(spreadTarget, bindings)
        if (resolvedIdent !== null) {
          spreadArrays.push(...resolvedIdent.arrays)
          spreadMutated.push(...resolvedIdent.mutatedArgs)
          spreadUnanalyzableWrite = resolvedIdent.hasUnanalyzableWrite
        }
      } else if (ts.isPropertyAccessExpression(spreadTarget)) {
        const propSpread = tryResolveLocalObjectArrayProp(spreadTarget, bindings)
        if (propSpread !== null) spreadArrays.push(propSpread)
      }

      if (spreadArrays.length > 0 || spreadUnanalyzableWrite) {
        for (const arr of spreadArrays) {
          for (const innerEl of arr.elements) inspectElement(innerEl)
        }
        for (const mutatedEl of spreadMutated) inspectElement(mutatedEl)
        if (
          spreadUnanalyzableWrite &&
          !isSinkDynamicAllowed &&
          !hasDynamicAllowComment(sourceFile, element)
        ) {
          unanalyzable.push({ file: relFile, line, snippet: element.getText(sourceFile) })
        }
        return
      }
      if (isSinkDynamicAllowed || hasDynamicAllowComment(sourceFile, element)) return

      const candidateParamExpr =
        ts.isBinaryExpression(spreadTarget) &&
        (spreadTarget.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          spreadTarget.operatorToken.kind === ts.SyntaxKind.BarBarToken)
          ? unwrapExpression(spreadTarget.left)
          : spreadTarget
      const paramRef = resolveParameterForwardRef(candidateParamExpr, element)
      if (paramRef !== null && depth < MAX_INTERPROCEDURAL_DEPTH) {
        const forwarded = resolveForwardedParameterAtCallSites(
          paramRef,
          element,
          parsedFile,
          context,
          depth + 1,
        )
        capabilities.push(...forwarded.capabilities)
        unanalyzable.push(...forwarded.unanalyzable)
        return
      }
      unanalyzable.push({ file: relFile, line, snippet: element.getText(sourceFile) })
      return
    }

    const evaluated = tryEvalStringSet(element, bindings, globalStrings, globalObjects)
    for (const val of evaluated.values) {
      if (val.length > 0) capabilities.push(val)
    }
    if (evaluated.isUnanalyzable) {
      if (isSinkDynamicAllowed || hasDynamicAllowComment(sourceFile, element)) return
      unanalyzable.push({ file: relFile, line, snippet: element.getText(sourceFile) })
    }
  }

  for (const arrayNode of arrayNodes) {
    for (const element of arrayNode.elements) {
      inspectElement(element)
    }
  }
  for (const mutatedEl of extraMutatedArgs) {
    inspectElement(mutatedEl)
  }

  return { capabilities, unanalyzable }
}

function resolveForwardedParameterAtCallSites(paramRef, originExpr, parsedFile, context, depth) {
  const { sourceFile, relFile, filePath } = parsedFile
  const { globalStrings, globalObjects, callsByTarget } = context
  const originLine = getNodeLine(sourceFile, originExpr)
  const callable = getFunctionCallableInfo(paramRef.fnNode, filePath)
  const targetKey =
    callable === null
      ? null
      : `${callable.kind === 'method' ? 'method' : 'fn'}:${callable.filePath}::${callable.name}`
  const callSites = targetKey !== null ? (callsByTarget.get(targetKey) ?? []) : []

  if (callSites.length === 0) {
    // Fail-closed: uncalled parameter-forwarding helper without `check-capabilities: dynamic`
    // cannot be statically proved safe (blocks M6c/M6d blind passthrough bypasses).
    return {
      capabilities: [],
      unanalyzable: [{ file: relFile, line: originLine, snippet: originExpr.getText(sourceFile) }],
    }
  }

  const capabilities = []
  const unanalyzable = []

  for (const { callerFile, callNode } of callSites) {
    const rawArg = callNode.arguments[paramRef.paramIndex]
    const argExpr = rawArg ?? paramRef.defaultInitializer
    if (argExpr === undefined) continue

    const effectiveFile = rawArg !== undefined ? callerFile : parsedFile
    const resolvedExpr =
      paramRef.propPath.length > 0
        ? resolvePropertyPathOnExpr(
            argExpr,
            paramRef.propPath,
            effectiveFile,
            globalStrings,
            globalObjects,
          )
        : argExpr

    if (resolvedExpr === null) {
      const argParamRef = resolveParameterForwardRef(argExpr, argExpr)
      if (argParamRef !== null && depth < MAX_INTERPROCEDURAL_DEPTH) {
        const chained = resolveForwardedParameterAtCallSites(
          { ...argParamRef, propPath: [...argParamRef.propPath, ...paramRef.propPath] },
          argExpr,
          effectiveFile,
          context,
          depth + 1,
        )
        capabilities.push(...chained.capabilities)
        unanalyzable.push(...chained.unanalyzable)
      } else {
        unanalyzable.push({
          file: effectiveFile.relFile,
          line: getNodeLine(effectiveFile.sourceFile, argExpr),
          snippet: argExpr.getText(effectiveFile.sourceFile),
        })
      }
      continue
    }

    const evaluated = extractRequiredCapabilities(
      resolvedExpr,
      callNode,
      effectiveFile,
      context,
      depth,
    )
    capabilities.push(...evaluated.capabilities)
    unanalyzable.push(...evaluated.unanalyzable)
  }

  return { capabilities, unanalyzable }
}

function collectRequiredSinksInFile(parsedFile, context) {
  const { sourceFile, bindings } = parsedFile
  const { globalStrings, globalObjects } = context
  const sinks = []

  const visit = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      for (const prop of node.properties) {
        if (ts.isPropertyAssignment(prop)) {
          const key = resolvePropertyKeyName(prop.name, bindings, globalStrings, globalObjects)
          if (key === REQUIRED_CAPABILITIES_PROP) {
            sinks.push({ expr: prop.initializer, sinkNode: prop })
          }
        } else if (
          ts.isShorthandPropertyAssignment(prop) &&
          prop.name.text === REQUIRED_CAPABILITIES_PROP
        ) {
          sinks.push({ expr: prop.name, sinkNode: prop })
        }
      }
    } else if (ts.isPropertyDeclaration(node) && node.initializer !== undefined) {
      const key = resolvePropertyKeyName(node.name, bindings, globalStrings, globalObjects)
      if (key === REQUIRED_CAPABILITIES_PROP) {
        sinks.push({ expr: node.initializer, sinkNode: node })
      }
    } else if (ts.isGetAccessorDeclaration(node) && node.body !== undefined) {
      const key = resolvePropertyKeyName(node.name, bindings, globalStrings, globalObjects)
      if (key === REQUIRED_CAPABILITIES_PROP) {
        const collectGetterReturns = (child) => {
          if (isFunctionLikeNode(child) || ts.isGetAccessorDeclaration(child)) return
          if (ts.isReturnStatement(child) && child.expression !== undefined) {
            sinks.push({ expr: child.expression, sinkNode: node })
            return
          }
          ts.forEachChild(child, collectGetterReturns)
        }
        ts.forEachChild(node.body, collectGetterReturns)
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken
    ) {
      const lhs = unwrapExpression(node.left)
      if (ts.isPropertyAccessExpression(lhs) && lhs.name.text === REQUIRED_CAPABILITIES_PROP) {
        sinks.push({ expr: node.right, sinkNode: node })
      } else if (ts.isElementAccessExpression(lhs) && lhs.argumentExpression !== undefined) {
        const keyEval = tryEvalStringSet(
          lhs.argumentExpression,
          bindings,
          globalStrings,
          globalObjects,
        )
        if (keyEval.values.has(REQUIRED_CAPABILITIES_PROP)) {
          sinks.push({ expr: node.right, sinkNode: node })
        }
      }
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)
  return sinks
}

function isCommandRegistrationCall(callNode) {
  const callee = unwrapExpression(callNode.expression)
  return ts.isPropertyAccessExpression(callee) && COMMAND_REGISTER_METHODS.has(callee.name.text)
}

function collectCapabilitiesFromFile(parsedFile, context, required, unanalyzable, registered) {
  const { filePath, sourceFile, relFile, bindings, reachability } = parsedFile
  const { globalStrings, globalObjects, parsedByPath } = context

  // 1. Collect all `requiredCapabilities` write sites across all 5 TypeScript shapes.
  for (const { expr, sinkNode } of collectRequiredSinksInFile(parsedFile, context)) {
    const extracted = extractRequiredCapabilities(expr, sinkNode, parsedFile, context)
    const line = getNodeLine(sourceFile, expr)
    for (const cap of extracted.capabilities) {
      required.push({ capability: cap, file: relFile, line })
    }
    for (const bad of extracted.unanalyzable) {
      unanalyzable.push(bad)
    }
  }

  // 2. Collect ONLY reachable registrations:
  //    (a) `registerCapability(...)` calls with strict lexical/import catalog resolution;
  //    (b) tiered command specs passed directly to reachable `*.register(...)` / `*.registerCommand(...)`.
  visitReachableAst(reachability, (node) => {
    if (!ts.isCallExpression(node) || node.arguments[0] === undefined) return
    const callee = unwrapExpression(node.expression)

    if (ts.isPropertyAccessExpression(callee) && callee.name.text === REGISTER_CAPABILITY_METHOD) {
      const arg = unwrapExpression(node.arguments[0])
      if (ts.isObjectLiteralExpression(arg)) {
        const idExpr = readObjectProps(arg, bindings, globalStrings, globalObjects).get(ID_PROP)
        if (idExpr !== undefined) {
          const evaluated = tryEvalStringSet(idExpr, bindings, globalStrings, globalObjects)
          for (const idVal of evaluated.values) {
            if (idVal.length > 0) registered.add(idVal)
          }
        }
      } else if (ts.isIdentifier(arg)) {
        const directCatalog = resolveLexicalCatalogIds(
          arg,
          arg.text,
          filePath,
          parsedByPath,
          globalStrings,
          globalObjects,
        )
        for (const id of directCatalog) registered.add(id)

        const seedRefs = collectEnclosingCollectionsForArg(node, arg.text)
        const tracedSources = collectTransitiveCollectionSources(seedRefs, reachability)
        for (const { name: sourceName, usageNode } of tracedSources) {
          const specs = resolveLexicalCatalogIds(
            usageNode,
            sourceName,
            filePath,
            parsedByPath,
            globalStrings,
            globalObjects,
          )
          for (const id of specs) registered.add(id)
        }
      }
      return
    }

    if (isCommandRegistrationCall(node)) {
      const arg = unwrapExpression(node.arguments[0])
      const objLiteral =
        unwrapFrozenObject(arg) ??
        (ts.isIdentifier(arg)
          ? (() => {
              const decl = findLexicalDeclarationNode(arg, arg.text)
              return decl?.kind === 'var' && decl.node.initializer !== undefined
                ? unwrapFrozenObject(decl.node.initializer)
                : null
            })()
          : null)
      if (objLiteral === null) return
      const props = readObjectProps(objLiteral, bindings, globalStrings, globalObjects)
      const defaultTierExpr = props.get(DEFAULT_TIER_PROP)
      const requiredCapsExpr = props.get(REQUIRED_CAPABILITIES_PROP)
      if (defaultTierExpr !== undefined && requiredCapsExpr !== undefined) {
        const extracted = extractRequiredCapabilities(
          requiredCapsExpr,
          objLiteral,
          parsedFile,
          context,
        )
        for (const cap of extracted.capabilities) registered.add(cap)
      }
    }
  })
}

function loadExternalManifestCapabilities(manifestPaths, rootDir) {
  const externalRegistered = new Set()
  const manifestViolations = []

  for (const manifestPath of manifestPaths) {
    const displayPath = formatRelPath(rootDir, manifestPath)
    if (!fs.existsSync(manifestPath) || !fs.statSync(manifestPath).isFile()) {
      manifestViolations.push({
        rule: CAPABILITY_MISSING_MANIFEST_CODE,
        file: displayPath,
        message: `Required external capability manifest "${displayPath}" does not exist (run "pnpm run build:capabilities-manifest" in the upstream repository first)`,
      })
      continue
    }
    try {
      const raw = JSON.parse(fs.readFileSync(manifestPath, 'utf8'))
      const list = Array.isArray(raw)
        ? raw
        : Array.isArray(raw?.capabilities)
          ? raw.capabilities
          : null
      if (list === null) {
        manifestViolations.push({
          rule: CAPABILITY_MISSING_MANIFEST_CODE,
          file: displayPath,
          message: `External capability manifest "${displayPath}" has invalid schema (expected string[] or { capabilities: string[] })`,
        })
        continue
      }
      for (const cap of list) {
        if (typeof cap === 'string' && cap.length > 0) externalRegistered.add(cap)
      }
    } catch (error) {
      manifestViolations.push({
        rule: CAPABILITY_MISSING_MANIFEST_CODE,
        file: displayPath,
        message: `Failed to parse external capability manifest "${displayPath}": ${error instanceof Error ? error.message : String(error)}`,
      })
    }
  }

  return { externalRegistered, manifestViolations }
}

/**
 * Audit static `requiredCapabilities` declarations against reachable capability registrations.
 *
 * @param {string} [rootDir] - Absolute repository root path.
 * @param {{ manifestPaths?: readonly string[] }} [options] - Optional external capability manifests.
 * @returns {{ fileCount: number, requiredCount: number, registeredCount: number, registeredCapabilities: string[], violations: Array<{ rule: string, file: string, message: string }> }}
 */
export function auditCapabilities(rootDir = DEFAULT_REPO_ROOT, options = {}) {
  const files = discoverPackageSourceFiles(rootDir)
  const knownFiles = new Set(files.map((filePath) => path.resolve(filePath)))
  const parsedFiles = files.map((rawFilePath) => {
    const filePath = path.resolve(rawFilePath)
    const raw = fs.readFileSync(filePath, 'utf8')
    const sourceFile = ts.createSourceFile(
      filePath,
      raw,
      ts.ScriptTarget.Latest,
      true,
      resolveScriptKindForFile(filePath),
    )
    return {
      filePath,
      relFile: formatRelPath(rootDir, filePath),
      sourceFile,
      imports: collectFileImports(sourceFile, filePath, knownFiles),
      bindings: collectFileValueBindings(sourceFile),
      reachability: computeReachableUnits(sourceFile),
    }
  })
  const parsedByPath = new Map(parsedFiles.map((entry) => [entry.filePath, entry]))
  const { globalStrings, globalObjects } = resolveGlobalSymbols(parsedFiles)
  const callsByTarget = buildCallSiteIndex(parsedFiles, parsedByPath)
  const context = { globalStrings, globalObjects, parsedByPath, callsByTarget }

  const required = []
  const unanalyzable = []
  const { externalRegistered, manifestViolations } = loadExternalManifestCapabilities(
    options.manifestPaths ?? [],
    rootDir,
  )
  const registered = new Set(externalRegistered)

  for (const parsedFile of parsedFiles) {
    collectCapabilitiesFromFile(parsedFile, context, required, unanalyzable, registered)
  }

  const violations = [...manifestViolations]
  const seen = new Set()
  for (const bad of unanalyzable) {
    const dedupeKey = `unanalyzable:${bad.file}:${bad.line}:${bad.snippet}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    violations.push({
      rule: CAPABILITY_UNANALYZABLE_CODE,
      file: `${bad.file}:${bad.line}`,
      message: `Unanalyzable requiredCapabilities expression "${bad.snippet}" (fail-closed; use a static constant or annotate genuine dynamic capabilities with /* ${DYNAMIC_ALLOW_MARKER} */)`,
    })
  }
  for (const req of required) {
    if (registered.has(req.capability)) continue
    const dedupeKey = `${req.file}:${req.line}:${req.capability}`
    if (seen.has(dedupeKey)) continue
    seen.add(dedupeKey)
    violations.push({
      rule: CAPABILITY_RULE_CODE,
      file: `${req.file}:${req.line}`,
      message: `Required capability "${req.capability}" is never registered via a reachable registerCapability() or tiered command`,
    })
  }

  return {
    fileCount: parsedFiles.length,
    requiredCount: required.length,
    registeredCount: registered.size,
    registeredCapabilities: [...registered].sort(),
    violations,
  }
}

function parseCliArgs(argv) {
  let rootDir = DEFAULT_REPO_ROOT
  const manifestPaths = []
  let writeManifestPath = null

  for (let i = 0; i < argv.length; i += 1) {
    if (argv[i] === ROOT_FLAG && i + 1 < argv.length) {
      rootDir = path.resolve(argv[i + 1])
      i += 1
    } else if (argv[i] === MANIFEST_FLAG && i + 1 < argv.length) {
      manifestPaths.push(path.resolve(argv[i + 1]))
      i += 1
    } else if (argv[i] === WRITE_MANIFEST_FLAG && i + 1 < argv.length) {
      writeManifestPath = path.resolve(argv[i + 1])
      i += 1
    }
  }
  return { rootDir, manifestPaths, writeManifestPath }
}

/**
 * Execute the static capability audit CLI and print a concise pass/fail report.
 *
 * @param {readonly string[]} [argv] - CLI arguments (defaults to `process.argv.slice(2)`).
 * @returns {number} Exit code (`0` on pass, `1` on violations).
 */
export function runCheckCapabilitiesCli(argv = process.argv.slice(CLI_ARGS_OFFSET)) {
  const { rootDir, manifestPaths, writeManifestPath } = parseCliArgs(argv)
  const result = auditCapabilities(rootDir, { manifestPaths })
  if (writeManifestPath !== null) {
    fs.mkdirSync(path.dirname(writeManifestPath), { recursive: true })
    fs.writeFileSync(
      writeManifestPath,
      `${JSON.stringify({ capabilities: result.registeredCapabilities }, null, 2)}\n`,
      'utf8',
    )
  }
  console.log(
    `[check:capabilities] Scanned ${result.fileCount} source file(s), ${result.requiredCount} required reference(s), ${result.registeredCount} registered capability ID(s).`,
  )
  if (result.violations.length === 0) {
    console.log('[check:capabilities] PASS: 0 unregistered or unanalyzable capabilities found.')
    return EXIT_OK
  }
  console.error(`[check:capabilities] FAIL: ${result.violations.length} violation(s) found:`)
  for (const violation of result.violations) {
    console.error(`  [${violation.rule}] ${violation.file} - ${violation.message}`)
  }
  return EXIT_VIOLATION
}

const isMainModule =
  process.argv[1] !== undefined &&
  path.resolve(process.argv[1]) === path.resolve(fileURLToPath(import.meta.url))

if (isMainModule) {
  process.exit(runCheckCapabilitiesCli())
}

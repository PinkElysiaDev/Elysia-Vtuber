#!/usr/bin/env node
/**
 * Hardened static AST capability consistency auditor (`check:capabilities`, `R3-N6` / `R4-N3`).
 *
 * Prevents fail-closed `UNKNOWN_CAPABILITY` regressions by verifying that:
 * 1. Every `requiredCapabilities` element across `packages/` and `plugins/` resolves via
 *    scope-aware static analysis (literals, template strings, concatenation, `const` & `let`
 *    bindings, property accesses on const objects, ternary branches, `||` / `??`, spreads,
 *    and `Object.freeze([...])`).
 * 2. Local variables bound to unanalyzable initializers (`const caps = buildCaps()`), shorthand
 *    properties referencing unanalyzable locals (`{ requiredCapabilities }`), and property
 *    accesses on non-parameter locals (`meta.requiredCapabilities`) all fail closed
 *    (`CAPABILITY/unanalyzable`) unless explicitly annotated with `check-capabilities: dynamic`.
 *    Only genuine enclosing function/method parameters (and their property accesses) count as
 *    transparent forwarding passthroughs.
 * 3. A capability ID counts as registered ONLY when passed to a **reachable**
 *    `registerCapability(...)` call using a file-local or explicitly imported catalog symbol
 *    (eliminating cross-file same-name collisions), a reachable tiered command registration
 *    (`{ requiredCapabilities, defaultTier }`), or a valid external `--manifest <path>` JSON file.
 * 4. Any missing or malformed `--manifest <path>` fails closed (`CAPABILITY/missing-manifest`).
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

const SCAN_ROOT_DIRS = ['packages', 'plugins']
const SOURCE_DIR_NAME = 'src'
const SOURCE_EXTENSIONS = new Set(['.ts', '.tsx', '.mts'])
const IGNORED_DIRS = new Set(['node_modules', 'dist', '.git', 'build', 'coverage'])
const REQUIRED_CAPABILITIES_PROP = 'requiredCapabilities'
const DEFAULT_TIER_PROP = 'defaultTier'
const ID_PROP = 'id'
const REGISTER_CAPABILITY_METHOD = 'registerCapability'
const DYNAMIC_ALLOW_MARKER = 'check-capabilities: dynamic'
const ITERATION_ARRAY_METHODS = new Set(['map', 'forEach', 'flatMap', 'filter'])
const TS_IMPORT_EXTENSIONS = ['.ts', '.tsx', '.mts', '/index.ts', '/index.tsx', '/index.mts']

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

function hasDynamicAllowComment(sourceFile, node) {
  const fullText = sourceFile.getFullText()
  const line = sourceFile.getLineAndCharacterOfPosition(node.getStart(sourceFile)).line
  const lineStart = sourceFile.getPositionOfLineAndCharacter(line, 0)
  const prevLineStart = line > 0 ? sourceFile.getPositionOfLineAndCharacter(line - 1, 0) : lineStart
  const snippet = fullText.slice(prevLineStart, node.getEnd())
  return snippet.includes(DYNAMIC_ALLOW_MARKER)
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

function getPropertyKeyName(nameNode) {
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode)) return nameNode.text
  if (ts.isNoSubstitutionTemplateLiteral(nameNode)) return nameNode.text
  return null
}

function hasExportModifier(node) {
  return Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.ExportKeyword))
}

function hasPrivateModifier(node) {
  return Boolean(node.modifiers?.some((mod) => mod.kind === ts.SyntaxKind.PrivateKeyword))
}

function readObjectProps(objLiteral) {
  const props = new Map()
  for (const prop of objLiteral.properties) {
    if (ts.isPropertyAssignment(prop)) {
      const key = getPropertyKeyName(prop.name)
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

function collectBindingPatternNames(nameNode, out) {
  if (ts.isIdentifier(nameNode)) {
    out.add(nameNode.text)
    return
  }
  if (ts.isObjectBindingPattern(nameNode) || ts.isArrayBindingPattern(nameNode)) {
    for (const element of nameNode.elements) {
      if (ts.isBindingElement(element)) {
        collectBindingPatternNames(element.name, out)
      }
    }
  }
}

function collectEnclosingParameterNames(node) {
  const params = new Set()
  let cursor = node.parent
  while (cursor !== undefined) {
    if (
      ts.isFunctionDeclaration(cursor) ||
      ts.isFunctionExpression(cursor) ||
      ts.isArrowFunction(cursor) ||
      ts.isMethodDeclaration(cursor) ||
      ts.isConstructorDeclaration(cursor)
    ) {
      for (const param of cursor.parameters) {
        collectBindingPatternNames(param.name, params)
      }
    }
    cursor = cursor.parent
  }
  return params
}

function getRootIdentifierName(expr) {
  let cursor = unwrapExpression(expr)
  while (ts.isPropertyAccessExpression(cursor) || ts.isElementAccessExpression(cursor)) {
    cursor = unwrapExpression(cursor.expression)
  }
  if (ts.isIdentifier(cursor)) return cursor.text
  if (cursor.kind === ts.SyntaxKind.ThisKeyword) return 'this'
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
  const localDeclaredNames = new Set()

  const recordBinding = (name, expr) => {
    localDeclaredNames.add(name)
    if (!varBindings.has(name)) varBindings.set(name, [])
    varBindings.get(name).push(expr)
    const obj = unwrapFrozenObject(expr)
    if (obj !== null) objectBindings.set(name, readObjectProps(obj))
    const arr = unwrapFrozenArray(expr)
    if (arr !== null) arrayBindings.set(name, arr)
  }

  const visit = (node) => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) {
      localDeclaredNames.add(node.name.text)
      if (node.initializer) {
        recordBinding(node.name.text, node.initializer)
      }
    } else if (
      ts.isBinaryExpression(node) &&
      node.operatorToken.kind === ts.SyntaxKind.EqualsToken &&
      ts.isIdentifier(node.left)
    ) {
      recordBinding(node.left.text, node.right)
    } else if (ts.isFunctionDeclaration(node) && node.name !== undefined) {
      topFunctions.set(node.name.text, node)
    }
    ts.forEachChild(node, visit)
  }
  visit(sourceFile)

  return { varBindings, objectBindings, arrayBindings, topFunctions, localDeclaredNames }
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
    const merged = new Set([...left.values, ...right.values])
    return { values: merged, isUnanalyzable: left.isUnanalyzable || right.isUnanalyzable }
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
  const exportedDecls = new Set()
  const reachableNodes = new Set()
  const privateMethodsByClass = new Map()

  for (const stmt of sourceFile.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name !== undefined) {
      topDeclMap.set(stmt.name.text, stmt)
      if (hasExportModifier(stmt)) {
        exportedDecls.add(stmt.name.text)
        reachableNodes.add(stmt)
      }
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
          if (isExported) {
            exportedDecls.add(decl.name.text)
            reachableNodes.add(decl)
          }
        } else {
          hasFunctionOnlyDecl = false
        }
      }
      if (!hasFunctionOnlyDecl || isExported) {
        reachableNodes.add(stmt)
      }
      continue
    }
    if (ts.isClassDeclaration(stmt)) {
      if (stmt.name !== undefined) {
        topDeclMap.set(stmt.name.text, stmt)
        if (hasExportModifier(stmt)) {
          exportedDecls.add(stmt.name.text)
          reachableNodes.add(stmt)
        }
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
    if (ts.isExportAssignment(stmt) || ts.isExportDeclaration(stmt)) {
      reachableNodes.add(stmt)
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
        if (target !== undefined && target !== current) {
          enqueue(target)
        }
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
      const props = readObjectProps(node)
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

function collectFileScopedCatalogs(parsedFiles, globalStrings, globalObjects) {
  const catalogsByFile = new Map()

  for (const parsed of parsedFiles) {
    const fileMap = new Map()
    for (const [name, exprs] of parsed.bindings.varBindings.entries()) {
      for (const expr of exprs) {
        const ids = extractCapabilitySpecIdsFromNode(
          expr,
          parsed.bindings,
          globalStrings,
          globalObjects,
        )
        if (ids.size > 0) {
          if (!fileMap.has(name)) fileMap.set(name, new Set())
          for (const id of ids) fileMap.get(name).add(id)
        }
      }
    }
    for (const [fnName, fnDecl] of parsed.bindings.topFunctions.entries()) {
      const ids = extractCapabilitySpecIdsFromNode(
        fnDecl,
        parsed.bindings,
        globalStrings,
        globalObjects,
      )
      if (ids.size > 0) {
        if (!fileMap.has(fnName)) fileMap.set(fnName, new Set())
        for (const id of ids) fileMap.get(fnName).add(id)
      }
    }
    catalogsByFile.set(parsed.filePath, fileMap)
  }

  return catalogsByFile
}

function resolveCatalogIdsForSymbol(
  filePath,
  symbolName,
  catalogsByFile,
  parsedByPath,
  visited = new Set(),
) {
  const visitKey = `${filePath}::${symbolName}`
  if (visited.has(visitKey)) return new Set()
  visited.add(visitKey)

  const localSet = catalogsByFile.get(filePath)?.get(symbolName)
  if (localSet !== undefined && localSet.size > 0) {
    return localSet
  }

  const parsed = parsedByPath.get(filePath)
  if (parsed === undefined) return new Set()

  const imported = parsed.imports.namedImports.get(symbolName)
  if (imported !== undefined) {
    return resolveCatalogIdsForSymbol(
      imported.sourceFile,
      imported.exportedName,
      catalogsByFile,
      parsedByPath,
      visited,
    )
  }

  const reExported = parsed.imports.reExports.get(symbolName)
  if (reExported !== undefined) {
    return resolveCatalogIdsForSymbol(
      reExported.sourceFile,
      reExported.exportedName,
      catalogsByFile,
      parsedByPath,
      visited,
    )
  }

  for (const starFile of parsed.imports.starReExportFiles) {
    const resolved = resolveCatalogIdsForSymbol(
      starFile,
      symbolName,
      catalogsByFile,
      parsedByPath,
      visited,
    )
    if (resolved.size > 0) return resolved
  }

  return new Set()
}

function collectEnclosingCollectionsForArg(callNode, argIdentName) {
  const collectionNames = new Set()
  let cursor = callNode.parent
  while (cursor !== undefined) {
    if (ts.isForOfStatement(cursor) && ts.isVariableDeclarationList(cursor.initializer)) {
      const decl = cursor.initializer.declarations[0]
      if (decl && ts.isIdentifier(decl.name) && decl.name.text === argIdentName) {
        const expr = unwrapExpression(cursor.expression)
        if (ts.isIdentifier(expr)) collectionNames.add(expr.text)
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
      if (ts.isIdentifier(target)) collectionNames.add(target.text)
    }
    cursor = cursor.parent
  }
  return collectionNames
}

function collectTransitiveCollectionSources(seedNames, reachability) {
  const resolvedNames = new Set(seedNames)
  const queue = [...seedNames]
  const paramIndexToFn = new Map()
  const fnDeclsByName = new Map()

  const addSource = (candidateName) => {
    if (!resolvedNames.has(candidateName)) {
      resolvedNames.add(candidateName)
      queue.push(candidateName)
    }
  }

  const collectRefsFromExpr = (rawExpr) => {
    const expr = unwrapExpression(rawExpr)
    if (ts.isIdentifier(expr)) {
      addSource(expr.text)
      return
    }
    if (ts.isCallExpression(expr)) {
      const callee = unwrapExpression(expr.expression)
      if (ts.isIdentifier(callee)) {
        addSource(callee.text)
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
    const name = queue.pop()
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

    visitReachableAst(reachability, (node) => {
      if (
        ts.isVariableDeclaration(node) &&
        ts.isIdentifier(node.name) &&
        node.name.text === name &&
        node.initializer
      ) {
        collectRefsFromExpr(node.initializer)
      }
      if (
        ts.isCallExpression(node) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === name &&
        node.expression.name.text === 'push'
      ) {
        for (const arg of node.arguments) {
          collectRefsFromExpr(ts.isSpreadElement(arg) ? arg.expression : arg)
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
            if (argExpr !== undefined) {
              collectRefsFromExpr(argExpr)
            }
          }
        }
      }
    })
  }

  return resolvedNames
}

function tryResolveLocalObjectArrayProp(propAccess, bindings) {
  if (!ts.isIdentifier(propAccess.expression)) return null
  const objProps = bindings.objectBindings.get(propAccess.expression.text)
  const propExpr = objProps?.get(propAccess.name.text)
  return propExpr ? unwrapFrozenArray(propExpr) : null
}

function isTransparentParameterForwarding(target, expr, bindings) {
  const enclosingParams = collectEnclosingParameterNames(expr)
  if (ts.isIdentifier(target)) {
    // Only treat as transparent passthrough if it is a genuine enclosing function parameter
    // and NOT shadowed by an unanalyzable local variable initializer in this file.
    return enclosingParams.has(target.text) && !bindings.varBindings.has(target.text)
  }
  if (ts.isPropertyAccessExpression(target)) {
    const rootName = getRootIdentifierName(target)
    if (rootName === null) return false
    if (rootName === 'this') return false
    return enclosingParams.has(rootName) && !bindings.varBindings.has(rootName)
  }
  return false
}

function extractRequiredCapabilities(
  expr,
  sourceFile,
  relFile,
  bindings,
  globalStrings,
  globalObjects,
) {
  const target = unwrapExpression(expr)
  const line = getNodeLine(sourceFile, expr)
  let arrayNode = unwrapFrozenArray(target)

  if (arrayNode === null && ts.isIdentifier(target)) {
    const resolvedArray = bindings.arrayBindings.get(target.text)
    if (resolvedArray !== undefined) {
      arrayNode = resolvedArray
    } else if (isTransparentParameterForwarding(target, expr, bindings)) {
      return { capabilities: [], unanalyzable: [] }
    }
  } else if (arrayNode === null && ts.isPropertyAccessExpression(target)) {
    const resolvedPropArray = tryResolveLocalObjectArrayProp(target, bindings)
    if (resolvedPropArray !== null) {
      arrayNode = resolvedPropArray
    } else if (isTransparentParameterForwarding(target, expr, bindings)) {
      return { capabilities: [], unanalyzable: [] }
    }
  }

  if (arrayNode === null) {
    if (hasDynamicAllowComment(sourceFile, expr)) {
      return { capabilities: [], unanalyzable: [] }
    }
    return {
      capabilities: [],
      unanalyzable: [{ file: relFile, line, snippet: expr.getText(sourceFile) }],
    }
  }

  const capabilities = []
  const unanalyzable = []

  const inspectElement = (element) => {
    if (ts.isSpreadElement(element)) {
      const spreadTarget = unwrapExpression(element.expression)
      const spreadArray =
        unwrapFrozenArray(spreadTarget) ??
        (ts.isIdentifier(spreadTarget)
          ? (bindings.arrayBindings.get(spreadTarget.text) ?? null)
          : ts.isPropertyAccessExpression(spreadTarget)
            ? tryResolveLocalObjectArrayProp(spreadTarget, bindings)
            : null)
      if (spreadArray !== null) {
        for (const innerEl of spreadArray.elements) inspectElement(innerEl)
        return
      }
      const isParamFallbackSpread =
        ts.isBinaryExpression(spreadTarget) &&
        (spreadTarget.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken ||
          spreadTarget.operatorToken.kind === ts.SyntaxKind.BarBarToken) &&
        isTransparentParameterForwarding(unwrapExpression(spreadTarget.left), element, bindings)
      if (
        isTransparentParameterForwarding(spreadTarget, element, bindings) ||
        isParamFallbackSpread ||
        hasDynamicAllowComment(sourceFile, element) ||
        hasDynamicAllowComment(sourceFile, expr)
      ) {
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
      if (hasDynamicAllowComment(sourceFile, element) || hasDynamicAllowComment(sourceFile, expr)) {
        return
      }
      unanalyzable.push({ file: relFile, line, snippet: element.getText(sourceFile) })
    }
  }

  for (const element of arrayNode.elements) {
    inspectElement(element)
  }

  return { capabilities, unanalyzable }
}

function collectCapabilitiesFromFile(
  parsedFile,
  globalStrings,
  globalObjects,
  catalogsByFile,
  parsedByPath,
  required,
  unanalyzable,
  registered,
) {
  const { filePath, sourceFile, relFile, bindings, reachability } = parsedFile

  // 1. Collect all `requiredCapabilities` declarations across the file.
  const scanRequired = (node) => {
    if (ts.isObjectLiteralExpression(node)) {
      const props = readObjectProps(node)
      const requiredCapsExpr = props.get(REQUIRED_CAPABILITIES_PROP)
      if (requiredCapsExpr !== undefined) {
        const extracted = extractRequiredCapabilities(
          requiredCapsExpr,
          sourceFile,
          relFile,
          bindings,
          globalStrings,
          globalObjects,
        )
        const line = getNodeLine(sourceFile, requiredCapsExpr)
        for (const cap of extracted.capabilities) {
          required.push({ capability: cap, file: relFile, line })
        }
        for (const bad of extracted.unanalyzable) {
          unanalyzable.push(bad)
        }
      }
    }
    ts.forEachChild(node, scanRequired)
  }
  scanRequired(sourceFile)

  // 2. Collect ONLY reachable registrations (direct registerCapability calls, file-scoped or
  //    explicitly imported catalog symbols, or reachable tiered command registrations).
  visitReachableAst(reachability, (node) => {
    if (ts.isCallExpression(node)) {
      const callee = unwrapExpression(node.expression)
      if (
        ts.isPropertyAccessExpression(callee) &&
        callee.name.text === REGISTER_CAPABILITY_METHOD &&
        node.arguments[0] !== undefined
      ) {
        const arg = unwrapExpression(node.arguments[0])
        if (ts.isObjectLiteralExpression(arg)) {
          const idExpr = readObjectProps(arg).get(ID_PROP)
          if (idExpr !== undefined) {
            const evaluated = tryEvalStringSet(idExpr, bindings, globalStrings, globalObjects)
            for (const idVal of evaluated.values) {
              if (idVal.length > 0) registered.add(idVal)
            }
          }
        } else if (ts.isIdentifier(arg)) {
          const directCatalog = resolveCatalogIdsForSymbol(
            filePath,
            arg.text,
            catalogsByFile,
            parsedByPath,
          )
          for (const id of directCatalog) registered.add(id)

          const seedCollections = collectEnclosingCollectionsForArg(node, arg.text)
          const tracedSources = collectTransitiveCollectionSources(seedCollections, reachability)
          for (const sourceName of tracedSources) {
            const specs = resolveCatalogIdsForSymbol(
              filePath,
              sourceName,
              catalogsByFile,
              parsedByPath,
            )
            for (const id of specs) registered.add(id)
          }
        }
      }
    }

    if (ts.isObjectLiteralExpression(node)) {
      const props = readObjectProps(node)
      const defaultTierExpr = props.get(DEFAULT_TIER_PROP)
      const requiredCapsExpr = props.get(REQUIRED_CAPABILITIES_PROP)
      if (defaultTierExpr !== undefined && requiredCapsExpr !== undefined) {
        const extracted = extractRequiredCapabilities(
          requiredCapsExpr,
          sourceFile,
          relFile,
          bindings,
          globalStrings,
          globalObjects,
        )
        for (const cap of extracted.capabilities) {
          registered.add(cap)
        }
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
      ts.ScriptKind.TS,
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
  const catalogsByFile = collectFileScopedCatalogs(parsedFiles, globalStrings, globalObjects)
  const required = []
  const unanalyzable = []
  const { externalRegistered, manifestViolations } = loadExternalManifestCapabilities(
    options.manifestPaths ?? [],
    rootDir,
  )
  const registered = new Set(externalRegistered)

  for (const parsedFile of parsedFiles) {
    collectCapabilitiesFromFile(
      parsedFile,
      globalStrings,
      globalObjects,
      catalogsByFile,
      parsedByPath,
      required,
      unanalyzable,
      registered,
    )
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

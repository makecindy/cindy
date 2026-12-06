#!/usr/bin/env node
// check-test-hygiene.mjs — 单测性能与价值的静态门禁（engineering-conventions.md §3.2）。
//
// 跑：node scripts/check-test-hygiene.mjs            检查（CI 阻断）
//     node scripts/check-test-hygiene.mjs --update   把基线收紧到当前计数（只降不升）
//
// 以下五条单测规则按基线计数，结果与机器快慢无关：
//   reset-modules    每次 vi.resetModules() 都会让后续 import 重新求值整条模块链。
//                    codexProxyHost.test.ts 逐用例重置时 285 条用例耗时 105s，不重置只要 7s。
//                    新增调用必须在上一行写 `// reset-modules: <被隔离的模块状态>`。
//                    beforeEach/afterEach 及其准备、清理 helper 不接受理由豁免。
//   real-wait        单测里 ≥100ms 的真实 setTimeout / sleep 既拖慢 CI 又制造时序抖动；
//                    改用 vi.useFakeTimers() 或等待真实事件。确需真实等待时上一行写
//                    `// real-wait: <原因>`。已切换为 fake timers 的区间不计。
//   short-real-wait  单测里 10ms–99ms 的真实 setTimeout / sleep 同样会制造时序竞态（尤其
//                    混用 Date.now() mock 与真实短定时器时）；改用 vi.useFakeTimers() 或
//                    显式事件/Promise gate。确需真实等待时上一行写 `// real-wait: <原因>`。
//   source-read      普通单测读取生产源码文本做字面量断言。这类静态契约只能进对应包的
//                    guard tier（scripts/test-workspaces.config.mjs），不接受理由豁免。
//   non-bigint-inode 单测调用 fs.stat*/lstat*/fstat* 未显式传 `{ bigint: true }` 却读取
//                    `.ino`。Windows NTFS 64 位 inode 会丢失 Number 精度，不接受理由豁免。
//
// 存量计数与已跟踪规则清单记在 scripts/test-hygiene-baseline.json，只允许减少：某文件的
// 计数超过基线、或基线外的文件出现未豁免的命中，都会失败。门禁对照可信 Git 基准拒绝已跟踪
// 规则的基线上调，手改 JSON 与 `--update` 均不能绕过；仅在基准提交还没有基线文件、或首次
// 引入基准尚未登记的新规则时，才允许为该新规则登记当前实际存量。
// 另查 apps/host 下的测试、脚本和夹具：按名称或路径结束进程直接报错，不可加入基线。

import { existsSync, readdirSync, readFileSync, realpathSync, writeFileSync } from 'node:fs';
import { execFileSync } from 'node:child_process';
import path from 'node:path';
import { createRequire } from 'node:module';
import process from 'node:process';
import { fileURLToPath, pathToFileURL } from 'node:url';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_REL = 'scripts/test-hygiene-baseline.json';
const BASELINE_PATH = path.join(ROOT, BASELINE_REL);
const SCAN_ROOTS = ['apps', 'packages', 'scripts'];
const SKIP_DIRS = new Set(['node_modules', 'dist', 'out', 'build', 'coverage', '.vite', '.expo', '.turbo']);
export const TEST_FILE = /\.(?:test|spec)\.[cm]?[jt]sx?$/;
const NON_UNIT_TEST = /(?:^|[-.])(?:integration|e2e|git-integration)\.(?:test|spec)\.|\.bench\./;
export const LEGACY_RULES = ['resetModules', 'realWaits', 'sourceReads'];
export const RULES = ['resetModules', 'realWaits', 'shortRealWaits', 'sourceReads', 'nonBigintInode'];
const SHORT_REAL_WAIT_MIN_MS = 10;
const REAL_WAIT_MIN_MS = 100;
const REAL_WAIT_NAMES = new Set(['sleep', 'delay', 'wait', 'waitMs', 'pause']);
// These exact root-runner suites own cross-file contracts that cannot execute
// the full application in node:test. New scripts tests receive no exemption.
const ROOT_SOURCE_CONTRACTS = new Map([
  // TS brand identity and executable/userData names mirrored by build scripts.
  ['scripts/__tests__/brand-identity-sync.test.mjs', 'cross-runtime brand identity'],
  // Documented commands, required CI gates and locale-aware QA artifact wiring.
  ['scripts/__tests__/dev-docs-contract.test.mjs', 'developer/CI and QA artifact contracts'],
  // Design inventory must agree with production entry points and shared matchers.
  ['scripts/__tests__/design-inventory.test.mjs', 'design inventory cross-file contracts'],
  // Locale declarations and diagnostic prose implement the terminology policy.
  ['scripts/__tests__/glossary-rules.test.mjs', 'locale and terminology policy contracts'],
  // Approved design exceptions are bound to exact production declarations.
  ['scripts/__tests__/hardcoded-color-audit.test.mjs', 'design exemption and CI contracts'],
  // Dev startup must prepare every supported Agent runtime before it can launch.
  ['scripts/__tests__/ensure-agent-binaries.test.mjs', 'runtime preparation startup wiring'],
  // Restart scripts and app bootstrap must agree on isolation/process boundaries.
  ['scripts/__tests__/restart-desktop-remote.test.mjs', 'restart and bootstrap isolation contracts'],
  // The Host's serve entry injects the Skill projection owner-commit refusal (release table row 25, 25b).
  ['scripts/__tests__/host-skill-projection-owner.test.mjs', 'Host projection owner-commit injection'],
  // Host hands maker-core engines only dependency keys maker-core reads (spreads escape tsc's excess-key check).
  ['scripts/__tests__/host-agent-deps-contract.test.mjs', 'Host engine wiring and maker-core dependency keys'],
  // Every path the Host's server.mjs answers outside the service gate is classified for a desktop hold.
  ['scripts/__tests__/host-server-hold-classification.test.mjs', 'Host server paths classified for a desktop hold'],
  // Packaged notice generation and both application entry points must stay wired.
  ['scripts/__tests__/third-party-notices.test.mjs', 'cross-platform bundled license contracts'],
]);
// This explicit DB-tier suite uses frozen companion bytes as input to real
// hash/manifest repair, not source-spelling assertions. Keep reload/wait checks.
const DB_SOURCE_INPUTS = new Set([
  'apps/desktop/src/main/localDb/__tests__/migrationCompatibility.test.ts',
]);
// Reuse Desktop's declared parser to locate test/hook callbacks and local helpers.
// No type checking or module loading is needed.
const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));
let typescript;

function parseTestSource(ts, code) {
  const tsx = ts.createSourceFile('test.tsx', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TSX);
  if (tsx.parseDiagnostics.length === 0) return tsx;
  const plain = ts.createSourceFile('test.ts', code, ts.ScriptTarget.Latest, true, ts.ScriptKind.TS);
  return plain.parseDiagnostics.length < tsx.parseDiagnostics.length ? plain : tsx;
}

/** Replace comments with spaces (keeping newlines) so matches ignore commented-out code. */
export function stripComments(source) {
  let out = '';
  let i = 0;
  let quote = null;
  while (i < source.length) {
    const ch = source[i];
    const next = source[i + 1];
    if (quote) {
      out += ch;
      if (ch === '\\') { out += next ?? ''; i += 2; continue; }
      if (ch === quote) quote = null;
      i += 1;
      continue;
    }
    if (ch === '/' && next === '/') {
      while (i < source.length && source[i] !== '\n') { out += ' '; i += 1; }
      continue;
    }
    if (ch === '/' && next === '*') {
      while (i < source.length && !(source[i] === '*' && source[i + 1] === '/')) {
        out += source[i] === '\n' ? '\n' : ' ';
        i += 1;
      }
      out += '  ';
      i += 2;
      continue;
    }
    if (ch === '"' || ch === "'" || ch === '`') quote = ch;
    out += ch;
    i += 1;
  }
  return out;
}

function lineOf(text, index) {
  let line = 0;
  for (let i = 0; i < index; i += 1) if (text.charCodeAt(i) === 10) line += 1;
  return line;
}

/** True when the closest non-blank line above `line` carries `// <marker>: <reason>`. */
function hasJustification(lines, line, marker) {
  for (let i = line - 1; i >= 0; i -= 1) {
    const text = lines[i].trim();
    if (text === '') continue;
    return new RegExp(`//\\s*${marker}:\\s*\\S`).test(text);
  }
  return false;
}

/** A per-test hook cannot turn repeated module loading into an exemption. */
function countModuleResets(code, lines) {
  if (!/\bresetModules\b/.test(code)) return 0;
  const ts = typescript ??= requireDesktop('typescript');
  const source = parseTestSource(ts, code);
  const nodeScopes = new WeakMap();
  const calls = [];
  const writes = new Map();
  const isFunction = node => ts.isFunctionLike(node) && Boolean(node.body);
  function declare(name, declaration, scope) {
    if (ts.isIdentifier(name)) scope.bindings.set(name.text, declaration);
    else for (const element of name.elements) {
      if (ts.isBindingElement(element)) declare(element.name, element, scope);
    }
  }
  function collect(node, scope) {
    if (ts.isFunctionDeclaration(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isSourceFile(node) || ts.isBlock(node) || isFunction(node)) {
      scope = { parent: scope, bindings: new Map() };
    }
    nodeScopes.set(node, scope);
    if (isFunction(node)) {
      if (node.name && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node))) scope.bindings.set(node.name.text, node);
      for (const parameter of node.parameters) declare(parameter.name, parameter, scope);
    }
    if (ts.isVariableDeclaration(node)) declare(node.name, node, scope);
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, child => collect(child, scope));
  }
  collect(source, null);
  function binding(identifier) {
    for (let scope = nodeScopes.get(identifier); scope; scope = scope.parent) {
      if (scope.bindings.has(identifier.text)) return scope.bindings.get(identifier.text);
    }
    return null;
  }
  function unwrap(node) {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
    return node;
  }
  function propertyName(node) {
    return node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : null;
  }
  function recordWrite(target, expression, property = null) {
    target = unwrap(target);
    if (ts.isIdentifier(target)) {
      const bound = binding(target);
      if (bound) {
        if (!writes.has(bound)) writes.set(bound, []);
        writes.get(bound).push({ expression, property });
      }
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const member of target.properties) {
        if (ts.isShorthandPropertyAssignment(member)) recordWrite(member.name, expression, member.name.text);
        else if (ts.isPropertyAssignment(member)) recordWrite(member.initializer, expression, propertyName(member.name));
      }
    }
  }
  function collectWrites(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) recordWrite(node.left, node.right);
    ts.forEachChild(node, collectWrites);
  }
  collectWrites(source);
  function importedFromVitest(bound) {
    let declaration = bound;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    return declaration && !declaration.importClause?.isTypeOnly && !bound.isTypeOnly
      && ts.isStringLiteral(declaration.moduleSpecifier) && declaration.moduleSpecifier.text === 'vitest';
  }
  function propertyMatches(expression, property, kind, seen) {
    if (kind === 'mock' && /^(?:vi|vitest)$/.test(property)) return matches(expression, 'namespace', seen);
    if (kind === 'reset' && property === 'resetModules') return matches(expression, 'mock', seen);
    if (kind === 'hook' && /^(?:beforeEach|afterEach)$/.test(property)) return matches(expression, 'namespace', seen);
    return false;
  }
  function boundMatches(bound, kind, seen) {
    if (!bound || seen.has(bound)) return false;
    seen = new Set(seen).add(bound);
    if (importedFromVitest(bound)) {
      if (kind === 'namespace') return ts.isNamespaceImport(bound);
      if (ts.isImportSpecifier(bound)) {
        const name = bound.propertyName?.text ?? bound.name.text;
        return kind === 'mock' && /^(?:vi|vitest)$/.test(name)
          || kind === 'hook' && /^(?:beforeEach|afterEach)$/.test(name);
      }
    }
    if (ts.isBindingElement(bound) && ts.isObjectBindingPattern(bound.parent) && !bound.dotDotDotToken) {
      const property = propertyName(bound.propertyName ?? bound.name);
      const owner = bound.parent.parent;
      if (kind === 'mock' && /^(?:vi|vitest)$/.test(property) && boundMatches(owner, 'namespace', seen)
        || kind === 'reset' && property === 'resetModules' && boundMatches(owner, 'mock', seen)
        || kind === 'hook' && /^(?:beforeEach|afterEach)$/.test(property) && boundMatches(owner, 'namespace', seen)) return true;
    }
    if (ts.isVariableDeclaration(bound) && bound.initializer && matches(bound.initializer, kind, seen)) return true;
    // Follow only local static aliases, not arbitrary returned objects or callbacks.
    return (writes.get(bound) ?? []).some(write => write.property
      ? propertyMatches(write.expression, write.property, kind, seen) : matches(write.expression, kind, seen));
  }
  function matches(node, kind, seen = new Set()) {
    node = unwrap(node);
    if (ts.isIdentifier(node)) {
      const bound = binding(node);
      if (bound) return boundMatches(bound, kind, seen);
      return kind === 'mock' && /^(?:vi|vitest)$/.test(node.text)
        || kind === 'hook' && /^(?:beforeEach|afterEach)$/.test(node.text);
    }
    if (ts.isPropertyAccessExpression(node)) return propertyMatches(node.expression, node.name.text, kind, seen);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression)) return propertyMatches(node.expression, node.argumentExpression.text, kind, seen);
    return false;
  }
  function resolveHelper(node, seen = new Set()) {
    node = unwrap(node);
    if (isFunction(node)) return node;
    if (!ts.isIdentifier(node)) return null;
    const bound = binding(node);
    if (!bound || seen.has(bound)) return null;
    seen = new Set(seen).add(bound);
    if (isFunction(bound)) return bound;
    if (ts.isVariableDeclaration(bound) && bound.initializer) {
      const helper = resolveHelper(bound.initializer, seen);
      if (helper) return helper;
    }
    for (const write of writes.get(bound) ?? []) {
      if (!write.property) {
        const helper = resolveHelper(write.expression, seen);
        if (helper) return helper;
      }
    }
    return null;
  }
  const resets = new Map(calls.filter(call => matches(call.expression, 'reset')).map(call => [call.getStart(source), call]));
  const hooks = calls.filter(call => matches(call.expression, 'hook')).flatMap(call => [...call.arguments]);
  const perTest = new Set();
  const visitedFunctions = new Set();
  function visitFunction(node) {
    if (!node || visitedFunctions.has(node)) return;
    visitedFunctions.add(node);
    if (node.body) visit(node.body);
  }
  function visit(node) {
    // Defining or storing a restart callback is not a per-test reload. Only
    // follow an actual local call, or the callback registered with a hook.
    if (isFunction(node)) return;
    if (ts.isCallExpression(node)) {
      const expression = node.expression;
      if (matches(expression, 'reset')) perTest.add(node.getStart(source));
      visitFunction(resolveHelper(expression));
    }
    ts.forEachChild(node, visit);
  }
  for (const hook of hooks) {
    if (matches(hook, 'reset')) {
      resets.set(hook.getStart(source), hook);
      perTest.add(hook.getStart(source));
    } else visitFunction(resolveHelper(hook));
  }
  return [...resets.keys()].filter(index => perTest.has(index)
    || !hasJustification(lines, lineOf(code, index), 'reset-modules')).length;
}

/** Mask string contents while preserving line numbers and call-site punctuation. */
function maskStrings(source) {
  let out = '';
  let quote = null;
  let escaped = false;
  for (const ch of source) {
    if (quote) {
      if (escaped) {
        escaped = false;
        out += ch === '\n' ? '\n' : ' ';
      } else if (ch === '\\') {
        escaped = true;
        out += ' ';
      } else if (ch === quote) {
        quote = null;
        out += ch;
      } else {
        out += ch === '\n' ? '\n' : ' ';
      }
      continue;
    }
    if (ch === '"' || ch === "'" || ch === String.fromCharCode(96)) {
      quote = ch;
      out += ch;
    } else {
      out += ch;
    }
  }
  return out;
}

function staticWaitCalls(code) {
  if (!/\bsetTimeout\b|\b(?:sleep|delay|wait|waitMs|pause)\s*\(|(?:node:)?timers\/promises/.test(code)) return [];
  const ts = typescript ??= requireDesktop('typescript');
  const source = parseTestSource(ts, code);
  const nodeScopes = new WeakMap();
  const calls = [];
  const promiseTimerNames = new Set();
  const isFunction = node => ts.isFunctionLike(node) && Boolean(node.body);
  function declare(name, declaration, scope) {
    if (ts.isIdentifier(name)) scope.bindings.set(name.text, declaration);
    else for (const element of name.elements) {
      if (ts.isBindingElement(element)) declare(element.name, element, scope);
    }
  }
  function isPromiseTimerImport(bound) {
    let declaration = bound;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    return declaration && ts.isStringLiteral(declaration.moduleSpecifier)
      && /^(?:node:)?timers\/promises$/.test(declaration.moduleSpecifier.text);
  }
  function collect(node, scope) {
    if (ts.isFunctionDeclaration(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isSourceFile(node) || ts.isBlock(node) || isFunction(node)) scope = { parent: scope, bindings: new Map() };
    nodeScopes.set(node, scope);
    if (isFunction(node)) {
      for (const parameter of node.parameters) {
        declare(parameter.name, parameter, scope);
      }
    }
    if (ts.isVariableDeclaration(node)) declare(node.name, node, scope);
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node) && node.name) {
      scope.bindings.set(node.name.text, node);
      if (ts.isImportSpecifier(node) && (node.propertyName?.text ?? node.name.text) === 'setTimeout'
        && isPromiseTimerImport(node)) promiseTimerNames.add(node.name.text);
    }
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, child => collect(child, scope));
  }
  collect(source, null);
  function binding(identifier) {
    for (let scope = nodeScopes.get(identifier); scope; scope = scope.parent) {
      if (scope.bindings.has(identifier.text)) return scope.bindings.get(identifier.text);
    }
    return null;
  }
  function unwrap(node) {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
    return node;
  }
  const isConst = node => ts.isVariableDeclaration(node) && (node.parent.flags & ts.NodeFlags.Const);
  function callbackTimerImport(bound) {
    let declaration = bound;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    return declaration && !declaration.importClause?.isTypeOnly && !bound.isTypeOnly
      && ts.isStringLiteral(declaration.moduleSpecifier) && /^(?:node:)?timers$/.test(declaration.moduleSpecifier.text);
  }
  function timerObject(node, seen = new Set()) {
    node = unwrap(node);
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'default'
      && timerObject(node.expression, seen) === 'native') return 'native';
    if (!ts.isIdentifier(node)) return null;
    const bound = binding(node);
    if (!bound) return /^(?:globalThis|global|window|self)$/.test(node.text) ? 'global' : null;
    if ((ts.isNamespaceImport(bound) || ts.isImportClause(bound)) && callbackTimerImport(bound)) return 'native';
    if (seen.has(bound) || !isConst(bound) || !bound.initializer) return null;
    return timerObject(bound.initializer, new Set(seen).add(bound));
  }
  // Immutable local aliases capture the timer function, not the later global
  // clock state. Follow that capture through aliases, while respecting shadows.
  function callbackTimer(node, clockIndex, seen = new Set()) {
    node = unwrap(node);
    const property = ts.isPropertyAccessExpression(node) ? node.name.text
      : ts.isElementAccessExpression(node) && ts.isStringLiteral(node.argumentExpression) ? node.argumentExpression.text : null;
    if (property === 'setTimeout') {
      const owner = timerObject(node.expression);
      if (owner) return { clockIndex: owner === 'native' ? 0 : clockIndex };
    }
    if (!ts.isIdentifier(node)) return null;
    const bound = binding(node);
    if (!bound) return node.text === 'setTimeout' ? { clockIndex } : null;
    if (seen.has(bound)) return null;
    seen = new Set(seen).add(bound);
    if (isConst(bound) && bound.initializer) return callbackTimer(bound.initializer, bound.initializer.getStart(source), seen);
    if (ts.isBindingElement(bound) && ts.isObjectBindingPattern(bound.parent) && !bound.dotDotDotToken) {
      const name = bound.propertyName ?? bound.name;
      const owner = bound.parent.parent;
      if ((ts.isIdentifier(name) || ts.isStringLiteral(name)) && name.text === 'setTimeout'
        && isConst(owner) && owner.initializer) {
        const object = timerObject(owner.initializer);
        if (object) return { clockIndex: object === 'native' ? 0 : owner.initializer.getStart(source) };
      }
    }
    // Builtin callback timers retain native bindings under Vitest's global fake clock.
    if (ts.isImportSpecifier(bound) && (bound.propertyName?.text ?? bound.name.text) === 'setTimeout'
      && callbackTimerImport(bound)) return { clockIndex: 0 };
    return null;
  }
  function promiseTimerNamespace(node, seen = new Set()) {
    if (!ts.isIdentifier(node) || seen.has(node)) return false;
    seen.add(node);
    const bound = binding(node);
    if (bound && ts.isVariableDeclaration(bound) && bound.initializer) return promiseTimerNamespace(bound.initializer, seen);
    return bound && (ts.isNamespaceImport(bound) || ts.isImportClause(bound)) && isPromiseTimerImport(bound);
  }
  function isPromiseTimer(node, seen = new Set()) {
    if (seen.has(node)) return false;
    seen.add(node);
    if (ts.isPropertyAccessExpression(node)) return node.name.text === 'setTimeout' && promiseTimerNamespace(node.expression);
    if (!ts.isIdentifier(node)) return false;
    const bound = binding(node);
    if (bound && ts.isVariableDeclaration(bound) && bound.initializer) return isPromiseTimer(bound.initializer, seen);
    return bound && ts.isImportSpecifier(bound) && (bound.propertyName?.text ?? bound.name.text) === 'setTimeout'
      && isPromiseTimerImport(bound);
  }
  function number(node, parameters = new Map(), seen = new Set()) {
    if (!node || seen.has(node)) return undefined;
    seen = new Set(seen).add(node);
    if (ts.isNumericLiteral(node)) return Number(node.text.replaceAll('_', ''));
    if (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) return number(node.expression, parameters, seen);
    if (ts.isIdentifier(node)) {
      const bound = binding(node);
      if (!bound) return undefined;
      if (parameters.has(bound)) return parameters.get(bound);
      if (ts.isVariableDeclaration(bound) && (bound.parent.flags & ts.NodeFlags.Const)) return number(bound.initializer, parameters, seen);
      return undefined;
    }
    if (ts.isPrefixUnaryExpression(node)) {
      const value = number(node.operand, parameters, seen);
      if (node.operator === ts.SyntaxKind.MinusToken) return -value;
      if (node.operator === ts.SyntaxKind.PlusToken) return value;
    }
    if (ts.isBinaryExpression(node)) {
      const left = number(node.left, parameters, seen);
      const right = number(node.right, parameters, seen);
      if (left === undefined || right === undefined) return undefined;
      switch (node.operatorToken.kind) {
        case ts.SyntaxKind.PlusToken: return left + right;
        case ts.SyntaxKind.MinusToken: return left - right;
        case ts.SyntaxKind.AsteriskToken: return left * right;
        case ts.SyntaxKind.SlashToken: return left / right;
      }
    }
    return undefined;
  }
  // Recognize direct local wrappers returning a timeout or Promise containing
  // one. Do not follow arbitrary control flow, callbacks or external helpers.
  function wrapperTimer(fn) {
    if (!fn?.body) return null;
    const timerCall = node => {
      if (!node || !ts.isCallExpression(node)) return null;
      if (callbackTimer(node.expression)) return { call: node, kind: 'callback' };
      if (isPromiseTimer(node.expression)) return { call: node, kind: 'promise' };
      return null;
    };
    const body = ts.isBlock(fn.body)
      ? fn.body.statements.find(ts.isReturnStatement)?.expression : fn.body;
    if (!body && !ts.isBlock(fn.body)) return null;
    const direct = timerCall(body);
    if (direct) return direct;
    const promiseTimer = node => {
      if (!node || !ts.isNewExpression(node) || node.expression.getText(source) !== 'Promise') return null;
      const executor = node.arguments?.[0];
      if (!executor || !isFunction(executor)) return null;
      const candidates = ts.isBlock(executor.body) ? executor.body.statements.map(statement => statement.expression) : [executor.body];
      return candidates.map(timerCall).find(Boolean) ?? null;
    };
    const directPromise = promiseTimer(body);
    if (directPromise) return directPromise;
    if (!ts.isBlock(fn.body)) return null;
    // A common async wrapper awaits a timer in an expression statement rather
    // than returning it. Follow only awaits in this wrapper body, never nested
    // functions, and let the outer call map its parameter to the timer delay.
    let awaited = null;
    const visit = node => {
      if (awaited || isFunction(node)) return;
      if (ts.isAwaitExpression(node)) {
        awaited = timerCall(node.expression) ?? promiseTimer(node.expression);
        if (awaited) return;
      }
      ts.forEachChild(node, visit);
    };
    visit(fn.body);
    return awaited;
  }
  const waits = [];
  for (const call of calls) {
    const name = ts.isIdentifier(call.expression) ? call.expression.text
      : ts.isPropertyAccessExpression(call.expression) ? call.expression.name.text : '';
    let duration;
    let clockIndex;
    const callback = callbackTimer(call.expression);
    const promiseTimer = isPromiseTimer(call.expression);
    const shadowedPromiseTimer = ts.isIdentifier(call.expression) && promiseTimerNames.has(name) && !promiseTimer;
    if (promiseTimer) duration = number(call.arguments[0]);
    else if (callback) {
      duration = number(call.arguments[1]);
      clockIndex = callback.clockIndex;
    }
    // Generic wait names are only meaningful as direct local calls. A method
    // such as meter.pause(1_000) is ordinary domain data, not a real wait.
    else if (ts.isIdentifier(call.expression) && REAL_WAIT_NAMES.has(name) && !shadowedPromiseTimer) duration = number(call.arguments[0]);
    else {
      if (!ts.isIdentifier(call.expression)) continue;
      const bound = binding(call.expression);
      const fn = bound && ts.isVariableDeclaration(bound) ? bound.initializer : bound;
      if (!fn || !isFunction(fn)) continue;
      const timerInfo = wrapperTimer(fn);
      if (!timerInfo) continue;
      const timer = timerInfo.call;
      const delayArgument = timerInfo.kind === 'promise' ? 0 : 1;
      const parameters = new Map(fn.parameters.map((parameter, index) => [parameter, number(call.arguments[index] ?? parameter.initializer)]));
      // Constant waits inside a helper are already counted at their own site.
      if (number(timer.arguments[delayArgument]) !== undefined) continue;
      duration = number(timer.arguments[delayArgument], parameters);
      if (timerInfo.kind === 'callback') clockIndex = callbackTimer(timer.expression).clockIndex;
      // A wrapper-local capture executes when the wrapper is called.
      if (clockIndex >= fn.getStart(source) && clockIndex < fn.end) clockIndex = undefined;
    }
    if (Number.isFinite(duration)) waits.push({ index: call.getStart(source), duration, clockIndex });
  }
  return waits;
}

function staticPropertyName(ts, node, unwrapExpr) {
  if (!node) return null;
  if (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) return node.text;
  if (ts.isComputedPropertyName(node)) {
    const expr = unwrapExpr(node.expression);
    return expr && ts.isStringLiteralLike(expr) ? expr.text : null;
  }
  return null;
}

// Single-owner last-write-wins resolver for static object-literal options bags
// (reused by both `toFake` and `bigint` checks). A spread, dynamic computed
// key, or accessor/method on the key resets state to `unknown`; any subsequent
// explicit property assignment for `keyName` overwrites it back to `known`.
function resolveObjectLiteralProperty(ts, objectLiteral, keyName, unwrapExpr) {
  let state = { kind: 'absent' };
  for (const prop of objectLiteral.properties) {
    if (ts.isSpreadAssignment(prop)) {
      state = { kind: 'unknown' };
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      if (prop.name.text === keyName) state = { kind: 'known', expression: prop.name };
      continue;
    }
    const key = staticPropertyName(ts, prop.name, unwrapExpr);
    if (key === null) {
      state = { kind: 'unknown' };
      continue;
    }
    if (key !== keyName) continue;
    if (ts.isPropertyAssignment(prop)) state = { kind: 'known', expression: prop.initializer };
    else state = { kind: 'unknown' };
  }
  return state;
}

function timerScopes(code, timerEvents) {
  const ts = typescript ??= requireDesktop('typescript');
  const source = parseTestSource(ts, code);
  const scopes = [];
  const nodeScopes = new WeakMap();
  const callbackKinds = new WeakMap();
  const registeredHelpers = [];
  const calls = [];
  const functions = [];
  const writes = new Map();
  const isFunction = node => ts.isFunctionLike(node) && Boolean(node.body);
  const isTimer = name => /^(?:useFakeTimers|useRealTimers)$/.test(name);
  const isFramework = name => /^(?:describe|it|test|beforeEach|beforeAll|afterEach|afterAll)$/.test(name);
  function declare(name, declaration, scope) {
    if (ts.isIdentifier(name)) scope.bindings.set(name.text, declaration);
    else for (const element of name.elements) {
      if (ts.isBindingElement(element)) declare(element.name, element, scope);
    }
  }
  function visit(node, lexicalScope) {
    if (ts.isFunctionDeclaration(node) && node.name) lexicalScope.bindings.set(node.name.text, node);
    if (ts.isSourceFile(node) || ts.isBlock(node) || isFunction(node)) lexicalScope = { parent: lexicalScope, bindings: new Map() };
    nodeScopes.set(node, lexicalScope);
    if (isFunction(node)) {
      functions.push(node);
      if (node.name && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node))) lexicalScope.bindings.set(node.name.text, node);
      for (const parameter of node.parameters) declare(parameter.name, parameter, lexicalScope);
    }
    if (ts.isVariableDeclaration(node)) declare(node.name, node, lexicalScope);
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node) && node.name) lexicalScope.bindings.set(node.name.text, node);
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, child => visit(child, lexicalScope));
  }
  visit(source, null);
  function binding(identifier) {
    for (let scope = nodeScopes.get(identifier); scope; scope = scope.parent) {
      if (scope.bindings.has(identifier.text)) return scope.bindings.get(identifier.text);
    }
    return null;
  }
  function unwrap(node) {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node)) node = node.expression;
    return node;
  }
  const propertyName = node => node && (ts.isIdentifier(node) || ts.isStringLiteral(node)) ? node.text : null;
  function recordWrite(target, expression, property = null) {
    target = unwrap(target);
    if (ts.isIdentifier(target)) {
      const bound = binding(target);
      if (bound) writes.set(bound, [...(writes.get(bound) ?? []), { expression, property }]);
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const member of target.properties) {
        if (ts.isShorthandPropertyAssignment(member)) recordWrite(member.name, expression, member.name.text);
        else if (ts.isPropertyAssignment(member)) recordWrite(member.initializer, expression, propertyName(member.name));
      }
    }
  }
  function collectWrites(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) recordWrite(node.left, node.right);
    ts.forEachChild(node, collectWrites);
  }
  collectWrites(source);
  function member(owner, name) {
    if (owner === 'namespace') return /^(?:vi|vitest)$/.test(name) ? 'mock' : isFramework(name) ? name : '';
    return owner === 'mock' && isTimer(name) ? name : '';
  }
  function boundIdentity(bound, seen) {
    if (!bound || seen.has(bound)) return '';
    seen = new Set(seen).add(bound);
    let declaration = bound;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    if (declaration && !declaration.importClause?.isTypeOnly && !bound.isTypeOnly
      && ts.isStringLiteral(declaration.moduleSpecifier) && declaration.moduleSpecifier.text === 'vitest') {
      if (ts.isNamespaceImport(bound)) return 'namespace';
      if (ts.isImportSpecifier(bound)) return member('namespace', bound.propertyName?.text ?? bound.name.text);
    }
    const write = writes.get(bound)?.at(-1);
    if (write) return write.property ? member(identity(write.expression, seen), write.property) : identity(write.expression, seen);
    if (ts.isBindingElement(bound) && ts.isObjectBindingPattern(bound.parent) && !bound.dotDotDotToken) {
      return member(boundIdentity(bound.parent.parent, seen), propertyName(bound.propertyName ?? bound.name));
    }
    if (ts.isVariableDeclaration(bound) && bound.initializer) return identity(bound.initializer, seen);
    return '';
  }
  // Resolve static Vitest bindings, not lookalike fixture objects or names in
  // strings. Definitions alone never switch the clock; only reachable calls do.
  function identity(expression, seen = new Set()) {
    expression = unwrap(expression);
    if (ts.isIdentifier(expression)) {
      const bound = binding(expression);
      return bound ? boundIdentity(bound, seen)
        : /^(?:vi|vitest)$/.test(expression.text) ? 'mock' : isFramework(expression.text) ? expression.text : '';
    }
    if (ts.isPropertyAccessExpression(expression)) return member(identity(expression.expression, seen), expression.name.text);
    if (ts.isElementAccessExpression(expression) && ts.isStringLiteral(expression.argumentExpression)) return member(identity(expression.expression, seen), expression.argumentExpression.text);
    return '';
  }
  function frameworkName(expression) {
    const name = identity(expression);
    if (isFramework(name)) return name;
    if (ts.isPropertyAccessExpression(expression) || ts.isCallExpression(expression)) return frameworkName(expression.expression);
    if (ts.isTaggedTemplateExpression(expression)) return frameworkName(expression.tag);
    return '';
  }
  // Scope boundary: timerScopes models local Vitest clock calls, static literal
  // `toFake` lists, and direct control-flow branches. Cross-module wrappers or
  // runtime-dynamic clock switching are intentionally left to REVIEW.md §4.
  function enclosingBranches(node) {
    const ranges = [];
    for (let current = node, parent = node?.parent; parent && !isFunction(parent); current = parent, parent = parent.parent) {
      if (ts.isIfStatement(parent)) {
        if (current === parent.thenStatement) ranges.push({ start: parent.thenStatement.getStart(source), end: parent.thenStatement.end });
        else if (current === parent.elseStatement) ranges.push({ start: parent.elseStatement.getStart(source), end: parent.elseStatement.end });
      } else if (ts.isConditionalExpression(parent)) {
        if (current === parent.whenTrue) ranges.push({ start: parent.whenTrue.getStart(source), end: parent.whenTrue.end });
        else if (current === parent.whenFalse) ranges.push({ start: parent.whenFalse.getStart(source), end: parent.whenFalse.end });
      } else if (ts.isBinaryExpression(parent) && current === parent.right
        && (parent.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken
          || parent.operatorToken.kind === ts.SyntaxKind.BarBarToken
          || parent.operatorToken.kind === ts.SyntaxKind.QuestionQuestionToken)) {
        ranges.push({ start: parent.right.getStart(source), end: parent.right.end });
      } else if (ts.isCaseClause(parent) || ts.isDefaultClause(parent) || ts.isCatchClause(parent)
        || ts.isForStatement(parent) || ts.isForInStatement(parent) || ts.isForOfStatement(parent)
        || ts.isWhileStatement(parent)) {
        ranges.push({ start: parent.getStart(source), end: parent.end });
      }
    }
    return ranges;
  }
  const callbackBranches = new WeakMap();
  for (const call of calls) {
    const kind = frameworkName(call.expression);
    if (!isFramework(kind)) continue;
    const regBranches = enclosingBranches(call);
    for (const argument of call.arguments) {
      if (isFunction(argument)) {
        callbackKinds.set(argument, kind);
        if (regBranches.length) callbackBranches.set(argument, regBranches);
      } else if (ts.isIdentifier(argument) || isTimer(identity(argument))) {
        const scope = { kind, start: argument.getStart(source), end: argument.end, branches: regBranches };
        scopes.push(scope);
        registeredHelpers.push({ argument, scope });
      }
    }
  }
  for (const node of functions) {
    scopes.push({
      kind: callbackKinds.get(node) ?? 'helper',
      start: node.getStart(source),
      end: node.end,
      branches: callbackBranches.get(node) ?? [],
    });
  }
  scopes.sort((a, b) => (a.end - a.start) - (b.end - b.start));
  function helper(expression, seen = new Set()) {
    expression = unwrap(expression);
    if (isFunction(expression)) return expression;
    if (!ts.isIdentifier(expression)) return null;
    const bound = binding(expression);
    if (!bound || seen.has(bound)) return null;
    seen = new Set(seen).add(bound);
    const write = writes.get(bound)?.at(-1);
    if (write) return write.property ? null : helper(write.expression, seen);
    if (isFunction(bound)) return bound;
    if (ts.isVariableDeclaration(bound) && bound.initializer) return helper(bound.initializer, seen);
    return null;
  }
  function fakesSetTimeout(call) {
    if (!call || call.arguments.length === 0) return true;
    const option = unwrap(call.arguments[0]);
    if (!option || !ts.isObjectLiteralExpression(option)) return true;
    const resolved = resolveObjectLiteralProperty(ts, option, 'toFake', unwrap);
    if (resolved.kind !== 'known') return true;
    let target = unwrap(resolved.expression);
    if (ts.isIdentifier(target)) {
      const bound = binding(target);
      if (bound && ts.isVariableDeclaration(bound) && (bound.parent.flags & ts.NodeFlags.Const) && bound.initializer && !writes.has(bound)) {
        target = unwrap(bound.initializer);
      }
    }
    if (!ts.isArrayLiteralExpression(target)) return true;
    for (const elem of target.elements) {
      if (ts.isSpreadElement(elem)) return true;
      const item = unwrap(elem);
      if (!ts.isStringLiteralLike(item)) return true;
      if (item.text === 'setTimeout') return true;
    }
    return false;
  }
  function timerEventName(name, call) {
    if (name === 'useFakeTimers' && call && !fakesSetTimeout(call)) return 'useRealTimers';
    return name;
  }
  function helperEvents(fn, seen = new Set()) {
    if (!fn?.body || seen.has(fn)) return [];
    seen = new Set(seen).add(fn);
    const events = [];
    function inspect(node) {
      if (isFunction(node)) return;
      if (ts.isCallExpression(node)) {
        const expression = node.expression;
        const name = identity(expression);
        const conditional = enclosingBranches(node).length > 0;
        if (isTimer(name)) events.push({ name: timerEventName(name, node), conditional });
        else {
          for (const nested of helperEvents(helper(expression), seen)) {
            events.push({ name: nested.name, conditional: conditional || nested.conditional });
          }
        }
      }
      ts.forEachChild(node, inspect);
    }
    inspect(fn.body);
    return events;
  }
  function addEvents(entries, index, callBranches = []) {
    entries.forEach((entry, order) => {
      const name = typeof entry === 'string' ? entry : entry.name;
      const conditional = typeof entry === 'object' && entry.conditional;
      const branches = conditional ? [{ start: -1, end: -1 }] : callBranches;
      timerEvents.push({ 1: name, index: index + (order + 1) / 1e6, branches });
    });
  }
  // A helper definition does not change timer mode. Apply its reachable timer
  // calls only where it is actually invoked or registered as a framework hook.
  for (const call of calls) {
    const index = call.getStart(source);
    if (scopes.find(scope => scope.start <= index && index < scope.end)?.kind === 'helper') continue;
    const name = identity(call.expression);
    const branches = enclosingBranches(call);
    addEvents(isTimer(name) ? [{ name: timerEventName(name, call), conditional: false }] : helperEvents(helper(call.expression)), index, branches);
  }
  for (const { argument, scope } of registeredHelpers) {
    const name = identity(argument);
    addEvents(isTimer(name) ? [{ name, conditional: false }] : helperEvents(helper(argument)), scope.start, scope.branches);
  }
  timerEvents.sort((a, b) => a.index - b.index);
  return scopes;
}

function timerStateAt(index, timerEvents, scopes) {
  const scopeAt = (position) => scopes.find(s => s.start <= position && position < s.end);
  const localWaitScope = scopeAt(index);
  // Inline executors (for example a Promise around setTimeout) still run in
  // the surrounding test and inherit its hooks, unlike an uncalled definition.
  const waitScope = scopes.find(s => s.kind !== 'helper' && s.start <= index && index < s.end) ?? localWaitScope;
  const describeAt = (scope) => scopes.find(s => s.kind === 'describe' && s.start < scope.start && scope.end < s.end);
  const belongsToWait = (scope) => !scope || scope.kind === 'describe' && scope.start < index && index < scope.end;
  const events = timerEvents.map(event => ({ event, scope: scopeAt(event.index) }));
  let fake = false;
  // Conditional useFakeTimers() only guarantees fake timers inside its own
  // branch; conditional useRealTimers() conservatively clears fake timers.
  const applyEvent = (event, extraBranches = []) => {
    if (event[1] === 'useRealTimers') {
      fake = false;
    } else if (event[1] === 'useFakeTimers') {
      const branches = [...(event.branches ?? []), ...extraBranches];
      if (!branches.length || branches.every(branch => branch.start <= index && index < branch.end)) {
        fake = true;
      }
    }
  };
  // Registration-time calls and before hooks are distinct from calls in a
  // sibling test or an after hook. Inherit hooks from outer describes first.
  const inherited = events.filter(({ event, scope }) => event.index < index && belongsToWait(scope));
  for (const { event, scope } of inherited) applyEvent(event, scope?.branches);
  if (waitScope && /^(?:it|test)$/.test(waitScope.kind)) {
    // Registration-time setup, like beforeAll, runs only once. An afterEach
    // restoring real timers can invalidate it before a later test runs.
    const earlierTests = scopes.filter(scope => /^(?:it|test)$/.test(scope.kind) && scope.end < waitScope.start);
    const containsTest = (suite, test) => !suite || suite.start < test.start && test.end < suite.end;
    const restoringHooks = events.filter(entry => entry.scope?.kind === 'afterEach'
      && entry.event[1] === 'useRealTimers' && belongsToWait(describeAt(entry.scope)));
    const hasRestoredTimers = (suite) => restoringHooks.some(entry => earlierTests.some(test =>
      containsTest(suite, test) && containsTest(describeAt(entry.scope), test)));
    const restoresRealTimers = hasRestoredTimers(null);
    if (restoresRealTimers) fake = false;
    const hooks = events.filter(({ scope }) => scope && /^(?:beforeAll|beforeEach)$/.test(scope.kind) && belongsToWait(describeAt(scope)))
      .sort((a, b) => {
        const depthA = scopes.filter(s => s.kind === 'describe' && s.start < a.scope.start && a.scope.end < s.end).length;
        const depthB = scopes.filter(s => s.kind === 'describe' && s.start < b.scope.start && b.scope.end < s.end).length;
        if (a.scope.kind !== b.scope.kind) return a.scope.kind === 'beforeAll' ? -1 : 1;
        return depthA - depthB || a.event.index - b.event.index;
      });
    for (const { event, scope } of hooks) {
      // An afterEach restoring real timers invalidates beforeAll-only setup
      // for subsequent tests. Be conservative rather than exempt a real wait.
      if (scope.kind === 'beforeAll' && hasRestoredTimers(describeAt(scope))) continue;
      applyEvent(event, scope.branches);
    }
  }
  for (const { event, scope } of events) {
    if ((scope === waitScope || scope === localWaitScope) && event.index < index) applyEvent(event);
  }
  return fake;
}

function countRealWaits(code, lines, sourceCode = code) {
  const timerEvents = [];
  const scopes = /\buse(?:Fake|Real)Timers\b/.test(sourceCode) ? timerScopes(sourceCode, timerEvents) : [];
  let realWaits = 0;
  let shortRealWaits = 0;
  const waits = staticWaitCalls(sourceCode).sort((a, b) => a.index - b.index);
  for (const wait of waits) {
    if (timerStateAt(wait.clockIndex ?? wait.index, timerEvents, scopes)) continue;
    if (wait.duration < SHORT_REAL_WAIT_MIN_MS) continue;
    const line = lineOf(code, wait.index);
    if (hasJustification(lines, line, 'real-wait')) continue;
    if (wait.duration >= REAL_WAIT_MIN_MS) realWaits += 1;
    else shortRealWaits += 1;
  }
  return { realWaits, shortRealWaits };
}

const STAT_METHODS = /^(?:l?stat|fstat)(?:Sync)?$/;
const PROMISE_STAT_METHODS = /^(?:l?stat|fstat)$/;

/** Count `.ino` reads derived from `node:fs` / `node:fs/promises` stat calls
 * that do not explicitly pass `{ bigint: true }`. Dynamic option forwarding
 * (e.g. wrapper/spy helpers) and shadowed local bindings are ignored to keep
 * false positives near zero.
 */
function countNonBigintInodes(sourceCode) {
  if (!/\bino\b/.test(sourceCode) || !/\b(?:l?stat|fstat)(?:Sync)?\b/.test(sourceCode)) return 0;
  const ts = typescript ??= requireDesktop('typescript');
  const source = parseTestSource(ts, sourceCode);
  const scopes = new WeakMap();
  const calls = [];
  const propertyAccesses = [];
  const elementAccesses = [];
  const bindingElements = [];
  const variableDeclarations = [];
  const assignments = [];
  const isFunction = node => ts.isFunctionLike(node) && Boolean(node.body);
  const isAssignmentOperator = kind => kind === ts.SyntaxKind.EqualsToken
    || kind === ts.SyntaxKind.QuestionQuestionEqualsToken
    || kind === ts.SyntaxKind.BarBarEqualsToken
    || kind === ts.SyntaxKind.AmpersandAmpersandEqualsToken;
  function declare(name, declaration, scope) {
    if (ts.isIdentifier(name)) scope.bindings.set(name.text, declaration);
    else if (ts.isObjectBindingPattern(name) || ts.isArrayBindingPattern(name)) {
      for (const element of name.elements) {
        if (ts.isBindingElement(element)) declare(element.name, element, scope);
      }
    }
  }
  function collect(node, scope) {
    if (ts.isFunctionDeclaration(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isSourceFile(node) || ts.isBlock(node) || isFunction(node) || ts.isCatchClause(node) || ts.isForOfStatement(node)) {
      scope = { parent: scope, bindings: new Map() };
    }
    scopes.set(node, scope);
    if (isFunction(node)) {
      if (node.name && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node))) scope.bindings.set(node.name.text, node);
      for (const parameter of node.parameters) declare(parameter.name, parameter, scope);
    }
    if (ts.isVariableDeclaration(node)) {
      declare(node.name, node, scope);
      variableDeclarations.push(node);
    }
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || (ts.isImportClause(node) && node.name)) {
      scope.bindings.set(node.name.text, node);
    }
    if (ts.isCallExpression(node)) calls.push(node);
    if (ts.isPropertyAccessExpression(node)) propertyAccesses.push(node);
    if (ts.isElementAccessExpression(node)) elementAccesses.push(node);
    if (ts.isBindingElement(node)) bindingElements.push(node);
    if (ts.isBinaryExpression(node) && isAssignmentOperator(node.operatorToken.kind)) assignments.push(node.left);
    ts.forEachChild(node, child => collect(child, scope));
  }
  collect(source, null);
  function binding(identifier) {
    for (let scope = scopes.get(identifier); scope; scope = scope.parent) {
      if (scope.bindings.has(identifier.text)) return scope.bindings.get(identifier.text);
    }
    return null;
  }
  function unwrap(node) {
    while (node && (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node))) {
      node = node.expression;
    }
    return node;
  }
  const reassignedBindings = new Set();
  function markAssigned(target) {
    target = unwrap(target);
    if (!target) return;
    if (ts.isIdentifier(target)) {
      const bound = binding(target);
      if (bound) reassignedBindings.add(bound);
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const prop of target.properties) {
        if (ts.isShorthandPropertyAssignment(prop)) markAssigned(prop.name);
        else if (ts.isPropertyAssignment(prop)) markAssigned(prop.initializer);
        else if (ts.isSpreadAssignment(prop)) markAssigned(prop.expression);
      }
    } else if (ts.isArrayLiteralExpression(target)) {
      for (const elem of target.elements) {
        if (ts.isSpreadElement(elem)) markAssigned(elem.expression);
        else markAssigned(elem);
      }
    }
  }
  for (const lhs of assignments) markAssigned(lhs);
  const propertyName = node => staticPropertyName(ts, node, unwrap);
  function importModuleKind(bound) {
    let declaration = bound;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    if (!declaration || declaration.importClause?.isTypeOnly || bound.isTypeOnly) return null;
    if (!ts.isStringLiteral(declaration.moduleSpecifier)) return null;
    const spec = declaration.moduleSpecifier.text;
    if (/^(?:node:)?fs$/.test(spec)) return 'fs';
    if (/^(?:node:)?fs\/promises$/.test(spec)) return 'fs-promises';
    return null;
  }
  function isCreateRequireCallee(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return false;
    seen = new Set(seen).add(node);
    if (ts.isPropertyAccessExpression(node) && node.name.text === 'createRequire') {
      const owner = unwrap(node.expression);
      if (!ts.isIdentifier(owner)) return false;
      const bound = binding(owner);
      if (!bound || reassignedBindings.has(bound)) return false;
      if (ts.isNamespaceImport(bound) || ts.isImportClause(bound)) {
        let decl = bound;
        while (decl && !ts.isImportDeclaration(decl)) decl = decl.parent;
        return Boolean(decl && !decl.importClause?.isTypeOnly && ts.isStringLiteral(decl.moduleSpecifier)
          && /^(?:node:)?module$/.test(decl.moduleSpecifier.text));
      }
      return false;
    }
    if (!ts.isIdentifier(node)) return false;
    const bound = binding(node);
    if (!bound || reassignedBindings.has(bound)) return false;
    if (ts.isImportSpecifier(bound)) {
      const imported = bound.propertyName?.text ?? bound.name.text;
      let decl = bound;
      while (decl && !ts.isImportDeclaration(decl)) decl = decl.parent;
      return imported === 'createRequire' && Boolean(decl && !decl.importClause?.isTypeOnly && !bound.isTypeOnly
        && ts.isStringLiteral(decl.moduleSpecifier) && /^(?:node:)?module$/.test(decl.moduleSpecifier.text));
    }
    if (ts.isVariableDeclaration(bound) && bound.initializer) return isCreateRequireCallee(bound.initializer, seen);
    return false;
  }
  function isRealRequireFunction(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || !ts.isIdentifier(node) || seen.has(node)) return false;
    seen = new Set(seen).add(node);
    const bound = binding(node);
    if (!bound) return node.text === 'require';
    if (reassignedBindings.has(bound)) return false;
    if (ts.isVariableDeclaration(bound) && bound.initializer) {
      const init = unwrap(bound.initializer);
      if (init && ts.isCallExpression(init) && isCreateRequireCallee(init.expression)) return true;
      return isRealRequireFunction(init, seen);
    }
    return false;
  }
  // Scope boundary: statically tracks literal `import`, unbound `require`,
  // `createRequire`, and literal `import('node:fs*')` calls on direct or single-
  // hop immutable bindings. Dynamic options, reassigned bindings, callback fs
  // APIs, and cross-function helpers are intentionally left to REVIEW.md §4.
  function requireModuleKind(node) {
    node = unwrap(node);
    if (!node || !ts.isCallExpression(node)) return null;
    if (node.expression.kind !== ts.SyntaxKind.ImportKeyword && !isRealRequireFunction(node.expression)) return null;
    const arg = node.arguments[0];
    if (!arg || !ts.isStringLiteralLike(arg)) return null;
    if (/^(?:node:)?fs$/.test(arg.text)) return 'fs';
    if (/^(?:node:)?fs\/promises$/.test(arg.text)) return 'fs-promises';
    return null;
  }
  function memberOwnerKind(owner, key) {
    if (!owner || !key) return null;
    if (key === 'default') return owner;
    if (key === 'promises' && owner === 'fs') return 'fs-promises';
    return null;
  }
  function bindingPatternOwnerKind(pattern, seen) {
    const parent = pattern.parent;
    if (ts.isVariableDeclaration(parent) && parent.initializer) return fsOwnerKind(parent.initializer, seen);
    if (ts.isBindingElement(parent) && ts.isObjectBindingPattern(parent.parent) && !parent.dotDotDotToken) {
      const key = propertyName(parent.propertyName ?? parent.name);
      return memberOwnerKind(bindingPatternOwnerKind(parent.parent, seen), key);
    }
    return null;
  }
  function fsOwnerKind(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return null;
    seen = new Set(seen).add(node);
    const reqKind = requireModuleKind(node);
    if (reqKind) return reqKind;
    if (ts.isPropertyAccessExpression(node)) {
      return memberOwnerKind(fsOwnerKind(node.expression, seen), node.name.text);
    }
    if (ts.isElementAccessExpression(node)) {
      const arg = unwrap(node.argumentExpression);
      return arg && ts.isStringLiteralLike(arg) ? memberOwnerKind(fsOwnerKind(node.expression, seen), arg.text) : null;
    }
    if (!ts.isIdentifier(node)) return null;
    const bound = binding(node);
    if (!bound) return null;
    if (ts.isNamespaceImport(bound) || ts.isImportClause(bound)) return importModuleKind(bound);
    if (ts.isImportSpecifier(bound)) {
      const imported = propertyName(bound.propertyName ?? bound.name);
      return memberOwnerKind(importModuleKind(bound), imported);
    }
    if (ts.isVariableDeclaration(bound) && bound.initializer && !reassignedBindings.has(bound)) return fsOwnerKind(bound.initializer, seen);
    if (ts.isBindingElement(bound) && ts.isObjectBindingPattern(bound.parent) && !bound.dotDotDotToken && !reassignedBindings.has(bound)) {
      const key = propertyName(bound.propertyName ?? bound.name);
      return memberOwnerKind(bindingPatternOwnerKind(bound.parent, seen), key);
    }
    return null;
  }
  function isFsStatFunction(node, seen = new Set()) {
    node = unwrap(node);
    if (!node || seen.has(node)) return false;
    seen = new Set(seen).add(node);
    if (ts.isPropertyAccessExpression(node) || ts.isElementAccessExpression(node)) {
      const prop = ts.isPropertyAccessExpression(node)
        ? node.name.text
        : (() => { const arg = unwrap(node.argumentExpression); return arg && ts.isStringLiteralLike(arg) ? arg.text : null; })();
      if (!prop) return false;
      const owner = fsOwnerKind(node.expression, seen);
      if (owner === 'fs') return STAT_METHODS.test(prop);
      if (owner === 'fs-promises') return PROMISE_STAT_METHODS.test(prop);
      return false;
    }
    if (!ts.isIdentifier(node)) return false;
    const bound = binding(node);
    if (!bound) return false;
    if (ts.isImportSpecifier(bound)) {
      const imported = propertyName(bound.propertyName ?? bound.name);
      if (!imported) return false;
      const mod = importModuleKind(bound);
      if (mod === 'fs') return STAT_METHODS.test(imported);
      if (mod === 'fs-promises') return PROMISE_STAT_METHODS.test(imported);
      return false;
    }
    if (ts.isVariableDeclaration(bound) && bound.initializer && !reassignedBindings.has(bound)) return isFsStatFunction(bound.initializer, seen);
    if (ts.isBindingElement(bound) && ts.isObjectBindingPattern(bound.parent) && !bound.dotDotDotToken && !reassignedBindings.has(bound)) {
      const key = propertyName(bound.propertyName ?? bound.name);
      const mod = bindingPatternOwnerKind(bound.parent, seen);
      if (!key) return false;
      if (mod === 'fs') return STAT_METHODS.test(key);
      if (mod === 'fs-promises') return PROMISE_STAT_METHODS.test(key);
    }
    return false;
  }
  const isUndefinedIdentifier = node => Boolean(node) && ts.isIdentifier(node) && node.text === 'undefined' && !binding(node);
  const isStaticNullish = node => Boolean(node)
    && (node.kind === ts.SyntaxKind.NullKeyword || node.kind === ts.SyntaxKind.UndefinedKeyword || isUndefinedIdentifier(node) || ts.isVoidExpression(node));
  function staticBooleanOrUndefined(node, seen = new Set()) {
    node = unwrap(node);
    if (!node) return undefined;
    if (node.kind === ts.SyntaxKind.TrueKeyword) return true;
    if (node.kind === ts.SyntaxKind.FalseKeyword) return false;
    if (isStaticNullish(node)) return undefined;
    if (ts.isPrefixUnaryExpression(node) && node.operator === ts.SyntaxKind.ExclamationToken) {
      const inner = staticBooleanOrUndefined(node.operand, seen);
      if (inner === true) return false;
      if (inner === false || inner === undefined) return true;
      return 'unknown';
    }
    if (ts.isIdentifier(node)) {
      const bound = binding(node);
      if (!bound || seen.has(bound) || reassignedBindings.has(bound)) return 'unknown';
      if (ts.isVariableDeclaration(bound) && bound.initializer) {
        return staticBooleanOrUndefined(bound.initializer, new Set(seen).add(bound));
      }
    }
    return 'unknown';
  }
  function isMissingBigintOption(call) {
    if (call.arguments.length < 2) return true;
    const option = unwrap(call.arguments[1]);
    if (!option || staticBooleanOrUndefined(option) === undefined) return true;
    if (!ts.isObjectLiteralExpression(option)) return false;
    const prop = resolveObjectLiteralProperty(ts, option, 'bigint', unwrap);
    if (prop.kind === 'absent') return true;
    if (prop.kind === 'unknown') return false;
    const resolved = staticBooleanOrUndefined(prop.expression);
    return resolved === false || resolved === undefined;
  }
  const nonBigintStatCalls = new Set();
  for (const call of calls) {
    if (isFsStatFunction(call.expression) && isMissingBigintOption(call)) nonBigintStatCalls.add(call);
  }
  if (nonBigintStatCalls.size === 0) return 0;

  function isNonBigintStatExpr(node) {
    node = unwrap(node);
    if (!node) return false;
    if (nonBigintStatCalls.has(node)) return true;
    if (ts.isConditionalExpression(node)) {
      const whenTrue = unwrap(node.whenTrue);
      const whenFalse = unwrap(node.whenFalse);
      if (isNonBigintStatExpr(whenTrue) && (isStaticNullish(whenFalse) || isNonBigintStatExpr(whenFalse))) return true;
      if (isNonBigintStatExpr(whenFalse) && isStaticNullish(whenTrue)) return true;
    }
    return false;
  }

  const nonBigintStatVars = new Set();
  for (const decl of variableDeclarations) {
    if (ts.isIdentifier(decl.name) && decl.initializer && !reassignedBindings.has(decl) && isNonBigintStatExpr(decl.initializer)) {
      nonBigintStatVars.add(decl);
    }
  }

  let count = 0;
  for (const access of propertyAccesses) {
    if (access.name.text !== 'ino') continue;
    const target = unwrap(access.expression);
    if (isNonBigintStatExpr(target) || (ts.isIdentifier(target) && nonBigintStatVars.has(binding(target)))) {
      count += 1;
    }
  }
  for (const access of elementAccesses) {
    if (!ts.isStringLiteralLike(access.argumentExpression) || access.argumentExpression.text !== 'ino') continue;
    const target = unwrap(access.expression);
    if (isNonBigintStatExpr(target) || (ts.isIdentifier(target) && nonBigintStatVars.has(binding(target)))) {
      count += 1;
    }
  }
  for (const elem of bindingElements) {
    if (!ts.isObjectBindingPattern(elem.parent) || elem.dotDotDotToken) continue;
    if (propertyName(elem.propertyName ?? elem.name) !== 'ino') continue;
    const owner = elem.parent.parent;
    if (!ts.isVariableDeclaration(owner) || !owner.initializer) continue;
    const target = unwrap(owner.initializer);
    if (isNonBigintStatExpr(target) || (ts.isIdentifier(target) && nonBigintStatVars.has(binding(target)))) {
      count += 1;
    }
  }
  return count;
}

const IMPORT_CONTEXT = /(?:\bfrom|\bimport|\brequire|\.mock|\.doMock|\.unmock|\.importActual|\.importMock|\.glob)\s*\(?\s*$/;
const SOURCE_EXTENSION = '(?:tsx?|mts|cts|css|mjs|cjs|jsx?|swift|[cmh]|mm|cc|cpp|cxx|hh|hpp|hxx|rs|go|kts?|java|cs|py|rb|sh|bash|zsh|html|vue|svelte|scss|sass|less)';
const SOURCE_EXT = new RegExp('\\.' + SOURCE_EXTENSION + '$', 'i');
const SOURCE_LITERAL = new RegExp('\\.' + SOURCE_EXTENSION + '[\'"]', 'i');
// Only anchors that point into the checkout count; generic names such as `root`
// usually hold an mkdtemp() directory whose fake source files are test input.
const REPO_ANCHOR = /__dirname|import\.meta\.(?:url|dirname)|process\.cwd\s*\(\s*\)|\b(?:REPO_ROOT|repoRoot|desktopRoot)\b/;

/** Follow simple local path bindings so an anchor-derived directory cannot be
 * hidden behind a descriptive variable name (for example agentsRoot).
 * This intentionally stays local and syntax-only; it does not evaluate
 * arbitrary expressions or cross module boundaries.
 */
function findRepoAnchorNames(code) {
  const ts = typescript ??= requireDesktop('typescript');
  const source = parseTestSource(ts, code);
  const declarations = [];
  const collect = node => {
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name) && node.initializer) {
      declarations.push({ name: node.name.text, initializer: node.initializer });
    }
    ts.forEachChild(node, collect);
  };
  collect(source);
  const names = new Set();
  let changed = true;
  while (changed) {
    changed = false;
    for (const { name, initializer } of declarations) {
      const rhs = initializer.getText(source);
      const identifiers = rhs.match(/\b[A-Za-z_$][\w$]*\b/g) ?? [];
      let call = initializer;
      while (ts.isParenthesizedExpression(call) || ts.isAsExpression(call) || ts.isNonNullExpression(call)) call = call.expression;
      const callee = ts.isCallExpression(call) || ts.isNewExpression(call) ? call.expression : null;
      const factoryName = callee && (ts.isIdentifier(callee) ? callee.text
        : ts.isPropertyAccessExpression(callee) ? callee.name.text
          : ts.isElementAccessExpression(callee) && ts.isStringLiteral(callee.argumentExpression) ? callee.argumentExpression.text : null);
      const pathFactory = /^(?:resolve|join|URL)$/.test(factoryName ?? '');
      const directAnchor = /^\s*(?:__dirname|import\.meta\.(?:url|dirname)|process\.cwd\s*\(\s*\)|REPO_ROOT|repoRoot|desktopRoot)\b/.test(rhs);
      const alias = /^\s*[A-Za-z_$][\w$]*\s*$/.test(rhs);
      if ((directAnchor || pathFactory && (REPO_ANCHOR.test(rhs) || identifiers.some(identifier => names.has(identifier)))
        || alias && identifiers.some(identifier => names.has(identifier)))
        && !names.has(name)) {
        names.add(name);
        changed = true;
      }
    }
  }
  return names;
}

function hasRepoAnchor(text, anchorNames = new Set()) {
  if (REPO_ANCHOR.test(text)) return true;
  return (text.match(/\b[A-Za-z_$][\w$]*\b/g) ?? []).some(identifier => anchorNames.has(identifier));
}

/** Normalize only calls bound to fs reads, leaving strings and local shadows
 * untouched. All path/execution offsets below come from this same final text.
 * This is static local alias tracking, not arbitrary inter-module evaluation.
 */
function normalizeSourceReads(code) {
  const ts = typescript ??= requireDesktop('typescript');
  const source = parseTestSource(ts, code);
  const scopes = new WeakMap();
  const calls = [];
  const writes = new Map();
  const isFunction = node => ts.isFunctionLike(node) && Boolean(node.body);
  function declare(name, declaration, scope) {
    if (ts.isIdentifier(name)) scope.bindings.set(name.text, declaration);
    else for (const element of name.elements) {
      if (ts.isBindingElement(element)) declare(element.name, element, scope);
    }
  }
  function collect(node, scope) {
    if (ts.isFunctionDeclaration(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isSourceFile(node) || ts.isBlock(node) || isFunction(node) || ts.isCatchClause(node)) scope = { parent: scope, bindings: new Map() };
    scopes.set(node, scope);
    if (isFunction(node)) {
      if (node.name && (ts.isFunctionDeclaration(node) || ts.isFunctionExpression(node))) scope.bindings.set(node.name.text, node);
      for (const parameter of node.parameters) declare(parameter.name, parameter, scope);
    }
    if (ts.isVariableDeclaration(node)) declare(node.name, node, scope);
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isCallExpression(node)) calls.push(node);
    ts.forEachChild(node, child => collect(child, scope));
  }
  collect(source, null);
  function binding(identifier) {
    for (let scope = scopes.get(identifier); scope; scope = scope.parent) {
      if (scope.bindings.has(identifier.text)) return scope.bindings.get(identifier.text);
    }
    return null;
  }
  function unwrap(node) {
    while (ts.isParenthesizedExpression(node) || ts.isAsExpression(node) || ts.isNonNullExpression(node) || ts.isAwaitExpression(node)) node = node.expression;
    return node;
  }
  const propertyName = node => node && (ts.isIdentifier(node) || ts.isStringLiteralLike(node)) ? node.text : null;
  function recordWrite(target, expression, property = null) {
    target = unwrap(target);
    if (ts.isIdentifier(target)) {
      const bound = binding(target);
      if (bound) writes.set(bound, [...(writes.get(bound) ?? []), { expression, property }]);
    } else if (ts.isObjectLiteralExpression(target)) {
      for (const member of target.properties) {
        if (ts.isShorthandPropertyAssignment(member)) recordWrite(member.name, expression, member.name.text);
        else if (ts.isPropertyAssignment(member)) recordWrite(member.initializer, expression, propertyName(member.name));
      }
    }
  }
  function collectWrites(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken) recordWrite(node.left, node.right);
    ts.forEachChild(node, collectWrites);
  }
  collectWrites(source);
  function propertyMatches(expression, property, kind, seen) {
    return kind === 'promises' && property === 'promises' && matches(expression, 'fs', seen)
      || kind === 'read' && (property === 'readFileSync' && matches(expression, 'fs', seen)
        || property === 'readFile' && (matches(expression, 'fs', seen) || matches(expression, 'promises', seen)));
  }
  function boundMatches(bound, kind, seen) {
    if (!bound || seen.has(bound)) return false;
    seen = new Set(seen).add(bound);
    let declaration = bound;
    while (declaration && !ts.isImportDeclaration(declaration)) declaration = declaration.parent;
    const module = declaration && !declaration.importClause?.isTypeOnly && !bound.isTypeOnly
      && ts.isStringLiteral(declaration.moduleSpecifier) ? declaration.moduleSpecifier.text : '';
    if (/^(?:node:)?fs(?:\/promises)?$/.test(module)) {
      const namespace = module.endsWith('/promises') ? 'promises' : 'fs';
      if (ts.isNamespaceImport(bound) || ts.isImportClause(bound)) return kind === namespace;
      if (ts.isImportSpecifier(bound)) {
        const name = bound.propertyName?.text ?? bound.name.text;
        return kind === 'read' && (name === 'readFile' || namespace === 'fs' && name === 'readFileSync')
          || kind === 'promises' && namespace === 'fs' && name === 'promises';
      }
    }
    if (ts.isBindingElement(bound) && ts.isObjectBindingPattern(bound.parent) && !bound.dotDotDotToken) {
      const owner = bound.parent.parent;
      const property = propertyName(bound.propertyName ?? bound.name);
      if (ts.isVariableDeclaration(owner) && owner.initializer && propertyMatches(owner.initializer, property, kind, seen)) return true;
      if (ts.isBindingElement(owner) && propertyMatches(owner, property, kind, seen)) return true;
      if ((writes.get(owner) ?? []).some(write => !write.property && propertyMatches(write.expression, property, kind, seen))) return true;
    }
    if (ts.isVariableDeclaration(bound) && bound.initializer && matches(bound.initializer, kind, seen)) return true;
    return (writes.get(bound) ?? []).some(write => write.property
      ? propertyMatches(write.expression, write.property, kind, seen) : matches(write.expression, kind, seen));
  }
  function matches(node, kind, seen = new Set()) {
    node = unwrap(node);
    if (ts.isBindingElement(node)) return boundMatches(node, kind, seen);
    if (ts.isIdentifier(node)) {
      const bound = binding(node);
      return bound ? boundMatches(bound, kind, seen)
        : kind === 'read' && /^(?:readFileSync|readFile)$/.test(node.text);
    }
    if (ts.isPropertyAccessExpression(node)) return propertyMatches(node.expression, node.name.text, kind, seen);
    if (ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression)) return propertyMatches(node.expression, node.argumentExpression.text, kind, seen);
    if (ts.isCallExpression(node) && (node.expression.kind === ts.SyntaxKind.ImportKeyword
      || ts.isIdentifier(node.expression) && node.expression.text === 'require' && !binding(node.expression))) {
      const module = node.arguments[0];
      return module && ts.isStringLiteral(module) && /^(?:node:)?fs(?:\/promises)?$/.test(module.text)
        && kind === (module.text.endsWith('/promises') ? 'promises' : 'fs');
    }
    return false;
  }
  const wrapperReads = new WeakMap();
  function localReadWrapper(bound) {
    const value = bound && ts.isVariableDeclaration(bound) ? bound.initializer : bound;
    const fn = value && unwrap(value);
    if (!fn || !isFunction(fn)) return false;
    if (!wrapperReads.has(fn)) wrapperReads.set(fn, calls.some(call => {
      if (!matches(call.expression, 'read')) return false;
      for (let owner = call.parent; owner; owner = owner.parent) {
        if (isFunction(owner)) return owner === fn;
      }
      return false;
    }));
    return wrapperReads.get(fn);
  }
  const edits = [];
  // Inline only immutable local string/alias bindings used as a read path.
  // Reparse below so literal offsets and source-execution exemptions agree.
  function pathLiteral(node, seen = new Set()) {
    node = unwrap(node);
    if (ts.isStringLiteralLike(node)) return node;
    if (!ts.isIdentifier(node)) return null;
    const bound = binding(node);
    if (!bound || seen.has(bound) || writes.has(bound) || !ts.isVariableDeclaration(bound)
      || !ts.isVariableDeclarationList(bound.parent) || !(bound.parent.flags & ts.NodeFlags.Const)
      || !bound.initializer) return null;
    return pathLiteral(bound.initializer, new Set(seen).add(bound));
  }
  function inlinePathLiterals(node) {
    if (!node) return;
    node = unwrap(node);
    if (ts.isIdentifier(node)) {
      // Member names are labels; only value references carry path bindings.
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
        || ts.isPropertyAssignment(node.parent) && node.parent.name === node) return;
      const literal = pathLiteral(node);
      if (literal && SOURCE_EXT.test(literal.text)) edits.push({ start: node.getStart(source), end: node.end, text: literal.getText(source) });
      return;
    }
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      const callee = node.expression;
      const name = ts.isIdentifier(callee) ? callee.text
        : ts.isPropertyAccessExpression(callee) ? callee.name.text
          : ts.isElementAccessExpression(callee) && ts.isStringLiteralLike(callee.argumentExpression) ? callee.argumentExpression.text : '';
      if (/^(?:resolve|join|URL)$/.test(name)) for (const argument of node.arguments ?? []) inlinePathLiterals(argument);
    }
  }
  for (const call of calls) {
    const expression = call.expression;
    const name = ts.isIdentifier(expression) ? expression.text
      : ts.isPropertyAccessExpression(expression) ? expression.name.text : '';
    // Retain the old read-shaped wrapper behavior for all local function forms,
    // but a same-named passthrough or shadow must not masquerade as an fs read.
    const actualRead = matches(expression, 'read') || /^(?:readFileSync|readFile)$/.test(name)
      && ts.isIdentifier(expression) && localReadWrapper(binding(expression));
    if (actualRead) inlinePathLiterals(call.arguments[0]);
    if (actualRead && /^(?:readFileSync|readFile)$/.test(name)) continue;
    if (actualRead || /^(?:readFileSync|readFile)$/.test(name)) {
      edits.push({ start: expression.getStart(source), end: expression.end, text: actualRead ? 'readFileSync' : '__nonFsRead' });
    }
  }
  for (const edit of edits.sort((a, b) => b.start - a.start)) code = code.slice(0, edit.start) + edit.text + code.slice(edit.end);
  const normalizedSource = edits.length ? parseTestSource(ts, code) : source;
  const literals = [];
  function collectLiterals(node) {
    if (ts.isStringLiteralLike(node)) {
      const literal = [node.getText(normalizedSource), null, node.text];
      literal.index = node.getStart(normalizedSource);
      literals.push(literal);
    }
    ts.forEachChild(node, collectLiterals);
  }
  collectLiterals(normalizedSource);
  return { code, literals };
}

function findEnclosingReadCall(code, index, pattern = /\breadFile(?:Sync)?\s*\(/g) {
  const starts = [...code.matchAll(pattern)];
  for (let n = starts.length - 1; n >= 0; n -= 1) {
    const start = starts[n].index;
    if (start == null || start >= index) continue;
    let depth = 1;
    let quote = null;
    let escaped = false;
    for (let i = start + starts[n][0].length; i < index; i += 1) {
      const ch = code[i];
      if (quote) {
        if (escaped) escaped = false;
        else if (ch === '\\') escaped = true;
        else if (ch === quote) quote = null;
        continue;
      }
      if (ch === '"' || ch === "'" || ch === String.fromCharCode(96)) {
        quote = ch;
      } else if (ch === '(') {
        depth += 1;
      } else if (ch === ')') {
        depth -= 1;
        if (depth === 0) break;
      }
    }
    if (depth > 0) return start;
  }
  return -1;
}

function findSourceReadHelpers(code) {
  const helpers = new Set();
  const arrowPattern = /\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:async\s*)?(?:\([^)]*\)|[A-Za-z_$][\w$]*)\s*(?::[^=;\n]+)?=>[^;{}]{0,500}\breadFile(?:Sync)?\s*\(/g;
  for (const match of code.matchAll(arrowPattern)) helpers.add(match[1]);
  const functionPattern = /\bfunction\s+([A-Za-z_$][\w$]*)\s*\([^)]*\)\s*(?::[^{;\n]+)?\{[^{}]{0,500}\breadFile(?:Sync)?\s*\(/g;
  for (const match of code.matchAll(functionPattern)) helpers.add(match[1]);
  return helpers;
}

function isSourcePathLiteral(code, match, sourceReadHelpers = new Set(), anchorNames = new Set()) {
  const value = match[2];
  if (!SOURCE_EXT.test(value) || /fixture|:\/\//i.test(value)) return false;
  if (IMPORT_CONTEXT.test(code.slice(Math.max(0, match.index - 24), match.index))) return false;
  const lineStart = code.lastIndexOf('\n', match.index) + 1;
  const lineEnd = code.indexOf('\n', match.index);
  const line = code.slice(lineStart, lineEnd === -1 ? undefined : lineEnd);
  // Test data under a fixtures directory is input, not production source.
  if (/fixture/i.test(line)) return false;
  const prefix = line.slice(0, match.index - lineStart);
  const helperCall = prefix.match(/\b([A-Za-z_$][\w$]*)\s*\(\s*$/)?.[1];
  if (helperCall && sourceReadHelpers.has(helperCall)) return true;
  // resolve(__dirname, '..', 'Sidebar.tsx') or new URL('../x.ts', import.meta.url).
  if (hasRepoAnchor(line, anchorNames) && findEnclosingReadCall(code, match.index) >= 0) return true;
  // A separately declared sourcePath may be formatted over several lines before
  // it is passed to readFileSync. Keep that equivalent to the inline path form.
  const pathStart = findEnclosingReadCall(code, match.index, /\b(?:resolve|join|URL)\s*\(/g);
  if (pathStart >= 0) {
    const pathEnd = code.indexOf(')', match.index + match[0].length);
    const pathContext = code.slice(pathStart, pathEnd < 0 ? match.index + match[0].length : pathEnd + 1);
    const binding = code.slice(Math.max(0, pathStart - 150), pathStart)
      .match(/\b(?:const|let|var)\s+([A-Za-z_$][\w$]*)\s*=\s*(?:new\s+)?(?:[A-Za-z_$][\w$]*\.)?$/)?.[1];
    const readBinding = binding && new RegExp('\\breadFile(?:Sync)?\\s*\\(\\s*' + binding + '\\b').test(code);
    if (readBinding && hasRepoAnchor(pathContext, anchorNames) && !/fixture/i.test(pathContext)) return true;
  }
  // Keep the same decision for a formatted multi-line readFileSync call. The
  // current line may only contain the final path segment, while the repository
  // anchor and read call live on the preceding lines.
  const callStart = findEnclosingReadCall(code, match.index);
  if (callStart >= 0) {
    const callContext = code.slice(callStart, match.index + match[0].length);
    const previousContext = callContext.slice(0, -match[0].length);
    const hasPriorSourceLiteral = SOURCE_LITERAL.test(previousContext);
    if (/\n/.test(callContext) && !hasPriorSourceLiteral && !/[;{}]/.test(callContext) && hasRepoAnchor(callContext, anchorNames) && !/fixture/i.test(callContext)) return true;
  }
  // readFileSync('../x.ts') reads relative to the test process, i.e. the checkout.
  return callStart >= 0 && (value.startsWith('./') || value.startsWith('../'));
}

/** Source compiled and executed by a behavior harness is not a text assertion.
 * Follow each read's local bindings to execution and assertion sites separately:
 * an unrelated new Function must never exempt a source-literal assertion.
 */
function executedSourcePaths(code) {
  const ts = typescript ??= requireDesktop('typescript');
  const source = parseTestSource(ts, code);
  const scopes = new WeakMap();
  const reads = [];
  const calls = [];
  const strings = [];
  const isFunction = node => ts.isFunctionDeclaration(node) || ts.isArrowFunction(node) || ts.isFunctionExpression(node);
  function collect(node, scope) {
    if (ts.isFunctionDeclaration(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isSourceFile(node) || ts.isBlock(node) || isFunction(node) || ts.isForOfStatement(node)) scope = { parent: scope, bindings: new Map() };
    scopes.set(node, scope);
    if (isFunction(node)) for (const parameter of node.parameters) {
      if (ts.isIdentifier(parameter.name)) scope.bindings.set(parameter.name.text, parameter);
    }
    if (ts.isVariableDeclaration(node) && ts.isIdentifier(node.name)) scope.bindings.set(node.name.text, node);
    if (ts.isVariableDeclaration(node) && ts.isArrayBindingPattern(node.name)) {
      const loop = node.parent.parent;
      if (ts.isForOfStatement(loop)) {
        for (const element of node.name.elements) {
          if (ts.isBindingElement(element) && ts.isIdentifier(element.name)) scope.bindings.set(element.name.text, element);
        }
      }
    }
    if (ts.isImportSpecifier(node) || ts.isNamespaceImport(node) || ts.isImportClause(node) && node.name) scope.bindings.set(node.name.text, node);
    if (ts.isStringLiteralLike(node)) strings.push(node);
    if (ts.isCallExpression(node) || ts.isNewExpression(node)) {
      calls.push(node);
      const name = ts.isIdentifier(node.expression) ? node.expression.text
        : ts.isPropertyAccessExpression(node.expression) ? node.expression.name.text : '';
      if (name === 'readFileSync' || name === 'readFile') reads.push(node);
    }
    ts.forEachChild(node, child => collect(child, scope));
  }
  collect(source, null);
  function binding(identifier) {
    for (let scope = scopes.get(identifier); scope; scope = scope.parent) {
      if (scope.bindings.has(identifier.text)) return scope.bindings.get(identifier.text);
    }
    return null;
  }
  function vmNamespace(node, seen = new Set()) {
    if (!ts.isIdentifier(node) || seen.has(node)) return false;
    seen.add(node);
    const bound = binding(node);
    if (bound && ts.isVariableDeclaration(bound) && bound.initializer) return vmNamespace(bound.initializer, seen);
    const declaration = bound && (ts.isNamespaceImport(bound) ? bound.parent.parent
      : ts.isImportClause(bound) ? bound.parent : null);
    return declaration && ts.isImportDeclaration(declaration) && ts.isStringLiteral(declaration.moduleSpecifier)
      && /^(?:node:)?vm$/.test(declaration.moduleSpecifier.text);
  }
  function execution(node) {
    if (!ts.isNewExpression(node) && !ts.isCallExpression(node)) return false;
    if (ts.isPropertyAccessExpression(node.expression)) return /^runIn(?:New)?Context$/.test(node.expression.name.text)
      && vmNamespace(node.expression.expression);
    if (!ts.isIdentifier(node.expression)) return false;
    const bound = binding(node.expression);
    if (!bound) return node.expression.text === 'Function';
    if (!ts.isImportSpecifier(bound)) return false;
    const imported = bound.propertyName?.text ?? bound.name.text;
    const declaration = bound.parent.parent.parent;
    return /^runIn(?:New)?Context$/.test(imported) && ts.isImportDeclaration(declaration)
      && ts.isStringLiteral(declaration.moduleSpecifier) && /^(?:node:)?vm$/.test(declaration.moduleSpecifier.text);
  }
  const writes = new Map();
  function addWrite(bound, value) {
    if (bound && value) writes.set(bound, [...(writes.get(bound) ?? []), value]);
  }
  function collectWrites(node) {
    if (ts.isBinaryExpression(node) && node.operatorToken.kind === ts.SyntaxKind.EqualsToken && ts.isIdentifier(node.left)) {
      addWrite(binding(node.left), node.right);
    }
    if (ts.isCallExpression(node) && ts.isIdentifier(node.expression)) {
      const bound = binding(node.expression);
      const fn = bound && ts.isVariableDeclaration(bound) ? bound.initializer : bound;
      if (fn && isFunction(fn)) fn.parameters.forEach((parameter, index) => addWrite(parameter, node.arguments[index]));
    }
    if (ts.isCallExpression(node) && ts.isPropertyAccessExpression(node.expression)
      && /^(?:set|push|unshift|add)$/.test(node.expression.name.text) && ts.isIdentifier(node.expression.expression)) {
      for (const argument of node.arguments) addWrite(binding(node.expression.expression), argument);
    }
    ts.forEachChild(node, collectWrites);
  }
  collectWrites(source);
  const returnCache = new WeakMap();
  function returns(fn) {
    if (returnCache.has(fn)) return returnCache.get(fn);
    if (!fn.body) return [];
    if (!ts.isBlock(fn.body)) return [fn.body];
    const result = [];
    function visit(node) {
      if (isFunction(node)) return;
      if (ts.isReturnStatement(node) && node.expression) result.push(node.expression);
      ts.forEachChild(node, visit);
    }
    visit(fn.body);
    returnCache.set(fn, result);
    return result;
  }
  const readSet = new Set(reads);
  function dependencies(node, seen = new Set(), paths = false) {
    if (!node || seen.has(node)) return new Set();
    seen.add(node);
    if (paths && ts.isStringLiteralLike(node)) return new Set([node.getStart(source)]);
    if (!paths && readSet.has(node)) return new Set([node]);
    if (isFunction(node)) {
      const result = new Set();
      for (const value of returns(node)) for (const dependency of dependencies(value, seen, paths)) result.add(dependency);
      return result;
    }
    if (ts.isIdentifier(node)) {
      // A property label is not a read of a same-named local source variable.
      // Shorthand and computed properties are expressions and still propagate.
      if (ts.isPropertyAccessExpression(node.parent) && node.parent.name === node
        || ts.isPropertyAssignment(node.parent) && node.parent.name === node) return new Set();
      const bound = binding(node);
      const values = [...(writes.get(bound) ?? [])];
      if (bound && (ts.isVariableDeclaration(bound) || ts.isParameter(bound))) values.push(bound.initializer);
      if (bound && ts.isBindingElement(bound)) values.push(bound.parent.parent.parent.parent.expression);
      if (bound && isFunction(bound)) values.push(...returns(bound));
      const result = new Set();
      for (const value of values) for (const dependency of dependencies(value, seen, paths)) result.add(dependency);
      return result;
    }
    // Once the compiled function is invoked, its return value is behavior, not
    // source text. Its code input is inspected independently at the sink below.
    if (!paths && (ts.isCallExpression(node) || ts.isNewExpression(node)) && execution(node)) return new Set();
    if (ts.isCallExpression(node)) {
      const callee = ts.isIdentifier(node.expression) ? binding(node.expression) : null;
      const fn = callee && ts.isVariableDeclaration(callee) ? callee.initializer : callee;
      if (fn && isFunction(fn)) {
        // Parameters already carry their actual writes. A local helper's
        // output depends on its returns, not every unrelated input argument.
        const result = new Set();
        for (const value of returns(fn)) for (const dependency of dependencies(value, seen, paths)) result.add(dependency);
        return result;
      }
      const initializer = callee && ts.isVariableDeclaration(callee) ? callee.initializer : node.expression;
      if (!paths && initializer && execution(initializer)) return new Set();
    }
    const result = new Set();
    ts.forEachChild(node, child => {
      for (const dependency of dependencies(child, seen, paths)) result.add(dependency);
    });
    return result;
  }
  const executed = new Set();
  const asserted = new Set();
  for (const call of calls) {
    if (execution(call)) {
      for (const argument of call.arguments ?? []) for (const read of dependencies(argument)) executed.add(read);
      if (ts.isPropertyAccessExpression(call.expression)) {
        for (const read of dependencies(call.expression.expression)) executed.add(read);
      }
    }
    let assertionExpression = call.expression;
    while (ts.isPropertyAccessExpression(assertionExpression)) assertionExpression = assertionExpression.expression;
    const assertion = ts.isIdentifier(assertionExpression) ? assertionExpression.text : '';
    if (/^(?:expect|expectTypeOf|assert)$/.test(assertion)) {
      for (const argument of call.arguments ?? []) for (const read of dependencies(argument)) asserted.add(read);
    }
  }
  const exempt = new Set();
  const readHelpers = findSourceReadHelpers(code);
  for (const read of executed) {
    if (asserted.has(read)) continue;
    for (const position of dependencies(read.arguments[0], new Set(), true)) exempt.add(position);
    // readSource('../x.ts') helpers keep their path at the call site. Only
    // calls whose result actually depends on this executed read qualify.
    for (const call of calls) {
      if (!ts.isIdentifier(call.expression) || !readHelpers.has(call.expression.text) || !dependencies(call).has(read)) continue;
      for (const argument of call.arguments ?? []) for (const position of dependencies(argument, new Set(), true)) exempt.add(position);
    }
  }
  return exempt;
}

/** Count unjustified rule hits in one unit test file. */
export function scanTestSource(source, { isGuard = false } = {}) {
  const code = stripComments(source);
  const lines = source.split(/\r?\n/);
  const executableCode = maskStrings(code);
  const resetModules = countModuleResets(code, lines);
  const { realWaits, shortRealWaits } = countRealWaits(executableCode, lines, code);
  const nonBigintInode = countNonBigintInodes(code);
  let sourceReads = 0;
  if (!isGuard && /\breadFile(?:Sync)?\b|\?raw/.test(code)) {
    const normalized = normalizeSourceReads(code);
    const sourceReadHelpers = findSourceReadHelpers(normalized.code);
    const anchorNames = findRepoAnchorNames(normalized.code);
    const executablePaths = /\bFunction\b|\brunIn(?:New)?Context\b/.test(normalized.code) ? executedSourcePaths(normalized.code) : new Set();
    for (const match of normalized.literals) {
      if (executablePaths.has(match.index)) continue;
      if (match[2].endsWith('?raw') || isSourcePathLiteral(normalized.code, match, sourceReadHelpers, anchorNames)) sourceReads += 1;
    }
  }
  return { resetModules, realWaits, shortRealWaits, sourceReads, nonBigintInode };
}

function walk(dir, out) {
  let entries;
  try {
    entries = readdirSync(dir, { withFileTypes: true });
  } catch {
    return;
  }
  for (const entry of entries) {
    if (entry.isDirectory()) {
      if (!SKIP_DIRS.has(entry.name) && !entry.name.startsWith('.')) walk(path.join(dir, entry.name), out);
    } else if (TEST_FILE.test(entry.name) && !NON_UNIT_TEST.test(entry.name)) {
      out.push(path.join(dir, entry.name));
    }
  }
}

// Host test cleanup must target processes the fixture started. Include scripts and
// integration fixtures omitted from the unit-test ratchet, with no baseline allowance.
const PROCESS_TOOL = /(?:^|[/\\])(?:pkill|killall)(?:\.exe)?$/i;
const NAME_KILL_COMMANDS = [
  // Executable following a shell control operator or wrapper.
  /(?:^|[;&|(\n]|\b(?:then|do|if|sudo|command|exec|xargs)\s+)\s*['"]?(?:[^\s'"`]+\/)?(?:pkill|killall)\b/i,
  /\bkill\s+(?:-[\w-]+\s+)*["']?(?:\$\(|`)[^\n)]*\b(?:pgrep|pidof)\b/i,
  /\b(?:pgrep|pidof)\b[^\n|]*\|\s*xargs\b[^\n|]*\bkill\b/i,
  /\btaskkill(?:\.exe)?\b[^\n;&|]*(?:\/im\b|\/fi\s+["\x27]?(?:imagename|windowtitle|services|modules)\b)/i,
  /\bstop-process\b[^\n;|]*-(?:process)?name\b|\bget-process\b(?![^\n|]*-id\b)[^\n|]*\|\s*stop-process\b/i,
  /\b(?:system|Popen|check_call|check_output|run|call)\s*\(\s*\[?\s*['"](?:[^'"]*[/\\])?(?:pkill|killall)\b/i,
];

function terminatesByName(text) {
  return NAME_KILL_COMMANDS.some(pattern => pattern.test(text));
}

// A file URL's pathname still contains percent escapes and may start with /C:/.
// HTTP routing uses pathname directly, so match only URL constructions rooted in a file.
function readsFileUrlPathname(ts, node) {
  if (!ts.isPropertyAccessExpression(node) || node.name.text !== 'pathname') return false;
  let url = node.expression;
  while (ts.isParenthesizedExpression(url)) url = url.expression;
  if (ts.isCallExpression(url) && url.expression.getText() === 'pathToFileURL') return true;
  if (!ts.isNewExpression(url) || url.expression.getText() !== 'URL') return false;
  const [value, base] = url.arguments ?? [];
  if (!value) return false;
  if (ts.isStringLiteralLike(value) && /^[a-z][a-z0-9+.-]*:/i.test(value.text)) return /^file:/i.test(value.text);
  return value.getText() === 'import.meta.url' || base?.getText() === 'import.meta.url'
    || (base && ts.isStringLiteralLike(base) && /^file:/i.test(base.text));
}

function hostTestAndScriptViolations(root = ROOT, env = process.env) {
  if (!existsSync(path.join(root, 'apps', 'host'))) return [];
  const files = execFileSync('git', ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--',
    'apps/host/'], { cwd: root, env, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024 }).split('\0');
  const violations = [];
  for (const file of files) {
    if (!/\.(?:[cm]?[jt]sx?|sh|bash|zsh|py|ps1|bat|cmd)$/i.test(file)) continue;
    if (!/(?:^|\/)(?:scripts|__tests__|__fixtures__|fixtures?|tests?|test-support|e2e)\//.test(file)
        && !/(?:\.(?:test|spec|selftest|e2e)\.|[.-]fixture\.|(?:^|\/)(?:break(?:s|-it)?|mutation)[.-])/.test(file)) continue;
    const fullPath = path.join(root, file);
    if (!existsSync(fullPath)) continue;
    const source = readFileSync(fullPath, 'utf8');
    if (!/\b(?:pathname|pkill|killall|pgrep|pidof|taskkill(?:\.exe)?|Stop-Process|Get-Process)\b/i.test(source)) continue;
    const hit = (index, message = '只能结束本次启动并记录了 PID 的进程') => violations.push(file + ':' + (1 + lineOf(source, index)) + ' — ' + message);
    if (!/\.[cm]?[jt]sx?$/.test(file)) {
      for (const match of source.matchAll(/^.*$/gm)) {
        if (!/^\s*#/.test(match[0]) && terminatesByName(match[0])) hit(match.index);
      }
      continue;
    }
    const ts = typescript ??= requireDesktop('typescript');
    const ast = parseTestSource(ts, source);
    const visit = node => {
      if (readsFileUrlPathname(ts, node)) hit(node.getStart(ast), '文件 URL 转为本地路径请使用 fileURLToPath');
      if (ts.isStringLiteralLike(node) || ts.isTemplateHead(node) || ts.isTemplateMiddle(node) || ts.isTemplateTail(node)) {
        // Reading a generated command, checking a command name in a fake, and
        // naming a test do not execute commands against the machine.
        const parent = node.parent;
        const callee = ts.isCallExpression(parent) ? parent.expression.getText(ast) : '';
        if (/^(?:it|test|describe)(?:\.|$)|\.(?:includes|toContain|toBe|endsWith|startsWith)$/.test(callee)
            || ts.isBinaryExpression(parent) && parent.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken) return;
        const command = node.text.trim();
        const taskkillByName = /(?:^|[/\\])taskkill(?:\.exe)?$/i.test(command) && ts.isCallExpression(parent)
          && parent.arguments[0] === node && /['"]\/{1,2}im['"]|['"]\/{1,2}fi['"]\s*,\s*['"](?:imagename|windowtitle|services|modules)\b/i.test(parent.arguments[1]?.getText(ast) ?? '');
        if (PROCESS_TOOL.test(command) || terminatesByName(command) || taskkillByName) hit(node.getStart(ast));
      }
      ts.forEachChild(node, visit);
    };
    visit(ast);
  }
  return violations;
}

async function loadGuardFiles(root) {
  const configUrl = pathToFileURL(path.join(root, 'scripts', 'test-workspaces.config.mjs'));
  const { default: manifest } = await import(configUrl.href);
  const guard = new Set();
  for (const workspace of manifest.workspaces) {
    for (const file of workspace.tiers?.guard?.include ?? []) {
      guard.add(path.posix.join(workspace.cwd, file));
    }
  }
  return guard;
}

export async function scanRepository(root = ROOT) {
  const files = [];
  for (const scanRoot of SCAN_ROOTS) walk(path.join(root, scanRoot), files);
  const guard = await loadGuardFiles(root);
  const counts = {};
  for (const file of files.sort()) {
    const rel = path.relative(root, file).split(path.sep).join('/');
    // Only explicitly registered contracts or frozen DB inputs may inspect
    // application source; their reload/wait rules still run, like guard suites.
    const result = scanTestSource(readFileSync(file, 'utf8'), { isGuard: guard.has(rel) || ROOT_SOURCE_CONTRACTS.has(rel) || DB_SOURCE_INPUTS.has(rel) });
    if (RULES.some((rule) => result[rule] > 0)) counts[rel] = result;
  }
  return counts;
}

/** Compare current counts with the ratchet baseline. */
export function compareWithBaseline(counts, baseline, rules = RULES) {
  const violations = [];
  const tightenable = [];
  for (const [file, current] of Object.entries(counts)) {
    const allowed = baseline[file] ?? {};
    for (const rule of rules) {
      const limit = allowed[rule] ?? 0;
      if ((current[rule] ?? 0) > limit) violations.push({ file, rule, current: current[rule] ?? 0, limit });
    }
  }
  for (const [file, allowed] of Object.entries(baseline)) {
    const current = counts[file] ?? {};
    if (rules.some((rule) => (current[rule] ?? 0) < (allowed[rule] ?? 0))) tightenable.push(file);
  }
  return { violations, tightenable };
}

const HINTS = {
  resetModules: 'beforeEach/afterEach 及其准备、清理 helper 禁止重载模块，写理由也不豁免；显式重启边界上一行写 `// reset-modules: <原因>`；优先用生产代码的 dispose/reset 或依赖注入',
  realWaits: '改用 vi.useFakeTimers() 或等待真实事件；确需真实等待时上一行写 `// real-wait: <原因>`',
  shortRealWaits: '10ms–99ms 的真实 setTimeout/sleep 同样容易制造时序竞态；改用 vi.useFakeTimers() 或显式事件/Promise gate，确需真实等待时上一行写 `// real-wait: <原因>`',
  sourceReads: '普通单测不得读取源码文本做字面量断言；改为经生产入口验证行为，纯跨文件契约移入对应包的 guard tier',
  nonBigintInode: '跨平台物理文件身份比较强制使用 `stat`/`lstat`/`fstat` 的 `{ bigint: true }`，禁止用 Number 比较 `.ino`（Windows 64 位 inode 会丢失精度；不接受理由豁免）',
};

function parseBaseline(text, label) {
  let body;
  try { body = JSON.parse(text); } catch { throw new Error('invalid baseline JSON: ' + label); }
  const record = value => value !== null && typeof value === 'object' && !Array.isArray(value);
  if (!record(body) || !record(body.files)) throw new Error('invalid baseline files: ' + label);
  let rules;
  if (body.rules === undefined) {
    rules = [...LEGACY_RULES];
  } else {
    if (!Array.isArray(body.rules) || body.rules.length === 0) throw new Error('invalid baseline rules: ' + label);
    const seen = new Set();
    for (const rule of body.rules) {
      if (typeof rule !== 'string' || !RULES.includes(rule) || seen.has(rule)) {
        throw new Error('invalid baseline rules: ' + label);
      }
      seen.add(rule);
    }
    rules = [...body.rules];
  }
  const trackedSet = new Set(rules);
  for (const [file, fileRules] of Object.entries(body.files)) {
    if (!record(fileRules) || Object.entries(fileRules).some(([rule, count]) => !trackedSet.has(rule) || !Number.isSafeInteger(count) || count < 0)) {
      throw new Error('invalid baseline limits: ' + label + ' (' + file + ')');
    }
  }
  return { files: body.files, rules };
}

function readBaseline(root = ROOT) {
  const baselinePath = path.join(root, BASELINE_REL);
  if (!existsSync(baselinePath)) return { files: {}, rules: [] };
  return parseBaseline(readFileSync(baselinePath, 'utf8'), BASELINE_REL);
}

function readTrustedBaseline(root = ROOT, env = process.env) {
  const event = env.GITHUB_EVENT_PATH ? JSON.parse(readFileSync(env.GITHUB_EVENT_PATH, 'utf8')) : {};
  const remoteBase = env.GITHUB_BASE_REF ? 'refs/remotes/origin/' + env.GITHUB_BASE_REF : null;
  const eventName = env.GITHUB_EVENT_NAME;
  let ref;
  if (eventName === 'pull_request') ref = event.pull_request?.base?.sha ?? remoteBase;
  else if (eventName === 'merge_group') ref = event.merge_group?.base_sha;
  else if (eventName === 'push') ref = event.before;
  else ref = remoteBase ?? 'refs/remotes/origin/main';
  if (!ref || /^0+$/.test(ref)) throw new Error('trusted Git base is unavailable for ' + (eventName || 'local check'));
  const git = args => execFileSync('git', args, { cwd: root, env, encoding: 'utf8', stdio: ['ignore', 'pipe', 'pipe'] }).trim();
  let commit;
  let entry;
  try {
    commit = git(['rev-parse', '--verify', '--end-of-options', ref + '^{commit}']);
    entry = git(['ls-tree', '--name-only', commit, '--', BASELINE_REL]);
  } catch {
    throw new Error('trusted Git base cannot be read: ' + ref);
  }
  // Only a successfully read commit with no baseline path is first adoption.
  // Missing refs/history and Git failures must never silently bootstrap.
  if (!entry) return { files: null, rules: [], commit };
  let text;
  try { text = git(['show', commit + ':' + BASELINE_REL]); }
  catch { throw new Error('trusted Git baseline cannot be read: ' + commit); }
  const parsed = parseBaseline(text, 'trusted ' + commit);
  return { files: parsed.files, rules: parsed.rules, commit };
}

function writeBaseline(files, root = ROOT) {
  const baselinePath = path.join(root, BASELINE_REL);
  const sorted = Object.fromEntries(Object.entries(files).sort(([a], [b]) => a.localeCompare(b)));
  const body = {
    description: 'Ratchet baseline for scripts/check-test-hygiene.mjs. Counts may only go down; see engineering-conventions.md §3.2.',
    rules: [...RULES],
    files: sorted,
  };
  writeFileSync(baselinePath, `${JSON.stringify(body, null, 2)}\n`);
}

export async function main(
  args = process.argv.slice(2),
  { root = ROOT, env = process.env, log = console.log, error = console.error } = {},
) {
  const baselinePath = path.join(root, BASELINE_REL);
  const trusted = readTrustedBaseline(root, env);
  const hasBaseline = existsSync(baselinePath);
  const baselineData = readBaseline(root);
  const baseline = baselineData.files;
  if (!hasBaseline && (trusted.files !== null || !args.includes('--update'))) throw new Error('baseline is missing: ' + BASELINE_REL);
  if (trusted.files === null) log('[test-hygiene] bootstrap: trusted base ' + trusted.commit + ' has no baseline yet');
  else if (!args.includes('--update')) {
    const raised = compareWithBaseline(baseline, trusted.files, trusted.rules).violations;
    if (raised.length > 0) {
      for (const item of raised) error('[test-hygiene] baseline cannot increase ' + item.file + ' ' + item.rule + ': ' + item.limit + ' -> ' + item.current);
      return 1;
    }
    const localRuleSet = new Set(baselineData.rules);
    if (trusted.rules.some(rule => !localRuleSet.has(rule))) {
      throw new Error('invalid baseline rules: missing tracked rule(s) from trusted base');
    }
  }
  const hostViolations = hostTestAndScriptViolations(root, env);
  if (hostViolations.length) {
    for (const violation of hostViolations) error('[test-hygiene] ' + violation);
    return 1;
  }
  const counts = await scanRepository(root);
  const { violations, tightenable } = compareWithBaseline(counts, baseline);
  if (args.includes('--update')) {
    const trustedRuleSet = new Set(trusted.rules);
    const localRuleSet = new Set(baselineData.rules);
    // Only rules not yet recorded in either trusted or local baseline may record
    // their initial debt; once a baseline file exists, every tracked rule may only
    // stay flat or tighten even before the trusted Git base advances.
    const lockedRules = RULES.filter(rule => trustedRuleSet.has(rule) || localRuleSet.has(rule));
    const lockedViolations = hasBaseline ? compareWithBaseline(counts, baseline, lockedRules).violations : [];
    if (lockedViolations.length > 0) {
      for (const v of lockedViolations) error(`refusing to raise ${v.rule} for ${v.file}: ${v.limit} -> ${v.current}`);
      error('[test-hygiene] --update only tightens the baseline; fix the new hits instead.');
      return 1;
    }
    const next = {};
    for (const [file, current] of Object.entries(counts)) {
      const entry = Object.fromEntries(RULES.filter((rule) => current[rule] > 0).map((rule) => [rule, current[rule]]));
      if (Object.keys(entry).length > 0) next[file] = entry;
    }
    // Repair a stale raised baseline only after the source debt has been fixed.
    // The generated replacement must still fit the trusted Git baseline for all tracked rules.
    if (trusted.files !== null) {
      const raised = compareWithBaseline(next, trusted.files, trusted.rules).violations;
      if (raised.length > 0) {
        for (const item of raised) error('[test-hygiene] baseline cannot increase ' + item.file + ' ' + item.rule + ': ' + item.limit + ' -> ' + item.current);
        return 1;
      }
    }
    writeBaseline(next, root);
    log(`[test-hygiene] baseline updated: ${Object.keys(next).length} files`);
    return 0;
  }
  if (violations.length === 0) {
    if (tightenable.length > 0) {
      error(`[test-hygiene] FAIL — ${tightenable.length} baseline entries can be tightened; run node scripts/check-test-hygiene.mjs --update`);
      return 1;
    }
    log(`[test-hygiene] PASS (${Object.keys(counts).length} files within baseline)`);
    return 0;
  }
  for (const v of violations) {
    error(`❌ [${v.rule}] ${v.file}: ${v.current} unjustified hit(s), baseline allows ${v.limit}`);
    error(`   ${HINTS[v.rule]}`);
  }
  error('[test-hygiene] FAIL — see docs/dev-rules/engineering-conventions.md §3.2');
  return 1;
}

// macOS temp directories and linked CLI entrypoints may spell the same file
// differently from import.meta.url, which Node resolves to its real path.
if (process.argv[1] && existsSync(process.argv[1]) && realpathSync(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().then((code) => { process.exitCode = code; }, (error) => {
    console.error(`[test-hygiene] ${error.message}`);
    process.exitCode = 2;
  });
}

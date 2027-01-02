#!/usr/bin/env node

import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import path from 'node:path';
import process from 'node:process';
import { createRequire } from 'node:module';
import { fileURLToPath } from 'node:url';
import { SCAN_ROOTS as COMMENT_SCAN_ROOTS, scanRepositoryComments } from './shared/comment-policy.mjs';

const ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const BASELINE_REL = 'scripts/engineering-guards-baseline.json';
const BASELINE_PATH = path.join(ROOT, BASELINE_REL);
const SOURCE_SCAN_ROOTS = ['apps', 'packages'];
const SKIP_DIRS = new Set([
  'node_modules',
  '.git',
  'dist',
  'out',
  'build',
  'coverage',
  '.vite',
  '.expo',
  '.turbo',
  'vendor',
  '__tests__',
  'fixtures',
]);

const requireDesktop = createRequire(new URL('../apps/desktop/package.json', import.meta.url));

const MODEL_IDENTITY_RULES_REL = 'packages/model-providers/catalog/model-identity.json';
const MODEL_IDENTITY_RULES = JSON.parse(fs.readFileSync(path.join(ROOT, MODEL_IDENTITY_RULES_REL), 'utf8'));
const MODEL_VENDORS = new Set([
  ...MODEL_IDENTITY_RULES.families.flatMap((family) => family.vendors ?? []),
  ...(MODEL_IDENTITY_RULES.publishers ?? []),
]);
const MODEL_FAMILY_IDS = new Set(MODEL_IDENTITY_RULES.families.map((family) => family.id));
const MODEL_VOCABULARY_ALLOWLIST = [
  'packages/model-providers/src/modelIdentity/',
  'packages/model-providers/src/providerBranding.ts',
  'packages/model-providers/src/compactModelName.ts',
];
const MODEL_VENDOR_ALTERNATION_RE = /\((?:\?:)?([^()]*\|[^()]*)\)/g;
const MODEL_FAMILY_MAPPING_RE = /['"]?([a-z0-9][a-z0-9_-]*)['"]?\s*:\s*['"]([a-z0-9][a-z0-9_-]*)['"]/g;
const MODEL_VOCABULARY_MIN_HITS = 4;
let cachedTs;
function loadTs() {
  if (!cachedTs) cachedTs = requireDesktop('typescript');
  return cachedTs;
}

const STARTUP_ENTRY_FILE = 'apps/desktop/src/main/index.ts';

export const STRICT_RULES = [
  'pkgNoAppImports',
  'rendererNoPrivilegedImports',
  'sharedCoreNoElectron',
  'browserWindowSecurity',
  'preloadNoRawIpcRenderer',
  'singleCspHeadersListener',
  'forgeFusesLocked',
  'noIpcErrorCodeCast',
  'noManualIpcErrorRegex',
  'noSvgDirectAnimation',
  'noOptionalChainingOnSecurityHooks',
  'noUnsafeInodeIsInteger',
  'noSignedBigintInodeComparison',
  'noOrdinaryComments',
  'noUnapprovedNativeMessageBox',
  'noLocalModelVocabulary',
  'noAdHocExecutionPolicyGates',
  'noDirectFrontmatterParser',
  'noStartupBareExit',
  'noMainProcessFsWatch',
];

const FS_WATCH_DETAIL = 'use watchPath from pathWatch.ts: a directory fs.watch freezes the macOS main process while fseventsd restarts';

export const RATCHET_RULES = [
  'noBareConsoleLog',
  'noMainDynamicImport',
  'prodNonBigintInode',
  'noNewSendSync',
  'noMainSyncSqliteOutsideLocalDb',
  'noUnsafeInodeNumberCast',
  'requireMotionReduceOnLoopAnim',
  'memoCustomComparatorPropCoverage',
  'mobileWholeDeviceLinkSubscription',
  'mobileInlineScreenOptions',
  'mobileCallbackOnLiveTaskState',
  'desktopPersistentUseCallback',
];

const LOCKED_BW_BOOLEANS = {
  sandbox: true,
  contextIsolation: true,
  nodeIntegration: false,
  nodeIntegrationInSubFrames: false,
  nodeIntegrationInWorker: false,
  webSecurity: true,
  allowRunningInsecureContent: false,
  experimentalFeatures: false,
  plugins: false,
  navigateOnDragDrop: false,
};

const REQUIRED_FORGE_FUSES = {
  RunAsNode: false,
  EnableCookieEncryption: true,
  EnableNodeOptionsEnvironmentVariable: false,
  EnableNodeCliInspectArguments: false,
  EnableEmbeddedAsarIntegrityValidation: true,
  OnlyLoadAppFromAsar: true,
};

const SVG_ICON_TAGS = new Set([
  'svg',
  'Loader',
  'Loader2',
  'LoaderCircle',
  'RefreshCw',
  'RefreshCcw',
  'RotateCw',
  'RotateCcw',
  'Sparkles',
]);
const COMPOSITOR_ANIM_CLASS_RE = /\banimate-(?:spinner|spin|pulse|bounce|ping)\b/;
const MOTION_REDUCE_GUARD_RE = /\bmotion-(?:reduce|safe):/;
const SECURITY_HOOK_METHOD_NAMES = new Set([
  'setWindowOpenHandler',
  'setPermissionRequestHandler',
  'onHeadersReceived',
]);
const SECURITY_NAV_EVENTS = new Set(['will-navigate', 'will-redirect']);
const STAT_FUNC_NAMES = new Set(['stat', 'lstat', 'fstat', 'statSync', 'lstatSync', 'fstatSync']);
const FRONTMATTER_PACKAGE_PREFIX = 'packages/frontmatter/';
const FRONTMATTER_PARSER_MODULE_RE = /^gray-matter(?:\/|$)/;
const NATIVE_MESSAGE_BOX_ALLOWLIST = new Set([
  'apps/desktop/src/main/agent-binaries/initialEngineChoiceDialog.desktop.ts',
  'apps/desktop/src/main/agent-island/archiveConfirmation.ts',
  'apps/desktop/src/main/agent-island/service.ts',
  'apps/desktop/src/main/attachedWindowDataCopyPrompt.ts',
  'apps/desktop/src/main/installCliCommand.ts',
  'apps/desktop/src/main/logSupport.ts',
  'apps/desktop/src/main/region-screenshot/index.ts',
  'apps/desktop/src/main/region-screenshot/save.ts',
  'apps/desktop/src/main/remote-desktop/privacyScreen.ts',
  'apps/desktop/src/main/rsb-browser-webauthn.ts',
  'apps/desktop/src/main/setup-migration/transferPrompt.ts',
]);
const EXECUTION_POLICY_FORCE_CONFIRM_ALLOWLIST = new Set([
  'apps/desktop/src/main/policy/executionPolicyBridgeCore.ts',
  'apps/desktop/src/main/im/shared/channelToolPolicy.ts',
  'apps/desktop/src/main/remote-agent/wire.ts',
  'packages/maker-core/src/agents/acp/session.ts',
  'packages/maker-core/src/agents/pi/index.ts',
]);
const EXECUTION_POLICY_MATCHER_IMPORT_ALLOWLIST = new Set([
  'apps/desktop/src/main/policy/executionPolicyBridgeCore.ts',
  'apps/desktop/src/main/im/shared/channelToolPolicy.ts',
  'apps/desktop/src/main/remote-agent/wire.ts',
]);
const EXECUTION_POLICY_DESTRUCTIVE_ALLOWLIST = new Set([
  'apps/desktop/src/main/destructiveGuard.ts',
  'apps/desktop/src/main/im/shared/channelToolPolicy.ts',
  'apps/desktop/src/main/im/shared/turnRunner.ts',
]);
const EXECUTION_POLICY_CANONICAL_MATCHERS = new Set([
  'channelForceConfirmToolCall',
  'channelForceConfirmMutatingToolCall',
  'channelGuestForceConfirmToolCall',
  'channelGuestForceConfirmMutatingToolCall',
  'sharedTaskGuestForceConfirmToolCall',
  'createSharedTaskGuestMemoryTurnPolicy',
]);
const EXECUTION_POLICY_DESTRUCTIVE_HELPERS = new Set([
  'checkDestructiveToolCall',
  'checkChannelDestructiveToolCall',
  'buildDestructiveDenyMessage',
]);
const EXECUTION_POLICY_MODE_SCOPES = [
  'apps/desktop/src/main/im/',
  'apps/desktop/src/main/hook-control/',
  'apps/desktop/src/main/maker-host/auto-permission-reviewer.ts',
];
const EXECUTION_POLICY_CONTROLLER_REL = 'packages/maker-shared/src/executionPolicy.ts';
const PERMISSION_MODE_LITERALS = new Set(['ask', 'auto', 'bypassPermissions']);
const REQUESTER_IDENTITY_RE = /guest|companion|owner/i;
const PERMISSION_MODE_MEMBER_RE = /^(?:max)?(?:permission)?mode$/i;

function isPermissionModeLiteral(ts, node) {
  let expr = node;
  while (ts.isParenthesizedExpression(expr) || ts.isAsExpression(expr)) expr = expr.expression;
  return ts.isStringLiteralLike(expr) && PERMISSION_MODE_LITERALS.has(expr.text);
}

function isEqualityComparison(ts, node) {
  return ts.isBinaryExpression(node) && (
    node.operatorToken.kind === ts.SyntaxKind.EqualsEqualsEqualsToken ||
    node.operatorToken.kind === ts.SyntaxKind.ExclamationEqualsEqualsToken
  );
}

function isLogicalExpression(ts, node) {
  return ts.isBinaryExpression(node) && (
    node.operatorToken.kind === ts.SyntaxKind.AmpersandAmpersandToken ||
    node.operatorToken.kind === ts.SyntaxKind.BarBarToken
  );
}

function logicalOperands(ts, node) {
  let expr = node;
  while (ts.isParenthesizedExpression(expr)) expr = expr.expression;
  return isLogicalExpression(ts, expr)
    ? [...logicalOperands(ts, expr.left), ...logicalOperands(ts, expr.right)]
    : [expr];
}

function choosesRequesterPermissionMode(ts, sf, node) {
  if (ts.isConditionalExpression(node)) {
    const branches = [node.whenTrue, node.whenFalse];
    if (!branches.some((branch) => isPermissionModeLiteral(ts, branch))) return false;
    return REQUESTER_IDENTITY_RE.test(node.condition.getText(sf)) ||
      branches.some((branch) => ts.isPropertyAccessExpression(branch) && PERMISSION_MODE_MEMBER_RE.test(branch.name.text));
  }
  if (!isLogicalExpression(ts, node) || isLogicalExpression(ts, node.parent)) return false;
  const operands = logicalOperands(ts, node);
  const comparesMode = (operand) => isEqualityComparison(ts, operand) &&
    (isPermissionModeLiteral(ts, operand.left) || isPermissionModeLiteral(ts, operand.right));
  return operands.some(comparesMode) &&
    operands.some((operand) => !comparesMode(operand) && REQUESTER_IDENTITY_RE.test(operand.getText(sf)));
}

function comparesRequesterAuthority(ts, node) {
  if (!isEqualityComparison(ts, node)) return false;
  const sides = [node.left, node.right];
  return sides.some((side) => ts.isStringLiteralLike(side) && (side.text === 'guest' || side.text === 'unknown')) &&
    sides.some((side) => (ts.isPropertyAccessExpression(side) && side.name.text === 'requesterAuthority') ||
      (ts.isIdentifier(side) && side.text === 'requesterAuthority'));
}

function hasOptionalChainInExpression(ts, expr) {
  let cur = expr;
  while (cur) {
    if (ts.isPropertyAccessExpression(cur) || ts.isElementAccessExpression(cur) || ts.isCallExpression(cur)) {
      if (cur.questionDotToken) return true;
      cur = cur.expression;
      continue;
    }
    if (ts.isParenthesizedExpression(cur)) {
      cur = cur.expression;
      continue;
    }
    break;
  }
  return false;
}

function toPosix(p) {
  return p.replace(/\\/g, '/');
}

function isTestFile(rel) {
  return (
    rel.includes('/__tests__/') ||
    /\.(?:test|spec)\.[cm]?[jt]sx?$/.test(rel) ||
    rel.includes('.bench.')
  );
}

function parseSource(ts, filePath, code) {
  const kind = filePath.endsWith('.tsx') || filePath.endsWith('.jsx')
    ? ts.ScriptKind.TSX
    : ts.ScriptKind.TS;
  return ts.createSourceFile(filePath, code, ts.ScriptTarget.Latest, true, kind);
}

function lineOf(sf, node) {
  return sf.getLineAndCharacterOfPosition(node.getStart(sf)).line + 1;
}

function getPropName(ts, nameNode) {
  if (!nameNode) return null;
  if (ts.isIdentifier(nameNode) || ts.isStringLiteral(nameNode) || ts.isNumericLiteral(nameNode)) {
    return nameNode.text;
  }
  if (
    ts.isComputedPropertyName(nameNode) &&
    (ts.isStringLiteral(nameNode.expression) || ts.isNoSubstitutionTemplateLiteral(nameNode.expression))
  ) {
    return nameNode.expression.text;
  }
  return null;
}

function getBooleanLiteral(ts, expr) {
  if (!expr) return undefined;
  if (expr.kind === ts.SyntaxKind.TrueKeyword) return true;
  if (expr.kind === ts.SyntaxKind.FalseKeyword) return false;
  return undefined;
}

function hasBigintTrueOption(ts, callExpr) {
  for (const arg of callExpr.arguments) {
    if (ts.isObjectLiteralExpression(arg)) {
      for (const prop of arg.properties) {
        if (ts.isPropertyAssignment(prop) && getPropName(ts, prop.name) === 'bigint') {
          if (getBooleanLiteral(ts, prop.initializer) === true) return true;
        }
      }
    } else if (ts.isIdentifier(arg) && /bigint/i.test(arg.text)) {
      return true;
    }
  }
  return false;
}

function inspectBrowserWindowExpr(ts, sf, node, add) {
  const arg = node.arguments?.[0];
  if (!arg || !ts.isObjectLiteralExpression(arg)) return;
  let wpProp = null;
  for (const prop of arg.properties) {
    if (ts.isPropertyAssignment(prop) && getPropName(ts, prop.name) === 'webPreferences') {
      wpProp = prop;
    }
  }
  if (!wpProp || !ts.isPropertyAssignment(wpProp)) {
    add('browserWindowSecurity', lineOf(sf, node), 'new BrowserWindow() missing explicit webPreferences');
    return;
  }
  const init = wpProp.initializer;
  if (ts.isCallExpression(init)) {
    const calleeText = init.expression.getText(sf);
    if (calleeText === 'createSecureWebPreferences' || calleeText.endsWith('.createSecureWebPreferences')) {
      return;
    }
  }
  if (!ts.isObjectLiteralExpression(init)) {
    add('browserWindowSecurity', lineOf(sf, init), 'BrowserWindow webPreferences must use createSecureWebPreferences() or explicit security object literal');
    return;
  }

  const state = new Map();
  for (const key of Object.keys(LOCKED_BW_BOOLEANS)) {
    state.set(key, { status: 'missing', node: init });
  }

  for (const prop of init.properties) {
    if (ts.isSpreadAssignment(prop)) {
      const exprText = prop.expression.getText(sf);
      if (exprText === 'LOCKED_SECURE_WEB_PREFERENCES' || exprText.endsWith('.LOCKED_SECURE_WEB_PREFERENCES')) {
        for (const key of Object.keys(LOCKED_BW_BOOLEANS)) {
          state.set(key, { status: 'locked', node: prop });
        }
      } else {
        for (const [key, entry] of state.entries()) {
          if (entry.status === 'locked') {
            state.set(key, { status: 'overridden_by_spread', node: prop });
          }
        }
      }
      continue;
    }
    if (ts.isShorthandPropertyAssignment(prop)) {
      const key = prop.name.text;
      if (key === 'enableBlinkFeatures') {
        add('browserWindowSecurity', lineOf(sf, prop), 'BrowserWindow webPreferences must never set enableBlinkFeatures');
        continue;
      }
      if (key in LOCKED_BW_BOOLEANS) {
        state.set(key, { status: 'invalid', node: prop });
      }
      continue;
    }
    if (!ts.isPropertyAssignment(prop)) continue;
    const key = getPropName(ts, prop.name);
    if (!key) {
      if (ts.isComputedPropertyName(prop.name)) {
        for (const [lockedKey, entry] of state.entries()) {
          if (entry.status === 'locked') {
            state.set(lockedKey, { status: 'overridden_by_computed', node: prop });
          }
        }
      }
      continue;
    }
    if (key === 'enableBlinkFeatures') {
      add('browserWindowSecurity', lineOf(sf, prop), 'BrowserWindow webPreferences must never set enableBlinkFeatures');
      continue;
    }
    if (key in LOCKED_BW_BOOLEANS) {
      const val = getBooleanLiteral(ts, prop.initializer);
      state.set(key, {
        status: val === LOCKED_BW_BOOLEANS[key] ? 'locked' : 'invalid',
        node: prop,
      });
    }
  }

  const reportedOverrideNodes = new Set();
  for (const [key, expected] of Object.entries(LOCKED_BW_BOOLEANS)) {
    const entry = state.get(key);
    if (entry.status === 'locked') continue;
    if (entry.status === 'invalid') {
      add('browserWindowSecurity', lineOf(sf, entry.node), `BrowserWindow webPreferences.${key} must be ${expected}`);
    } else if (entry.status === 'overridden_by_spread') {
      if (!reportedOverrideNodes.has(entry.node)) {
        reportedOverrideNodes.add(entry.node);
        add(
          'browserWindowSecurity',
          lineOf(sf, entry.node),
          'BrowserWindow webPreferences must not spread arbitrary objects after locked security preferences (place ...LOCKED_SECURE_WEB_PREFERENCES last)',
        );
      }
    } else if (entry.status === 'overridden_by_computed') {
      if (!reportedOverrideNodes.has(entry.node)) {
        reportedOverrideNodes.add(entry.node);
        add(
          'browserWindowSecurity',
          lineOf(sf, entry.node),
          'BrowserWindow webPreferences must not set dynamic computed keys after locked security preferences (place ...LOCKED_SECURE_WEB_PREFERENCES last)',
        );
      }
    } else {
      add('browserWindowSecurity', lineOf(sf, init), `BrowserWindow webPreferences missing explicit ${key}: ${expected}`);
    }
  }
}

function inspectForgeFuses(ts, sf, add) {
  let foundFuses = false;
  const seen = new Map();
  function visit(node) {
    if (ts.isNewExpression(node) && node.expression.getText(sf) === 'FusesPlugin') {
      foundFuses = true;
      const arg = node.arguments?.[0];
      if (arg && ts.isObjectLiteralExpression(arg)) {
        for (const prop of arg.properties) {
          if (!ts.isPropertyAssignment(prop)) continue;
          const nameText = prop.name.getText(sf);
          const m = /FuseV1Options\.([A-Za-z0-9_]+)/.exec(nameText);
          if (m) {
            seen.set(m[1], getBooleanLiteral(ts, prop.initializer));
          }
        }
      }
    }
    ts.forEachChild(node, visit);
  }
  visit(sf);
  if (!foundFuses) {
    add('forgeFusesLocked', 1, 'apps/desktop/forge.config.ts missing FusesPlugin configuration');
    return;
  }
  for (const [fuse, expected] of Object.entries(REQUIRED_FORGE_FUSES)) {
    if (seen.get(fuse) !== expected) {
      add('forgeFusesLocked', 1, `Electron Fuse ${fuse} must be ${expected} (got ${String(seen.get(fuse))})`);
    }
  }
}

function collectObjectBindingPropNames(ts, pattern) {
  const names = [];
  let hasRest = false;
  for (const el of pattern.elements) {
    if (el.dotDotDotToken) {
      hasRest = true;
      continue;
    }
    const name = el.propertyName
      ? getPropName(ts, el.propertyName)
      : (ts.isIdentifier(el.name) ? el.name.text : null);
    if (name) names.push(name);
  }
  return { names, hasRest };
}

function collectTopLevelFunctions(ts, sf) {
  const map = new Map();
  for (const stmt of sf.statements) {
    if (ts.isFunctionDeclaration(stmt) && stmt.name) {
      map.set(stmt.name.text, stmt);
    } else if (ts.isVariableStatement(stmt)) {
      for (const decl of stmt.declarationList.declarations) {
        if (ts.isIdentifier(decl.name) && decl.initializer) {
          let init = decl.initializer;
          while (ts.isParenthesizedExpression(init)) init = init.expression;
          if (ts.isFunctionExpression(init) || ts.isArrowFunction(init)) {
            map.set(decl.name.text, init);
          }
        }
      }
    }
  }
  return map;
}

function resolveFunctionLike(ts, expr, topLevelFns) {
  let cur = expr;
  while (ts.isParenthesizedExpression(cur)) cur = cur.expression;
  if (ts.isFunctionExpression(cur) || ts.isArrowFunction(cur)) return cur;
  if (ts.isIdentifier(cur)) return topLevelFns.get(cur.text) ?? null;
  return null;
}

function extractMemoIgnoreProps(code, ranges) {
  const ignored = new Set();
  for (const [start, end] of ranges) {
    const slice = code.slice(Math.max(0, start), Math.min(code.length, end));
    for (const match of slice.matchAll(/memo-ignore-prop\s*:\s*([A-Za-z0-9_,\s]+)/g)) {
      for (const raw of match[1].split(/[,\s]+/)) {
        const trimmed = raw.trim();
        if (trimmed) ignored.add(trimmed);
      }
    }
  }
  return ignored;
}

function inspectMemoCustomComparator(ts, sf, code, callExpr, topLevelFns, add) {
  const compFn = resolveFunctionLike(ts, callExpr.arguments[0], topLevelFns);
  const cmpFn = resolveFunctionLike(ts, callExpr.arguments[1], topLevelFns);
  if (!compFn || !cmpFn) return;

  const firstParam = compFn.parameters[0];
  if (!firstParam || !ts.isObjectBindingPattern(firstParam.name)) return;
  const { names: componentProps } = collectObjectBindingPropNames(ts, firstParam.name);
  if (componentProps.length === 0) return;

  const coveredProps = new Set();
  const cmpParamNames = new Set();
  let isDynamic = false;

  for (const param of cmpFn.parameters.slice(0, 2)) {
    if (ts.isIdentifier(param.name)) {
      cmpParamNames.add(param.name.text);
    } else if (ts.isObjectBindingPattern(param.name)) {
      const { names, hasRest } = collectObjectBindingPropNames(ts, param.name);
      if (hasRest) isDynamic = true;
      for (const n of names) coveredProps.add(n);
    }
  }
  if (isDynamic) return;

  function scanComparator(node) {
    if (isDynamic) return;
    if (ts.isCallExpression(node)) {
      for (const arg of node.arguments) {
        if (ts.isIdentifier(arg) && cmpParamNames.has(arg.text)) {
          isDynamic = true;
          return;
        }
      }
    }
    if (ts.isSpreadAssignment(node) && ts.isIdentifier(node.expression) && cmpParamNames.has(node.expression.text)) {
      isDynamic = true;
      return;
    }
    if (ts.isForInStatement(node) && ts.isIdentifier(node.expression) && cmpParamNames.has(node.expression.text)) {
      isDynamic = true;
      return;
    }
    if (
      ts.isPropertyAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      cmpParamNames.has(node.expression.text)
    ) {
      coveredProps.add(node.name.text);
    }
    if (
      ts.isElementAccessExpression(node) &&
      ts.isIdentifier(node.expression) &&
      cmpParamNames.has(node.expression.text) &&
      node.argumentExpression &&
      ts.isStringLiteral(node.argumentExpression)
    ) {
      coveredProps.add(node.argumentExpression.text);
    }
    if (
      ts.isVariableDeclaration(node) &&
      ts.isObjectBindingPattern(node.name) &&
      node.initializer &&
      ts.isIdentifier(node.initializer) &&
      cmpParamNames.has(node.initializer.text)
    ) {
      const { names, hasRest } = collectObjectBindingPropNames(ts, node.name);
      if (hasRest) {
        isDynamic = true;
        return;
      }
      for (const n of names) coveredProps.add(n);
    }
    ts.forEachChild(node, scanComparator);
  }

  if (cmpFn.body) scanComparator(cmpFn.body);
  if (isDynamic) return;

  let enclosingStmt = callExpr;
  while (enclosingStmt.parent && !ts.isSourceFile(enclosingStmt.parent)) {
    if (ts.isStatement(enclosingStmt)) break;
    enclosingStmt = enclosingStmt.parent;
  }
  const commentRanges = [
    [enclosingStmt.getFullStart(), enclosingStmt.getStart(sf)],
    [callExpr.getFullStart(), callExpr.getEnd()],
    [cmpFn.getFullStart(), cmpFn.getEnd()],
  ];
  const ignoredProps = extractMemoIgnoreProps(code, commentRanges);
  const line = lineOf(sf, callExpr);
  for (const prop of componentProps) {
    if (!coveredProps.has(prop) && !ignoredProps.has(prop)) {
      add(
        'memoCustomComparatorPropCoverage',
        line,
        `custom React.memo comparator does not reference destructured prop "${prop}" (update comparator or add // memo-ignore-prop: ${prop})`,
      );
    }
  }
}

export function scanFileSource(relPath, code) {
  const rel = toPosix(relPath);
  const ts = loadTs();
  const sf = parseSource(ts, rel, code);
  const hits = [];
  const add = (rule, line, detail) => hits.push({ rule, file: rel, line, detail });

  if (rel === 'apps/desktop/forge.config.ts') {
    inspectForgeFuses(ts, sf, add);
    return hits;
  }

  const inPackages = rel.startsWith('packages/');
  const inDesktopRenderer = rel.startsWith('apps/desktop/src/renderer/');
  const inDesktopMain = rel.startsWith('apps/desktop/src/main/');
  const inDesktopPreload = rel.startsWith('apps/desktop/src/preload/');
  const inMobile = rel.startsWith('apps/mobile/');
  const isSharedCore = inDesktopMain && rel.endsWith('Core.ts');
  const isLoggerFile = rel.endsWith('/logger.ts') || rel === 'apps/desktop/src/main/logger.ts';
  const inLocalDb = rel.startsWith('apps/desktop/src/main/localDb/') || rel.startsWith('apps/desktop/drizzle/');
  const isTsxOrJsx = rel.endsWith('.tsx') || rel.endsWith('.jsx');
  const guardsFsWatch = inDesktopMain && rel !== 'apps/desktop/src/main/pathWatch.ts' &&
    rel !== 'apps/desktop/src/main/path-watch-host/PathWatchServer.ts';
  const fsNamespaces = new Set();
  const accessedName = (node) => {
    if (ts.isPropertyAccessExpression(node)) return node.name.text;
    return ts.isElementAccessExpression(node) && ts.isStringLiteralLike(node.argumentExpression) ? node.argumentExpression.text : null;
  };
  const isFsObject = (node) => ts.isIdentifier(node)
    ? fsNamespaces.has(node.text)
    : ['promises', 'default'].includes(accessedName(node)) && isFsObject(node.expression);
  const topLevelFns = isTsxOrJsx ? collectTopLevelFunctions(ts, sf) : null;

  let fileReadsIno = false;
  const nonBigintStatLines = [];
  const useCallbackAliases = new Set(['useCallback']);

  function checkImportSpecifier(spec, isTypeOnly, node) {
    if (inPackages && !isTypeOnly) {
      if (/(?:^|\/)apps\/(?:desktop|mobile)(?:\/|$)/.test(spec)) {
        add('pkgNoAppImports', lineOf(sf, node), `package must not import app module: ${spec}`);
      }
    }
    if (inDesktopRenderer && !isTypeOnly) {
      if (spec === 'electron' || spec.startsWith('electron/') || spec.startsWith('node:')) {
        add('rendererNoPrivilegedImports', lineOf(sf, node), `renderer runtime import of privileged module: ${spec}`);
      }
    }
    if (isSharedCore && !isTypeOnly) {
      if (spec === 'electron' || spec.startsWith('electron/') || /\.desktop(?:\.[cm]?[jt]s)?$/.test(spec)) {
        add('sharedCoreNoElectron', lineOf(sf, node), `*Core.ts must stay Electron-free (imported ${spec})`);
      }
    }
  }

  function visit(node) {
    if (
      guardsFsWatch && accessedName(node) === 'watch' && isFsObject(node.expression)
    ) {
      add('noMainProcessFsWatch', lineOf(sf, node), FS_WATCH_DETAIL);
    }
    if (
      guardsFsWatch && ts.isNewExpression(node) && node.expression.getText(sf) === 'WorkdirWatchManager' &&
      (node.arguments?.length ?? 0) < 2
    ) {
      add('noMainProcessFsWatch', lineOf(sf, node), 'pass watchPath to WorkdirWatchManager in the desktop main process');
    }
    if (
      !rel.startsWith(FRONTMATTER_PACKAGE_PREFIX) &&
      ts.isStringLiteralLike(node) &&
      FRONTMATTER_PARSER_MODULE_RE.test(node.text)
    ) {
      add('noDirectFrontmatterParser', lineOf(sf, node), 'parse and write frontmatter through @cindy/frontmatter instead of gray-matter');
    }
    if (
      inMobile &&
      (ts.isJsxSelfClosingElement(node) || ts.isJsxOpeningElement(node)) &&
      node.tagName.getText(sf) === 'Stack.Screen'
    ) {
      const attrs = node.attributes.properties.filter((prop) => ts.isJsxAttribute(prop));
      const options = attrs.find((prop) => prop.name.getText(sf) === 'options')?.initializer;
      const isLayoutScreen = attrs.some((prop) => prop.name.getText(sf) === 'name');
      if (
        !isLayoutScreen &&
        options && ts.isJsxExpression(options) &&
        options.expression && ts.isObjectLiteralExpression(options.expression)
      ) {
        add(
          'mobileInlineScreenOptions',
          lineOf(sf, node),
          'inline Stack.Screen options re-render the whole navigator on every page render; pass a stable object',
        );
      }
    }
    if (ts.isImportDeclaration(node) && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.importClause;
      const isTypeOnly = Boolean(clause?.isTypeOnly) || (
        clause && !clause.name && clause.namedBindings && ts.isNamedImports(clause.namedBindings) &&
        clause.namedBindings.elements.length > 0 &&
        clause.namedBindings.elements.every((el) => el.isTypeOnly)
      );
      checkImportSpecifier(node.moduleSpecifier.text, Boolean(isTypeOnly), node);
      if (guardsFsWatch && !isTypeOnly && /^(?:node:)?fs(?:\/promises)?$/.test(node.moduleSpecifier.text)) {
        if (clause?.name) fsNamespaces.add(clause.name.text);
        if (clause?.namedBindings && ts.isNamespaceImport(clause.namedBindings)) fsNamespaces.add(clause.namedBindings.name.text);
        if (clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
          for (const el of clause.namedBindings.elements) {
            const importedName = el.propertyName?.text ?? el.name.text;
            if (importedName === 'promises' || importedName === 'default') fsNamespaces.add(el.name.text);
            if (importedName === 'watch' && !el.isTypeOnly) {
              add('noMainProcessFsWatch', lineOf(sf, el), FS_WATCH_DETAIL);
            }
          }
        }
      }
      if (!isTypeOnly && clause?.namedBindings && ts.isNamedImports(clause.namedBindings)) {
        for (const el of clause.namedBindings.elements) {
          if (el.isTypeOnly) continue;
          const importedName = el.propertyName ? el.propertyName.text : el.name.text;
          if (node.moduleSpecifier.text === 'react' && importedName === 'useCallback') {
            useCallbackAliases.add(el.name.text);
          }
          if (
            EXECUTION_POLICY_CANONICAL_MATCHERS.has(importedName) &&
            !EXECUTION_POLICY_MATCHER_IMPORT_ALLOWLIST.has(rel)
          ) {
            add(
              'noAdHocExecutionPolicyGates',
              lineOf(sf, el),
              `do not import ${importedName} directly outside the unified execution policy bridge; route through executionPolicyBridgeCore.ts`,
            );
          }
          if (
            EXECUTION_POLICY_DESTRUCTIVE_HELPERS.has(importedName) &&
            !EXECUTION_POLICY_DESTRUCTIVE_ALLOWLIST.has(rel)
          ) {
            add(
              'noAdHocExecutionPolicyGates',
              lineOf(sf, el),
              `do not import ${importedName} directly outside the unified execution policy controller`,
            );
          }
        }
      }
    }

    if (ts.isExportDeclaration(node) && node.moduleSpecifier && ts.isStringLiteral(node.moduleSpecifier)) {
      const clause = node.exportClause;
      const isTypeOnly = Boolean(node.isTypeOnly) || (
        clause && ts.isNamedExports(clause) &&
        clause.elements.length > 0 &&
        clause.elements.every((el) => el.isTypeOnly)
      );
      checkImportSpecifier(node.moduleSpecifier.text, Boolean(isTypeOnly), node);
      if (!isTypeOnly && clause && ts.isNamedExports(clause)) {
        for (const el of clause.elements) {
          if (el.isTypeOnly) continue;
          const exportedName = el.propertyName ? el.propertyName.text : el.name.text;
          if (
            EXECUTION_POLICY_CANONICAL_MATCHERS.has(exportedName) &&
            !EXECUTION_POLICY_MATCHER_IMPORT_ALLOWLIST.has(rel)
          ) {
            add(
              'noAdHocExecutionPolicyGates',
              lineOf(sf, el),
              `do not re-export ${exportedName} outside the unified execution policy bridge; route through executionPolicyBridgeCore.ts`,
            );
          }
          if (
            EXECUTION_POLICY_DESTRUCTIVE_HELPERS.has(exportedName) &&
            !EXECUTION_POLICY_DESTRUCTIVE_ALLOWLIST.has(rel)
          ) {
            add(
              'noAdHocExecutionPolicyGates',
              lineOf(sf, el),
              `do not re-export ${exportedName} outside the unified execution policy controller`,
            );
          }
        }
      }
    }

    if (
      ts.isImportEqualsDeclaration(node) &&
      ts.isExternalModuleReference(node.moduleReference) &&
      node.moduleReference.expression &&
      ts.isStringLiteral(node.moduleReference.expression)
    ) {
      checkImportSpecifier(node.moduleReference.expression.text, Boolean(node.isTypeOnly), node);
    }

    if (rel === STARTUP_ENTRY_FILE && ts.isCallExpression(node)) {
      const callee = node.expression;
      const bare = ts.isIdentifier(callee) && callee.text === 'exit';
      const viaProcess = ts.isPropertyAccessExpression(callee) && ts.isIdentifier(callee.expression)
        && callee.expression.text === 'process' && callee.name.text === 'exit';
      if (bare || viaProcess) {
        add('noStartupBareExit', lineOf(sf, node), 'Electron exit returns instead of stopping; end startup with abortStartup()');
      }
    }

    if (ts.isCallExpression(node)) {
      if (node.expression.kind === ts.SyntaxKind.ImportKeyword) {
        if (inDesktopMain) {
          add('noMainDynamicImport', lineOf(sf, node), 'runtime dynamic import() in Desktop main');
        }
        const first = node.arguments[0];
        if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
          checkImportSpecifier(first.text, false, node);
        }
      }

      if (ts.isIdentifier(node.expression) && node.expression.text === 'require') {
        const first = node.arguments[0];
        if (first && (ts.isStringLiteral(first) || ts.isNoSubstitutionTemplateLiteral(first))) {
          checkImportSpecifier(first.text, false, node);
        }
      }

      if (
        (inDesktopMain || inDesktopRenderer) &&
        !isLoggerFile &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'console' &&
        node.expression.name.text === 'log'
      ) {
        add('noBareConsoleLog', lineOf(sf, node), 'use unified logger instead of bare console.log');
      }

      if (
        inDesktopMain &&
        !NATIVE_MESSAGE_BOX_ALLOWLIST.has(rel) &&
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'dialog' &&
        node.expression.name.text === 'showMessageBox'
      ) {
        add(
          'noUnapprovedNativeMessageBox',
          lineOf(sf, node),
          'use confirmInWindow/confirmThreeInWindow from mainConfirmation.ts instead of dialog.showMessageBox',
        );
      }

      if (inDesktopPreload && ts.isPropertyAccessExpression(node.expression)) {
        const obj = node.expression.expression.getText(sf);
        const prop = node.expression.name.text;
        if (obj === 'contextBridge' && prop === 'exposeInMainWorld') {
          const exposed = node.arguments[1];
          if (exposed && ts.isIdentifier(exposed) && exposed.text === 'ipcRenderer') {
            add('preloadNoRawIpcRenderer', lineOf(sf, node), 'must not expose raw ipcRenderer in exposeInMainWorld');
          }
          if (exposed && ts.isObjectLiteralExpression(exposed)) {
            for (const p of exposed.properties) {
              if (ts.isShorthandPropertyAssignment(p) && p.name.text === 'ipcRenderer') {
                add('preloadNoRawIpcRenderer', lineOf(sf, p), 'must not expose raw ipcRenderer');
              }
              if (ts.isPropertyAssignment(p) && ts.isIdentifier(p.initializer) && p.initializer.text === 'ipcRenderer') {
                add('preloadNoRawIpcRenderer', lineOf(sf, p), 'must not expose raw ipcRenderer');
              }
              if (
                ts.isPropertyAssignment(p) &&
                ts.isPropertyAccessExpression(p.initializer) &&
                p.initializer.expression.getText(sf) === 'ipcRenderer' &&
                ['on', 'once', 'send', 'invoke', 'sendSync'].includes(p.initializer.name.text)
              ) {
                add('preloadNoRawIpcRenderer', lineOf(sf, p), `must not directly expose ipcRenderer.${p.initializer.name.text}`);
              }
            }
          }
        }
        if (obj === 'ipcRenderer' && (prop === 'on' || prop === 'once' || prop === 'addListener')) {
          const listenerArg = node.arguments[1];
          if (listenerArg && ts.isIdentifier(listenerArg)) {
            if (/^(?:cb|callback|fn)$/i.test(listenerArg.text)) {
              add('preloadNoRawIpcRenderer', lineOf(sf, node), `wrap ipcRenderer.${prop} listener to strip IpcRendererEvent`);
            }
          }
        }
      }

      if (
        (inDesktopRenderer || inDesktopPreload) &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'sendSync'
      ) {
        add('noNewSendSync', lineOf(sf, node), 'avoid synchronous ipcRenderer.sendSync on hot paths');
      }

      if (
        inMobile &&
        rel !== 'apps/mobile/src/device-link/useDeviceLinkActions.ts' &&
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'useDeviceLink'
      ) {
        add(
          'mobileWholeDeviceLinkSubscription',
          lineOf(sf, node),
          'useDeviceLink() re-renders on every presence change; use useDeviceLinkActions() and the selectors in deviceLinkStateStore.ts',
        );
      }

      if (rel.startsWith('apps/mobile/app/sessions/') && ts.isIdentifier(node.expression) && node.expression.text === 'useCallback'
        && ts.isVariableDeclaration(node.parent)) {
        const deps = node.arguments[1];
        if (deps && ts.isArrayLiteralExpression(deps)
          && deps.elements.some((dep) => ts.isIdentifier(dep) && LIVE_TASK_STATE_NAMES.has(dep.text))) {
          add(
            'mobileCallbackOnLiveTaskState',
            lineOf(sf, node),
            'useCallback rebuilt by live task state keeps earlier renders in memory; use a plain function or useStableCallback (docs/dev-rules/mobile-development.md)',
          );
        }
      }

      if (DESKTOP_PERSISTENT_USE_CALLBACK_FILES.has(rel)) {
        let callee = node.expression;
        while (ts.isParenthesizedExpression(callee)) callee = callee.expression;
        const isUseCallbackCall =
          (ts.isIdentifier(callee) && useCallbackAliases.has(callee.text)) ||
          (ts.isPropertyAccessExpression(callee) && callee.name.text === 'useCallback') ||
          (ts.isElementAccessExpression(callee) &&
            ts.isStringLiteralLike(callee.argumentExpression) &&
            callee.argumentExpression.text === 'useCallback');
        if (isUseCallbackCall) {
          add(
            'desktopPersistentUseCallback',
            lineOf(sf, node),
            'avoid useCallback in persistent desktop views (V8 closure Context linked-list leak); hoist pure render helpers to module scope or use useStableCallback for event/effect handlers',
          );
        }
      }

      if (
        inDesktopMain &&
        rel !== 'apps/desktop/src/main/security/csp.ts' &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'onHeadersReceived'
      ) {
        add('singleCspHeadersListener', lineOf(sf, node), 'onHeadersReceived must only be registered in main/security/csp.ts');
      }

      if (
        inDesktopRenderer &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'match' &&
        ts.isPropertyAccessExpression(node.expression.expression) &&
        node.expression.expression.name.text === 'message'
      ) {
        const arg0 = node.arguments[0];
        if (arg0 && ts.isRegularExpressionLiteral(arg0) && /\\\[.*\\\]/.test(arg0.text)) {
          add('noManualIpcErrorRegex', lineOf(sf, node), 'use extractIpcError() instead of manual err.message.match(/\\[...\\]/)');
        }
      }

      if (
        inDesktopMain &&
        !inLocalDb &&
        ts.isPropertyAccessExpression(node.expression) &&
        node.expression.name.text === 'prepare' &&
        node.arguments.length === 1 &&
        (ts.isStringLiteral(node.arguments[0]) || ts.isNoSubstitutionTemplateLiteral(node.arguments[0]) || ts.isTemplateExpression(node.arguments[0]))
      ) {
        const sqlArg = node.arguments[0].getText(sf);
        if (/\b(?:SELECT|INSERT|UPDATE|DELETE|CREATE|ALTER|DROP|PRAGMA)\b/i.test(sqlArg)) {
          add('noMainSyncSqliteOutsideLocalDb', lineOf(sf, node), 'use async DbClient API instead of synchronous better-sqlite3 prepare() outside localDb/');
        }
      }

      let statName = null;
      if (ts.isIdentifier(node.expression) && STAT_FUNC_NAMES.has(node.expression.text)) {
        statName = node.expression.text;
      } else if (ts.isPropertyAccessExpression(node.expression) && STAT_FUNC_NAMES.has(node.expression.name.text)) {
        statName = node.expression.name.text;
      }
      if (statName && !hasBigintTrueOption(ts, node)) {
        nonBigintStatLines.push(lineOf(sf, node));
      }

      if (inDesktopMain && ts.isPropertyAccessExpression(node.expression)) {
        const methodName = node.expression.name.text;
        const isDirectSecHook = SECURITY_HOOK_METHOD_NAMES.has(methodName);
        const firstArg = node.arguments[0];
        const isNavSecHook =
          (methodName === 'on' || methodName === 'once') &&
          firstArg &&
          ts.isStringLiteral(firstArg) &&
          SECURITY_NAV_EVENTS.has(firstArg.text);
        if ((isDirectSecHook || isNavSecHook) && (Boolean(node.questionDotToken) || hasOptionalChainInExpression(ts, node.expression))) {
          add(
            'noOptionalChainingOnSecurityHooks',
            lineOf(sf, node),
            `do not use optional chaining (?.) when registering Electron security hook ${isNavSecHook ? `${methodName}('${firstArg.text}')` : methodName}`,
          );
        }
      }

      if (
        ts.isIdentifier(node.expression) &&
        node.expression.text === 'Number' &&
        node.arguments.length === 1 &&
        ts.isPropertyAccessExpression(node.arguments[0]) &&
        node.arguments[0].name.text === 'ino'
      ) {
        add(
          'noUnsafeInodeNumberCast',
          lineOf(sf, node),
          'do not narrow 64-bit .ino via Number(...); preserve bigint or format with .toString()',
        );
      }

      if (isTsxOrJsx && node.arguments.length >= 2) {
        const callee = node.expression;
        const isMemoCall =
          (ts.isIdentifier(callee) && callee.text === 'memo') ||
          (ts.isPropertyAccessExpression(callee) &&
            ts.isIdentifier(callee.expression) &&
            callee.expression.text === 'React' &&
            callee.name.text === 'memo');
        if (isMemoCall) {
          inspectMemoCustomComparator(ts, sf, code, node, topLevelFns, add);
        }
      }

      if (
        ts.isPropertyAccessExpression(node.expression) &&
        ts.isIdentifier(node.expression.expression) &&
        node.expression.expression.text === 'Number' &&
        node.expression.name.text === 'isInteger' &&
        node.arguments.length === 1
      ) {
        const arg0 = node.arguments[0];
        const isInoIdent = ts.isIdentifier(arg0) && /(?:^|_)ino(?:de)?$/i.test(arg0.text);
        const isInoProp = ts.isPropertyAccessExpression(arg0) && arg0.name.text === 'ino';
        if (isInoIdent || isInoProp) {
          add(
            'noUnsafeInodeIsInteger',
            lineOf(sf, node),
            'use Number.isSafeInteger() instead of Number.isInteger() when validating numeric inodes',
          );
        }
      }
    }

    if (ts.isBinaryExpression(node)) {
      const op = node.operatorToken.kind;
      const isOrderOp =
        op === ts.SyntaxKind.GreaterThanToken ||
        op === ts.SyntaxKind.GreaterThanEqualsToken ||
        op === ts.SyntaxKind.LessThanToken ||
        op === ts.SyntaxKind.LessThanEqualsToken;
      if (isOrderOp) {
        const unwrap = (expr) => (ts.isParenthesizedExpression(expr) ? unwrap(expr.expression) : expr);
        const left = unwrap(node.left);
        const right = unwrap(node.right);
        const isInoExpr = (expr) =>
          (ts.isPropertyAccessExpression(expr) && expr.name.text === 'ino') ||
          (ts.isIdentifier(expr) && /(?:^|_)ino(?:de)?$/i.test(expr.text));
        const isZeroBigInt = (expr) => ts.isBigIntLiteral(expr) && expr.text === '0n';
        if ((isInoExpr(left) && isZeroBigInt(right)) || (isZeroBigInt(left) && isInoExpr(right))) {
          add(
            'noSignedBigintInodeComparison',
            lineOf(sf, node),
            'do not compare bigint inode with > 0n / <= 0n / < 0n / >= 0n (Node BigIntStats uses signed int64 and turns NTFS file IDs >= 2^63 negative); use !== 0n or === 0n',
          );
        }
      }
    }

    if (inDesktopMain && ts.isNewExpression(node) && node.expression.getText(sf) === 'BrowserWindow') {
      inspectBrowserWindowExpr(ts, sf, node, add);
    }

    if (
      rel !== 'apps/desktop/src/shared/ipc-errors.ts' &&
      ts.isAsExpression(node) &&
      node.type.getText(sf) === 'IpcErrorCode'
    ) {
      add('noIpcErrorCodeCast', lineOf(sf, node), 'extend IpcErrorCode union instead of casting `as IpcErrorCode`');
    }

    if (inDesktopRenderer && (ts.isJsxOpeningElement(node) || ts.isJsxSelfClosingElement(node))) {
      const tagName = node.tagName.getText(sf);
      for (const attr of node.attributes.properties) {
        if (ts.isJsxAttribute(attr) && attr.name.getText(sf) === 'className' && attr.initializer) {
          const text = attr.initializer.getText(sf);
          if (COMPOSITOR_ANIM_CLASS_RE.test(text)) {
            if (SVG_ICON_TAGS.has(tagName)) {
              add('noSvgDirectAnimation', lineOf(sf, attr), `do not animate SVG/icon <${tagName}> directly; wrap in an HTML <span>`);
            }
            if (!MOTION_REDUCE_GUARD_RE.test(text)) {
              add(
                'requireMotionReduceOnLoopAnim',
                lineOf(sf, attr),
                `infinite animation class on <${tagName}> must include motion-reduce:animate-none or motion-safe: (or reuse <Spinner />)`,
              );
            }
          }
        }
      }
    }

    if (
      !EXECUTION_POLICY_FORCE_CONFIRM_ALLOWLIST.has(rel) &&
      (ts.isPropertyAssignment(node) || ts.isShorthandPropertyAssignment(node) || ts.isMethodDeclaration(node)) &&
      node.parent &&
      ts.isObjectLiteralExpression(node.parent)
    ) {
      let propName = null;
      if (ts.isIdentifier(node.name) || ts.isStringLiteral(node.name)) {
        propName = node.name.text;
      } else if (
        ts.isComputedPropertyName(node.name) &&
        (ts.isStringLiteral(node.name.expression) || ts.isNoSubstitutionTemplateLiteral(node.name.expression))
      ) {
        propName = node.name.expression.text;
      }
      if (propName === 'forceConfirmToolCall') {
        add(
          'noAdHocExecutionPolicyGates',
          lineOf(sf, node),
          'do not construct ad-hoc TurnPermissionPolicy.forceConfirmToolCall outside executionPolicyBridgeCore.ts; resolve through the unified execution policy controller',
        );
      }
    }

    if (ts.isPropertyAccessExpression(node)) {
      const member = node.name.text;
      if (
        EXECUTION_POLICY_CANONICAL_MATCHERS.has(member) &&
        !EXECUTION_POLICY_MATCHER_IMPORT_ALLOWLIST.has(rel)
      ) {
        add(
          'noAdHocExecutionPolicyGates',
          lineOf(sf, node),
          `do not access ${member} directly outside the unified execution policy bridge; route through executionPolicyBridgeCore.ts`,
        );
      }
      if (
        EXECUTION_POLICY_DESTRUCTIVE_HELPERS.has(member) &&
        !EXECUTION_POLICY_DESTRUCTIVE_ALLOWLIST.has(rel)
      ) {
        add(
          'noAdHocExecutionPolicyGates',
          lineOf(sf, node),
          `do not access ${member} directly outside the unified execution policy controller`,
        );
      }
    }

    if (
      EXECUTION_POLICY_MODE_SCOPES.some((scope) => rel.startsWith(scope)) &&
      choosesRequesterPermissionMode(ts, sf, node)
    ) {
      add(
        'noAdHocExecutionPolicyGates',
        lineOf(sf, node),
        'do not pick a permission mode or skip confirmations by requester identity here; read evaluateImBotTurn / evaluateTurnExecutionPolicy from the unified execution policy controller',
      );
    }

    if (rel !== EXECUTION_POLICY_CONTROLLER_REL && comparesRequesterAuthority(ts, node)) {
      add(
        'noAdHocExecutionPolicyGates',
        lineOf(sf, node),
        'do not classify requesterAuthority outside the unified execution policy controller; use isExternalAutoReviewRequester / evaluateAutoReviewPolicy',
      );
    }

    if (
      rel !== EXECUTION_POLICY_CONTROLLER_REL &&
      ts.isIdentifier(node) &&
      node.text === 'SUBJECT_SEAL'
    ) {
      add(
        'noAdHocExecutionPolicyGates',
        lineOf(sf, node),
        'SUBJECT_SEAL is private to packages/maker-shared/src/executionPolicy.ts and cannot be referenced or forged outside it',
      );
    }

    if (ts.isPropertyAccessExpression(node) && node.name.text === 'ino') {
      fileReadsIno = true;
    }

    ts.forEachChild(node, visit);
  }

  visit(sf);

  if (fileReadsIno && nonBigintStatLines.length > 0) {
    for (const ln of nonBigintStatLines) {
      add('prodNonBigintInode', ln, 'pass { bigint: true } to stat*/lstat*/fstat* when reading .ino (64-bit NTFS inode precision)');
    }
  }

  return hits;
}

export function scanModelVocabulary(relPath, code) {
  const rel = toPosix(relPath);
  if (MODEL_VOCABULARY_ALLOWLIST.some((entry) => rel.startsWith(entry))) return [];
  const hits = [];
  const detail = `resolve models with @cindy/model-providers model identity; add vendors or families to ${MODEL_IDENTITY_RULES_REL} through the Server catalog`;
  let mappings = 0;
  let firstMapping = 0;
  code.split('\n').forEach((line, index) => {
    for (const match of line.matchAll(MODEL_VENDOR_ALTERNATION_RE)) {
      const vendors = match[1].split('|').filter((token) => MODEL_VENDORS.has(token.replace(/\\/g, '').toLowerCase()));
      if (vendors.length >= MODEL_VOCABULARY_MIN_HITS) {
        hits.push({ rule: 'noLocalModelVocabulary', file: rel, line: index + 1, detail: `local model vendor list (${vendors.slice(0, 4).join(', ')}, …): ${detail}` });
      }
    }
    for (const match of line.matchAll(MODEL_FAMILY_MAPPING_RE)) {
      if (MODEL_VENDORS.has(match[1]) && MODEL_FAMILY_IDS.has(match[2])) {
        mappings += 1;
        firstMapping ||= index + 1;
      }
    }
  });
  if (mappings >= MODEL_VOCABULARY_MIN_HITS) {
    hits.push({ rule: 'noLocalModelVocabulary', file: rel, line: firstMapping, detail: `local vendor-to-family map: ${detail}` });
  }
  return hits;
}

function listGitScanFiles(rootDir) {
  const result = spawnSync(
    'git',
    ['ls-files', '-z', '--cached', '--others', '--exclude-standard', '--deduplicate', '--', ...COMMENT_SCAN_ROOTS],
    { cwd: rootDir, encoding: 'utf8', maxBuffer: 64 * 1024 * 1024, env: { ...process.env, LC_ALL: 'C' } },
  );
  if (result.error) throw result.error;
  if (result.status !== 0) {
    if (result.stderr.startsWith('fatal: not a git repository')) return undefined;
    throw new Error(`git ls-files failed: ${result.stderr.trim()}`);
  }
  return result.stdout.split('\0').filter(Boolean).sort();
}

function isSourceFile(rel) {
  return /\.[cm]?[jt]sx?$/.test(rel) && !isTestFile(rel);
}

function walkSourceFiles(rootDir, gitFiles) {
  if (gitFiles) {
    return gitFiles.filter((rel) =>
      SOURCE_SCAN_ROOTS.some((root) => rel.startsWith(`${root}/`)) &&
      !rel.split('/').some((part) => SKIP_DIRS.has(part)) &&
      isSourceFile(rel) &&
      fs.statSync(path.join(rootDir, rel), { throwIfNoEntry: false })?.isFile()
    );
  }

  const files = [];
  function walk(dir) {
    if (!fs.existsSync(dir)) return;
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      if (SKIP_DIRS.has(entry.name)) continue;
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        walk(full);
      } else {
        const rel = toPosix(path.relative(rootDir, full));
        if (isSourceFile(rel)) files.push(rel);
      }
    }
  }
  for (const root of SOURCE_SCAN_ROOTS) walk(path.join(rootDir, root));
  return files.sort();
}

const LIVE_TASK_STATE_NAMES = new Set([
  'connectionEpoch',
  'controlBusy',
  'currentSession',
  'outboxConnectionDispatchBlocked',
  'remoteHistoryAvailable',
  'remoteSessionRunning',
]);

const DESKTOP_PERSISTENT_USE_CALLBACK_FILES = new Set([
  'apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx',
  'apps/desktop/src/renderer/components/layout/MainLayout.tsx',
  'apps/desktop/src/renderer/features/cc-agent/hooks/useSidebarFilter.ts',
  'apps/desktop/src/renderer/features/cc-agent/CCAgentSessionView.tsx',
  'apps/desktop/src/renderer/components/new-chat/ChatInput.tsx',
  'apps/desktop/src/renderer/features/right-sidebar/RightSidebarShell.tsx',
  'apps/desktop/src/renderer/features/cc-agent/sidebar/SessionItem.tsx',
]);

const FAST_PREFILTER_RE =
  /apps\/(?:desktop|mobile)|['"`](?:electron|node:)|\bimport\s*\(|\bconsole\.log\b|\bBrowserWindow\b|\bonHeadersReceived\b|\bsetWindowOpenHandler\b|\bsetPermissionRequestHandler\b|will-navigate|will-redirect|\bIpcErrorCode\b|\.message\.match\b|\banimate-(?:spinner|spin|pulse|bounce|ping)\b|\bsendSync\b|\.prepare\s*\(|\.ino\b|\b0n\b|\bisInteger\s*\(|\bmemo\s*(?:<[^>]*>)?\s*\(|\bshowMessageBox\b|\bforceConfirmToolCall\b|\bchannel(?:Guest)?ForceConfirm(?:Mutating)?ToolCall\b|\bsharedTaskGuestForceConfirmToolCall\b|\bcreateSharedTaskGuestMemoryTurnPolicy\b|\bcheck(?:Channel)?DestructiveToolCall\b|\bbuildDestructiveDenyMessage\b|\bSUBJECT_SEAL\b|\buseDeviceLink\s*\(|\b(?:connectionEpoch|controlBusy|currentSession|outboxConnectionDispatchBlocked|remoteHistoryAvailable|remoteSessionRunning)\b|<Stack\.Screen\b|['"`]gray-matter\b/;

export function scanRepository(rootDir = ROOT) {
  const allHits = [];
  const gitFiles = listGitScanFiles(rootDir);
  for (const rel of walkSourceFiles(rootDir, gitFiles)) {
    const code = fs.readFileSync(path.join(rootDir, rel), 'utf8');
    allHits.push(...scanModelVocabulary(rel, code));
    if (
      rel !== 'apps/desktop/forge.config.ts' &&
      !rel.startsWith('apps/desktop/src/preload/') &&
      !rel.endsWith('Core.ts') &&
      !DESKTOP_PERSISTENT_USE_CALLBACK_FILES.has(rel) &&
      !FAST_PREFILTER_RE.test(code)
    ) {
      continue;
    }
    allHits.push(...scanFileSource(rel, code));
  }
  allHits.push(...scanRepositoryComments(rootDir, gitFiles));
  return allHits;
}

function buildRatchetCounts(hits) {
  const counts = {};
  for (const rule of RATCHET_RULES) counts[rule] = {};
  for (const h of hits) {
    if (!RATCHET_RULES.includes(h.rule)) continue;
    counts[h.rule][h.file] = (counts[h.rule][h.file] ?? 0) + 1;
  }
  for (const rule of RATCHET_RULES) {
    const sorted = {};
    for (const k of Object.keys(counts[rule]).sort()) sorted[k] = counts[rule][k];
    counts[rule] = sorted;
  }
  return counts;
}

export function evaluateAgainstBaseline(hits, baseline) {
  const errors = [];
  const strictHits = hits.filter((h) => STRICT_RULES.includes(h.rule));
  for (const h of strictHits) {
    errors.push(`[STRICT:${h.rule}] ${h.file}:${h.line} — ${h.detail}`);
  }

  const currentRatchet = buildRatchetCounts(hits);
  for (const rule of RATCHET_RULES) {
    const allowedMap = baseline?.rules?.[rule] ?? {};
    for (const [file, count] of Object.entries(currentRatchet[rule])) {
      const limit = allowedMap[file] ?? 0;
      if (count > limit) {
        errors.push(`[RATCHET:${rule}] ${file}: ${count} violation(s) exceeds baseline ${limit}`);
      }
    }
  }
  return { ok: errors.length === 0, errors, currentRatchet, strictCount: strictHits.length };
}

function main(argv) {
  const update = argv.includes('--update');
  const init = argv.includes('--init');
  const hits = scanRepository(ROOT);
  const currentRatchet = buildRatchetCounts(hits);

  if (init) {
    const strictHits = hits.filter((h) => STRICT_RULES.includes(h.rule));
    if (strictHits.length > 0) {
      for (const h of strictHits) {
        console.error(`[STRICT:${h.rule}] ${h.file}:${h.line} — ${h.detail}`);
      }
      console.error(`Cannot initialize baseline while ${strictHits.length} strict rule violation(s) exist.`);
      return 1;
    }
    const payload = { version: 1, rules: currentRatchet };
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n');
    console.log(`Initialized ${BASELINE_REL}`);
    return 0;
  }

  if (!fs.existsSync(BASELINE_PATH)) {
    console.error(`Missing ${BASELINE_REL}. Run with --init to create.`);
    return 1;
  }

  const baseline = JSON.parse(fs.readFileSync(BASELINE_PATH, 'utf8'));
  const result = evaluateAgainstBaseline(hits, baseline);
  if (!result.ok) {
    for (const err of result.errors) console.error(err);
    console.error(`\n❌ Engineering guards failed (${result.errors.length} violation(s)).`);
    return 1;
  }

  if (update) {
    const payload = { version: 1, rules: currentRatchet };
    fs.writeFileSync(BASELINE_PATH, JSON.stringify(payload, null, 2) + '\n');
    console.log(`✅ Tightened ${BASELINE_REL}.`);
    return 0;
  }

  const ratchetTotals = Object.fromEntries(
    RATCHET_RULES.map((r) => [r, Object.values(currentRatchet[r]).reduce((a, b) => a + b, 0)]),
  );
  console.log(
    `✅ Engineering guards passed: ${STRICT_RULES.length} strict rules (0 violations), ${RATCHET_RULES.length} ratcheted rules within baseline ${JSON.stringify(ratchetTotals)}.`,
  );
  return 0;
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  process.exit(main(process.argv.slice(2)));
}

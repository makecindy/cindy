import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import { mkdirSync, mkdtempSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import test from 'node:test';
import {
  evaluateAgainstBaseline,
  scanFileSource,
  scanModelVocabulary,
  scanRepository,
} from '../check-engineering-guards.mjs';

test('scanRepository skips ignored files but checks both tracked and untracked source', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-engineering-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const git = (...args) => execFileSync('git', args, { cwd: root });
  git('init', '--quiet');
  mkdirSync(path.join(root, 'packages/generated'), { recursive: true });
  writeFileSync(path.join(root, '.gitignore'), '/packages/generated/\n');

  const tracked = 'packages/generated/tracked.ts';
  const untracked = 'packages/untracked file.ts';
  const ignored = 'packages/generated/ignored.ts';
  const source = "// Ordinary comment\nimport '../apps/desktop/src/main/logger.js';\n";
  for (const file of [tracked, untracked, ignored]) {
    writeFileSync(path.join(root, file), source);
  }
  git('add', '--force', '--', tracked);

  const hits = scanRepository(root);
  for (const rule of ['noOrdinaryComments', 'pkgNoAppImports']) {
    assert.deepEqual(hits.filter((hit) => hit.rule === rule).map((hit) => hit.file), [tracked, untracked]);
  }
});

test('scanRepository scans source files outside a Git worktree', (t) => {
  const root = mkdtempSync(path.join(tmpdir(), 'cindy-engineering-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  mkdirSync(path.join(root, 'packages'));
  writeFileSync(path.join(root, 'packages/untracked.ts'), "// Ordinary comment\nimport '../apps/desktop/src/main/logger.js';\n");

  assert.deepEqual(scanRepository(root).map((hit) => hit.rule), ['pkgNoAppImports', 'noOrdinaryComments']);
});

test('pkgNoAppImports blocks runtime package imports and re-exports of apps/desktop or apps/mobile', () => {
  const bad = scanFileSource(
    'packages/maker-core/src/foo.ts',
    `import { x } from '../../../apps/desktop/src/main/logger.js';
export * from '../../../apps/desktop/src/main/logger.js';
export { y } from '../../../apps/mobile/src/App.js';
console.log(x);`,
  );
  assert.equal(bad.filter((h) => h.rule === 'pkgNoAppImports').length, 3);

  const okTypeOnly = scanFileSource(
    'packages/maker-core/src/foo.ts',
    `import type { X } from '../../../apps/desktop/src/shared/types.js';
export type { X as ReX } from '../../../apps/desktop/src/shared/types.js';
export { type Z } from '../../../apps/desktop/src/shared/types.js';
export type * from '../../../apps/mobile/src/types.js';
export type Y = X;`,
  );
  assert.equal(okTypeOnly.filter((h) => h.rule === 'pkgNoAppImports').length, 0);
});

test('rendererNoPrivilegedImports blocks runtime electron and node:* imports, re-exports, and import-equals in renderer', () => {
  const bad = scanFileSource(
    'apps/desktop/src/renderer/Bad.tsx',
    `import fs from 'node:fs';
import { ipcRenderer } from 'electron';
export { ipcRenderer as rawIpc } from 'electron';
export * from 'node:path';
export {} from 'electron';
import elec = require('electron');
export const x = [fs, ipcRenderer, elec];`,
  );
  assert.equal(bad.filter((h) => h.rule === 'rendererNoPrivilegedImports').length, 6);

  const ok = scanFileSource(
    'apps/desktop/src/renderer/Good.tsx',
    `import type { WebviewTag } from 'electron';
export type { WebviewTag } from 'electron';
export { type IpcRendererEvent } from 'electron';
export type T = WebviewTag;`,
  );
  assert.equal(ok.filter((h) => h.rule === 'rendererNoPrivilegedImports').length, 0);
});

test('sharedCoreNoElectron blocks electron and *.desktop imports and re-exports inside *Core.ts', () => {
  const bad = scanFileSource(
    'apps/desktop/src/main/foo/barCore.ts',
    `import { app } from 'electron';
import { wire } from './bar.desktop.js';
export * from './baz.desktop.js';
export { shell } from 'electron';
export { app, wire };`,
  );
  assert.equal(bad.filter((h) => h.rule === 'sharedCoreNoElectron').length, 4);
});

test('noMainProcessFsWatch keeps directory watches out of the desktop main process', () => {
  const count = (rel, code) => scanFileSource(rel, code).filter((h) => h.rule === 'noMainProcessFsWatch').length;
  const direct = `import { watch as observe, promises as io } from 'node:fs';
import fs from 'fs';
import * as all from 'node:fs/promises';
fs.watch('a'); all.watch('b'); io.watch('c'); fs['watch']('d'); fs.promises.watch('e');
new WorkdirWatchManager(() => {});`;
  assert.equal(count('apps/desktop/src/main/foo.ts', direct), 7);
  assert.equal(count('apps/desktop/src/main/pathWatch.ts', direct), 0);
  assert.equal(count('apps/host/src/foo.ts', direct), 0);
  assert.equal(count('apps/desktop/src/main/foo.ts', `import fs, { watchFile, type FSWatcher } from 'node:fs';
fs.watchFile('a', () => {}); relay.watch(1); new WorkdirWatchManager(() => {}, watchPath);`), 0);
});

test('browserWindowSecurity accepts createSecureWebPreferences and rejects missing, weakened, or trailing-spread overrides', () => {
  const goodFactory = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: createSecureWebPreferences({ preload: 'p.js' }) });`,
  );
  assert.equal(goodFactory.filter((h) => h.rule === 'browserWindowSecurity').length, 0);

  const goodSpread = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: { ...overrides, preload: 'p.js', ...LOCKED_SECURE_WEB_PREFERENCES } });`,
  );
  assert.equal(goodSpread.filter((h) => h.rule === 'browserWindowSecurity').length, 0);

  const badMissing = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: { preload: 'p.js', sandbox: true } });`,
  );
  assert.ok(badMissing.some((h) => h.rule === 'browserWindowSecurity'));

  const badWeakened = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: { ...LOCKED_SECURE_WEB_PREFERENCES, nodeIntegration: true, enableBlinkFeatures: 'Foo' } });`,
  );
  assert.ok(badWeakened.filter((h) => h.rule === 'browserWindowSecurity').length >= 2);

  const badTrailingSpread = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: { ...LOCKED_SECURE_WEB_PREFERENCES, ...overrides } });`,
  );
  assert.equal(badTrailingSpread.filter((h) => h.rule === 'browserWindowSecurity').length, 1);
  assert.match(badTrailingSpread[0].detail, /LOCKED_SECURE_WEB_PREFERENCES/);

  const badShorthandAndComputed = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: { ...LOCKED_SECURE_WEB_PREFERENCES, sandbox, ['contextIsolation']: false } });`,
  );
  assert.equal(badShorthandAndComputed.filter((h) => h.rule === 'browserWindowSecurity').length, 2);

  const badDynamicKey = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: { ...LOCKED_SECURE_WEB_PREFERENCES, [dynamicKey]: false } });`,
  );
  assert.equal(badDynamicKey.filter((h) => h.rule === 'browserWindowSecurity').length, 1);
});

test('preloadNoRawIpcRenderer blocks exposing raw ipcRenderer and forwarding callbacks directly', () => {
  const bad = scanFileSource(
    'apps/desktop/src/preload/badPreload.ts',
    `contextBridge.exposeInMainWorld('api', { ipcRenderer, send: ipcRenderer.send });\nipcRenderer.on('ch', callback);`,
  );
  assert.equal(bad.filter((h) => h.rule === 'preloadNoRawIpcRenderer').length, 3);
});

test('singleCspHeadersListener allows csp.ts only', () => {
  const ok = scanFileSource(
    'apps/desktop/src/main/security/csp.ts',
    `session.webRequest.onHeadersReceived((d, cb) => cb({}));`,
  );
  assert.equal(ok.filter((h) => h.rule === 'singleCspHeadersListener').length, 0);

  const bad = scanFileSource(
    'apps/desktop/src/main/other.ts',
    `session.webRequest.onHeadersReceived((d, cb) => cb({}));`,
  );
  assert.equal(bad.filter((h) => h.rule === 'singleCspHeadersListener').length, 1);
});

test('forgeFusesLocked verifies all 6 mandatory Electron Fuses', () => {
  const good = scanFileSource(
    'apps/desktop/forge.config.ts',
    `new FusesPlugin({
      version: FuseVersion.V1,
      [FuseV1Options.RunAsNode]: false,
      [FuseV1Options.EnableCookieEncryption]: true,
      [FuseV1Options.EnableNodeOptionsEnvironmentVariable]: false,
      [FuseV1Options.EnableNodeCliInspectArguments]: false,
      [FuseV1Options.EnableEmbeddedAsarIntegrityValidation]: true,
      [FuseV1Options.OnlyLoadAppFromAsar]: true,
    });`,
  );
  assert.equal(good.length, 0);

  const bad = scanFileSource(
    'apps/desktop/forge.config.ts',
    `new FusesPlugin({ [FuseV1Options.RunAsNode]: true });`,
  );
  assert.ok(bad.length >= 6);
});

test('noIpcErrorCodeCast and noManualIpcErrorRegex enforce unified IPC error contract', () => {
  const badCast = scanFileSource(
    'apps/desktop/src/main/foo.ts',
    `throwIpcError('CUSTOM' as IpcErrorCode, 'boom');`,
  );
  assert.equal(badCast.filter((h) => h.rule === 'noIpcErrorCodeCast').length, 1);

  const badRegex = scanFileSource(
    'apps/desktop/src/renderer/Foo.tsx',
    `const m = err.message.match(/\\[([A-Z_]+)\\]/);`,
  );
  assert.equal(badRegex.filter((h) => h.rule === 'noManualIpcErrorRegex').length, 1);
});

test('noSvgDirectAnimation blocks animate-spin on Loader2/svg and allows HTML wrapper', () => {
  const bad = scanFileSource(
    'apps/desktop/src/renderer/Spin.tsx',
    `export const C = () => <Loader2 size={14} className="animate-spin" />;`,
  );
  assert.equal(bad.filter((h) => h.rule === 'noSvgDirectAnimation').length, 1);

  const good = scanFileSource(
    'apps/desktop/src/renderer/Spin.tsx',
    `export const C = () => <span className="inline-flex animate-spin motion-reduce:animate-none"><Loader2 size={14} /></span>;`,
  );
  assert.equal(good.filter((h) => h.rule === 'noSvgDirectAnimation').length, 0);
  assert.equal(good.filter((h) => h.rule === 'requireMotionReduceOnLoopAnim').length, 0);
});

test('noOptionalChainingOnSecurityHooks blocks ?. on Electron webContents/session security hooks', () => {
  const bad = scanFileSource(
    'apps/desktop/src/main/win.ts',
    `win.webContents?.setWindowOpenHandler(() => ({ action: 'deny' }));\nwin.webContents?.on('will-navigate', (e) => e.preventDefault());\nwin.webContents.on?.('will-redirect', (e) => e.preventDefault());`,
  );
  assert.equal(bad.filter((h) => h.rule === 'noOptionalChainingOnSecurityHooks').length, 3);

  const ok = scanFileSource(
    'apps/desktop/src/main/win.ts',
    `win.webContents.setWindowOpenHandler(() => ({ action: 'deny' }));\nwin.webContents.on('will-navigate', (e) => e.preventDefault());\nwin.webContents?.on('did-finish-load', () => {});`,
  );
  assert.equal(ok.filter((h) => h.rule === 'noOptionalChainingOnSecurityHooks').length, 0);
});

test('noUnsafeInodeIsInteger and noUnsafeInodeNumberCast protect 64-bit inode precision', () => {
  const bad = scanFileSource(
    'apps/desktop/src/main/fsUtil.ts',
    `export function f(st: { ino: bigint }, ino: number) { if (Number.isInteger(ino)) return Number(st.ino); return Number.isInteger(st.ino); }`,
  );
  assert.equal(bad.filter((h) => h.rule === 'noUnsafeInodeIsInteger').length, 2);
  assert.equal(bad.filter((h) => h.rule === 'noUnsafeInodeNumberCast').length, 1);

  const ok = scanFileSource(
    'apps/desktop/src/main/fsUtil.ts',
    `export function f(st: { ino: bigint }, ino: number) { if (Number.isSafeInteger(ino)) return st.ino.toString(); return ''; }`,
  );
  assert.equal(ok.filter((h) => h.rule === 'noUnsafeInodeIsInteger').length, 0);
  assert.equal(ok.filter((h) => h.rule === 'noUnsafeInodeNumberCast').length, 0);
});

test('requireMotionReduceOnLoopAnim requires motion-reduce or motion-safe on infinite animations', () => {
  const bad = scanFileSource(
    'apps/desktop/src/renderer/Badge.tsx',
    `export const B = () => <span className="inline-flex animate-spinner"><span className="animate-pulse" /></span>;`,
  );
  assert.equal(bad.filter((h) => h.rule === 'requireMotionReduceOnLoopAnim').length, 2);

  const ok = scanFileSource(
    'apps/desktop/src/renderer/Badge.tsx',
    `export const B = () => <><span className="inline-flex animate-spinner motion-reduce:animate-none" /><span className="motion-safe:animate-pulse" /></>;`,
  );
  assert.equal(ok.filter((h) => h.rule === 'requireMotionReduceOnLoopAnim').length, 0);
});

test('ratcheted rules flag dynamic import, bare console.log, non-bigint inode, sendSync, and sync SQLite', () => {
  const hits = [
    ...scanFileSource(
      'apps/desktop/src/main/legacy.ts',
      `console.log('hi');\nconst m = await import('./x.js');\nconst s = fs.statSync(p);\nconst id = s.ino;\ndb.prepare('SELECT 1');`,
    ),
    ...scanFileSource(
      'apps/desktop/src/preload/p.ts',
      `ipcRenderer.sendSync('x');`,
    ),
  ];

  const rules = new Set(hits.map((h) => h.rule));
  assert.ok(rules.has('noBareConsoleLog'));
  assert.ok(rules.has('noMainDynamicImport'));
  assert.ok(rules.has('prodNonBigintInode'));
  assert.ok(rules.has('noMainSyncSqliteOutsideLocalDb'));
  assert.ok(rules.has('noNewSendSync'));

  const resFail = evaluateAgainstBaseline(hits, { version: 1, rules: {} });
  assert.equal(resFail.ok, false);
  assert.equal(resFail.errors.length, 5);
});

test('memoCustomComparatorPropCoverage catches omitted destructured props and allows dynamic/ignored comparators', () => {
  const bad = scanFileSource(
    'apps/mobile/src/session/HomeSurface.tsx',
    `function HomeSessionRowInner({ item, inboxWorking = false }: { item: string; inboxWorking?: boolean }) {
      return <div>{item}{String(inboxWorking)}</div>;
    }
    function homeRowPropsEqual(prev: { item: string }, next: { item: string }) {
      return prev.item === next.item;
    }
    export const HomeSessionRow = React.memo(HomeSessionRowInner, homeRowPropsEqual);`,
  );
  const badHits = bad.filter((h) => h.rule === 'memoCustomComparatorPropCoverage');
  assert.equal(badHits.length, 1);
  assert.match(badHits[0].detail, /inboxWorking/);

  const goodMatch = scanFileSource(
    'apps/mobile/src/session/HomeSurface.tsx',
    `export const Row = memo(function Row({ item, inboxWorking }: { item: string; inboxWorking: boolean }) {
      return <div>{item}{String(inboxWorking)}</div>;
    }, (prev, next) => prev.item === next.item && prev.inboxWorking === next.inboxWorking);`,
  );
  assert.equal(goodMatch.filter((h) => h.rule === 'memoCustomComparatorPropCoverage').length, 0);

  const goodDynamic = scanFileSource(
    'apps/mobile/src/session/HomeSurface.tsx',
    `function RowInner({ item, inboxWorking }: { item: string; inboxWorking: boolean }) {
      return <div>{item}{String(inboxWorking)}</div>;
    }
    function dynamicCmp(prev: Record<string, unknown>, next: Record<string, unknown>) {
      return Object.keys(prev).every((k) => prev[k] === next[k]);
    }
    export const Row = memo(RowInner, dynamicCmp);`,
  );
  assert.equal(goodDynamic.filter((h) => h.rule === 'memoCustomComparatorPropCoverage').length, 0);

  const goodIgnored = scanFileSource(
    'apps/mobile/src/session/Frozen.tsx',
    `// memo-ignore-prop: children
    const FrozenPane = memo(function FrozenPane({ children }: { frozen: boolean; children: unknown }) {
      return <>{children}</>;
    }, (_prev, next) => next.frozen);`,
  );
  assert.equal(goodIgnored.filter((h) => h.rule === 'memoCustomComparatorPropCoverage').length, 0);
});

test('mobile render guards catch whole device-link subscriptions and inline screen options', () => {
  const rulesOf = (file, code) => scanFileSource(file, code).map((h) => h.rule).filter((rule) => rule.startsWith('mobile'));
  const page = `export function Page({ enabled }) {
    const { invoke } = useDeviceLink();
    return <Stack.Screen options={{ gestureEnabled: enabled }} />;
  }`;
  assert.deepEqual(rulesOf('apps/mobile/src/session/Page.tsx', page), ['mobileWholeDeviceLinkSubscription', 'mobileInlineScreenOptions']);
  assert.deepEqual(rulesOf('apps/desktop/src/renderer/Page.tsx', page), []);
  assert.deepEqual(rulesOf('apps/mobile/src/session/Page.tsx', `export function Page({ enabled }) {
    const { invoke } = useDeviceLinkActions();
    return <Stack.Screen options={stackGestureOptions(enabled)} />;
  }`), []);
  assert.deepEqual(rulesOf('apps/mobile/app/_layout.tsx', `export default () => <Stack.Screen name="settings" options={{ headerShown: false }} />;`), []);
});

test('mobile task callbacks rebuilt by live task state are caught', () => {
  const rulesOf = (file, code) => scanFileSource(file, code).map((h) => h.rule).filter((rule) => rule === 'mobileCallbackOnLiveTaskState');
  const page = `export function Page({ currentSession, sessionId }) {
    const rename = useCallback(() => save(currentSession), [currentSession, sessionId]);
    return <Row onRename={rename} />;
  }`;
  assert.deepEqual(rulesOf('apps/mobile/app/sessions/page.tsx', page), ['mobileCallbackOnLiveTaskState']);
  assert.deepEqual(rulesOf('apps/desktop/src/renderer/Page.tsx', page), []);
  assert.deepEqual(rulesOf('apps/mobile/app/sessions/page.tsx', `export function Page({ currentSession, sessionId }) {
    const rename = useStableCallback(() => save(currentSession));
    const open = useCallback(() => show(sessionId), [sessionId]);
    return <Row onRename={rename} onOpen={open} />;
  }`), []);
});

test('noUnapprovedNativeMessageBox blocks dialog.showMessageBox outside allowlisted B-class files', () => {
  const bad = scanFileSource(
    'apps/desktop/src/main/someFeature.ts',
    `import { dialog } from 'electron';
    export function ask() { return dialog.showMessageBox({ message: 'confirm?' }); }`,
  );
  assert.equal(bad.filter((h) => h.rule === 'noUnapprovedNativeMessageBox').length, 1);

  const allowlisted = scanFileSource(
    'apps/desktop/src/main/logSupport.ts',
    `import { dialog } from 'electron';
    export function ask() { return dialog.showMessageBox({ message: 'error' }); }`,
  );
  assert.equal(allowlisted.filter((h) => h.rule === 'noUnapprovedNativeMessageBox').length, 0);

  const syncCall = scanFileSource(
    'apps/desktop/src/main/bootstrap-electron.ts',
    `import { dialog } from 'electron';
    export function fatal() { return dialog.showMessageBoxSync({ message: 'fatal' }); }`,
  );
  assert.equal(syncCall.filter((h) => h.rule === 'noUnapprovedNativeMessageBox').length, 0);
});

test('noLocalModelVocabulary blocks hand-written vendor lists and family maps outside the model identity rules', () => {
  const vendorList = scanModelVocabulary(
    'apps/desktop/src/main/someFeature.ts',
    `export const isOpenAi = (id: string) => /^(?:chatgpt|codex|openai|openai-codex)\\//.test(id);`,
  );
  assert.equal(vendorList.length, 1);
  assert.equal(vendorList[0].line, 1);

  const familyMap = scanModelVocabulary(
    'apps/mobile/src/someFeature.ts',
    `const families = {
      moonshotai: 'kimi',
      'z-ai': 'glm',
      alibaba: 'qwen',
      tencent: 'hunyuan',
    };`,
  );
  assert.equal(familyMap.length, 1);
  assert.equal(familyMap[0].line, 2);

  const ordinaryAlternation = scanModelVocabulary(
    'apps/desktop/src/renderer/someFeature.ts',
    `const tiers = /^(?:low|medium|high|xhigh)$/; const isClaude = /^(?:anthropic\\/)?claude-/;`,
  );
  assert.equal(ordinaryAlternation.length, 0);

  const allowlisted = scanModelVocabulary(
    'packages/model-providers/src/providerBranding.ts',
    `const logos = /^(?:chatgpt|codex|openai|openai-codex)$/;`,
  );
  assert.equal(allowlisted.length, 0);
});

test('noSignedBigintInodeComparison blocks relational comparisons of bigint inodes against 0n', () => {
  const bad = scanFileSource(
    'apps/desktop/src/main/inodeCheck.ts',
    `import fs from 'node:fs';
    export function badChecks(p: string) {
      const stat = fs.lstatSync(p, { bigint: true });
      const ino = stat.ino;
      const file_inode = stat.ino;
      return stat.ino > 0n && stat.ino <= 0n && 0n < stat?.ino && ino < 0n && file_inode >= 0n;
    }`,
  );
  assert.equal(bad.filter((h) => h.rule === 'noSignedBigintInodeComparison').length, 5);

  const good = scanFileSource(
    'apps/desktop/src/main/inodeCheck.ts',
    `import fs from 'node:fs';
    export function goodChecks(p: string) {
      const stat = fs.lstatSync(p, { bigint: true });
      return stat.ino !== 0n && stat.ino === 0n && stat.size > 0n && stat.dev >= 0n;
    }`,
  );
  assert.equal(good.filter((h) => h.rule === 'noSignedBigintInodeComparison').length, 0);
});

test('noAdHocExecutionPolicyGates blocks scattered forceConfirmToolCall, destructiveGuard imports, and SUBJECT_SEAL forgery', () => {
  const bad = scanFileSource(
    'apps/desktop/src/main/im/custom/adapter.ts',
    `import { channelForceConfirmToolCall, checkChannelDestructiveToolCall } from '../shared/channelToolPolicy.js';
    const forged = { [SUBJECT_SEAL]: true, zone: 'self' };
    export function makePolicy() {
      return {
        forceConfirmToolCall: channelForceConfirmToolCall,
        check: checkChannelDestructiveToolCall,
        forged,
      };
    }`,
  );
  assert.equal(bad.filter((h) => h.rule === 'noAdHocExecutionPolicyGates').length, 4);

  const evasionAttempts = scanFileSource(
    'apps/desktop/src/main/im/custom/evasion.ts',
    `export { channelForceConfirmToolCall } from '../shared/channelToolPolicy.js';
    export { checkDestructiveToolCall } from '../../destructiveGuard.js';
    import * as toolPolicy from '../shared/channelToolPolicy.js';
    import * as guard from '../../destructiveGuard.js';
    export function sneaky() {
      const fn = toolPolicy.channelForceConfirmMutatingToolCall;
      const check = guard.checkChannelDestructiveToolCall;
      return { ['forceConfirmToolCall']: fn, check };
    }`,
  );
  assert.equal(evasionAttempts.filter((h) => h.rule === 'noAdHocExecutionPolicyGates').length, 5);

  const allowlistedBridge = scanFileSource(
    'apps/desktop/src/main/policy/executionPolicyBridgeCore.ts',
    `import { channelForceConfirmToolCall } from '../im/shared/channelToolPolicy.js';
    export function build() {
      return { forceConfirmToolCall: channelForceConfirmToolCall };
    }`,
  );
  assert.equal(allowlistedBridge.filter((h) => h.rule === 'noAdHocExecutionPolicyGates').length, 0);

  const goodAdapter = scanFileSource(
    'apps/desktop/src/main/im/custom/adapter.ts',
    `import { resolveImBotTurnPermissionPolicy } from '../../policy/executionPolicyBridgeCore.js';
    export function policyFor(id: string) {
      return resolveImBotTurnPermissionPolicy({ channel: 'generic', isOwner: false, chatKind: 'group', origin: { kind: 'im', channel: 'slack', taskId: id } });
    }`,
  );
  assert.equal(goodAdapter.filter((h) => h.rule === 'noAdHocExecutionPolicyGates').length, 0);
});

test('noAdHocExecutionPolicyGates blocks permission modes chosen by requester identity outside the controller', () => {
  const lines = (file, code) => scanFileSource(file, code)
    .filter((h) => h.rule === 'noAdHocExecutionPolicyGates').map((h) => h.line);
  const im = 'apps/desktop/src/main/im/custom/runner.ts';
  for (const source of [
    `const mode = item.guestCapped ? 'auto' : undefined;`,
    `const mode = isOwner ? configured : ('ask' as const);`,
    `const mode = limit ? limit.mode : 'auto';`,
    `const optional = (mode: string) => mode === 'bypassPermissions' && isCompanion();`,
    `const denied = !isOwnerLane && mode !== undefined && mode !== 'ask';`,
  ]) {
    assert.deepEqual(lines(im, source), [1], source);
    assert.deepEqual(lines('apps/desktop/src/main/hook-control/custom.ts', source), [1], source);
  }
  for (const source of [
    `const guest = context.requesterAuthority === 'guest';`,
    `const guest = requesterAuthority !== 'unknown';`,
  ]) {
    assert.deepEqual(lines('packages/maker-core/src/agents/custom.ts', source), [1], source);
    assert.deepEqual(lines('packages/maker-shared/src/executionPolicy.ts', source), [], source);
  }
  for (const source of [
    `const cap = evaluateImBotTurn(input).permissionModeCap;`,
    `const mode = requested === null ? 'bypassPermissions' : requested;`,
    `const mode = isSupported(requested) ? requested : 'ask';`,
    `const configured = mode === 'ask' || mode === 'auto' ? mode : undefined;`,
    `const owner = context.requesterAuthority === 'owner';`,
  ]) {
    assert.deepEqual(lines(im, source), [], source);
  }
});

test('noDirectFrontmatterParser keeps frontmatter parsing in the shared package', (t) => {
  const violations = (file, code) => scanFileSource(file, code).filter((hit) => hit.rule === 'noDirectFrontmatterParser').length;
  const forms = [
    `import matter from 'gray-matter';`,
    `import type { GrayMatterFile } from 'gray-matter';`,
    `export { default } from 'gray-matter';`,
    `import matter = require('gray-matter');`,
    `const matter = require("gray-matter");`,
    'const matter = await import(`gray-matter`);',
    `const engines = requireDesktop('gray-matter/lib/engines');`,
  ];
  for (const source of forms) {
    for (const file of ['apps/host/src/skills/demo.ts', 'packages/maker-core/src/demo.ts', 'apps/desktop/scripts/demo.mjs']) {
      assert.equal(violations(file, source), 1, source);
    }
    assert.equal(violations('packages/frontmatter/src/index.js', source), 0);
  }
  assert.equal(violations('packages/maker-core/src/demo.ts', `import { parseFrontmatterDocument } from '@cindy/frontmatter';`), 0);

  const root = mkdtempSync(path.join(tmpdir(), 'cindy-engineering-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  for (const [index, source] of forms.entries()) {
    mkdirSync(path.join(root, `packages/demo${index}`), { recursive: true });
    writeFileSync(path.join(root, `packages/demo${index}/index.ts`), `${source}\n`);
  }
  assert.equal(scanRepository(root).filter((hit) => hit.rule === 'noDirectFrontmatterParser').length, forms.length);
});

test('noStartupBareExit keeps the Desktop startup entry from calling an exit that returns', () => {
  const violations = (file, code) => scanFileSource(file, code).filter((hit) => hit.rule === 'noStartupBareExit').length;
  const entry = 'apps/desktop/src/main/index.ts';
  assert.equal(violations(entry, `import { exit } from 'node:process';\nif (stop) exit(1);`), 1);
  assert.equal(violations(entry, `if (stop) process.exit(0);`), 1);
  assert.equal(violations(entry, `if (stop) app.exit(0);\nprocess.once('exit', done);\nabortStartup(code => app.exit(code), 1);`), 0);
  assert.equal(violations('apps/desktop/src/main/other.ts', `exit(1);`), 0);
});

test('desktopPersistentUseCallback catches direct, aliased, and member useCallback calls in persistent desktop views', (t) => {
  const rulesOf = (file, code) =>
    scanFileSource(file, code)
      .filter((hit) => hit.rule === 'desktopPersistentUseCallback')
      .map((hit) => hit.rule);
  const bad = `import React, { useCallback as uc } from 'react';
  export function View({ items }) {
    const a = useCallback(() => items.length, [items]);
    const b = React.useCallback(() => items[0], [items]);
    const c = uc(() => items[1], [items]);
    const d = React['useCallback'](() => items[2], [items]);
    const e = (useCallback)(() => items[3], [items]);
    return [a, b, c, d, e];
  }`;
  const guarded = 'apps/desktop/src/renderer/features/cc-agent/CCAgentSidebarUpper.tsx';
  assert.equal(rulesOf(guarded, bad).length, 5);
  assert.deepEqual(rulesOf('apps/desktop/src/renderer/features/cc-agent/OtherView.tsx', bad), []);
  assert.deepEqual(
    rulesOf(
      guarded,
      `export function View({ items }) {
        const a = useStableCallback(() => items.length);
        return a;
      }`,
    ),
    [],
  );

  const root = mkdtempSync(path.join(tmpdir(), 'cindy-engineering-guards-'));
  t.after(() => rmSync(root, { recursive: true, force: true }));
  const target = path.join(root, guarded);
  mkdirSync(path.dirname(target), { recursive: true });
  writeFileSync(target, `${bad}\n`);
  assert.equal(
    scanRepository(root).filter((hit) => hit.rule === 'desktopPersistentUseCallback').length,
    5,
  );
});

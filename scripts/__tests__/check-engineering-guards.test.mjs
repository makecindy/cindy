import assert from 'node:assert/strict';
import test from 'node:test';
import {
  evaluateAgainstBaseline,
  scanFileSource,
} from '../check-engineering-guards.mjs';

// 测试价值
// - 生产入口与可观察结果：scripts/check-engineering-guards.mjs 的 scanFileSource / evaluateAgainstBaseline；
//   拦截原仅存在于文档中的 15 条架构、Electron 安全、IPC、动效性能与跨平台规则违规。
// - Bug／规则依据：docs/dev-rules/{architecture-invariants,electron-security-and-process-boundaries,engineering-conventions,database-and-migrations}.md
//   转为可执行 CI 门禁。
// - 现有覆盖缺口：上述 15 条规则此前无任何静态 AST 校验。
// - 最小失败输入：逐条构造最小违规源码片段，断言命中对应规则且合规范例放行。
// - tier：runner（纯 AST 单元测试，无外部 I/O）。

test('pkgNoAppImports blocks runtime package imports of apps/desktop or apps/mobile', () => {
  const bad = scanFileSource(
    'packages/maker-core/src/foo.ts',
    `import { x } from '../../../apps/desktop/src/main/logger.js';\nconsole.log(x);`,
  );
  assert.ok(bad.some((h) => h.rule === 'pkgNoAppImports'));

  const okTypeOnly = scanFileSource(
    'packages/maker-core/src/foo.ts',
    `import type { X } from '../../../apps/desktop/src/shared/types.js';\nexport type Y = X;`,
  );
  assert.equal(okTypeOnly.filter((h) => h.rule === 'pkgNoAppImports').length, 0);
});

test('rendererNoPrivilegedImports blocks runtime electron and node:* imports in renderer', () => {
  const bad = scanFileSource(
    'apps/desktop/src/renderer/Bad.tsx',
    `import fs from 'node:fs';\nimport { ipcRenderer } from 'electron';\nexport const x = [fs, ipcRenderer];`,
  );
  assert.equal(bad.filter((h) => h.rule === 'rendererNoPrivilegedImports').length, 2);

  const ok = scanFileSource(
    'apps/desktop/src/renderer/Good.tsx',
    `import type { WebviewTag } from 'electron';\nexport type T = WebviewTag;`,
  );
  assert.equal(ok.filter((h) => h.rule === 'rendererNoPrivilegedImports').length, 0);
});

test('sharedCoreNoElectron blocks electron and *.desktop imports inside *Core.ts', () => {
  const bad = scanFileSource(
    'apps/desktop/src/main/foo/barCore.ts',
    `import { app } from 'electron';\nimport { wire } from './bar.desktop.js';\nexport { app, wire };`,
  );
  assert.equal(bad.filter((h) => h.rule === 'sharedCoreNoElectron').length, 2);
});

test('browserWindowSecurity accepts createSecureWebPreferences and rejects missing or weakened flags', () => {
  const goodFactory = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: createSecureWebPreferences({ preload: 'p.js' }) });`,
  );
  assert.equal(goodFactory.filter((h) => h.rule === 'browserWindowSecurity').length, 0);

  const goodSpread = scanFileSource(
    'apps/desktop/src/main/w.ts',
    `const w = new BrowserWindow({ webPreferences: { preload: 'p.js', ...LOCKED_SECURE_WEB_PREFERENCES } });`,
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
    `export const C = () => <span className="inline-flex animate-spin"><Loader2 size={14} /></span>;`,
  );
  assert.equal(good.filter((h) => h.rule === 'noSvgDirectAnimation').length, 0);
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

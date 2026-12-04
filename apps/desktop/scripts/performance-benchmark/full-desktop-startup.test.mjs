import assert from 'node:assert/strict';
import path from 'node:path';
import os from 'node:os';
import { hasConfirmedDevCleanup } from './full-desktop-startup-metrics.mjs';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import test from 'node:test';
import { ownsBenchmarkInstance, parseFullDesktopOptions, parseReadyVerdict } from './full-desktop-startup.mjs';
import { parseFullDesktopStartupLog } from './full-desktop-startup-metrics.mjs';
import { collectStartupSourceFingerprint, isStartupSourcePath } from './full-desktop-startup-source.mjs';
import { parseFullDesktopSummaryOptions, summarizeFullDesktopStartupReports } from './full-desktop-startup-summary.mjs';

// 测试价值：真实日志格式的固定里程碑是完整 Desktop 样本的唯一计时来源；
// 旧合成宿主数值、别的 dev 进程和未隐藏窗口不得成为合格冷启动样本。
// 最小失败输入：缺隐藏确认、重复启动标记或另一 PID 的 t+ 原点；tier: unit。
const processStart = Date.parse('2026-11-23T04:00:00.000Z');
const line = (elapsed, scope, message) =>
  `[${new Date(processStart + elapsed).toISOString()}] [INFO ] [${scope}] ${message}`;
const stage = (name, elapsed) => line(elapsed, 'startup', `milestone ${name} t+${elapsed}ms`);
const phase = (name, start, duration, status = 'ok') =>
  line(start + duration, 'startup', `phase ${name} start+${start}ms duration=${duration}ms status=${status}`);
const complete = () => [
  line(100, 'logger', '=== App started === vtest level=trace isDev=true'),
  stage('client-endpoints-ready', 200),
  stage('main-window-created', 400),
  stage('main-window-document-loaded', 600),
  stage('main-window-renderer-dispatch-evaluated', 650),
  stage('main-window-renderer-i18n-ready', 700),
  stage('main-window-first-frame-ready', 800),
  stage('main-window-main-entry-module-evaluated', 900),
  stage('main-window-main-entry-pre-app-ready', 1_000),
  stage('main-window-app-module-loaded', 1_100),
  stage('main-window-app-render-submitted', 1_200),
  stage('main-window-kept-hidden-for-benchmark', 810),
  stage('main-window-benchmark-hidden-confirmed', 1_310),
  stage('main-window-protected-shell-committed', 1_500),
  stage('main-window-composer-editable-dom', 1_600),
];

test('real Desktop startup milestones produce a process-relative result with fixed raw evidence', () => {
  const result = parseFullDesktopStartupLog(complete().join('\n'), processStart);
  assert.equal(result.eligible, true);
  assert.equal(result.metrics.processToComposerEditableDomMs, 1_600);
  assert.equal(result.metrics.windowCreatedToDocumentLoadedMs, 200);
  assert.equal(result.rawLines.length, 15);
  assert.equal(result.metrics.i18nReadyToMainEntryMs, 200);
  assert.equal(result.metrics.renderSubmittedToProtectedShellMs, 300);
});

test('native clock evidence binds a slow Electron start to its wrapper PID and launch', () => {
  const owner = { pid: 123, launchId: '48ccd548-af88-48bc-83a7-66911f522889' };
  const nodeDelay = 7_540;
  const events = complete().slice(1).map(entry => {
    const match = /milestone ([a-z0-9-]+) t\+(\d+)ms/.exec(entry);
    return stage(match[1], nodeDelay + Number(match[2])) + ' pid=123';
  }).sort();
  const clock = line(nodeDelay + 100, 'startup', `clock source=electron-creation created=${processStart}`
    + ` wall=${processStart + nodeDelay + 50} uptime=50 launch=${owner.launchId} pid=123`);
  const rows = [line(nodeDelay + 60, 'logger', '=== App started ==='), clock, ...events];
  const parse = (lines, expected = owner) => parseFullDesktopStartupLog(lines.join('\n'), processStart, expected);
  const evidence = parse(rows);
  assert.deepEqual(evidence.reasons, []);
  assert.equal(evidence.metrics.processToComposerEditableDomMs, 9_140);
  assert.equal(evidence.metrics.windowCreatedToDocumentLoadedMs, 200);
  assert.equal(evidence.clock.createdMs, processStart);
  assert.ok(parse(rows.map(x => x.includes('composer-editable-dom') ? x.replace(' pid=123', ' pid=456') : x))
    .reasons.includes('startup-line-owner-unverified'));
  assert.ok(parse(rows.map(x => x.includes('composer-editable-dom') ? x.replace(' pid=123', '') : x))
    .reasons.includes('startup-line-owner-unverified'));
  assert.ok(parse(rows, { ...owner, launchId: '8bf9179d-2295-4dae-a62d-12e30080d6ea' })
    .reasons.includes('startup-clock-owner-unverified'));
  assert.ok(parse(rows.filter(x => x !== clock)).reasons.includes('startup-clock-missing'));
  assert.ok(parse(rows.map(x => x.replace(`created=${processStart}`, `created=${processStart + 7_540}`)))
    .reasons.includes('startup-clock-origin-unverified'));
  assert.ok(parse(rows.map(x => x.replace('source=electron-creation', 'source=runtime-uptime')))
    .reasons.includes('startup-clock-origin-unverified'));
  assert.ok(parse([...rows, phase('plugin-first-sync-scan', 8_000, 5) + ' pid=123'])
    .reasons.includes('startup-clock-wall-regressed'));
});

test('optional plugin and provider phases retain measured duration and reject a mixed process', () => {
  const result = parseFullDesktopStartupLog([
    ...complete(),
    phase('plugin-first-sync-scan', 250, 40),
    phase('provider-first-model-refresh', 500, 120, 'error'),
  ].join('\n'), processStart);
  assert.equal(result.eligible, true);
  assert.deepEqual(result.phases['plugin-first-sync-scan'], {
    startMs: 250, durationMs: 40, endMs: 290, status: 'ok', atEpochMs: processStart + 290,
  });
  assert.equal(result.phases['provider-first-model-refresh'].status, 'error');
  const mixed = parseFullDesktopStartupLog([
    ...complete(),
    line(9_000, 'startup', 'phase plugin-first-sync-scan start+250ms duration=40ms status=ok'),
  ].join('\n'), processStart);
  assert.ok(mixed.reasons.includes('process-time-mismatch:plugin-first-sync-scan'));
});

test('mixed process, visible window, login and missing boundaries fail closed', () => {
  const mixed = parseFullDesktopStartupLog([
    ...complete(),
    line(2_000, 'logger', '=== App started === vtest level=trace isDev=true'),
  ].join('\n'), processStart);
  assert.equal(mixed.eligible, false);
  assert.ok(mixed.reasons.includes('boot-marker-count-invalid'));

  const visible = parseFullDesktopStartupLog([
    ...complete().filter((entry) => !entry.includes('hidden-confirmed')),
    stage('main-window-benchmark-visible-unexpectedly', 1_310),
  ].join('\n'), processStart);
  assert.equal(visible.eligible, false);
  assert.ok(visible.reasons.includes('window-visible-at-check'));

  const login = parseFullDesktopStartupLog([
    ...complete(), stage('main-window-login-page-committed', 1_400),
  ].join('\n'), processStart);
  assert.ok(login.reasons.includes('login-page-instead-of-mock-app'));

  const anotherProcess = parseFullDesktopStartupLog(
    complete().map((entry) => entry.includes('main-window-composer-editable-dom')
      ? line(5_000, 'startup', 'milestone main-window-composer-editable-dom t+1600ms')
      : entry).join('\n'),
    processStart,
  );
  assert.ok(anotherProcess.reasons.includes('process-time-mismatch:main-window-composer-editable-dom'));
  const reordered = parseFullDesktopStartupLog(complete().map(entry => entry.includes('main-window-app-module-loaded')
    ? stage('main-window-app-module-loaded', 1_250) : entry).join('\n'), processStart);
  assert.ok(reordered.reasons.includes('entry-phase-order-invalid'));
});

test('launcher contract requires named profile and the exact safe-wrapper verdict', () => {
  const parsed = parseFullDesktopOptions([
    '--out', '../../outputs/cindy-performance-benchmark/p1-test',
    '--sandbox', 'p1-test', '--profile', 'fresh', '--hardware-id', 'anonymous',
  ]);
  assert.equal(parsed.profile, 'fresh');
  assert.throws(() => parseFullDesktopOptions([
    '--out', '../../outputs/cindy-performance-benchmark/p1-test',
    '--sandbox', 'p1-test', '--profile', 'existing', '--hardware-id', 'anonymous',
  ]));
  assert.throws(() => parseFullDesktopOptions([
    '--out', 'C:/Users/example/Documents/other',
    '--sandbox', 'p1-test', '--profile', 'fresh', '--hardware-id', 'anonymous',
  ]));
  assert.throws(() => parseFullDesktopOptions([
    '--out', '../../outputs/cindy-performance-benchmark/p1-test',
    '--sandbox', 'p1-test', '--profile', 'existing', '--source', 'C:/Users/example/private/report.json',
    '--hardware-id', 'anonymous',
  ]));
  assert.deepEqual(parseReadyVerdict(`noise\nDESKTOP_DEV_VERDICT=ready\nmode=isolated\nsandbox=p1-test\nroot=C:/repo\ncommit=abc\npid=123\nregion=global\n`), {
    mode: 'isolated', sandbox: 'p1-test', root: 'C:/repo', commit: 'abc', pid: 123, region: 'global',
  });
  assert.equal(parseReadyVerdict('DESKTOP_DEV_VERDICT=failed\ncode=STARTUP_TIMEOUT\n'), null);
  const profileDir = path.resolve('C:/test-isolated-profile');
  const owned = {
    pid: 123, rootDir: process.cwd(), userDataDir: profileDir,
    isolated: true, profileKind: 'isolated-sandbox',
  };
  const claim = { pid: 123, profileDir, processCreatedAtEpochMs: processStart };
  assert.equal(ownsBenchmarkInstance(owned, claim), true);
  assert.equal(ownsBenchmarkInstance({ ...owned, userDataDir: 'C:/official-profile' }, claim), false);
  assert.equal(ownsBenchmarkInstance({ ...owned, pid: 124 }, claim), false);
});

test('HEAD-relative dirty source fingerprint includes tracked diff and untracked source content', async () => {
  const tempRoot = path.resolve(os.tmpdir());
  const repo = await mkdtemp(path.join(tempRoot, 'cindy-startup-source-'));
  try {
    const sourceDir = path.join(repo, 'apps/desktop/src');
    await mkdir(sourceDir, { recursive: true });
    await writeFile(path.join(sourceDir, 'tracked.ts'), 'const tracked = 1;');
    await writeFile(path.join(sourceDir, 'new.ts'), 'const added = 1;');
    const runGit = (args) => Buffer.from(args[0] === 'diff'
      ? 'apps/desktop/src/tracked.ts\0'
      : 'apps/desktop/src/new.ts\0docs/notes.md\0');
    const first = await collectStartupSourceFingerprint(repo, { runGit });
    assert.equal(first.trackedDiffCount, 1);
    assert.equal(first.untrackedSourceCount, 1);
    assert.doesNotMatch(JSON.stringify(first), /const added/);
    await writeFile(path.join(sourceDir, 'new.ts'), 'const added = 2;');
    const changed = await collectStartupSourceFingerprint(repo, { runGit });
    assert.notEqual(changed.digest, first.digest);
    assert.equal(isStartupSourcePath('docs/notes.md'), false);
    assert.equal(isStartupSourcePath('packages/maker-core/src/runtime.ts'), true);
  } finally {
    if (path.resolve(repo).startsWith(tempRoot + path.sep))
      await rm(repo, { recursive: true, force: true });
  }
});

test('summary accepts only six same-build eligible samples and keeps profile groups separate', () => {
  const metricNames = [
    'processToWindowCreatedMs', 'processToDocumentLoadedMs',
    'processToFirstFrameReadyMs', 'processToProtectedShellMs',
    'processToComposerEditableDomMs', 'windowCreatedToDocumentLoadedMs',
    'protectedShellToComposerDomMs',
    'processToRendererDispatchMs', 'processToI18nReadyMs',
    'processToMainEntryModuleMs', 'processToPreAppReadyMs',
    'processToAppModuleLoadedMs', 'processToAppRenderSubmittedMs',
    'dispatchToI18nReadyMs', 'i18nReadyToMainEntryMs',
    'mainEntryToPreAppReadyMs', 'preAppReadyToAppLoadedMs',
    'appLoadedToRenderSubmittedMs', 'renderSubmittedToProtectedShellMs',
  ];
  const sample = (profile, sandbox, offset) => ({
    scope: 'full-desktop-isolated-mock-hidden', eligible: true, profile, sandbox,
    sourceFingerprint: { beforeDigest: 'a'.repeat(64), afterDigest: 'a'.repeat(64), stable: true },
    conditions: {
      revision: 'b'.repeat(40), sourceFingerprint: 'a'.repeat(64), hardwareId: 'anonymous',
      region: 'global', mock: true, isolated: true, hiddenRequested: true,
      platform: 'win32', arch: 'x64', electronVersion: '42.11.12',
    },
    milestones: { 'main-window-benchmark-hidden-confirmed': { elapsedMs: 100 } },
    metrics: Object.fromEntries(metricNames.map((name) => [name, 1_000 + offset])),
  });
  const fresh = [sample('fresh', 'fresh-a', 0), sample('fresh', 'fresh-b', 50), sample('fresh', 'fresh-c', 100)];
  const existing = [sample('existing', 'fresh-a', 200), sample('existing', 'fresh-b', 250), sample('existing', 'fresh-c', 300)];
  const summary = summarizeFullDesktopStartupReports(fresh, existing);
  assert.equal(summary.fresh.processToWindowCreatedMs.median, 1_050);
  assert.equal(summary.existing.processToWindowCreatedMs.median, 1_250);
  assert.throws(() => summarizeFullDesktopStartupReports(
    [{ ...fresh[0], sourceFingerprint: undefined }, ...fresh.slice(1)], existing,
  ));
  assert.throws(() => summarizeFullDesktopStartupReports(
    fresh, [{ ...existing[0], sandbox: 'unrelated' }, ...existing.slice(1)],
  ));
  const relative = (name) => `../../outputs/cindy-performance-benchmark/${name}/report.json`;
  const options = parseFullDesktopSummaryOptions([
    '--out', '../../outputs/cindy-performance-benchmark/six-run-summary',
    '--fresh', relative('fresh-a'), '--fresh', relative('fresh-b'), '--fresh', relative('fresh-c'),
    '--existing', relative('existing-a'), '--existing', relative('existing-b'), '--existing', relative('existing-c'),
  ]);
  assert.equal(options.fresh.length, 3);
  assert.throws(() => parseFullDesktopSummaryOptions([
    '--out', '../../outputs/cindy-performance-benchmark/six-run-summary',
    '--fresh', relative('fresh-a'), '--fresh', relative('fresh-a'), '--fresh', relative('fresh-c'),
    '--existing', relative('existing-a'), '--existing', relative('existing-b'), '--existing', relative('existing-c'),
  ]));
});

test('launcher failure projection emits only recognized categories', async () => {
  const {projectLauncherFailure} = await import('./full-desktop-startup.mjs');
  assert.deepEqual(projectLauncherFailure('DESKTOP_DEV_STEP=stopping\r\ncode=STARTUP_FAILED\r\n',
    'Isolated startup refuses occupied checkout /private/account'), {stage:'stopping',code:'STARTUP_FAILED',reason:'occupied-checkout'});
  assert.deepEqual(projectLauncherFailure('DESKTOP_DEV_STEP=private\ncode=private','private account text'),
    {stage:null,code:null,reason:'unspecified'});
});

test('specialist accepts an already-exited Electron only with confirmed terminal cleanup', () => {
  assert.ok(hasConfirmedDevCleanup({ cleanup: 'stopped' }));
  assert.ok(hasConfirmedDevCleanup({ cleanup: 'already-exited', terminalCleanup: 'stopped' }));
  assert.ok(hasConfirmedDevCleanup({ cleanup: 'already-exited', terminalCleanup: 'already-exited' }));
  for (const report of [
    { cleanup: 'already-exited' },
    { cleanup: 'stopped', terminalCleanup: 'terminal-ownership-or-exit-unconfirmed' },
    { cleanup: 'ownership-unverified', terminalCleanup: 'stopped' },
    { cleanup: 'stopped', terminalCleanup: null },
  ]) assert.equal(hasConfirmedDevCleanup(report), false);
});

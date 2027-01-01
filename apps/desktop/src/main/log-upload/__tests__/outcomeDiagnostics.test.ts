import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import { createRequire } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { createHandoverSwitch } from '../../hostHandoverSwitchCore.js';
import { createDiagnosticQueueFileStorage } from '../diagnosticQueueFile.js';
import {
  OUTCOME_BACKOFF_STEPS_MS,
  OUTCOME_SEND_TIMEOUT_MS,
  classifyHandoverFailureStage,
  classifyUpdateApplyFailure,
  classifyUpdateDownloadFailure,
  clearPendingUpdateLaunch,
  createOutcomeDiagnosticsReporter,
  outcomeQueuePath,
  pendingUpdateResultPath,
  resolvePendingUpdateLaunch,
  stagePendingUpdateLaunch,
  type OutcomeAutoPolicy,
  type OutcomeHttpResponse,
} from '../outcomeDiagnosticsCore.js';

const localRequire = createRequire(__filename);
const mainDir = path.resolve(__dirname, '../..');
const tempDirs: string[] = [];

function makeCanonicalTempDir(prefix: string): string {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), prefix)));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  for (const dir of tempDirs.splice(0)) {
    fs.rmSync(dir, { recursive: true, force: true });
  }
});

async function settleMicrotasks(): Promise<void> {
  for (let i = 0; i < 6; i += 1) {
    await Promise.resolve();
  }
}

function createReporterHarness(overrides: {
  userDataDir?: string;
  policy?: () => OutcomeAutoPolicy;
  online?: () => boolean;
  fetch?: (url: string, init: { method: 'POST'; headers: Record<string, string>; body: string; signal: AbortSignal }) => Promise<OutcomeHttpResponse>;
} = {}) {
  const userDataDir = overrides.userDataDir ?? makeCanonicalTempDir('cindy-outcome-diag-');
  const queueFile = outcomeQueuePath(userDataDir, 'global');
  let nowMs = 1_700_000_000_000;
  let seq = 1;
  const scheduled: Array<{ dueAt: number; delayMs: number; callback: () => void; cancelled: boolean }> = [];
  const sentBodies: Array<{ url: string; body: string }> = [];

  const reporter = createOutcomeDiagnosticsReporter({
    storage: createDiagnosticQueueFileStorage(queueFile),
    region: 'global',
    platform: 'desktop-darwin',
    arch: 'arm64',
    resolveTarget: () => ({
      project: 'cindy-sgp',
      logstore: 'client',
      endpointHost: 'ap-southeast-1.log.aliyuncs.com',
    }),
    evaluatePolicy: overrides.policy ?? (() => 'on'),
    getAuthScope: () => null,
    getDeviceId: () => 'dev_test_01',
    getOnline: overrides.online ?? (() => true),
    getAppVersion: () => '0.1.241',
    fetch: overrides.fetch ?? (async (url, init) => {
      sentBodies.push({ url, body: init.body });
      return { status: 200, headers: { get: () => null } };
    }),
    randomBytes: (size) => Uint8Array.from({ length: size }, (_, i) => ((seq++ + i * 13) & 0xff)),
    now: () => nowMs,
    scheduleTimer: (callback, delayMs) => {
      const item = { dueAt: nowMs + Math.max(0, delayMs), delayMs, callback, cancelled: false };
      scheduled.push(item);
      return () => {
        item.cancelled = true;
      };
    },
  });

  const activeScheduled = () => scheduled.filter((item) => !item.cancelled);

  const advance = async (ms: number) => {
    const target = nowMs + ms;
    while (true) {
      const due = scheduled
        .filter((item) => !item.cancelled && item.dueAt <= target)
        .sort((a, b) => a.dueAt - b.dueAt)[0];
      if (!due) break;
      due.cancelled = true;
      nowMs = Math.max(nowMs, due.dueAt);
      due.callback();
      await settleMicrotasks();
    }
    nowMs = target;
    await settleMicrotasks();
  };

  return {
    userDataDir,
    queueFile,
    reporter,
    scheduled,
    activeScheduled,
    sentBodies,
    advance,
  };
}

describe('outcome diagnostics classifiers', () => {
  it('ignores user-cancelled downloads and strips paths, filenames, and URLs from errors', () => {
    expect(classifyUpdateDownloadFailure('ABORTED', '0.1.242')).toBeNull();

    const dl = classifyUpdateDownloadFailure('TIMEOUT', 'https://hotfix.cindy.app/releases/cindy-0.1.242.dmg');
    expect(dl).toEqual({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_DL_TIMEOUT',
      targetVersion: undefined,
      dedupeKey: 'dl:none:UPDATE_DL_TIMEOUT',
    });

    const apply = classifyUpdateApplyFailure('mac_handoff_failed:/Users/alice/secret.app', '/Users/alice/0.1.242');
    expect(apply).toEqual({
      category: 'update-result',
      stage: 'replace',
      status: 'failed',
      code: 'UPDATE_HANDOFF_FAILED',
      targetVersion: undefined,
    });

    const unknownApply = classifyUpdateApplyFailure('C:\\Users\\bob\\private-report.pdf crashed', '0.1.242');
    expect(unknownApply).toEqual({
      category: 'update-result',
      stage: 'replace',
      status: 'failed',
      code: 'UPDATE_APPLY_FAILED',
      targetVersion: '0.1.242',
    });

    expect(classifyHandoverFailureStage('KEYCHAIN')).toBe('PH_KEYCHAIN');
    expect(classifyHandoverFailureStage('VERIFY')).toBe('PH_VERIFY');
    expect(classifyHandoverFailureStage('/Users/alice/secret/path')).toBe('PH_UNKNOWN');
    expect(classifyHandoverFailureStage(undefined)).toBe('PH_UNKNOWN');
  });
});

describe('outcome diagnostics double-moment policy checks', () => {
  it('neither persists nor sends when auto-diagnostics is off at event time', async () => {
    const h = createReporterHarness({ policy: () => 'off' });
    await h.reporter.start();
    const pendingFile = pendingUpdateResultPath(h.userDataDir, 'global');

    expect(stagePendingUpdateLaunch(pendingFile, {
      attemptId: 'upd-off-1',
      fromVersion: '0.1.241',
      targetVersion: '0.1.242',
      arch: 'arm64',
      now: 1_700_000_000_000,
    }, 'off')).toBe(false);
    expect(fs.existsSync(pendingFile)).toBe(false);

    expect(h.reporter.record({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_DL_NETWORK',
      targetVersion: '0.1.242',
    })).toBe(false);
    await h.reporter.whenPersisted();
    await h.advance(5_000);

    expect(fs.existsSync(h.queueFile)).toBe(false);
    expect(h.sentBodies).toHaveLength(0);
    h.reporter.dispose();
  });

  it('deletes staged records without sending if the user turns auto-diagnostics off before backfill', async () => {
    let policy: OutcomeAutoPolicy = 'on';
    const userDataDir = makeCanonicalTempDir('cindy-outcome-off-later-');
    const pendingFile = pendingUpdateResultPath(userDataDir, 'global');

    expect(stagePendingUpdateLaunch(pendingFile, {
      attemptId: 'upd-on-then-off',
      fromVersion: '0.1.241',
      targetVersion: '0.1.242',
      arch: 'arm64',
      now: 1_700_000_000_000,
    }, 'on')).toBe(true);
    expect(fs.existsSync(pendingFile)).toBe(true);

    const h = createReporterHarness({ userDataDir, policy: () => policy, online: () => false });
    await h.reporter.start();
    expect(h.reporter.record({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_DL_NETWORK',
      targetVersion: '0.1.242',
    })).toBe(true);
    await h.reporter.whenPersisted();
    expect(fs.existsSync(h.queueFile)).toBe(true);

    policy = 'off';
    expect(resolvePendingUpdateLaunch(pendingFile, {
      currentVersion: '0.1.242',
      arch: 'arm64',
      now: 1_700_000_010_000,
    }, policy)).toBeNull();
    expect(fs.existsSync(pendingFile)).toBe(false);

    h.reporter.refreshPolicy();
    await h.reporter.whenPersisted();
    expect(h.activeScheduled()).toHaveLength(0);
    await h.advance(5_000);
    expect(fs.existsSync(h.queueFile)).toBe(false);
    expect(h.reporter.pendingCount()).toBe(0);
    expect(h.sentBodies).toHaveLength(0);
    h.reporter.dispose();
  });

  it('preserves pending files while policy is unknown and delivers once policy resolves to on', async () => {
    let policy: OutcomeAutoPolicy = 'on';
    const userDataDir = makeCanonicalTempDir('cindy-outcome-unknown-');
    const pendingFile = pendingUpdateResultPath(userDataDir, 'global');

    expect(stagePendingUpdateLaunch(pendingFile, {
      attemptId: 'upd-unknown-1',
      fromVersion: '0.1.241',
      targetVersion: '0.1.242',
      arch: 'arm64',
      now: 1_700_000_000_000,
    }, 'on')).toBe(true);

    const first = createReporterHarness({ userDataDir, policy: () => 'on', online: () => false });
    await first.reporter.start();
    first.reporter.record({
      category: 'update-result',
      stage: 'verify',
      status: 'failed',
      code: 'UPDATE_VERIFY_CHECKSUM',
      targetVersion: '0.1.242',
      attemptId: 'queued-before-unknown',
    });
    await first.reporter.whenPersisted();
    first.reporter.dispose();

    policy = 'unknown';
    expect(resolvePendingUpdateLaunch(pendingFile, {
      currentVersion: '0.1.242',
      arch: 'arm64',
      now: 1_700_000_020_000,
    }, policy)).toBeNull();
    expect(fs.existsSync(pendingFile)).toBe(true);

    const second = createReporterHarness({ userDataDir, policy: () => policy, online: () => true });
    await second.reporter.start();
    await second.advance(35_000);
    expect(fs.existsSync(second.queueFile)).toBe(true);
    expect(second.sentBodies).toHaveLength(0);

    policy = 'on';
    second.reporter.refreshPolicy();
    await second.advance(5_000);
    expect(second.sentBodies).toHaveLength(1);
    expect(second.reporter.pendingCount()).toBe(0);
    second.reporter.dispose();
  });
});

describe('outcome diagnostics resilience, dedupe, and wire sanitization', () => {
  it('never throws on upload errors/timeouts/offline, retries with backoff via StructuredDiagnosticsReporter, and sends each attemptId once without leaking attemptId or paths', async () => {
    let online = true;
    let mode: 'throw' | 'timeout' | '429' | 'ok' = 'throw';
    const sentBodies: string[] = [];

    const h = createReporterHarness({
      online: () => online,
      fetch: async (_url, init) => {
        if (mode === 'throw') throw new Error('ECONNRESET /Users/alice/secret.txt');
        if (mode === 'timeout') {
          return new Promise<OutcomeHttpResponse>((_resolve, reject) => {
            init.signal.addEventListener('abort', () => reject(new Error('AbortError')));
          });
        }
        if (mode === '429') {
          return { status: 429, headers: { get: (k) => (k.toLowerCase() === 'retry-after' ? '400' : null) } };
        }
        sentBodies.push(init.body);
        return { status: 200, headers: { get: () => null } };
      },
    });
    await h.reporter.start();

    const outcome = classifyUpdateApplyFailure('mac_handoff_err:/Users/alice/MySecretProject/file.txt', '0.1.242');
    expect(h.reporter.record({ ...outcome, attemptId: 'dedupe-id-99' })).toBe(true);
    expect(h.reporter.record({ ...outcome, attemptId: 'dedupe-id-99' })).toBe(false);

    await h.advance(2_000);
    expect(h.reporter.pendingCount()).toBe(1);
    expect(h.activeScheduled().some((t) => t.delayMs === OUTCOME_BACKOFF_STEPS_MS[0])).toBe(true);

    mode = 'timeout';
    await h.advance(OUTCOME_BACKOFF_STEPS_MS[0]!);
    expect(h.activeScheduled().some((t) => t.delayMs === OUTCOME_SEND_TIMEOUT_MS)).toBe(true);
    await h.advance(OUTCOME_SEND_TIMEOUT_MS);
    expect(h.reporter.pendingCount()).toBe(1);
    expect(h.activeScheduled().some((t) => t.delayMs === OUTCOME_BACKOFF_STEPS_MS[1])).toBe(true);

    mode = '429';
    await h.advance(OUTCOME_BACKOFF_STEPS_MS[1]!);
    expect(h.activeScheduled().some((t) => t.delayMs === 400_000)).toBe(true);

    online = false;
    mode = 'ok';
    await h.advance(400_000);
    expect(sentBodies).toHaveLength(0);
    expect(h.reporter.pendingCount()).toBe(1);

    online = true;
    h.reporter.notifyOnline();
    await h.advance(1_000);
    await h.reporter.whenPersisted();
    expect(sentBodies).toHaveLength(1);
    expect(h.reporter.pendingCount()).toBe(0);
    expect(fs.existsSync(h.queueFile)).toBe(false);

    const rawBody = sentBodies[0]!;
    expect(rawBody).not.toContain('/Users/alice');
    expect(rawBody).not.toContain('MySecretProject');
    expect(rawBody).not.toContain('file.txt');
    expect(rawBody).not.toContain('dedupe-id-99');
    expect(rawBody).not.toContain('attemptId');

    expect(h.reporter.record({ ...outcome, attemptId: 'dedupe-id-99' })).toBe(false);
    h.reporter.dispose();
  });

  it('deduplicates repeated download/verify failures for the same target version and code within one run (5 failures -> 1 report) and rejects UPDATE_MANIFEST_FAILED', async () => {
    const h = createReporterHarness();
    await h.reporter.start();

    expect(h.reporter.record({
      category: 'update-result',
      stage: 'download',
      status: 'failed',
      code: 'UPDATE_MANIFEST_FAILED',
      targetVersion: '0.1.242',
    })).toBe(false);

    let recordedCount = 0;
    for (let i = 0; i < 5; i += 1) {
      const classified = classifyUpdateDownloadFailure('TIMEOUT', '0.1.242')!;
      if (h.reporter.record({
        category: classified.category,
        stage: classified.stage,
        status: classified.status,
        code: classified.code,
        targetVersion: classified.targetVersion,
        attemptId: classified.dedupeKey,
      })) {
        recordedCount += 1;
      }
    }
    expect(recordedCount).toBe(1);
    await h.advance(2_500);
    expect(h.sentBodies).toHaveLength(1);

    const checksum = classifyUpdateDownloadFailure('CHECKSUM', '0.1.242')!;
    expect(h.reporter.record({
      category: checksum.category,
      stage: checksum.stage,
      status: checksum.status,
      code: checksum.code,
      targetVersion: checksum.targetVersion,
      attemptId: checksum.dedupeKey,
    })).toBe(true);

    const nextVer = classifyUpdateDownloadFailure('TIMEOUT', '0.1.243')!;
    expect(h.reporter.record({
      category: nextVer.category,
      stage: nextVer.stage,
      status: nextVer.status,
      code: nextVer.code,
      targetVersion: nextVer.targetVersion,
      attemptId: nextVer.dedupeKey,
    })).toBe(true);

    await h.advance(2_500);
    expect(h.sentBodies).toHaveLength(2);
    h.reporter.dispose();
  });

  it('resolves pending update launch into UPDATE_OK or UPDATE_NOT_APPLIED and deletes the pending file', () => {
    const dir = makeCanonicalTempDir('cindy-outcome-launch-');
    const file = pendingUpdateResultPath(dir, 'global');

    expect(stagePendingUpdateLaunch(file, {
      attemptId: 'upd-1',
      fromVersion: '0.1.241',
      targetVersion: '0.1.242',
      arch: 'arm64',
      now: 1000,
    }, 'on')).toBe(true);
    const ok = resolvePendingUpdateLaunch(file, { currentVersion: '0.1.242', arch: 'arm64', now: 2000 }, 'on');
    expect(ok).toEqual({
      attemptId: 'upd-1',
      event: {
        ts: 2000,
        level: 'info',
        category: 'update-result',
        code: 'UPDATE_OK',
        stage: 'launch',
        status: 'ok',
        arch: 'arm64',
        targetVersion: '0.1.242',
      },
    });
    expect(fs.existsSync(file)).toBe(false);

    expect(stagePendingUpdateLaunch(file, {
      attemptId: 'upd-2',
      fromVersion: '0.1.241',
      targetVersion: '0.1.242',
      arch: 'arm64',
      now: 3000,
    }, 'on')).toBe(true);
    const notApplied = resolvePendingUpdateLaunch(file, { currentVersion: '0.1.241', arch: 'arm64', now: 4000 }, 'on');
    expect(notApplied?.event).toMatchObject({
      level: 'error',
      code: 'UPDATE_NOT_APPLIED',
      stage: 'launch',
      status: 'failed',
      targetVersion: '0.1.242',
    });
    expect(fs.existsSync(file)).toBe(false);
    clearPendingUpdateLaunch(file);
  });
});

describe('handover switch pendingReport compatibility, startup failure resilience & profile verification invariance', () => {
  it('stays backward-compatible with older switch readers/files and never creates pendingReport when auto-diagnostics is off', () => {
    const appData = makeCanonicalTempDir('cindy-switch-compat-');
    const switchFile = path.join(appData, '.cindy-handover-switch-global.json');

    fs.writeFileSync(switchFile, '{"enabled":true}\n', 'utf8');
    const legacySw = createHandoverSwitch({ packaged: 'off', appData, region: 'global', argv: [], started: () => false });
    expect(legacySw.chosen()).toBe(true);
    expect(legacySw.peekPendingReport()).toBeNull();

    legacySw.choose(true, { recordPendingReportId: 'sw_attempt_01' });
    const rawOnDisk = JSON.parse(fs.readFileSync(switchFile, 'utf8')) as Record<string, unknown>;
    expect(rawOnDisk.enabled === true).toBe(true);
    expect(rawOnDisk.failed === true).toBe(false);
    expect(legacySw.peekPendingReport()).toEqual({ id: 'sw_attempt_01', enabled: true, failed: false });

    legacySw.choose(false);
    expect(legacySw.chosen()).toBe(false);
    expect(legacySw.peekPendingReport()).toBeNull();
    expect(JSON.parse(fs.readFileSync(switchFile, 'utf8'))).toEqual({ enabled: false });

    legacySw.choose(true);
    expect(legacySw.peekPendingReport()).toBeNull();
    legacySw.noteFailure('VERIFY');
    expect(legacySw.peekPendingReport()).toBeNull();
    expect(legacySw.abandon('KEYCHAIN')).toBe('off');
    expect(legacySw.peekPendingReport()).toBeNull();
    expect(legacySw.failed()).toBe(true);

    const sw2 = createHandoverSwitch({ packaged: 'off', appData, region: 'global', argv: [], started: () => false });
    sw2.choose(true, { recordPendingReportId: 'sw_attempt_02' });
    expect(sw2.abandon('KEYCHAIN')).toBe('off');
    expect(sw2.consumePendingReport()).toEqual({
      id: 'sw_attempt_02',
      code: 'PH_KEYCHAIN',
      enabled: false,
      failed: true,
    });
    expect(sw2.peekPendingReport()).toBeNull();
    expect(sw2.failed()).toBe(true);
  });

  it('still shows the startup error dialog once and preserves exit behavior even if switch failure recording throws', () => {
    const appData = makeCanonicalTempDir('cindy-startup-record-throw-');
    const profile = path.join(appData, 'CindyGlobal');
    fs.mkdirSync(path.join(appData, 'CindyHost', '.profile-handover-global'), { recursive: true });
    fs.mkdirSync(profile, { recursive: true });
    const receipt = path.join(appData, 'receipt.json');
    const exitReceipt = path.join(appData, 'exit-receipt.json');
    const throwHook = path.join(appData, 'throw-on-note-failure.cjs');
    fs.writeFileSync(
      throwHook,
      [
        'const Module = require("node:module");',
        'const origLoad = Module._load;',
        'Module._load = function(request, parent, isMain) {',
        '  const loaded = origLoad.apply(this, arguments);',
        '  if (typeof request === "string" && request.includes("hostHandoverSwitchCore") && loaded && typeof loaded.installHandoverSwitch === "function" && !loaded.__wrappedThrow) {',
        '    const origInstall = loaded.installHandoverSwitch;',
        '    const origInstalled = loaded.installedHandoverSwitch;',
        '    return {',
        '      ...loaded,',
        '      __wrappedThrow: true,',
        '      installHandoverSwitch(...args) {',
        '        const sw = origInstall(...args);',
        '        return { ...sw, noteFailure() { throw new Error("simulated-noteFailure-crash"); } };',
        '      },',
        '      installedHandoverSwitch() {',
        '        const sw = origInstalled();',
        '        return sw ? { ...sw, noteFailure() { throw new Error("simulated-noteFailure-crash"); } } : sw;',
        '      },',
        '    };',
        '  }',
        '  return loaded;',
        '};',
      ].join('\n'),
      'utf8',
    );
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      '--require', throwHook,
      path.join(mainDir, '__tests__', 'devKeychainStartup.fixture.cjs'),
      path.join(mainDir, 'index.ts'),
      profile,
      receipt,
      'gpu-linux-mid-cutover-offline',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CINDY_HOST_API: '',
        CINDY_HOST_INSTANCE: '',
        XDT_USER_DATA_DIR: '',
        STARTUP_EXIT_RETURNS: '1',
        STARTUP_EXIT_RECEIPT: exitReceipt,
        CINDY_TEST_EXTRA_ARGV: JSON.stringify(['--profile-handover-result=OFFLINE']),
      },
      timeout: 30_000,
    });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    const result = JSON.parse(fs.readFileSync(exitReceipt, 'utf8')) as {
      exitCalls: number[];
      reached: Array<{ name: string; afterExit: boolean }>;
      dialogMessages: string[];
      acquiredBusinessDirs: string[];
    };
    expect(result.exitCalls).toEqual([1]);
    expect(result.dialogMessages).toHaveLength(1);
    expect(result.reached).toEqual([]);
    expect(result.acquiredBusinessDirs).toEqual([]);
    expect(child.stderr).not.toContain('fatal');
  }, 40_000);

  it('does not call abandon() or rewrite the switch file when switching is already true', () => {
    const appData = makeCanonicalTempDir('cindy-switching-no-abandon-');
    const profile = path.join(appData, 'Cindy');
    fs.mkdirSync(profile, { recursive: true });
    const switchFile = path.join(appData, '.cindy-handover-switch-global.json');
    fs.writeFileSync(switchFile, '{"enabled":true}\n', 'utf8');
    const receipt = path.join(appData, 'receipt.json');
    const traceFile = path.join(appData, 'abandon-trace.json');
    const traceHook = path.join(appData, 'trace-abandon.cjs');
    fs.writeFileSync(
      traceHook,
      [
        'const fs = require("node:fs");',
        'const Module = require("node:module");',
        'const origLoad = Module._load;',
        'let calls = 0;',
        'const writeTrace = () => fs.writeFileSync(process.env.CINDY_ABANDON_TRACE, JSON.stringify({ calls }));',
        'writeTrace();',
        'Module._load = function(request, parent, isMain) {',
        '  const loaded = origLoad.apply(this, arguments);',
        '  if (typeof request === "string" && request.includes("hostHandoverSwitchCore") && loaded && typeof loaded.installHandoverSwitch === "function" && !loaded.__wrappedAbandonTrace) {',
        '    const origInstall = loaded.installHandoverSwitch;',
        '    return {',
        '      ...loaded,',
        '      __wrappedAbandonTrace: true,',
        '      installHandoverSwitch(...args) {',
        '        const sw = origInstall(...args);',
        '        const origAbandon = sw.abandon;',
        '        return {',
        '          ...sw,',
        '          abandon(...abandonArgs) {',
        '            calls += 1;',
        '            writeTrace();',
        '            return origAbandon.apply(sw, abandonArgs);',
        '          },',
        '        };',
        '      },',
        '    };',
        '  }',
        '  return loaded;',
        '};',
      ].join('\n'),
      'utf8',
    );
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      '--require', traceHook,
      path.join(mainDir, '__tests__', 'devKeychainStartup.fixture.cjs'),
      path.join(mainDir, 'index.ts'),
      profile,
      receipt,
      'handover-switch',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        CINDY_ABANDON_TRACE: traceFile,
        HANDOVER_SWITCH: JSON.stringify({
          packaged: 'off',
          argv: ['--profile-handover-result=VERIFY'],
          broken: 'VERIFY',
        }),
        CINDY_HOST_API: '',
        CINDY_HOST_INSTANCE: '',
        XDT_USER_DATA_DIR: '',
        XDT_DEVICE_ID_OVERRIDE: '',
        XDT_ISOLATED_NAME: '',
        XDT_ISOLATED: '',
      },
      timeout: 30_000,
    });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(0);
    const trace = JSON.parse(fs.readFileSync(traceFile, 'utf8')) as { calls: number };
    expect(trace.calls).toBe(0);
    expect(JSON.parse(fs.readFileSync(switchFile, 'utf8'))).toEqual({ enabled: true });
    const result = JSON.parse(fs.readFileSync(receipt, 'utf8')) as { steps: string[] };
    expect(result.steps).toEqual(['checked', 'refused', 'told HANDOVER_UNVERIFIED']);
  }, 40_000);

  it('does not fall back to legacy desktop when abandon() throws', () => {
    const appData = makeCanonicalTempDir('cindy-abandon-throw-no-fallback-');
    const profile = path.join(appData, 'Cindy');
    fs.mkdirSync(profile, { recursive: true });
    const switchFile = path.join(appData, '.cindy-handover-switch-global.json');
    fs.writeFileSync(switchFile, '{"enabled":true}\n', 'utf8');
    const receipt = path.join(appData, 'receipt.json');
    const throwHook = path.join(appData, 'throw-on-abandon.cjs');
    fs.writeFileSync(
      throwHook,
      [
        'const Module = require("node:module");',
        'const origLoad = Module._load;',
        'Module._load = function(request, parent, isMain) {',
        '  const loaded = origLoad.apply(this, arguments);',
        '  if (typeof request === "string" && request.includes("hostHandoverSwitchCore") && loaded && typeof loaded.installHandoverSwitch === "function" && !loaded.__wrappedAbandonThrow) {',
        '    const origInstall = loaded.installHandoverSwitch;',
        '    return {',
        '      ...loaded,',
        '      __wrappedAbandonThrow: true,',
        '      installHandoverSwitch(...args) {',
        '        const sw = origInstall(...args);',
        '        return {',
        '          ...sw,',
        '          abandon() { throw new Error("simulated-abandon-throw"); },',
        '        };',
        '      },',
        '    };',
        '  }',
        '  return loaded;',
        '};',
      ].join('\n'),
      'utf8',
    );
    const child = spawnSync(process.execPath, [
      '--require', localRequire.resolve('tsx/cjs'),
      '--require', throwHook,
      path.join(mainDir, '__tests__', 'devKeychainStartup.fixture.cjs'),
      path.join(mainDir, 'index.ts'),
      profile,
      receipt,
      'handover-switch',
    ], {
      encoding: 'utf8',
      env: {
        ...process.env,
        HANDOVER_SWITCH: JSON.stringify({
          packaged: 'off',
          broken: 'VERIFY',
        }),
        CINDY_HOST_API: '',
        CINDY_HOST_INSTANCE: '',
        XDT_USER_DATA_DIR: '',
        XDT_DEVICE_ID_OVERRIDE: '',
        XDT_ISOLATED_NAME: '',
        XDT_ISOLATED: '',
      },
      timeout: 30_000,
    });
    if (child.error) throw child.error;
    expect(child.status, child.stderr).toBe(1);
    expect(child.stderr).toContain('simulated-abandon-throw');
    expect(fs.existsSync(receipt)).toBe(false);
    expect(JSON.parse(fs.readFileSync(switchFile, 'utf8'))).toEqual({ enabled: true });
  }, 40_000);

  it('keeps scanSharedProfile fingerprint stable across switch, update, and restart verification windows', async () => {
    const { scanSharedProfile } = await vi.importActual<{
      scanSharedProfile(root: string): Promise<{ fingerprint: string }>;
    }>('../../../../../host/src/agent/retirement-coordinator');
    const root = makeCanonicalTempDir('cindy-profile-check-');
    const appData = path.join(root, 'appData');
    const businessProfile = path.join(appData, 'Cindy');
    fs.mkdirSync(path.join(businessProfile, 'diagnostics'), { recursive: true });
    fs.writeFileSync(path.join(businessProfile, 'config.json'), '{"v":1}\n', 'utf8');

    const fSwitchBefore = (await scanSharedProfile(businessProfile)).fingerprint;
    const sw = createHandoverSwitch({ packaged: 'off', appData, region: 'global', argv: [], started: () => false });
    sw.choose(true, { recordPendingReportId: 'sw_fp_01' });
    sw.noteFailure('VERIFY');
    expect((await scanSharedProfile(businessProfile)).fingerprint).toBe(fSwitchBefore);
    sw.consumePendingReport();
    expect((await scanSharedProfile(businessProfile)).fingerprint).toBe(fSwitchBefore);

    const pendingFile = pendingUpdateResultPath(appData, 'global');
    expect(stagePendingUpdateLaunch(pendingFile, {
      attemptId: 'upd_fp_01',
      fromVersion: '0.1.241',
      targetVersion: '0.1.242',
      arch: 'arm64',
      now: 1_700_000_000_000,
    }, 'on')).toBe(true);
    const f1Shutdown = (await scanSharedProfile(businessProfile)).fingerprint;
    expect(f1Shutdown).toBe(fSwitchBefore);

    const f2BootVerify = (await scanSharedProfile(businessProfile)).fingerprint;
    expect(f2BootVerify).toBe(f1Shutdown);

    const resolved = resolvePendingUpdateLaunch(pendingFile, {
      currentVersion: '0.1.242',
      arch: 'arm64',
      now: 1_700_000_005_000,
    }, 'on');
    expect(resolved?.event.code).toBe('UPDATE_OK');
    const h = createReporterHarness({ userDataDir: appData });
    await h.reporter.start();
    h.reporter.record({
      category: resolved!.event.category,
      stage: resolved!.event.stage,
      status: resolved!.event.status,
      code: resolved!.event.code,
      targetVersion: resolved!.event.targetVersion,
      attemptId: resolved!.attemptId,
      ts: resolved!.event.ts,
    });
    await h.advance(2_500);
    await h.reporter.whenPersisted();
    expect(h.sentBodies).toHaveLength(1);
    h.reporter.dispose();

    const f3NextShutdown = (await scanSharedProfile(businessProfile)).fingerprint;
    const f4NextBootVerify = (await scanSharedProfile(businessProfile)).fingerprint;
    expect(f3NextShutdown).toBe(fSwitchBefore);
    expect(f4NextBootVerify).toBe(f3NextShutdown);
  });
});

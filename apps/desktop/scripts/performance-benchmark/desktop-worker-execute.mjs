/** Safe future full-Desktop Worker probe. Default is a plan; never attaches to existing instances. */
import assert from 'node:assert/strict';
import { createHash, randomBytes } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { lstat, mkdir, readFile, readdir, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { chromium } from 'playwright-core';
import { projectNativeWorkerResources } from './desktop-worker-resource-project.mjs';
import { main as startup } from './full-desktop-startup.mjs';
import { collectDesktopWhoamiReport } from '../../../../scripts/desktop-whoami.mjs';
import { defaultIsolatedUserDataDir } from '../../../../scripts/restart-desktop-remote.mjs';

const root = fileURLToPath(new URL('../../../../', import.meta.url));
const evidenceRoot = path.resolve(root, '../../outputs/cindy-performance-benchmark');
const sha = bytes => createHash('sha256').update(bytes).digest('hex');
const [mode, outArg, ...extra] = process.argv.slice(2);
assert(['--dry-run', '--guard-check', '--run'].includes(mode) && outArg && !extra.length,
  'Expected --dry-run|--guard-check|--run NEW_OUTPUT_DIRECTORY');
const out = path.resolve(outArg), relative = path.relative(evidenceRoot, out);
assert(relative && !relative.startsWith('..') && !path.isAbsolute(relative), 'output-outside-evidence-root');
assert.equal((await realpath(evidenceRoot)).toLowerCase(), evidenceRoot.toLowerCase());
// Walk existing parents to reject junction/symlink aliases, then exclusive mkdir. Never reuse an output.
let parent = path.dirname(out);
assert.equal((await realpath(parent)).toLowerCase(), parent.toLowerCase(), 'output-parent-alias');
await mkdir(out);
const save = (name, value) => writeFile(path.join(out, name), JSON.stringify(value, null, 2) + '\n', { flag: 'wx' });
const sources = [
  'apps/desktop/scripts/performance-benchmark/desktop-worker-execute.mjs',
  'apps/desktop/scripts/performance-benchmark/desktop-worker-resource-project.mjs',
  'apps/desktop/scripts/performance-benchmark/desktop-worker-verify.mjs',
  'apps/desktop/scripts/performance-benchmark/desktop-worker-verify.test.mjs',
  'apps/desktop/scripts/performance-benchmark/full-desktop-startup.mjs',
  'apps/desktop/src/main/localDb/client/workerResources.ts',
  'apps/desktop/src/main/localDb/client/WorkerThreadTransport.ts',
  'apps/desktop/src/main/localDb/client/DbClient.ts',
  'apps/desktop/src/main/localDb/client/current.ts',
  'apps/desktop/src/main/localDb/client/lifecycleDbClient.ts',
  'apps/desktop/src/main/performance-trace/capture.ts',
  'apps/desktop/src/main/performance-trace/report.ts',
  'apps/desktop/src/main/performance-trace/index.ts',
  'apps/desktop/src/preload/preload.ts',
  'apps/desktop/src/main/ownerContext.ts',
];
const fingerprints = async () => Promise.all(sources.map(async file => ({ path: file, sha256: sha(await readFile(path.join(root, file))) })));
const sandbox = 'dbworker_' + randomBytes(6).toString('hex');
const profile = defaultIsolatedUserDataDir(sandbox, 'global');
const created = pid => execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
  `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`], { encoding: 'utf8', windowsHide: true }).trim();
const scan = () => collectDesktopWhoamiReport({ rootDir: root, userDataDir: profile, env: { ...process.env, CINDY_AUTH_REGION: 'global' } });
const report = {
  schema: 'cindy-full-desktop-worker-v1', mode, status: 'preparing', startedUtc: new Date().toISOString(),
  sampleClass: 'preparation', modelRequestsIssued: 0, fullDesktopSamples: 0,
  workload: { mock: true, freshProfile: true, observeMs: 5000, postStopObserveMs: 1500, mutations: false },
  denominators: { launchAttempted: 0, launched: 0, guardRejected: 0, recordingAttempted: 0, recordingCompleted: 0,
    accountSwitch: { attempted: 0, observed: null, rejected: 0, status: 'not-exercised' },
    workerRebuild: { attempted: 0, observed: null, rejected: 0, status: 'not-exercised' },
    stop: { attempted: 0, completed: 0, stableArtifacts: 0 } },
  workerMode: 'unknown', samples: [], sourceBefore: await fingerprints(),
  limitations: ['No account switching or forced Worker restart is performed',
    'Stable stopped artifact is not a direct observation of every pending callback',
    'Thread CPU includes sampling cost; RSS is shared with Main and remains null',
    'TraceSample.at precedes asynchronous Worker reads; 250ms is a waiting budget, not a hard deadline'],
};
await save('plan.json', { ...report, sources: undefined, execution: { sandbox, profileSha256: sha(profile.toLowerCase()),
  command: ['--profile', 'fresh', '--sandbox', sandbox, '--hardware-id', 'local-anonymous', '--observe-ms', '120000', '--out', path.join(out, 'startup')] } });
async function findTrace(directory, id, depth = 0) {
  if (depth > 6) return [];
  const matches = [];
  for (const item of await readdir(directory, { withFileTypes: true })) {
    const name = path.join(directory, item.name);
    assert(!(await lstat(name)).isSymbolicLink(), 'trace-symlink');
    if (item.isDirectory()) {
      if (item.name === id) {
        const file = path.join(name, 'report.json');
        if (existsSync(file)) matches.push(file);
      } else if (['owners', 'diagnostics', 'performance-traces'].includes(item.name)
        || path.basename(directory) === 'owners') matches.push(...await findTrace(name, id, depth + 1));
    }
  }
  return matches;
}
try {
  assert(!existsSync(profile), 'fresh-profile-already-exists');
  const before = scan();
  assert(before.processScan.ok, 'desktop-process-scan-unavailable');
  report.retained = before.instances.map(i => ({ pid: i.pid, createdAt: created(i.pid) }));
  if (mode === '--dry-run') report.status = 'dry-run';
  else if (mode === '--guard-check') {
    // Never enter a launcher in this mode, including when the existing instance exits mid-check.
    assert(report.retained.length > 0, 'guard-check-requires-existing-instance');
    report.status = 'guard-rejected'; report.error = 'checkout-dev-already-running';
    report.guardScope = 'entry-process-scan-only; existing startup guard historical evidence remains separate';
    report.denominators.guardRejected++;
  }
  else {
    report.denominators.launchAttempted++;
    const previousPort = process.env.XDT_CDP_PORT;
    process.env.XDT_CDP_PORT = '00'; // request a fresh OS-selected CDP port in the owned child only
    let result;
    try { result = await startup(['--profile', 'fresh', '--sandbox', sandbox, '--hardware-id', 'local-anonymous',
      '--observe-ms', '120000', '--out', path.join(out, 'startup')], async identity => {
      assert.equal(mode, '--run', 'guard-check-unexpected-launch');
      report.denominators.launched++;
      assert(Math.abs(Date.parse(created(identity.pid)) - identity.processCreatedAtEpochMs) < 2000, 'main-created-at-mismatch');
      assert.equal((await realpath(identity.profileDir)).toLowerCase(), profile.toLowerCase());
      report.mainIdentity = { pid: identity.pid, createdAt: created(identity.pid), profileSha256: sha(profile.toLowerCase()) };
      report.observationStage = 'owned-cdp-file';
      const [port, ws] = (await readFile(path.join(profile, 'DevToolsActivePort'), 'utf8')).trim().split(/\r?\n/);
      assert(/^\d+$/.test(port) && +port > 1023 && +port < 65536 && /^\/devtools\/browser\/[a-f0-9-]+$/i.test(ws), 'invalid-owned-cdp');
      let browser, page, recording = false;
      try {
        report.observationStage = 'owned-cdp-connect';
        browser = await chromium.connectOverCDP('ws://127.0.0.1:' + port + ws, { timeout: 20000 });
        const session = await browser.newBrowserCDPSession();
        assert.equal((await session.send('SystemInfo.getProcessInfo')).processInfo.find(p => p.type === 'browser')?.id, identity.pid);
        await session.detach();
        report.observationStage = 'owned-main-page';
        const candidates = browser.contexts().flatMap(c => c.pages()).filter(p => {
          // Auxiliary/preloading targets can expose an empty URL; they are not candidate app pages.
          try { const u = new URL(p.url()); return u.protocol === 'http:' && ['localhost', '127.0.0.1'].includes(u.hostname) && !u.hash.startsWith('#/login'); }
          catch { return false; }
        });
        const pages = [];
        for (const candidate of candidates) {
          const state = await candidate.evaluate(() => ({
            bridge: typeof window.electronAPI?.performanceTrace?.command === 'function',
            composer: !!document.querySelector('[contenteditable="true"]'),
            login: !!document.querySelector('[data-testid="login-panel-identifier"]'),
          })).catch(() => null);
          if (state?.bridge && state.composer && !state.login) pages.push(candidate);
        }
        report.mainPageCandidates = { localHttp: candidates.length, composerAndBridge: pages.length };
        if (pages.length !== 1) throw Error('unique-mock-main-page-required'); page = pages[0];
        report.observationStage = 'native-recording-start'; report.denominators.recordingAttempted++;
        const start = await page.evaluate(() => window.electronAPI.performanceTrace.command('start'));
        assert(start.phase === 'recording' && start.mode === 'performance' && /^[A-Za-z0-9_-]{1,80}$/.test(start.reportId), 'native-recording-not-started');
        recording = true;
        await delay(report.workload.observeMs);
        report.denominators.stop.attempted++;
        const stop = await page.evaluate(() => window.electronAPI.performanceTrace.command('stop')); recording = false;
        assert(stop.phase === 'ready' && stop.reportId === start.reportId, 'native-recording-not-saved');
        report.denominators.stop.completed++;
        report.observationStage = 'owned-trace-read';
        // Search only our brand-new profile, never the retained CN or a user profile.
        const matches = await findTrace(profile, start.reportId); assert.equal(matches.length, 1, 'unique-owned-trace-required');
        const firstBytes = await readFile(matches[0]); await delay(report.workload.postStopObserveMs);
        const bytes = await readFile(matches[0]); assert.equal(sha(firstBytes), sha(bytes), 'late-artifact-write');
        report.denominators.stop.stableArtifacts++;
        const trace = JSON.parse(bytes); assert(trace.mode === 'performance' && trace.reportId === start.reportId && trace.scope === 'local-desktop');
        const projection = projectNativeWorkerResources(trace);
        const { samples, ...resourceObservation } = projection;
        report.trace = { sha256: sha(bytes), reportId: start.reportId, startedAt: trace.startedAt, durationMs: trace.durationMs,
          partial: trace.partial, resourceObservation };
        report.samples = samples;
        report.denominators.recordingCompleted++;
        report.fullDesktopSamples = report.samples.length;
        report.workerMode = report.samples.some(s => s.databaseWorker.threadId > 0) ? 'worker-thread-observed' : 'unknown';
        const epochs = new Set(report.samples.map(s => s.databaseWorker.clientEpoch).filter(n => n !== null));
        const threads = new Set(report.samples.map(s => s.databaseWorker.threadId).filter(n => n !== null));
        report.identityChanges = { distinctEpochs: epochs.size, distinctThreads: threads.size };
        if ((epochs.size !== 1 || threads.size !== 1) && !projection.partial) throw Error('worker-identity-not-stable');
        report.observationStage = 'completed';
        return { scope: 'anonymous-db-worker-resource-probe', samples: report.samples.length };
      } catch (error) {
        const safeCodes = ['main-created-at-mismatch', 'unique-mock-main-page-required', 'native-recording-not-started',
          'native-recording-not-saved', 'unique-owned-trace-required', 'late-artifact-write', 'unexpected-worker-field',
          'invalid-worker-number', 'invalid-worker-resource', 'worker-identity-not-stable'];
        report.observationError = safeCodes.includes(error.message) ? error.message : 'owned-observation-failed';
        throw error;
      } finally {
        if (recording && page) { report.denominators.stop.attempted++; await page.evaluate(() => window.electronAPI.performanceTrace.command('stop')).catch(() => {}); }
        if (browser) await browser.close(); // CDP disconnect only; owned process cleanup belongs to startup.main
      }
    }); } finally {
      if (previousPort === undefined) delete process.env.XDT_CDP_PORT; else process.env.XDT_CDP_PORT = previousPort;
    }
    report.startup = { eligible: result.eligible, cleanup: result.cleanup,
      sha256: sha(await readFile(path.join(out, 'startup/report.json'))) };
    report.status = !result.eligible ? 'rejected' : report.trace?.resourceObservation?.partial ? 'partial-observation' : 'collected';
    report.sampleClass = 'functional-attempt';
  }
} catch (error) {
  const known = ['checkout-dev-already-running', 'guard-check-requires-existing-instance', 'fresh-profile-already-exists', 'desktop-process-scan-unavailable'];
  report.error = known.includes(error.message) ? error.message : 'observation-or-precondition-failed';
  report.status = error.message === 'checkout-dev-already-running' ? 'guard-rejected' : 'rejected';
  if (report.status === 'guard-rejected') report.denominators.guardRejected++;
} finally {
  report.sourceAfter = await fingerprints(); report.sourcesStable = JSON.stringify(report.sourceBefore) === JSON.stringify(report.sourceAfter);
  report.retainedAfter = (report.retained ?? []).map(i => { try { return { ...i, sameIdentity: created(i.pid) === i.createdAt }; } catch { return { ...i, sameIdentity: false }; } });
  report.newProfileExists = existsSync(profile);
  report.mainAbsentAfter = report.mainIdentity ? (() => {
    try { process.kill(report.mainIdentity.pid, 0); return false; } catch (error) { return error.code === 'ESRCH'; }
  })() : null;
  const receipts = { schema: 'cindy-db-worker-receipts-v1', sampleClass: report.sampleClass,
    mainIdentity: report.mainIdentity ?? null, trace: report.trace ?? null, samples: report.samples };
  await save('worker-receipts.json', receipts);
  report.receiptsSha256 = sha(await readFile(path.join(out, 'worker-receipts.json')));
  report.finishedUtc = new Date().toISOString(); await save('report.json', report);
  console.log(JSON.stringify({ status: report.status, fullDesktopSamples: report.fullDesktopSamples, reportSha256: sha(await readFile(path.join(out, 'report.json'))) }));
  if (['rejected', 'partial-observation'].includes(report.status)) process.exitCode = 1;
}

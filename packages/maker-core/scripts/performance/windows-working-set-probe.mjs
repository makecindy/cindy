import { spawn, fork } from 'node:child_process';
import { mkdir, writeFile, readFile } from 'node:fs/promises';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { createHash } from 'node:crypto';
import { createInterface } from 'node:readline';
import { performance } from 'node:perf_hooks';
import { helperScript, summarizeProbe } from './windows-working-set-native.mjs';
import { readProcessCounters } from './process-resource-platform.mjs';

if (process.argv[2] === '--subject') {
  let held;
  process.on('message', message => {
    if (message === 'allocate') { held = Buffer.alloc(4 * 1024 * 1024, 1); process.send({ type: 'allocated', bytes: held.length }); }
    if (message === 'exit') process.exit(0);
  });
  process.send({ type: 'ready', pid: process.pid });
} else {
  if (process.platform !== 'win32') throw Error('Windows-only research probe');
  if (process.argv.length !== 3 && !(process.argv.length === 4 && process.argv[3] === '--highres'))
    throw Error('usage: node windows-working-set-probe.mjs NEW_OUTPUT_DIRECTORY [--highres]');
  const highres = process.argv[3] === '--highres';
  const out = path.resolve(process.argv[2]); await mkdir(out);
  const scratch = path.join(out, 'scratch'); await mkdir(scratch);
  const script = path.join(out, 'helper.ps1'); await writeFile(script, helperScript(), { flag: 'wx' });
  const sha = b => createHash('sha256').update(b).digest('hex');
  const sourcePaths = [fileURLToPath(import.meta.url), fileURLToPath(new URL('./windows-working-set-native.mjs', import.meta.url)),
    fileURLToPath(new URL('./process-resource-platform.mjs', import.meta.url))];
  async function fingerprint() { return Object.fromEntries(await Promise.all(sourcePaths.map(async f => [path.basename(f), sha(await readFile(f))]))); }
  const report = { purpose: 'Windows-native-API-feasibility-self-owned-process-not-Cindy-engine',
    modelRequests: 0, platform: process.platform, nodeVersion: process.version, architecture: process.arch,
    sourceBefore: await fingerprint(), phases: [], passed: false,
    boundary: ['not-normal-tool-peak-evidence', 'native-query-cost-is-not-full-sampling-pipeline-cost',
      'paced-rows-buffered-in-helper-before-IPC', 'no-timer-resolution-change-or-busy-spin', 'native-heap-not-exposed'] };
  const basics = new Set(['PATH', 'SYSTEMROOT', 'SYSTEMDRIVE', 'WINDIR', 'COMSPEC', 'PATHEXT', 'PROCESSOR_ARCHITECTURE']);
  const env = Object.fromEntries(Object.entries(process.env).filter(([key]) => basics.has(key.toUpperCase())));
  Object.assign(env, { TEMP: scratch, TMP: scratch, HOME: scratch, USERPROFILE: scratch, APPDATA: scratch, LOCALAPPDATA: scratch });
  let subject, helper, subjectExited = false, helperExited = false;
  let stderr = '', helperExit, subjectExit;
  const bounded = async (promise, stage, ms = 10000) => {
    let timer; try { return await Promise.race([promise, new Promise((_, reject) => { timer = setTimeout(() => reject(Error(stage + '-timeout')), ms); })]); }
    finally { clearTimeout(timer); }
  };
  function nextSubject(type) { return new Promise(resolve => { const listener = message => {
    if (message.type === type) { subject.off('message', listener); resolve(message); }
  }; subject.on('message', listener); }); }
  let queue = [], waiters = [];
  function nextHelper() { return queue.length ? Promise.resolve(queue.shift()) : new Promise(resolve => waiters.push(resolve)); }
  try {
    subject = fork(fileURLToPath(import.meta.url), ['--subject'], { env, windowsHide: true, stdio: ['ignore', 'ignore', 'pipe', 'ipc'] });
    subjectExit = new Promise(resolve => subject.once('exit', (code, signal) => { subjectExited = true; resolve({ code, signal }); }));
    report.subject = await bounded(nextSubject('ready'), 'subject-ready');
    const oldStart = performance.now();
    const [old] = await readProcessCounters([subject.pid]);
    report.existingPowerShellSingleRead = { wallMs: performance.now() - oldStart, ...old };
    const launchAt = performance.now();
    helper = spawn('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', helperScript()],
      { env, windowsHide: true, stdio: ['pipe', 'pipe', 'pipe'] });
    // Fixed generated command; no execution policy/registry/privilege changes.
    helperExit = new Promise(resolve => helper.once('exit', (code, signal) => { helperExited = true; resolve({ code, signal }); }));
    helper.stderr.on('data', chunk => { stderr += chunk; });
    createInterface({ input: helper.stdout }).on('line', line => {
      let row; try { row = JSON.parse(line); } catch { row = { invalidProtocolLine: true }; }
      if (waiters.length) waiters.shift()(row); else queue.push(row);
    });
    report.helperReady = await bounded(nextHelper(), 'helper-ready');
    report.helperStartupWallMs = performance.now() - launchAt;
    if (report.helperReady.type !== 'ready') throw Error('helper-protocol-invalid');
    async function query(label, mode, slots, periodMs, expectedBirth = old.createdAt, pid = subject.pid) {
      const start = performance.now();
      helper.stdin.write(JSON.stringify({ pid, mode, slots, periodMs, expectedBirth }) + '\n');
      const result = await bounded(nextHelper(), label);
      if (!Array.isArray(result.rows)) throw Error('helper-result-invalid');
      const phase = { label, ipcRoundtripWallMs: performance.now() - start, result, summary: summarizeProbe(result) };
      report.phases.push(phase); return phase;
    }
    await query('cold-first-read', 'burst', 1, 0);
    await query('warm-native-burst-100', 'burst', 100, 0);
    const allocated = nextSubject('allocated'); subject.send('allocate'); report.allocation = await bounded(allocated, 'allocate');
    const pacedMode = highres ? 'paced-highres' : 'paced';
    await query(pacedMode + '-2ms-250-slots', pacedMode, 250, 2);
    await query(pacedMode + '-5ms-100-slots', pacedMode, 100, 5);
    await query('expected-birth-mismatch', 'burst', 1, 0, 'deliberately-wrong-birth');
    await query('absent-pid', 'burst', 1, 0, old.createdAt, 2147483647);
    subject.send('exit'); report.subjectExit = await bounded(subjectExit, 'subject-exit');
    await query('after-subject-exit', 'burst', 1, 0);
    const normal = report.phases.slice(0, 4);
    report.passed = normal.every(p => p.result.rows.length > 0 && !p.summary.issues.length && p.result.failed === 0 &&
      p.result.rows.every(r => r.createdAt === old.createdAt && r.workingSetBytes !== null)) &&
      report.phases.find(p => p.label === 'expected-birth-mismatch').result.rows[0].status === 'identity-mismatch' &&
      report.phases.slice(-2).every(p => p.result.rows[0].workingSetBytes === null);
  } catch (error) { report.failure = { reason: /^[a-z0-9-]+$/.test(error.message) ? error.message : 'probe-failed' }; }
  finally {
    if (subject && !subjectExited) { subject.send('exit'); try { report.subjectExit = await bounded(subjectExit, 'subject-cleanup'); }
      catch { report.subjectCleanupFailed = true; subject.kill(); await bounded(subjectExit, 'subject-forced-cleanup'); } }
    if (helper && !helperExited) {
      helper.stdin.end(JSON.stringify({ op: 'stop' }) + '\n');
      try { report.helperExit = await bounded(helperExit, 'helper-cleanup'); }
      catch { report.helperCleanupFailed = true; helper.kill(); await bounded(helperExit, 'helper-forced-cleanup'); }
    }
    report.stderr = { bytes: Buffer.byteLength(stderr), sha256: sha(stderr) };
    report.cleanup = { subjectExited, helperExited };
    report.sourceAfter = await fingerprint(); report.sourceStable = JSON.stringify(report.sourceBefore) === JSON.stringify(report.sourceAfter);
    report.passed = report.passed && subjectExited && helperExited && report.sourceStable;
    const raw = JSON.stringify(report, null, 2) + '\n'; await writeFile(path.join(out, 'report.json'), raw, { flag: 'wx' });
    console.log(JSON.stringify({ passed: report.passed, failure: report.failure, sha256: sha(raw), phases: report.phases.map(p => ({ label: p.label, summary: p.summary })) }));
  }
  if (!report.passed) process.exitCode = 1;
}

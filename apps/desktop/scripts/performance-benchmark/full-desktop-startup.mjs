import { spawnSync, execFile, execFileSync } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { existsSync } from 'node:fs';
import { mkdir, open, readFile, readdir, stat, writeFile } from 'node:fs/promises';
import { createRequire } from 'node:module';
import path from 'node:path';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { setTimeout as delay } from 'node:timers/promises';
import { defaultIsolatedUserDataDir } from '../../../../scripts/restart-desktop-remote.mjs';
import { collectDesktopWhoamiReport } from '../../../../scripts/desktop-whoami.mjs';
import { FULL_DESKTOP_STARTUP_SCOPE, parseFullDesktopStartupLog } from './full-desktop-startup-metrics.mjs';
import { collectStartupSourceFingerprint } from './full-desktop-startup-source.mjs';
import { terminateTestProcess } from '../../../../scripts/shared/terminate-test-process.mjs';
import { devPnpmEnvironment } from './dev-pnpm-environment.mjs';

const root = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../../../..');
const require = createRequire(import.meta.url);
const evidenceRoot = path.resolve(root, '../../outputs/cindy-performance-benchmark');
const mainLogDir = path.join(root, 'apps/desktop/logs');
const MAX_LOG_DELTA_BYTES = 16 * 1024 * 1024;

export function parseFullDesktopOptions(argv) {
  const raw = {};
  for (let index = 0; index < argv.length; index += 2) {
    const key = argv[index];
    const value = argv[index + 1];
    if (!['--out', '--sandbox', '--profile', '--source', '--hardware-id', '--observe-ms'].includes(key)
      || !value || value.startsWith('--') || key in raw)
      throw new Error('Invalid full Desktop startup options');
    raw[key] = value;
  }
  const out = path.resolve(raw['--out'] ?? '');
  const relative = path.relative(evidenceRoot, out);
  const source = raw['--source'] ? path.resolve(raw['--source']) : null;
  const sourceRelative = source ? path.relative(evidenceRoot, source) : null;
  const observeMs = Number(raw['--observe-ms'] ?? 120_000);
  if (!raw['--out'] || !relative || relative.startsWith('..') || path.isAbsolute(relative)
    || !/^[A-Za-z0-9_-]{1,32}$/.test(raw['--sandbox'] ?? '')
    || !/^[A-Za-z0-9_-]{1,64}$/.test(raw['--hardware-id'] ?? '')
    || !['fresh', 'existing'].includes(raw['--profile'])
    || (raw['--profile'] === 'existing') !== Boolean(raw['--source'])
    || (source && (!sourceRelative || sourceRelative.startsWith('..')
      || path.isAbsolute(sourceRelative) || path.basename(source) !== 'report.json'))
    || !Number.isInteger(observeMs) || observeMs < 5_000 || observeMs > 120_000)
    throw new Error('Expected new output under benchmark evidence root, anonymous hardware ID, named sandbox and fresh/existing profile');
  return {
    out,
    sandbox: raw['--sandbox'],
    profile: raw['--profile'],
    source,
    hardwareId: raw['--hardware-id'],
    observeMs,
  };
}

export function projectLauncherFailure(stdout, stderr) {
  const raw = [stdout, stderr].join('\n');
  const stages = [...raw.matchAll(/^DESKTOP_DEV_STEP=(stopping|dependencies|assets|launching|application-ready-wait|process-verification)\r?$/gm)];
  const codes = [...raw.matchAll(/^code=(USERDATA_IN_USE|MIGRATION_POLICY|HOSTED_RESTART_REFUSED|HOSTED_SHARED_REFUSED|ISOLATED_OFFICIAL_PROFILE|STARTUP_FAILED|STARTUP_TIMEOUT|DEV_PROCESS_EXITED|MIGRATE_FAILED|AUTH_INIT_FAILED|INSTANCE_REGISTRATION_FAILED|INVALID_ISOLATED_NAME|WHOAMI_UNAVAILABLE|WHOAMI_MISMATCH)\r?$/gm)];
  const reason = /did not finish cold build and first window within/i.test(raw) ? 'cold-build-or-first-window-timeout'
    : /did not finish auth\/database startup after window-ready within/i.test(raw) ? 'post-window-auth-database-timeout'
    : /did not finish window\/auth\/database startup within/i.test(raw) ? 'undivided-startup-timeout'
    : /Isolated startup refuses occupied checkout/i.test(raw) ? 'occupied-checkout'
    : /Benchmark process verification (EBUSY|EPERM|EACCES|ENOENT)/.test(raw) ? 'process-verification-file-error'
    : /cannot find module|module_not_found/i.test(raw) ? 'missing-module'
    : /command not found|not recognized as an internal|ENOENT/i.test(raw) ? 'missing-program-or-file'
    : /ECONNREFUSED|unable to download|ENOTFOUND/i.test(raw) ? 'network-unavailable'
    : /Benchmark process verification exception/.test(raw) ? 'process-verification-exception'
    : /root\/commit\/ready did not match|process is not running for this checkout/i.test(raw) ? 'verified-process-not-found'
    : 'unspecified';
  return {stage:stages.at(-1)?.[1] ?? null,code:codes.at(-1)?.[1] ?? null,reason};
}

// Without a verified verdict, the shared log delta may belong to another
// launch. It cannot establish this sample's startup clock or milestones.
export async function observeStartupLog(owner, processCreatedAtEpochMs, readDelta, observeMs) {
  if (!owner) return null;
  const deadline = Date.now() + observeMs;
  let parsed;
  do {
    parsed = parseFullDesktopStartupLog(await readDelta(), processCreatedAtEpochMs, owner);
    if ((parsed.milestones['main-window-composer-editable-dom']
        && parsed.milestones['main-window-benchmark-hidden-confirmed'])
      || parsed.milestones['main-window-login-page-committed']
      || parsed.milestones['main-window-benchmark-visible-unexpectedly']) break;
    if (Date.now() < deadline) await delay(250);
  } while (Date.now() < deadline);
  return parsed;
}

export function parseReadyVerdict(output) {
  const lines = output.split(/\r?\n/);
  const start = lines.findLastIndex((line) => line.trim() === 'DESKTOP_DEV_VERDICT=ready');
  if (start < 0) return null;
  const fields = {};
  for (const line of lines.slice(start + 1)) {
    const match = /^(mode|sandbox|root|commit|pid|region)=([^\r\n]+)$/.exec(line.trim());
    if (match) fields[match[1]] = match[2];
    else if (line.trim()) break;
  }
  return {
    mode: fields.mode ?? null,
    sandbox: fields.sandbox ?? null,
    root: fields.root ?? null,
    commit: fields.commit ?? null,
    pid: /^\d+$/.test(fields.pid ?? '') ? Number(fields.pid) : null,
    region: fields.region ?? null,
  };
}

async function snapshotMainLogs() {
  const snapshot = new Map();
  const names = await readdir(mainLogDir).catch(() => []);
  for (const name of names) {
    if (!/^main-\d{4}-\d\d-\d\d\.log$/.test(name)) continue;
    const info = await stat(path.join(mainLogDir, name));
    if (info.isFile()) snapshot.set(name, { size: info.size, birthtimeMs: info.birthtimeMs });
  }
  return snapshot;
}

async function readNewMainLogBytes(before) {
  const after = await snapshotMainLogs();
  const pieces = [];
  let total = 0;
  for (const name of [...after.keys()].sort()) {
    const previous = before.get(name);
    const current = after.get(name);
    if (previous && (current.size < previous.size || Math.abs(current.birthtimeMs - previous.birthtimeMs) > 1))
      throw new Error('main-log-replaced');
    const offset = previous?.size ?? 0;
    const length = current.size - offset;
    total += length;
    if (total > MAX_LOG_DELTA_BYTES) throw new Error('main-log-delta-too-large');
    if (!length) continue;
    const handle = await open(path.join(mainLogDir, name), 'r');
    try {
      const buffer = Buffer.alloc(length);
      let read = 0;
      while (read < length) {
        const result = await handle.read(buffer, read, length - read, offset + read);
        if (result.bytesRead === 0) throw new Error('main-log-changed-during-read');
        read += result.bytesRead;
      }
      pieces.push(buffer.toString('utf8'));
    } finally {
      await handle.close();
    }
  }
  return pieces.join('\n');
}

function readProcessCreatedAt(pid) {
  if (process.platform !== 'win32' || !Number.isSafeInteger(pid) || pid <= 0) return null;
  const command = `(Get-Process -Id ${pid} -ErrorAction Stop).StartTime.ToUniversalTime().ToString('o')`;
  const result = spawnSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command', command], {
    encoding: 'utf8',
    windowsHide: true,
    timeout: 10_000,
    maxBuffer: 1024,
  });
  const parsed = Date.parse(result.stdout?.trim() ?? '');
  return result.status === 0 && Number.isFinite(parsed) ? parsed : null;
}

function launchThroughSafeWrapper(sandbox, toolchain, launchId) {
  const env = { ...process.env, ...toolchain, XDT_PERF_HIDDEN_MAIN_WINDOW: '1', XDT_PERF_LAUNCH_ID: launchId };
  // The wrapper must derive its own named sandbox; inherited profile overrides
  // could otherwise point a test at a user profile.
  for (const key of [
    'XDT_USER_DATA_DIR', 'XDT_USER_DATA_DIR_EPOCH', 'XDT_DEVICE_ID_OVERRIDE',
    'XDT_ISOLATED', 'XDT_ISOLATED_NAME', 'XDT_ISOLATED_AUTH_PROOF', 'XDT_UI_MOCK',
  ]) delete env[key];
  return new Promise(resolve => {
    let outerTimeout = false;
    const child = execFile(process.execPath, [
      path.join(root, 'scripts/desktop-restart-runner.mjs'),
      '--wait-ready', '--refuse-running', '--region=global', '--mock', `--isolated=${sandbox}`,
    ], { cwd: root, env, encoding: 'utf8', windowsHide: true, maxBuffer: 16 * 1024 * 1024 },
    (error, stdout, stderr) => {
      clearTimeout(timer);
      resolve({ status: error ? (Number.isInteger(error.code) ? error.code : null) : 0,
        error: error && !Number.isInteger(error.code) ? error : null,
        signal: error?.signal ?? null, outerTimeout, stdout, stderr });
    });
    // The launcher owns preparation, then a 10-minute Forge build and an independent
    // 3-minute post-window gate. Stop its live process tree before cleaning its terminal.
    const timer = setTimeout(() => {
      outerTimeout = true;
      try { terminateTestProcess(child); } catch { child.kill(); }
    }, 15 * 60_000);
  });
}

// The detached cmd may still be compiling when the launcher fails without returning
// an Electron PID. Its per-launch nonce/checkout/profile bind it before first frame.
export function stopBenchmarkTerminal({ stdout, launchId, profileDir, checkout = root }) {
  const receipt = /^DESKTOP_BENCH_TERMINAL=(\d+),(\d+)\r?$/m.exec(stdout ?? '');
  const result = spawnSync('powershell.exe', [
    '-NoProfile', '-NonInteractive', '-ExecutionPolicy', 'Bypass', '-File',
    fileURLToPath(new URL('./stop-dev-benchmark-terminal.ps1', import.meta.url)),
    '-LaunchId', launchId, '-Checkout', checkout, '-Profile', profileDir,
    ...(receipt ? ['-TerminalPid', receipt[1], '-CreationFileTime', receipt[2]] : []),
  ], { windowsHide: true, encoding: 'utf8', timeout: 20_000 });
  const outcome = result.stdout?.trim();
  return result.status === 0 && ['stopped', 'already-exited'].includes(outcome)
    ? outcome : 'terminal-ownership-or-exit-unconfirmed';
}

async function assertProfileBoundary(options) {
  const profileDir = defaultIsolatedUserDataDir(options.sandbox, 'global');
  if (options.profile === 'fresh' && existsSync(profileDir))
    throw new Error('fresh-profile-already-exists');
  if (options.profile === 'existing') {
    if (!existsSync(profileDir)) throw new Error('existing-profile-missing');
    const source = JSON.parse(await readFile(options.source, 'utf8'));
    if (source.scope !== FULL_DESKTOP_STARTUP_SCOPE || source.profile !== 'fresh'
      || source.sandbox !== options.sandbox || source.eligible !== true)
      throw new Error('existing-profile-source-invalid');
  }
  return profileDir;
}

function normalizedSamePath(left, right) {
  return typeof left === 'string' && path.resolve(left).toLowerCase() === path.resolve(right).toLowerCase();
}

function whoamiForProfile(profileDir) {
  return collectDesktopWhoamiReport({
    rootDir: root,
    userDataDir: profileDir,
    env: { ...process.env, CINDY_AUTH_REGION: 'global' },
  });
}

function assertNoOwnDesktopDev(profileDir) {
  const report = whoamiForProfile(profileDir);
  if (report.processScan?.ok !== true) throw new Error('desktop-process-scan-unavailable');
  if (report.instances.length) throw new Error('checkout-dev-already-running');
}

export function ownsBenchmarkInstance(instance, { pid, profileDir, processCreatedAtEpochMs }) {
  return Number.isSafeInteger(pid) && pid > 0 && instance?.pid === pid
    && normalizedSamePath(instance.rootDir, root)
    && normalizedSamePath(instance.userDataDir, profileDir)
    && instance.isolated === true && instance.profileKind === 'isolated-sandbox'
    && Number.isFinite(processCreatedAtEpochMs);
}

async function stopOwnedBenchmarkInstance(pid, profileDir, processCreatedAtEpochMs) {
  if (!Number.isSafeInteger(pid) || !Number.isFinite(processCreatedAtEpochMs))
    return 'ownership-unverified';
  const report = whoamiForProfile(profileDir);
  if (report.processScan?.ok !== true) return 'process-scan-unavailable';
  const instance = report.instances.find((item) => item.pid === pid);
  if (!instance) return 'already-exited';
  if (!ownsBenchmarkInstance(instance, { pid, profileDir, processCreatedAtEpochMs }))
    return 'ownership-unverified';
  const currentCreatedAt = readProcessCreatedAt(pid);
  if (currentCreatedAt === null || Math.abs(currentCreatedAt - processCreatedAtEpochMs) > 2_000)
    return 'pid-reused-or-unverified';
  try {
    process.kill(pid, 'SIGTERM');
  } catch {
    return 'termination-failed';
  }
  for (let attempt = 0; attempt < 20; attempt++) {
    await delay(250);
    try {
      process.kill(pid, 0);
    } catch (error) {
      if (error?.code === 'ESRCH') return 'stopped';
    }
  }
  return 'exit-unconfirmed';
}

export async function main(args = process.argv.slice(2), observeOwnedReady = null) {
  const options = parseFullDesktopOptions(args);
  if (process.platform !== 'win32') throw new Error('Full Desktop startup sampler currently requires Windows');
  const profileDir = await assertProfileBoundary(options);
  assertNoOwnDesktopDev(profileDir);
  const expectedCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  const sourceBefore = await collectStartupSourceFingerprint(root);
  const repeatedBefore = await collectStartupSourceFingerprint(root);
  if (sourceBefore.digest !== repeatedBefore.digest)
    throw new Error('source-changed-during-preflight');
  await mkdir(options.out);
  const before = await snapshotMainLogs();
  const toolchain = devPnpmEnvironment(root);
  const launchStartedAtEpochMs = Date.now();
  const launchId = randomUUID();
  const launched = await launchThroughSafeWrapper(options.sandbox, toolchain, launchId);
  const launchEndedAtEpochMs = Date.now();
  const verdict = parseReadyVerdict(launched.stdout ?? '');
  const verdictValid = launched.status === 0 && verdict?.mode === 'isolated'
    && verdict.sandbox === options.sandbox && verdict.region === 'global'
    && verdict.root && path.resolve(verdict.root).toLowerCase() === root.toLowerCase()
    && verdict.commit === expectedCommit && Number.isSafeInteger(verdict.pid) && verdict.pid > 0;
  const processCreatedAtEpochMs = verdictValid ? readProcessCreatedAt(verdict.pid) : null;
  const launcherFailure = verdictValid ? null : projectLauncherFailure(launched.stdout, launched.stderr);
  let parsed = null;
  let logErrorCode = null;
  try {
    parsed = await observeStartupLog(verdictValid ? {pid: verdict.pid, launchId} : null,
      processCreatedAtEpochMs, () => readNewMainLogBytes(before), options.observeMs);
  } catch (error) {
    logErrorCode = ['main-log-replaced', 'main-log-delta-too-large', 'main-log-changed-during-read']
      .includes(error?.message) ? error.message : 'main-log-unavailable';
  }
  const reasons = [
    ...(launcherFailure ? ['safe-wrapper-verdict-invalid', ...[
      launcherFailure.stage, launcherFailure.code?.toLowerCase().replaceAll('_', '-'),
      launcherFailure.reason === 'unspecified' ? null : launcherFailure.reason,
    ].filter(Boolean).map(value => 'launcher-' + value)] : []),
    ...(launched.error ? ['safe-wrapper-launch-error'] : []),
    ...(launched.outerTimeout ? ['safe-wrapper-outer-timeout'] : []),
    ...(launched.signal ? ['safe-wrapper-timeout-or-signal'] : []),
    ...(logErrorCode ? [logErrorCode] : []),
    ...(parsed?.reasons ?? (verdictValid ? ['startup-log-unavailable'] : [])),
  ];
  // A benchmark-only continuation may observe this exact launch before its owned cleanup.
  let lazyObservation = null;
  if (observeOwnedReady && verdictValid && Number.isFinite(processCreatedAtEpochMs)) {
    try {
      lazyObservation = await observeOwnedReady({ pid: verdict.pid, profileDir, processCreatedAtEpochMs, out: options.out });
    } catch {
      reasons.push('owned-ready-observation-failed');
    }
  }
  const terminalCleanup = stopBenchmarkTerminal({ stdout: launched.stdout, launchId, profileDir });
  if (!['stopped', 'already-exited'].includes(terminalCleanup)) reasons.push(`cleanup:${terminalCleanup}`);
  const cleanup = verdictValid
    ? await stopOwnedBenchmarkInstance(verdict.pid, profileDir, processCreatedAtEpochMs)
    : terminalCleanup;
  if (!['stopped', 'already-exited'].includes(cleanup)) reasons.push(`cleanup:${cleanup}`);
  let sourceAfter = null;
  try {
    sourceAfter = await collectStartupSourceFingerprint(root);
  } catch {
    reasons.push('source-after-unavailable');
  }
  let endingCommit = null;
  try {
    endingCommit = execFileSync('git', ['rev-parse', 'HEAD'], { cwd: root, encoding: 'utf8' }).trim();
  } catch {
    reasons.push('head-after-unavailable');
  }
  if (endingCommit !== expectedCommit) reasons.push('head-changed-during-run');
  if (sourceAfter && sourceAfter.digest !== sourceBefore.digest)
    reasons.push('source-changed-during-run');
  const report = {
    schemaVersion: 1,
    scope: FULL_DESKTOP_STARTUP_SCOPE,
    eligible: reasons.length === 0,
    reasons: [...new Set(reasons)],
    profile: options.profile,
    sandbox: options.sandbox,
    conditions: {
      mock: true,
      isolated: true,
      hiddenRequested: true,
      windowVisibilityCheck: 'single-main-process-check-500ms-after-first-frame',
      region: 'global',
      hardwareId: options.hardwareId,
      revision: expectedCommit,
      sourceFingerprint: sourceBefore.digest,
      sourceFingerprintScope: sourceBefore.scope,
      platform: process.platform,
      arch: process.arch,
      electronVersion: require('electron/package.json').version,
      osCache: 'uncontrolled',
    },
    launchStartedAtEpochMs,
    launchEndedAtEpochMs,
    launcherExitCode: launched.status,
    ...(launcherFailure ? {launcherFailure} : {}),
    verdict: verdictValid ? { pid: verdict.pid, sandbox: verdict.sandbox, commit: verdict.commit } : null,
    processCreatedAtEpochMs,
    cleanup,
    terminalCleanup,
    sourceFingerprint: {
      beforeDigest: sourceBefore.digest,
      afterDigest: sourceAfter?.digest ?? null,
      stable: sourceAfter?.digest === sourceBefore.digest && endingCommit === expectedCommit,
      trackedDiffCount: sourceBefore.trackedDiffCount,
      untrackedSourceCount: sourceBefore.untrackedSourceCount,
    },
    ...(observeOwnedReady ? { lazyObservation } : {}),
    bootMarkerCount: parsed?.bootMarkerCount ?? null,
    clock: parsed?.clock ?? null,
    milestones: parsed?.milestones ?? {},
    phases: parsed?.phases ?? {},
    metrics: parsed?.metrics ?? {},
    rawLogFile: 'startup-lines.log',
  };
  await writeFile(path.join(options.out, 'startup-lines.log'), (parsed?.rawLines ?? []).join('\n') + '\n', { flag: 'wx' });
  await writeFile(path.join(options.out, 'source-before.json'), JSON.stringify(sourceBefore, null, 2), { flag: 'wx' });
  if (sourceAfter)
    await writeFile(path.join(options.out, 'source-after.json'), JSON.stringify(sourceAfter, null, 2), { flag: 'wx' });
  await writeFile(path.join(options.out, 'report.json'), JSON.stringify(report, null, 2), { flag: 'wx' });
  console.log(`FULL_DESKTOP_STARTUP_STATUS=${report.eligible ? 'passed' : 'partial'}`);
  if (!report.eligible) process.exitCode = 1;
  return report;
}

if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  main().catch((error) => {
    const code = typeof error?.message === 'string' && [
      'fresh-profile-already-exists', 'existing-profile-missing', 'existing-profile-source-invalid',
      'desktop-process-scan-unavailable', 'checkout-dev-already-running',
      'source-changed-during-preflight',
    ].includes(error.message) ? error.message : 'preflight-failed';
    console.error(`FULL_DESKTOP_STARTUP_STATUS=failed code=${code}`);
    process.exitCode = 1;
  });
}

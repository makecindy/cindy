/** Developer-only automatic preparation and supervised activation. Never replaces a packaged app. */
import fs from 'node:fs';
import path from 'node:path';
import { spawn, spawnSync } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { managedConfig, runtimeEnv } from './managed.mjs';
import { prepare, main, run, packageHash, verifyReport, verifyUpgradeSnapshot } from '../personal-build.mjs';
import {acquire} from './lock.mjs';
import {prepareDatabasePlan, validateDatabasePlan, runDatabasePlan} from './database-upgrade.mjs';
import {preflightPersonalLauncher, preflightSharedStartup} from './startup-preflight.mjs';
import {activatePreparedCandidate} from './activation-stages.mjs';
export {acquire} from './lock.mjs';
import {installFixedRuntime, preflightFixedRuntime} from './fixed-install.mjs';
import { nativeIdentity, verifyDeveloperSignature, designatedRequirement } from './native-capabilities.mjs';
import { checkCheckout } from './checkout-guard.mjs';
import { RecoveryJournal, durableWrite, compatibility } from './recovery.mjs';
import {appExtensions,appRegistry,registeredApps,registeredExtensions,reconcileRegistrations} from './app-registry.mjs';
import {interfaceDigest, verifyInterface} from './interface-assets.mjs';
import {treeIdentity} from './runtime-store.mjs';
import {publishSupervisorControl, shouldYieldSupervisor, requestSupervisorRelease} from './supervisor-handoff.mjs';

const cli = fileURLToPath(new URL('../personal-build.mjs', import.meta.url));
const check = (v, m) => { if (!v) throw new Error(m); };
const read = p => JSON.parse(fs.readFileSync(p, 'utf8'));
const sleep = ms => new Promise(resolve => setTimeout(resolve, ms));
const hash = v => createHash('sha256').update(JSON.stringify(v)).digest('hex');
const root = c => path.join(c.runtime.stateDir, 'automatic');
const startupResumeMarker = c => path.join(c.runtime.dataDir, 'resume-interrupted-tasks-on-startup.json');
function requestInterruptedTaskResumeOnStartup(c) {
  if (!c?.runtime?.dataDir) return () => {};
  const file = startupResumeMarker(c);
  const payload = { resume: true, reason: 'application-update', at: Date.now() };
  try {
    fs.mkdirSync(c.runtime.dataDir, { recursive: true, mode: 0o700 });
    durableWrite(file, payload);
    const expected = JSON.stringify(payload, null, 2) + '\n';
    return () => {
      try {
        if (fs.readFileSync(file, 'utf8') === expected) fs.unlinkSync(file);
      } catch { /* best effort */ }
    };
  } catch (e) {
    try {
      if (c.runtime.stateDir) status(c, 'startup-resume-marker-failed', { error: e.message });
    } catch { /* best effort */ }
    return () => {};
  }
}
const journal = c => new RecoveryJournal(path.join(root(c), 'journal.json'));
const alive = pid => { try { process.kill(pid, 0); return true; } catch (e) { return e.code !== 'ESRCH'; } };
const git = (cwd, ...args) => run('git', ['-C', cwd, ...args], cwd);
function config(file) {
  const c = managedConfig(file);
  check(!Object.hasOwn(c, 'rehearsalApp'), 'rehearsalApp is internal; do not configure an extra installation destination');
  c.automatic ??= {};
  for (const [key, value, min, max] of [['intervalMinutes', 360, 15, 10080], ['startupSeconds', 900, 30, 1800], ['probationSeconds', 120, 30, 900]]) {
    c.automatic[key] ??= value;
    check(Number.isInteger(c.automatic[key]) && c.automatic[key] >= min && c.automatic[key] <= max, `Invalid automatic.${key}`);
  }
  c.automatic.requireRemote ??= true;
  check(typeof c.automatic.requireRemote === 'boolean', 'Invalid remote health setting');
  c.automatic.mock ??= false;
  check(typeof c.automatic.mock === 'boolean' && (!c.automatic.mock || c.runtime.mode === 'isolated' && !c.automatic.requireRemote), 'Mock acceptance requires an isolated profile with requireRemote=false');
  return c;
}
/** Release identity of the bundled local plugins: stable plugin identity and content only.
 * index.json also records where each bundle was prepared (temporary checkouts, PR list), which
 * differs between preparations of identical plugin bytes and must not change the release. */
export function localPluginsIdentity(dir) {
  const index = JSON.parse(fs.readFileSync(path.join(dir, 'index.json'), 'utf8'));
  const entries = (index.plugins ?? []).map(p => [p.id, p.namespace ?? null, p.version]).sort(([a], [b]) => a < b ? -1 : a > b ? 1 : 0);
  const onDisk = fs.readdirSync(dir, { withFileTypes: true }).filter(e => e.isDirectory()).map(e => e.name).sort();
  check(JSON.stringify(onDisk) === JSON.stringify(entries.map(([id]) => id)), 'Personal plugin inventory differs from its index');
  return hash(entries.map(([id, namespace, version]) => [id, namespace, version, packageHash(path.join(dir, id))]));
}
export function releaseDescriptor(directory) {
  checkCheckout(directory);
  const head = git(directory, 'rev-parse', 'HEAD');
  const tree = git(directory, 'rev-parse', 'HEAD^{tree}');
  const seeds = path.join(directory, 'apps/desktop/resources/builtin-ghosts');
  const plugins = fs.existsSync(seeds) ? packageHash(seeds) : hash([]);
  const personalDir = path.join(directory, 'apps/desktop/resources/personal-plugins');
  const localPlugins = fs.existsSync(path.join(personalDir, 'index.json')) ? localPluginsIdentity(personalDir) : null;
  // Git subtree IDs cover every descendant without emitting multi-megabyte file inventories.
  const fingerprint = paths => hash(git(directory, 'ls-tree', 'HEAD', '--', ...paths));
  const migrations = fingerprint(['apps/desktop/drizzle']);
  const runtime = fingerprint(['pnpm-lock.yaml', 'package.json', 'apps/desktop/package.json', 'pnpm-workspace.yaml', 'apps/desktop/electron.vite.config.ts', '.npmrc']);
  // A migration-free change can still rewrite settings/credentials/plugin state. Defer those too.
  const dataCode = fingerprint(['apps/desktop/src/main', 'apps/desktop/src/preload', 'packages', 'scripts', 'patches']);
  let monitorProtocol = 0;
  try { git(directory, 'cat-file', '-e', 'HEAD:apps/desktop/src/main/personalBuildMonitor.ts'); monitorProtocol = 1; } catch { /* Older bootstrap needs an observed first upgrade. */ }
  if (localPlugins) {
    try { git(directory, 'cat-file', '-e', 'HEAD:apps/desktop/src/main/cindy-brain/personalPluginUpdates.ts'); }
    catch { throw new Error('This candidate cannot apply local plugin bundles; include the personal plugin update implementation first'); }
  }
  const native = nativeIdentity(directory);
  // Preserve existing release identities when no local bundle exists.
  return { monitorProtocol, id: hash(native ? [tree, plugins, localPlugins, native] : localPlugins ? [tree, plugins, localPlugins] : [tree, plugins]), directory: path.resolve(directory), head, tree, plugins, localPlugins, migrations, runtime, dataCode };
}
function verifyRelease(r) {
  check(releaseDescriptor(r.directory).id === r.id, 'Release changed after verification');
  check(fs.existsSync(path.join(r.directory, 'node_modules/electron/dist/Electron.app/Contents/MacOS/Electron')), 'Prepared Electron runtime missing');
}
function status(c, phase, extra = {}) { durableWrite(path.join(root(c), 'status.json'), { phase, at: Date.now(), ...extra }); }

async function stopLaunch(c, release, launched, dataDir = c.runtime.dataDir) {
  // A LaunchServices app is reparented outside the wrapper tree. Stop its exact
  // verified PID first; normal app exit lets the Terminal/runner finish as well.
  // Tearing down their process groups first can strand the app without its UI server.
  // A cold Forge build in Terminal can outlive the coordinator. Disallow a late
  // LaunchServices open from this generation before inspecting or stopping its app.
  if (launched?.dir) durableWrite(path.join(launched.dir, 'cancelled.json'), {generation:launched.generation});
  const owned = snapshot(c, release, dataDir);
  check(!owned.unknown, 'Process identity unavailable; cleanup deferred');
  if (owned.pid) await stopOwned(c, release, dataDir);
  if (launched && !launched.exited && launched.child.pid) {
    // macOS script creates a second process group for its PTY command. Include descendant
    // groups whose leader is in our child tree; killing only script's group leaves builds alive.
    const report = spawnSync('ps', ['-axo', 'pid=,ppid=,pgid='], { encoding: 'utf8' });
    check(report.status === 0, 'Cannot identify launch runner descendants; recovery deferred');
    const rows = report.stdout.trim().split('\n').map(line => line.trim().split(/\s+/).map(Number));
    const owned = new Set([launched.child.pid]);
    let changed = true;
    while (changed) { changed = false; for (const [pid, ppid] of rows) if (owned.has(ppid) && !owned.has(pid)) { owned.add(pid); changed = true; } }
    const groups = new Set(rows.filter(([pid, , pgid]) => owned.has(pid) && owned.has(pgid)).map(([, , pgid]) => pgid));
    for (const group of [...groups].sort((a, b) => b - a)) {
      try { process.kill(-group, 'SIGTERM'); } catch (e) { if (e.code !== 'ESRCH') throw e; }
    }
    const deadline = Date.now() + 15000;
    // script may exit before its PTY descendants finish their normal shutdown.
    // Give both the runner and its owned groups the same grace period.
    while ((!launched.exited || [...groups].some(group => alive(-group))) && Date.now() < deadline) await sleep(100);
    check(launched.exited, 'Launch runner did not stop; recovery deferred');
    for (const group of groups) check(!alive(-group), 'Launch descendants still running; recovery deferred');
  }
  await stopOwned(c, release, dataDir);
}
function snapshot(c, release, dataDir = c.runtime.dataDir) {
  const result = spawnSync(c.runtime.node, [path.join(release.directory, 'scripts/desktop-whoami.mjs'), '--json', '--user-data-dir', dataDir], {
    cwd: release.directory, encoding: 'utf8', timeout: 15000, maxBuffer: 4 * 1024 * 1024,
    env: { ...runtimeEnv(c, cli), XDT_USER_DATA_DIR: dataDir },
  });
  if (result.error || result.signal) return { unknown: true, reason: result.error?.code ?? result.signal };
  let report;
  try { report = JSON.parse(result.stdout); }
  catch { return { unknown: true, reason: `invalid whoami output (exit ${result.status})` }; }
  if (report?.processScan?.ok !== true || !Array.isArray(report.instances))
    return { unknown: true, reason: report?.processScan?.code ?? 'invalid process scan' };
  const instance = report.instances?.find(i => i.rootDir === release.directory && i.commit === release.head && i.commitVerified && i.userDataDir === dataDir && i.region === c.region);
  return { pid: instance?.pid, ready: instance?.ready === true, unknown: false };
}
function hasLaunchRunner(c, release, dataDir = c.runtime.dataDir) {
  const launches = path.join(root(c), 'launches');
  if (!fs.existsSync(launches)) return false;
  for (const entry of fs.readdirSync(launches)) {
    const file = path.join(launches, entry, 'runner.json');
    if (!fs.existsSync(file)) continue;
    const r = read(file);
    if (r.directory === release.directory && r.smoke === (dataDir !== c.runtime.dataDir)
      && Number.isSafeInteger(r.pid) && r.pid > 0 && alive(r.pid)) return true;
  }
  return false;
}
// Keep credential identity resolution inside the launched terminal, before the
// restart wrapper snapshots its environment. Legacy and supervised starts share it.
export const personalLaunchCommand = 'source "$PERSONAL_TOOLS_DIR/credential-signing.zsh" || exit 1; resolve_signing_identity || exit 1; exec "$@"';
/** ps comm is the executable path, not argv: a grep/shell mentioning the app is not an owner. */
export function fixedAppProcesses(table, app) {
  const executable = path.join(app, 'Contents/MacOS/Electron');
  return table.split('\n').flatMap(line => {
    const match = /^\s*(\d+)\s+(.+?)\s*$/.exec(line);
    return match && match[2] === executable ? [Number(match[1])] : [];
  });
}
function assertFixedAppStopped(app) {
  const ps = spawnSync('ps', ['-axo', 'pid=,comm='], {encoding:'utf8',maxBuffer:64*1024*1024});
  check(ps.status === 0, 'Cannot check runtime ownership');
  const pids = fixedAppProcesses(ps.stdout, app);
  check(pids.length === 0, `Personal app is still running (PID ${pids.join(', ')}); no replacement`);
  return false;
}
function extensionsMatch(actual, expected) {
  return expected.length === 0
    ? actual.length === 0
    : actual.length === expected.length && expected.every(ext => actual.includes(ext));
}
function ensureFixedExtensionRegistration(c, app) {
  if (process.platform !== 'darwin' || !app || !fs.existsSync(app + '.personal-install.json')) return;
  try {
    const installed = read(app + '.personal-install.json'), id = installed.inputs?.bundleId;
    if (!/^app\.cindy\.personal\.[a-f0-9]{16}$/.test(id)) return;
    const extId = `${id}.agent-activity`, expected = appExtensions(app), current = registeredExtensions(extId);
    if (extensionsMatch(current, expected)) return;
    const stateRoot = fs.realpathSync(c.runtime.stateDir), appParent = fs.realpathSync(path.dirname(app));
    const retiredPrefix = '.' + path.basename(app) + '.previous-';
    const result = reconcileRegistrations(app, {
      paths: [],
      extensionPaths: current,
      managed: copy => copy.startsWith(stateRoot + path.sep) || (path.dirname(copy) === appParent && path.basename(copy).startsWith(retiredPrefix)),
      verify: copy => verifyDeveloperSignature(copy, installed.signingIdentity),
      isRunning: copy => { try { return assertFixedAppStopped(copy); } catch { return true; } },
      sameBundle: copy => {
        const p = spawnSync('/usr/libexec/PlistBuddy', ['-c', 'Print :CFBundleIdentifier', path.join(copy, 'Contents/Info.plist')], { encoding: 'utf8' });
        return p.status === 0 && p.stdout.trim() === id;
      },
    });
    const remaining = registeredExtensions(extId);
    if (!result.ok || !extensionsMatch(remaining, expected)) {
      const errors = [result.registrationError, ...result.results.filter(r => r.state !== 'unregistered').map(r => `${r.path}: ${r.reason}`)].filter(Boolean);
      if (!errors.length) errors.push('PlugInKit extension registration still has stale or missing entries');
      durableWrite(app + '.personal-install.json', { ...installed, registrationPending: { app, errors, at: Date.now() } });
    }
  } catch (error) {
    try {
      const installed = read(app + '.personal-install.json');
      durableWrite(app + '.personal-install.json', { ...installed, registrationPending: { app, errors: [error.message], at: Date.now() } });
    } catch { /* Non-fatal OS indexing repair. */ }
  }
}
function start(c, release, { mock = false, beforeSpawn = () => {} } = {}) {
  check(process.stdin.isTTY, 'Run the personal developer launcher in Terminal; a live TTY is required for the repository startup wrapper');
  verifyRelease(release);
  if (!mock) preflightSharedStartup(c, release);
  const isolated = mock || c.runtime.mode !== 'shared';
  if (isolated) {
    const needsCandidateGuard = mock || c.automatic.mock === true;
    // Smoke requires the candidate's guard; normal recovery can inspect legacy releases
    // with the same classifier bundled with this tool. Never use profile-only ownership.
    const preflight = spawnSync(c.runtime.node, ['--input-type=module','-e',
      'const m=await import(process.argv[1]); if(m.PERSONAL_SAFE_ISOLATED_START!==1)throw Error("Candidate lacks safe isolated startup; rebuild with the startup guard"); const root=process.argv[2]; m.assertNoRestartTargets(m.scanRestartProcessTable().filter(p=>m.isRepositoryDesktopDevProcess(p,[root])),root,[root]);',
      (needsCandidateGuard ? pathToFileURL(path.join(release.directory,'scripts/restart-desktop-remote.mjs')) : new URL('../restart-desktop-remote.mjs',import.meta.url)).href, release.directory],
      {encoding:'utf8',timeout:15000,maxBuffer:1024*1024});
    check(preflight.status === 0, preflight.stderr || 'Cannot verify isolated checkout is unused');
  }
  const nativeFile = path.join(release.directory, 'apps/desktop/resources/personal-native.json');
  const runtime = fs.existsSync(nativeFile) ? read(nativeFile).runtime : null;
  const destination = c.runtime.mode === 'shared' ? c.runtime.personalApp : null;
  let assetDigest = release.assetDigest;
  if (mock && runtime && destination) {
    const desktop = path.join(release.directory, 'apps/desktop');
    const compile = spawnSync(c.runtime.node, ['scripts/dev-remote-env.mjs', c.runtime.node,
      'scripts/build-personal-assets.mjs', `--region=${c.region}`], {
      cwd: desktop, stdio: 'inherit', env: {...runtimeEnv(c, cli), CINDY_PERSONAL_ASSET_DIGEST: ''},
    });
    if (compile.error) throw compile.error;
    check(compile.status === 0, 'Personal interface build failed before smoke');
    assetDigest = interfaceDigest(release.directory);
  } else if (assetDigest) verifyInterface(release.directory, assetDigest);
  const fixedApp = runtime && !mock && destination ? installFixedRuntime(runtime, destination, {verifySignature:verifyDeveloperSignature, isRunning:assertFixedAppStopped, registry:appRegistry()}) : null;
  if (fixedApp) ensureFixedExtensionRegistration(c, fixedApp);
  const generation = randomUUID(), dir = path.join(root(c), 'launches', generation);
  fs.mkdirSync(dir, { recursive: true, mode: 0o700 }); fs.chmodSync(dir, 0o700);
  const env = runtimeEnv(c, cli);
  delete env.CINDY_PERSONAL_FIXED_APP;
  delete env.CINDY_PERSONAL_ASSET_DIGEST;
  if (assetDigest) env.CINDY_PERSONAL_ASSET_DIGEST = assetDigest;
  if (fixedApp) env.CINDY_PERSONAL_FIXED_APP = fixedApp;
  for (const name of ['XDT_ISOLATED', 'XDT_ISOLATED_NAME', 'XDT_ISOLATED_AUTH', 'XDT_ISOLATED_AUTH_PROOF', 'XDT_USER_DATA_DIR', 'XDT_USER_DATA_DIR_EPOCH']) delete env[name];
  env.CINDY_PERSONAL_MONITOR_DIR = dir; env.CINDY_PERSONAL_GENERATION = generation;
  const mode = mock ? [`--isolated=personal-smoke-${generation.slice(0, 8)}`, '--mock'] : c.runtime.mode === 'shared' ? ['--shared'] : [`--isolated=${c.name}`, ...(c.automatic.mock ? ['--mock'] : [])];
  const log = path.join(dir, 'console.log');
  // Capture coordinator output. The shared fixed app gets a separate Terminal;
  // an isolated smoke can still inherit the caller's terminal and environment.
  const output = fs.openSync(log, 'a', 0o600);
  let child;
  try {
    beforeSpawn();
    child = spawn('/bin/zsh', ['-c', personalLaunchCommand,
      'personal-build', c.runtime.node, path.join(release.directory, 'scripts/desktop-restart-runner.mjs'),
      '--wait-ready', '--reuse-terminal', ...(isolated ? ['--refuse-running'] : []), `--region=${c.region}`, ...mode], {
      cwd: release.directory, env, detached: true, stdio: ['inherit', output, output],
    });
  } finally { fs.closeSync(output); }
  let exited = false, error, exitCode;
  child.once('error', e => { error = e; exited = true; }); child.once('exit', (code) => { exitCode = code; exited = true; });
  if (child.pid) durableWrite(path.join(dir, 'runner.json'), { pid: child.pid, directory: release.directory, smoke: mock, generation });
  return { generation, dir, log, child, mode, assetDigest, get exited() { return exited; }, get error() { return error; }, get exitCode() { return exitCode; } };
}
export function readHeartbeat(runInfo, expectedPid, { now = Date.now(), remote = true } = {}) {
  try {
    const h = read(path.join(runInfo.dir, 'heartbeat.json'));
    if (h.protocol !== 1 || !Number.isFinite(h.at) || !Number.isSafeInteger(h.pid) || h.generation !== runInfo.generation || h.pid !== expectedPid || h.at > now || now - h.at > 10_000) return null;
    return { ...h, healthy: h.ready === true && (!runInfo.assetDigest || (h.interactive === true && h.assetDigest === runInfo.assetDigest)) && (!remote || h.remoteReady === true) };
  } catch { return null; }
}
async function waitReady(c, release, launched, dataDir, requireHeartbeat) {
  const deadline = Date.now() + c.automatic.startupSeconds * 1000;
  while (Date.now() < deadline) {
    if (launched.error) throw launched.error;
    if (launched.exited && launched.exitCode !== 0) throw new Error(`Desktop startup wrapper failed (exit ${launched.exitCode}); see ${launched.log}`);
    const s = snapshot(c, release, dataDir);
    const heartbeat = s.pid && requireHeartbeat ? readHeartbeat(launched, s.pid, {
      remote: dataDir === c.runtime.dataDir && c.automatic.requireRemote,
    }) : null;
    if (heartbeat?.interfaceFailure) throw Error(`Main window failed to load (code ${heartbeat.interfaceFailure}); see ${launched.log}`);
    if (s.ready && s.pid && (!requireHeartbeat || heartbeat?.healthy)) return s.pid;
    if (launched.exited && !s.pid && !s.unknown) throw new Error('Application exited before readiness');
    await sleep(2000);
  }
  throw new Error('Startup deadline exceeded');
}
async function stopOwned(c, release, dataDir = c.runtime.dataDir, expectedPid) {
  const s = snapshot(c, release, dataDir);
  check(!s.unknown, 'Process identity unavailable; cannot stop or recover safely');
  if (expectedPid !== undefined) check(s.pid === expectedPid && s.ready, 'Confirmed instance changed; no signal sent');
  if (!s.pid) { check(!hasLaunchRunner(c, release, dataDir), 'A launch runner is still active; recovery deferred'); return; }
  process.kill(s.pid, 'SIGTERM');
  await waitForOwnedShutdown(s.pid, {
    inspect: () => snapshot(c, release, dataDir),
    runnerActive: () => hasLaunchRunner(c, release, dataDir),
  });
}
/** Instance records disappear during will-quit, before the OS process necessarily exits.
 * Retain the original PID across every observation; absence from whoami alone is not shutdown. */
export async function waitForOwnedShutdown(pid, {
  inspect, runnerActive, isAlive = alive, wait = sleep, now = Date.now, timeoutMs = 60000,
}) {
  const deadline = now() + timeoutMs;
  let observed;
  while (now() < deadline) {
    observed = inspect();
    // A failed scan supplies no shutdown evidence. Poll again within the same deadline.
    if (!observed.unknown && !isAlive(pid) && !observed.pid && !runnerActive()) return;
    await wait(1000);
  }
  if (observed?.unknown) throw new Error(`Process state unknown during shutdown of PID ${pid}: ${observed.reason ?? 'scan unavailable'}`);
  throw new Error(`Application PID ${pid} did not exit normally; no forced kill or version switch`);
}

async function smoke(c, release) {
  const launched = start(c, release, { mock: true });
  let profile, failure;
  const cleanupErrors=[], registrationWarnings=[];
  try {
    const startup = await import(pathToFileURL(path.join(c.app.checkout, 'scripts/restart-desktop-remote.mjs')));
    profile = startup.defaultIsolatedUserDataDir(launched.mode[0].slice('--isolated='.length), c.region);
    await waitReady(c, release, launched, profile, !!launched.assetDigest);
  } catch(error) { failure=error; }
  try { await stopLaunch(c, release, launched, profile); } catch(error) { cleanupErrors.push(error); }
  if(process.platform==='darwin') {
    try {
      const file=path.join(release.directory,'apps/desktop/resources/personal-native.json');
      const runtime=fs.existsSync(file) ? read(file).runtime : null;
      const preview=runtime ? path.join(runtime.directory,'Cindy.app') : path.join(release.directory,'node_modules/electron/dist/Electron.app');
      assertFixedAppStopped(preview);
      appRegistry().unregister(preview);
    } catch(error) { registrationWarnings.push(error.message); }
    try {
      if(fs.existsSync(c.runtime.personalApp+'.personal-install.json')) appRegistry().register(c.runtime.personalApp);
    } catch(error) { registrationWarnings.push(error.message); }
  }
  if(cleanupErrors.length) throw new AggregateError([...(failure?[failure]:[]),...cleanupErrors],
    [failure?.message,...cleanupErrors.map(error=>error.message)].filter(Boolean).join('; '));
  if(failure) throw failure;
  if (launched.assetDigest) verifyInterface(release.directory, launched.assetDigest);
  return { at: Date.now(), profile, log: launched.log, registrationWarnings, assetDigest: launched.assetDigest };
}
export async function automaticCheck(file) {
  const c = config(file), unlock = acquire(path.join(root(c), 'prepare.lock'));
  try {
    const state = journal(c).read(); check(state.phase === 'stable', 'A launch or recovery is still pending');
    const out = path.join(root(c), 'versions', randomUUID());
    status(c, 'preparing');
    const report = prepare(c, out);
    let release = releaseDescriptor(report.directory);
    if (release.id === state.good.id || blockedAutomaticCandidate(state, release.id)) { status(c, 'unchanged-or-rejected', { id: release.id }); return; }
    const compat = compatibility(state.good, release);
    if (release.monitorProtocol !== 1) { compat.compatible = false; compat.reasons.push('host health protocol missing'); }
    if (!compat.compatible) { status(c, 'deferred', { reasons: compat.reasons, report: path.join(out, 'report.json') }); return; }
    await main(['check', '--report', path.join(out, 'report.json')]);
    release = releaseDescriptor(report.directory); // Native artifacts participate in the checked identity.
    // The first comparison predates the native receipt; repeat it on the final identity so an
    // unchanged or previously rejected release never reruns assets, smoke startup or publication.
    if (release.id === state.good.id || blockedAutomaticCandidate(state, release.id)) { status(c, 'unchanged-or-rejected', { id: release.id }); return; }
    // Materialize assets before activation; recovery never depends on downloading a replacement runtime.
    run(c.runtime.node, ['scripts/ensure-dev-runtime-assets.mjs'], report.directory);
    verifyUpgradeSnapshot(c, report);
    const proof = await smoke(c, release);
    verifyUpgradeSnapshot(c, report);
    // Publish only a complete candidate; supervisor owns the promotion journal independently.
    durableWrite(path.join(root(c), 'candidate.json'), { ...release, assetDigest: proof.assetDigest, prepared: true, smoke: proof, buildReport: path.join(out, 'report.json') });
    status(c, 'prepared', { id: release.id });
  } catch (e) { status(c, 'preparation-failed', { error: e.message }); throw e; }
  finally { unlock(); }
}
export function blockedAutomaticCandidate(s, id) {
  return s.launchFailure?.id === id || s.rejected.some(r => r.id === id);
}
function candidate(c, s) {
  try {
    const v = read(path.join(root(c), 'candidate.json'));
    if (v.monitorProtocol !== 1 || !v.prepared || !v.smoke || v.id === s.good.id || blockedAutomaticCandidate(s, v.id) || !compatibility(s.good, v).compatible) return null;
    if (requiresPrebuilt(c, v) && (!v.assetDigest || v.assetDigest !== v.smoke.assetDigest)) return null;
    verifyRelease(v); return v;
  } catch { return null; }
}
export function startTrial(store, launch) {
  let spawnAttempted = false;
  try { return launch(() => { spawnAttempted = true; }); }
  catch (error) {
    if (!spawnAttempted) store.rejectBeforeLaunch(error.message);
    throw error;
  }
}
export async function trial(c, store, release, operations = {}) {
  const launch = operations.start || start;
  const ready = operations.waitReady || waitReady;
  const heartbeat = operations.readHeartbeat || readHeartbeat;
  const inspect = operations.snapshot || snapshot;
  const wait = operations.sleep || sleep;
  const stop = operations.stopLaunch || stopLaunch;
  let launched, pid, waitingForStartup = false;
  const cancelStartupResume = requestInterruptedTaskResumeOnStartup(c);
  try {
    launched = startTrial(store, beforeSpawn => launch(c, release, { beforeSpawn }));
    waitingForStartup = true;
    pid = await ready(c, release, launched, c.runtime.dataDir, true);
    waitingForStartup = false;
    while (store.read().phase === 'trial') {
      const state = store.read(), h = heartbeat(launched, pid, { remote: c.automatic.requireRemote });
      const s = inspect(c, release);
      store.observe({ generation: state.generation, id: release.id, healthy: !!h?.healthy && s.ready, processAlive: s.pid === pid }, c.automatic.probationSeconds * 1000);
      if (store.read().phase === 'trial') await wait(2000);
    }
    if (store.read().phase === 'stable') return { launched, pid };
    throw new Error('Health probation failed');
  } catch (e) {
    cancelStartupResume();
    if (store.read().phase === 'trial') store.reject(e.message);
    await stop(c, release, launched);
    // A probation, cleanup or preflight failure is never a retry signal.
    if (launched && waitingForStartup) e.cleanedStartupFailure = true;
    throw e;
  }
}
export async function launchSelected(c, store, operations = {}) {
  const s=store.read();
  check(s.phase==='stable'||s.phase==='recovering','Recovery is blocked; do not launch old code');
  const inspect=operations.snapshot||snapshot, runnerActive=operations.hasLaunchRunner||hasLaunchRunner;
  const launch=operations.start||start, ready=operations.waitReady||waitReady, stop=operations.stopLaunch||stopLaunch;
  if(s.failed) {
    const p=inspect(c,s.failed);
    check(!p.unknown&&!p.pid&&!runnerActive(c,s.failed),'Candidate shutdown is unconfirmed; refusing concurrent recovery');
  }
  (operations.verifyRelease||verifyRelease)(s.good);
  const launched=launch(c,s.good);
  try {
    const pid=await ready(c,s.good,launched,c.runtime.dataDir,s.good.monitorProtocol===1);
    if(s.phase==='recovering')store.finishRecovery(true);
    return {launched,pid};
  } catch(error) {
    if(s.phase==='recovering')store.finishRecovery(false);
    await stop(c,s.good,launched);throw error;
  }
}
const BOOTSTRAP_FILES = new Set([
  'apps/desktop/src/main/bootstrap-electron.ts',
  'apps/desktop/src/main/personalBuildMonitor.ts',
  'apps/desktop/src/main/__tests__/personalBuildMonitor.test.ts',
  'scripts/restart-desktop-remote.mjs',
]);
/** Explicit first handover only: install the health bridge without changing data/runtime/plugins. */
export function validateBootstrap(report, current, changedFiles) {
  check(report?.kind === 'personal-health-bootstrap' && report.checked === true && report.smoke?.ready === true, 'Bootstrap needs completed checks and an isolated startup');
  check(report.baseline?.verified === true && report.baseline.directory === current && report.baseline.readyProof?.head === report.baseline.head, 'Bootstrap needs the observed current baseline');
  check(report.candidate?.monitorProtocol === 1 && report.candidate.directory !== current, 'Bootstrap needs a separate candidate with the health protocol');
  const compat = compatibility(report.baseline, report.candidate);
  check(compat.reasons.every(reason => reason === 'persistent data implementation'), 'Bootstrap cannot change migrations, plugins or runtime dependencies');
  check(changedFiles.length > 0 && changedFiles.every(file => BOOTSTRAP_FILES.has(file)), 'Bootstrap may only add the reviewed health bridge');
  return report.candidate;
}
export function validateManualUpgrade(report, c, state, release) {
  check(c.automatic.enabled !== true, 'Disable automatic switching during a manual upgrade');
  check(state.phase === 'stable' && report.kind === 'personal-manual-upgrade' && report.checked === true,
    'Manual upgrade needs a stable baseline and checked report');
  check(report.baseline.id === state.good.id && report.candidate.id === release.id &&
    report.dataDir === c.runtime.dataDir && report.region === c.region, 'Manual upgrade identity/profile changed');
  check(release.monitorProtocol === 1 && report.smoke?.ready === true && report.smoke.releaseId === release.id,
    'Manual upgrade needs a successful isolated startup for this candidate');
  if (report.databaseUpgrade) validateDatabasePlan(report.databaseUpgrade, c, state.good, release);
  else check(release.migrations === state.good.migrations && !release.dbScript,
    'Manual upgrade does not permit migration changes or private database scripts');
  check(!state.rejected.some(r => r.id === release.id), 'Candidate was rejected; inspect before retrying');
  return release;
}
async function prepareManualUpgrade(file, reportFile, output, databasePlanFile) {
  const c = config(file), unlock = acquire(path.join(root(c), 'prepare.lock'));
  try {
    check(c.automatic.enabled !== true, 'Keep automatic switching disabled');
    check(!fs.existsSync(output), 'Manual report already exists');
    const state = journal(c).read(), report = verifyReport(reportFile);
    check(state.phase === 'stable' && report.state === 'checked', 'Finish checks/recovery before manual preparation');
    const release = releaseDescriptor(report.directory);
    const databaseUpgrade = databasePlanFile ? validateDatabasePlan(read(databasePlanFile), c, state.good, release) : undefined;
    if (databaseUpgrade) runDatabasePlan(databaseUpgrade, 'preflight');
    else check(release.migrations === state.good.migrations && !release.dbScript, 'Migration changes need a separate migration workflow');
    check(release.monitorProtocol === 1, 'Candidate lacks host health protocol');
    check(!state.rejected.some(r => r.id === release.id), 'Candidate was previously rejected');
    const old = snapshot(c, state.good);
    check(old.pid && old.ready && !old.unknown, 'Manual upgrade needs an observed ready baseline');
    preflightSharedStartup(c, release, databaseUpgrade);
    preflightInstallation(c, release);
    run(c.runtime.node, ['scripts/ensure-dev-runtime-assets.mjs'], report.directory);
    verifyUpgradeSnapshot(c, report);
    const proof = await smoke(c, release);
    verifyUpgradeSnapshot(c, report);
    verifyRelease(release);
    durableWrite(output, { kind: 'personal-manual-upgrade', checked: true, buildReport: path.resolve(reportFile),
      baseline: state.good, candidate: release, dataDir: c.runtime.dataDir, region: c.region, databaseUpgrade,
      smoke: { ...proof, ready: true, releaseId: release.id }, rollbackPolicy: 'manual' });
  } finally { unlock(); }
}
function manualCandidate(c, store, manualFile) {
  const report = read(manualFile), build = verifyReport(report.buildReport);
  verifyUpgradeSnapshot(c, build);
  check(build.state === 'checked', 'Manual candidate checks were invalidated');
  const release = releaseDescriptor(build.directory), state = store.read();
  const manual = validateManualUpgrade(report, c, state, release);
  check(manual.id !== state.good.id && manual.directory !== state.good.directory, 'Candidate is already selected');
  verifyRelease(manual); verifyRelease(state.good);
  if (report.databaseUpgrade) runDatabasePlan(report.databaseUpgrade, 'preflight');
  preflightSharedStartup(c, manual, report.databaseUpgrade);
  if (requiresPrebuilt(c, manual)) {
    check(report.smoke.assetDigest, 'Prepare the candidate again with prebuilt interface verification');
    manual.assetDigest = report.smoke.assetDigest;
  }
  preflightInstallation(c, manual);
  return { manual, baseline: state.good };
}
function requiresPrebuilt(c, release) {
  const file = path.join(release.directory, 'apps/desktop/resources/personal-native.json');
  return c.runtime.mode === 'shared' && fs.existsSync(file) && !!read(file).runtime;
}
function preflightInstallation(c, release) {
  if (release.assetDigest) verifyInterface(release.directory, release.assetDigest);
  const file = path.join(release.directory, 'apps/desktop/resources/personal-native.json');
  const runtime = fs.existsSync(file) ? read(file).runtime : null;
  const destination = c.runtime.mode === 'shared' ? c.runtime.personalApp : null;
  if (runtime && destination) {
    preflightPersonalLauncher(c.runtime.node, release.directory, destination);
    preflightFixedRuntime(runtime, destination, {verifySignature: verifyDeveloperSignature, requirement: designatedRequirement});
  }
}
async function verifyLaunchProfile(c) {
  const startup = await import(pathToFileURL(path.join(c.app.checkout, 'scripts/restart-desktop-remote.mjs')));
  const expected = c.runtime.mode === 'shared' ? startup.productionUserDataDir(c.region) : startup.defaultIsolatedUserDataDir(c.name, c.region);
  check(path.resolve(expected) === c.runtime.dataDir, 'Configured data directory does not match the actual launch profile');
}

/** One-use manual handover. Hold the same lock from preflight through the new supervisor's
 * lifetime. In particular, never stop the app and THEN discover an occupied supervisor lock.
 * Injected process operations keep failure/race tests away from the real desktop/profile. */
export async function restartWithSupervisorLock(lockFile, expectedPid, { prepare, observe, stop, activate, record, handoff }) {
  check(Number.isSafeInteger(expectedPid) && expectedPid > 0, 'An explicit positive --expected-pid is required');
  let unlock, phase = 'preflight', verified = false, recovered = false;
  const write = extra => record({ phase, verified, ...extra });
  try {
    await handoff?.();
    unlock = acquire(lockFile);
    write();
    await prepare();
    const before = await observe();
    check(!before.unknown && before.ready && before.pid === expectedPid, 'Confirmed instance changed; no signal sent');
    phase = 'stopping'; write({ pid: expectedPid });
    await stop(expectedPid);
    const after = await observe();
    check(!after.unknown && !after.pid, 'Shutdown unconfirmed; candidate was not started');
    phase = 'starting'; write();
    return await activate((outcome = {}) => {
      recovered = outcome.recovered === true;
      verified = !recovered;
      phase = verified ? 'verified' : 'recovered';
      write(outcome);
    });
  } catch (e) {
    const failedPhase = phase;
    phase = phase === 'preflight' ? 'blocked-before-stop' : phase === 'stopping' ? 'shutdown-unconfirmed'
      : verified || recovered ? 'supervision-failed' : 'activation-failed';
    write({ failedPhase, recovered, error: e.message });
    throw e;
  } finally { unlock?.(); }
}
async function restartManual(file, manualFile, expectedPid, output) {
  check(process.platform === 'darwin' && process.stdin.isTTY, 'Run the personal developer launcher in Terminal');
  check(Number.isSafeInteger(expectedPid) && expectedPid > 0, 'An explicit positive --expected-pid is required');
  const c = config(file), store = journal(c);
  // Exclusive creation makes interrupted commands one-use. Inspect the receipt and live process;
  // never replay an old restart approval against a later PID or an already activated candidate.
  fs.mkdirSync(path.dirname(output), { recursive: true, mode: 0o700 });
  const fd = fs.openSync(output, 'wx', 0o600);
  try { fs.writeFileSync(fd, JSON.stringify({ phase: 'created', at: Date.now() }) + '\n'); fs.fsyncSync(fd); }
  finally { fs.closeSync(fd); }
  let baseline, manual;
  return restartWithSupervisorLock(path.join(root(c), 'supervisor.lock'), expectedPid, {
    handoff: async () => {
      const lock=path.join(root(c),'supervisor.lock');
      if(fs.existsSync(lock)&&!fs.existsSync(path.join(lock,'control.json'))&&alive(read(path.join(lock,'owner.json')).pid))throw Error('Already running: supervisor lacks cooperative handoff; leave Cindy running and inspect the supervisor');
      await verifyLaunchProfile(c);
      ({ baseline, manual } = manualCandidate(c, store, manualFile));
      const observed=snapshot(c,baseline);
      check(!observed.unknown && observed.ready && observed.pid===expectedPid,'Confirmed instance changed; no supervisor handoff');
      await requestSupervisorRelease(path.join(root(c),'supervisor.lock'),expectedPid);
    },
    prepare: async () => {
      await verifyLaunchProfile(c);
      ({ baseline, manual } = manualCandidate(c, store, manualFile));
    },
    observe: () => snapshot(c, baseline),
    stop: pid => stopOwned(c, baseline, c.runtime.dataDir, pid),
    // No nested acquire, release/reacquire gap, or competing supervisor process.
    activate: onVerified => superviseLocked(file, c, store, undefined, manualFile, onVerified),
    record: state => durableWrite(output, { ...state, at: Date.now(), expectedPid,
      baseline: baseline?.id, candidate: manual?.id, report: path.resolve(manualFile),
      dataDir: c.runtime.dataDir, region: c.region }),
  });
}
export async function supervise(file, bootstrapFile, manualFile) {
  check(process.platform === 'darwin', 'Automatic developer launcher currently supports macOS');
  const c = config(file), unlock = acquire(path.join(root(c), 'supervisor.lock'));
  try { return await superviseLocked(file, c, journal(c), bootstrapFile, manualFile); }
  finally { unlock(); }
}
async function superviseLocked(file, c, store, bootstrapFile, manualFile, onVerified) {
  let background, current;
  await verifyLaunchProfile(c);
  let bootstrap, manual;
  if (manualFile) ({ manual } = manualCandidate(c, store, manualFile));
  if (bootstrapFile) {
    check(c.automatic.enabled !== true, 'Keep unattended updates disabled during first bootstrap');
    const report = read(bootstrapFile);
    verifyRelease(report.baseline); verifyRelease(report.candidate);
    git(report.candidate.directory, 'merge-base', '--is-ancestor', report.baseline.head, report.candidate.head);
    const files = git(report.candidate.directory, 'diff', '--name-only', report.baseline.head, report.candidate.head).split('\n').filter(Boolean);
    bootstrap = validateBootstrap(report, c.runtime.clientDir, files);
    check(report.dataDir === c.runtime.dataDir && report.region === c.region, 'Bootstrap profile changed');
    const old = snapshot(c, report.baseline);
    check(!old.unknown && !old.pid && !hasLaunchRunner(c, report.baseline), 'Exit the original application normally before bootstrap');
    if (!fs.existsSync(store.file)) store.init(report.baseline);
    check(store.read().good.id === report.baseline.id, 'Bootstrap baseline changed; prepare again');
  }
  if (!fs.existsSync(store.file)) {
    const initial = releaseDescriptor(c.runtime.clientDir);
    const existing = snapshot(c, initial); check(!existing.unknown && !existing.pid && !hasLaunchRunner(c, initial), 'Existing personal app must exit normally before first supervised launch');
    const launched = start(c, initial);
    let pid;
    try { pid = await waitReady(c, initial, launched, c.runtime.dataDir, initial.monitorProtocol === 1); }
    catch (e) { await stopLaunch(c, initial, launched); throw e; }
    store.init({ ...initial, verified: true }); current = { launched, pid };
  }
  let s = store.read();
  // An interrupted trial never becomes good merely because it survived its supervisor.
  if (s.phase === 'trial') { await stopOwned(c, s.selected); s = store.recoverInterrupted(); }
  check(s.phase !== 'blocked', s.error || 'Recovery previously failed; inspect the journal before restarting');
  if (!current && s.phase === 'stable') {
    const existing = snapshot(c, s.good); check(!existing.unknown && !existing.pid && !hasLaunchRunner(c, s.good), 'A personal application is already running');
    let v = manual || bootstrap || (c.automatic.enabled === true ? candidate(c, s) : null);
    if (v && !manual && !bootstrap) {
      try { verifyUpgradeSnapshot(c, verifyReport(v.buildReport)); preflightSharedStartup(c, v); preflightInstallation(c, v); }
      catch(e) { status(c, 'stale-candidate', {error:e.message}); v = null; }
    }
    if (v) {
      if (manual) store.beginManual(v, { prepared: true, stopped: true, manualRequested: true, smokeVerified: true, profileVerified: true });
      else store.begin(v, { compatible: true, prepared: true, idle: true, stopped: true });
      try {
        const databaseUpgrade = manualFile ? read(manualFile).databaseUpgrade : undefined;
        current = await activatePreparedCandidate(store, v, {
          databasePlan: databaseUpgrade,
          migrate: plan => runDatabasePlan(plan, 'apply'),
          verifyRetry: plan => {
            const observed = snapshot(c, v);
            check(!observed.unknown && !observed.pid && !hasLaunchRunner(c, v), 'Candidate shutdown not confirmed');
            verifyRelease(v);
            preflightSharedStartup(c, v, plan);
            preflightInstallation(c, v);
            runDatabasePlan(plan, 'verify-applied');
          },
          launch: release => trial(c, store, release),
          record: (stage, extra = {}) => {
            const event = {at:Date.now(), candidate:v.id, stage, ...extra};
            fs.appendFileSync(path.join(root(c), 'activation-events.jsonl'), JSON.stringify(event) + '\n', {mode:0o600});
            status(c, 'activation-stage', event);
          },
        });
      } catch (e) {
        if (store.read().phase === 'trial') store.reject(e.message);
        status(c, store.read().phase, { error: e.message });
        // Preserve safe old-version recovery for failures before data changes.
        // A migrated/manual blocked trial must retain the original failure.
        if (store.read().phase !== 'recovering') throw e;
      }
    }
  }
  s = store.read();
  check(s.phase !== 'blocked', s.error || 'Upgrade blocked; inspect before recovery');
  if (!current) {
    current = await launchSelected(c, store);
  }
  onVerified?.({ releaseId: store.read().good.id, recovered: !!manual && store.read().good.id !== manual.id });
  let nextCheck = 0;
  let publishedGeneration;
  const pluginRequests = new Set();
  while (true) {
    c.automatic = config(file).automatic;
    s = store.read();
    const present = snapshot(c, s.good);
    if (!present.unknown && !present.pid) break; // Respect the user's normal quit; no respawn loop.
    const control={appPid:current.pid,generation:current.launched.generation,releaseId:s.good.id};
    if(publishedGeneration!==control.generation) {
      publishSupervisorControl(path.join(root(c),'supervisor.lock'),control);
      publishedGeneration=control.generation;
    }
    if(!background && c.automatic.enabled!==true && s.phase==='stable' && present.ready && present.pid===current.pid
      && shouldYieldSupervisor(path.join(root(c),'supervisor.lock'),control)) {
      status(c,'supervision-released',{id:s.good.id,pid:current.pid});
      // Keep the child referenced: this terminal still carries its PTY until the runner exits.
      console.error('Supervision released. Keep this terminal open until the Cindy runner exits.');
      return; // The caller's finally releases the lock; the app and its runner remain running.
    }
    if (c.automatic.enabled === true && Date.now() >= nextCheck && !background) {
      nextCheck = Date.now() + c.automatic.intervalMinutes * 60000;
      const fd = fs.openSync(path.join(root(c), 'prepare.log'), 'a', 0o600);
      background = spawn(c.runtime.node, [cli, 'auto-check', '--config', path.resolve(file)], { cwd: path.dirname(cli), env: runtimeEnv(c, file), stdio: ['inherit', fd, fd] });
      fs.closeSync(fd); background.once('error', () => { background = null; }); background.once('exit', () => { background = null; });
    }
    const v = c.automatic.enabled === true ? candidate(c, s) : null;
    const h = readHeartbeat(current.launched, current.pid, { remote: c.automatic.requireRemote });
    // A failed app trial never touches installed local plugins. Only the
    // committed good release can request an update, once per launch.
    if (s.phase === 'stable' && s.good.localPlugins && h?.healthy && !h.busy && h.idle &&
        !pluginRequests.has(current.launched.generation)) {
      durableWrite(path.join(current.launched.dir, 'plugins-request.json'), {
        action: 'update-local-plugins', generation: current.launched.generation,
        pid: current.pid, requireRemote: c.automatic.requireRemote, expiresAt: Date.now() + 30_000,
      });
      pluginRequests.add(current.launched.generation);
    }
    if (v && h?.healthy && h.busy === false && h.idle === true) {
      try { verifyUpgradeSnapshot(c, verifyReport(v.buildReport)); preflightSharedStartup(c, v); preflightInstallation(c, v); }
      catch (e) { status(c, 'stale-candidate', {error:e.message}); await sleep(60000); continue; }
      durableWrite(path.join(current.launched.dir, 'request.json'), { action: 'quit', generation: current.launched.generation, pid: current.pid, requireRemote: c.automatic.requireRemote, expiresAt: Date.now() + 10000 });
      // The host rechecks all activity and exits normally. Silence is not an acknowledgement.
      const deadline = Date.now() + 30000; let stopped = false;
      while (Date.now() < deadline) {
        const p = snapshot(c, s.good);
        if (!p.unknown && !p.pid && !alive(current.pid) && !hasLaunchRunner(c, s.good)) { stopped = true; break; }
        await sleep(1000);
      }
      fs.rmSync(path.join(current.launched.dir, 'request.json'), { force: true });
      if (stopped && config(file).automatic.enabled !== true) {
        const launched = start(c, s.good);
        try { current = { launched, pid: await waitReady(c, s.good, launched, c.runtime.dataDir, s.good.monitorProtocol === 1) }; }
        catch (e) { await stopLaunch(c, s.good, launched); throw e; }
        continue;
      }
      if (stopped) {
        store.begin(v, { compatible: compatibility(s.good, v).compatible, prepared: true, idle: true, stopped: true });
        try { current = await trial(c, store, v); }
        catch (e) {
          status(c, 'recovering', { error: e.message });
          const failed = snapshot(c, v); check(!failed.unknown && !failed.pid, 'Candidate shutdown is unconfirmed; refusing concurrent recovery');
          const old = store.read().good; verifyRelease(old);
          const launched = start(c, old);
          try { const pid = await waitReady(c, old, launched, c.runtime.dataDir, old.monitorProtocol === 1); store.finishRecovery(true); current = { launched, pid }; }
          catch (recoveryError) { store.finishRecovery(false); await stopLaunch(c, old, launched); throw recoveryError; }
        }
      }
    }
    await sleep(2000);
  }
}
export async function automaticCommand(command, options) {
  check(options.config, '--config required');
  if (command === 'auto-check') return automaticCheck(options.config);
  if (command === 'auto-launch') return supervise(options.config);
  if (command === 'auto-bootstrap') { check(options.report, '--report required'); return supervise(options.config, options.report); }
  if (command === 'database-plan') {
    check(options.report && options.out && options['approve-database-upgrade'] === 'yes', 'Database upgrade requires explicit --approve-database-upgrade yes');
    const c = config(options.config), state = journal(c).read(), build = verifyReport(options.report);
    check(state.phase === 'stable' && build.state === 'checked', 'Prepare a checked candidate and stable baseline');
    verifyUpgradeSnapshot(c, build);
    return prepareDatabasePlan(c, state.good, releaseDescriptor(build.directory), build, path.resolve(options.out), { pr: options['approve-unmerged-migration-pr'] ? Number(options['approve-unmerged-migration-pr']) : undefined, buildReport: path.resolve(options.report) });
  }
  if (command === 'manual-check') {
    check(options.report && options.out, '--report and --out required');
    return prepareManualUpgrade(options.config, options.report, path.resolve(options.out), options['database-plan']);
  }
  if (command === 'manual-activate') {
    check(options.report, '--report required');
    return supervise(options.config, undefined, options.report);
  }
  if (command === 'manual-restart') {
    check(options.report && options.out, '--report and a new --out receipt are required');
    return restartManual(options.config, options.report, Number(options['expected-pid']), path.resolve(options.out));
  }
  const c = config(options.config);
  if(command==='install-recover') {
    check(options.report,'A checked build --report is required for filesystem recovery');
    check(process.platform==='darwin'&&c.runtime.mode==='shared','Fixed installation recovery requires a shared macOS personal profile');
    const unlock=acquire(path.join(root(c),'supervisor.lock'));
    try {
      const report=verifyReport(path.resolve(options.report));
      verifyUpgradeSnapshot(c,report);check(report.state==='checked','Build checks are required');
      const release=releaseDescriptor(report.directory), state=journal(c).read();
      for(const r of [state.good,state.selected,release]) {
        const observed=snapshot(c,r);
        check(!observed.unknown&&!observed.pid&&!hasLaunchRunner(c,r),'Stop the verified application normally before filesystem recovery');
      }
      assertFixedAppStopped(c.runtime.personalApp);
      const runtime=read(path.join(report.directory,'apps/desktop/resources/personal-native.json')).runtime;
      const pending=read(c.runtime.personalApp+'.personal-transition.json');
      check(runtime&&pending.next?.key===runtime.key&&pending.next?.digest===runtime.digest,'Recovery build does not match the recorded installation transition');
      installFixedRuntime(runtime,c.runtime.personalApp,{verifySignature:verifyDeveloperSignature,isRunning:assertFixedAppStopped,registry:appRegistry()});
      console.log(JSON.stringify({installed:true,started:false,journalChanged:false,next:'Inspect auto-status before choosing a checked activation or compatible recovery'}));return;
    } finally {unlock();}
  }
  if(command==='registry-clean') {
    check(process.platform==='darwin','LaunchServices repair requires macOS');
    const app=c.runtime.personalApp, installed=read(app+'.personal-install.json'), id=installed.inputs?.bundleId;
    check(/^app\.cindy\.personal\.[a-f0-9]{16}$/.test(id),'Not a managed personal Bundle ID');
    check(treeIdentity(app)===installed.digest,'Installed app changed; inspect before registry repair');
    const stateRoot=fs.realpathSync(c.runtime.stateDir), appParent=fs.realpathSync(path.dirname(app));
    const retiredPrefix='.'+path.basename(app)+'.previous-';
    const extId=`${id}.agent-activity`, expectedExtensions=appExtensions(app);
    const result=reconcileRegistrations(app,{paths:registeredApps(id),
      extensionPaths:registeredExtensions(extId),
      managed:copy=>copy.startsWith(stateRoot+path.sep) || (path.dirname(copy)===appParent && path.basename(copy).startsWith(retiredPrefix)),
      verify:copy=>verifyDeveloperSignature(copy,installed.signingIdentity),
      isRunning:copy=>{try{return assertFixedAppStopped(copy);}catch{return true;}},
      sameBundle:copy=>{
        const p=spawnSync('/usr/libexec/PlistBuddy',['-c','Print :CFBundleIdentifier',path.join(copy,'Contents/Info.plist')],{encoding:'utf8'});
        return p.status===0&&p.stdout.trim()===id;
      }});
    try {
      result.remaining=registeredApps(id);
      result.remainingExtensions=registeredExtensions(extId);
    } catch(error) { result.remaining=[];result.remainingExtensions=[];result.verificationError=error.message;result.ok=false; }
    result.ok=result.ok&&result.remaining.length===1&&result.remaining[0]===app&&extensionsMatch(result.remainingExtensions,expectedExtensions);
    if(result.ok && installed.registrationPending) { delete installed.registrationPending; durableWrite(app+'.personal-install.json',installed); }
    console.log(JSON.stringify(result,null,2));if(!result.ok)process.exitCode=1;return;
  }
  if(command==='supervisor-release') {
    check(c.automatic.enabled!==true,'Disable automatic switching before releasing supervision');
    const state=journal(c).read(), observed=snapshot(c,state.good), pid=Number(options['expected-pid']);
    check(state.phase==='stable' && !observed.unknown && observed.ready && observed.pid===pid,'Confirmed instance changed; no handoff');
    console.log(JSON.stringify(await requestSupervisorRelease(path.join(root(c),'supervisor.lock'),pid)));return;
  }
  if (command === 'auto-recover') {
    const unlock = acquire(path.join(root(c), 'supervisor.lock'));
    try {
    let stored; try { stored = journal(c).read(); } catch { /* Independent known-good receipt survives journal corruption; restart retains profile exclusivity guards. */ }
    check(!(stored?.phase === 'blocked' && stored.rollbackPolicy === 'manual'), 'Manual upgrade failed; automatic code rollback is not safe');
    if (stored?.failed) { const p = snapshot(c, stored.failed); check(!p.unknown && !p.pid && !hasLaunchRunner(c, stored.failed), 'A failed candidate may still own the data profile'); }
    const good = read(path.join(root(c), 'known-good.json'));
    check(good.rollbackSafe !== false, 'Recovery compatibility is unverified after a manual upgrade');
    check(good.verified === true, 'No verified recovery release'); verifyRelease(good);
    const p = snapshot(c, good); check(!p.unknown && !p.pid && !hasLaunchRunner(c, good), 'Recovery version is already running or its identity is unknown');
    const launched = start(c, good);
    try { await waitReady(c, good, launched, c.runtime.dataDir, good.monitorProtocol === 1); }
    catch (e) { await stopLaunch(c, good, launched); throw e; }
    // Preserve the old evidence, repair a blocked/corrupt journal only after observed recovery,
    // and quarantine any pending candidate so manual rescue cannot immediately retry it.
    const store = journal(c), rejected = stored?.rejected || [];
    if (fs.existsSync(store.file)) fs.copyFileSync(store.file, `${store.file}.recovered-${randomUUID()}`, fs.constants.COPYFILE_EXCL);
    const pendingFile = path.join(root(c), 'candidate.json');
    if (fs.existsSync(pendingFile)) fs.renameSync(pendingFile, `${pendingFile}.recovered-${randomUUID()}`);
    durableWrite(store.file, { version: 1, phase: 'stable', selected: good, good, previous: stored?.previous || null, rejected, generation: null });
    status(c, 'recovery-started', { id: good.id }); return;
    } finally { unlock(); }
  }
  if (command === 'auto-status') {
    const result = { enabled: c.automatic.enabled === true };
    for (const name of ['status', 'journal', 'candidate']) {
      const file = path.join(root(c), name + '.json'); if (fs.existsSync(file)) result[name] = read(file);
    }
    const launches = path.join(root(c), 'launches');
    result.localPluginUpdates = [];
    for (const generation of fs.existsSync(launches) ? fs.readdirSync(launches) : []) {
      if (!/^[a-f0-9-]{36}$/.test(generation)) continue;
      const directory = path.join(launches, generation);
      const reportFile = path.join(directory, 'plugins-result.json');
      const requestFile = path.join(directory, 'plugins-request.json');
      if (fs.existsSync(reportFile)) result.localPluginUpdates.push({ directory, ...read(reportFile) });
      else if (fs.existsSync(requestFile)) {
        const request = read(requestFile);
        result.localPluginUpdates.push({ directory, generation, pid: request.pid,
          phase: request.expiresAt < Date.now() ? 'deferred-expired' : 'pending', expiresAt: request.expiresAt });
      }
    }
    console.log(JSON.stringify(result, null, 2)); return;
  }
  throw new Error('Unknown automatic command');
}

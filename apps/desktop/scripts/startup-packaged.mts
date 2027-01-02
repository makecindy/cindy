import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, rmSync, statSync, writeFileSync,
} from 'node:fs';
import { rm } from 'node:fs/promises';
import { createServer, type AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { inspect, parseArgs } from 'node:util';
import { chromium, type Browser, type Page } from 'playwright-core';
import { isolatedEnv } from '../../../scripts/shared/packaged-env.mts';
import {
  buildDesktopLaunchArgs,
  buildManagedHostEnv,
  hasStartupPersistenceCookie,
  readVerifiedHostEndpoint,
  requestControlledBundledHostStop,
  resolveBundledHostPaths,
  STARTUP_PERSISTENCE_COOKIE,
  verifyHostHealth,
  writeDisabledHardwareAccelerationPolicy,
  type HostIdentityExpectation,
  type VerifiedHostEndpoint,
} from './ci/managed-host-startup.mts';
import { packagedDesktopLayout } from './ci/package-lib.mjs';
import { startupEnv } from './ci/startup-host.mjs';

type Expected = 'login' | 'workspace' | 'host-client';

type RunningBundledHost = {
  child: ChildProcess;
  outputFile: string;
  endpoint?: VerifiedHostEndpoint;
  token?: string;
  expected: HostIdentityExpectation;
  died: Promise<never>;
  markStopping: () => void;
};

const desktopRoot = fileURLToPath(new URL('..', import.meta.url));
const { values } = parseArgs({
  options: {
    platform: { type: 'string', default: process.platform },
    arch: { type: 'string', default: process.arch },
    'app-name': { type: 'string', default: 'Cindy' },
    'out-dir': { type: 'string' },
    evidence: { type: 'string' },
    report: { type: 'string' },
    'disable-sandbox': { type: 'boolean', default: false },
    'timeout-seconds': { type: 'string', default: '120' },
    'total-seconds': { type: 'string', default: '300' },
    'managed-host': { type: 'boolean', default: false },
    region: { type: 'string' },
    'expected-version': { type: 'string' },
    'expected-commit': { type: 'string' },
  },
});
const platform = values.platform as NodeJS.Platform;
const managedHost = values['managed-host'];
const timeoutMs = Number(values['timeout-seconds']) * 1000;
assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, '--timeout-seconds must be a positive number');
const totalMs = Number(values['total-seconds']) * 1000;
assert.ok(Number.isFinite(totalMs) && totalMs > 0, '--total-seconds must be a positive number');
assert.equal(platform, process.platform, 'The packaged app must run on its own platform');

if (managedHost) {
  assert.ok(values.region === 'cn' || values.region === 'global', '--managed-host requires --region=cn|global');
  assert.ok(typeof values['expected-version'] === 'string' && /^\d+\.\d+\.\d+$/.test(values['expected-version']),
    '--managed-host requires --expected-version=x.y.z');
  assert.ok(typeof values['expected-commit'] === 'string' && /^[a-f0-9]{40}$/.test(values['expected-commit']),
    '--managed-host requires a 40-char --expected-commit');
}

const packagedDir = path.resolve(values['out-dir'] ?? path.join(desktopRoot, 'out', `${values['app-name']}-${platform}-${values.arch}`));
const layout = packagedDesktopLayout(platform, values['app-name']);
const packagedExecutable = path.join(packagedDir, ...layout.executable.split('/'));
assert.ok(statSync(packagedExecutable, { throwIfNoEntry: false })?.isFile(), `Packaged executable not found: ${packagedExecutable}`);

const runRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-')));
const evidence = path.resolve(values.evidence ?? path.join(runRoot, 'evidence'));
const profile = path.join(runRoot, 'profile');
const home = path.join(runRoot, 'home');
const env = startupEnv(isolatedEnv(home), { home, platform, disableSandbox: values['disable-sandbox'] });
for (const directory of [
  evidence,
  home,
  ...(managedHost ? [] : [path.join(profile, 'claude-code')]),
  ...(platform === 'darwin' ? [path.join(home, 'Library', 'Application Support')] : []),
  ...(platform === 'win32' ? [env.APPDATA!, env.LOCALAPPDATA!] : []),
]) mkdirSync(directory, { recursive: true });

function launchableBundle() {
  if (platform !== 'darwin') return { root: packagedDir, executable: packagedExecutable };
  const applications = path.join(runRoot, 'Applications');
  mkdirSync(applications);
  execFileSync('ditto', [path.join(packagedDir, layout.app), path.join(applications, layout.app)]);
  return { root: applications, executable: path.join(applications, ...layout.executable.split('/')) };
}

async function freePort() {
  const server = createServer().listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address() as AddressInfo;
  await new Promise<void>((resolve, reject) => server.close(error => error ? reject(error) : resolve()));
  return port;
}

async function poll<T>(what: string, deadline: number, read: () => Promise<T | undefined>): Promise<T> {
  let lastError: unknown;
  while (Date.now() < deadline) {
    try {
      const value = await read();
      if (value !== undefined) return value;
    } catch (error) {
      lastError = error;
    }
    await delay(250, undefined, { ref: false });
  }
  const summary = lastError instanceof Error ? ` (${lastError.message.split('\n')[0]})` : '';
  throw new Error(`${what} did not appear within ${timeoutMs / 1000}s${summary}`, { cause: lastError });
}

const warn = (what: string) => (error: unknown) => console.warn(`[startup] ${what}`, error);

let running: ChildProcess | undefined;
let runningHost: RunningBundledHost | undefined;

async function stop(child: ChildProcess) {
  if (child.exitCode !== null || child.signalCode !== null) return;
  const exited = once(child, 'exit');
  if (platform === 'win32') {
    const { status, stderr, error } = spawnSync('taskkill', ['/PID', String(child.pid), '/T', '/F'], { encoding: 'utf8' });
    if (status !== 0) console.warn(`[startup] taskkill reported ${status ?? error?.message}: ${stderr?.trim()}`);
  } else child.kill('SIGTERM');
  if (await Promise.race([exited.then(() => true), delay(15_000, false, { ref: false })])) return;
  child.kill('SIGKILL');
  await exited;
}

async function stopBundledHost(host: RunningBundledHost) {
  host.markStopping();
  if (host.child.exitCode !== null || host.child.signalCode !== null) return;
  if (host.endpoint && host.token) {
    const exited = once(host.child, 'exit');
    const requested = await requestControlledBundledHostStop(host.endpoint, host.token);
    if (requested && await Promise.race([exited.then(() => true), delay(15_000, false, { ref: false })])) {
      return;
    }
  }
  await stop(host.child);
}

const tail = (file: string, lines: number) =>
  existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n') : '(missing)';

const composer = '[role="textbox"], textarea';
const startupCover = '[data-testid="splash-root"]';

async function startBundledHost(bundleRoot: string): Promise<{ host: RunningBundledHost; startedMs: number }> {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const { nodeBinary, hostEntry } = resolveBundledHostPaths(bundleRoot, layout, platform);
  const outputFile = path.join(evidence, 'host.log');
  const output = openSync(outputFile, 'w');
  const hostEnv = buildManagedHostEnv(env, {
    profile,
    home,
    region: values.region!,
    platform,
  });
  const child = spawn(nodeBinary, [hostEntry, 'serve'], {
    cwd: runRoot,
    env: hostEnv,
    stdio: ['ignore', output, output],
  });
  closeSync(output);
  let stopping = false;
  const died = new Promise<never>((_resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (!stopping) {
        reject(new Error(`The bundled Host exited unexpectedly (${signal ?? `code ${code}`}) after ${Date.now() - startedAt}ms`));
      }
    });
  });
  died.catch(() => {});
  const hostPid = child.pid;
  assert.ok(typeof hostPid === 'number' && hostPid > 0, 'Bundled Host failed to obtain a process id');
  const expected: HostIdentityExpectation = {
    pid: hostPid,
    region: values.region!,
    version: values['expected-version']!,
    commit: values['expected-commit']!,
  };
  const host: RunningBundledHost = {
    child,
    outputFile,
    expected,
    died,
    markStopping: () => { stopping = true; },
  };
  runningHost = host;
  const alive = <T,>(work: Promise<T>) => Promise.race([work, died]);
  try {
    const discovered = await alive(poll('The bundled Host endpoint', deadline, async () =>
      readVerifiedHostEndpoint(profile, expected)));
    host.endpoint = discovered.endpoint;
    host.token = discovered.token;
    await alive(poll('The bundled Host health check', deadline, async () => {
      await verifyHostHealth(discovered.endpoint, discovered.token, expected);
      return true;
    }));
    const startedMs = Date.now() - startedAt;
    console.log(`[startup] host: listening and healthy on ${discovered.endpoint.baseUrl} in ${startedMs}ms`);
    return { host, startedMs };
  } catch (error) {
    console.error(`[startup] --- host output ---\n${tail(outputFile, 60)}`);
    throw new Error(`host: ${(error as Error).message}`, { cause: error });
  }
}

async function verifyLaunch(
  executable: string,
  step: string,
  expected: Expected,
  host?: RunningBundledHost,
  cookieCheck?: 'seed' | 'verify',
) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const port = await freePort();
  const outputFile = path.join(evidence, `${step}.log`);
  const output = openSync(outputFile, 'w');
  const launchEnv: NodeJS.ProcessEnv =
    expected === 'host-client' && host?.endpoint
      ? {
          ...env,
          CINDY_HOST_API: host.endpoint.baseUrl,
          CINDY_HOST_INSTANCE: host.endpoint.instanceId,
        }
      : env;
  const child = spawn(executable, buildDesktopLaunchArgs({ platform, profile, port }), {
    cwd: runRoot,
    env: launchEnv,
    stdio: ['ignore', output, output],
  });
  running = child;
  closeSync(output);
  let browser: Browser | undefined;
  let page: Page | undefined;
  let settled = false;
  const died = new Promise<never>((_resolve, reject) => {
    child.once('error', reject);
    child.once('exit', (code, signal) => {
      if (!settled) reject(new Error(`The app exited during startup (${signal ?? `code ${code}`}) after ${Date.now() - startedAt}ms`));
    });
  });
  died.catch(() => {});
  const alive = <T,>(work: Promise<T>) =>
    host ? Promise.race([work, died, host.died]) : Promise.race([work, died]);
  try {
    const endpoint = await alive(poll('The debugging endpoint', deadline, async () => {
      const response = await fetch(`http://127.0.0.1:${port}/json/version`, { signal: AbortSignal.timeout(2_000) });
      return (await response.json() as { webSocketDebuggerUrl?: string }).webSocketDebuggerUrl;
    }));
    browser = await alive(chromium.connectOverCDP(endpoint, { timeout: Math.max(1, deadline - Date.now()) }));
    const connected = browser;
    page = await alive(poll('The main window', deadline, async () =>
      connected.contexts().flatMap(context => context.pages()).find(candidate => candidate.url().includes('/main_window/index.html'))));
    const main = page;
    const crashed = new Promise<never>((_resolve, reject) => main.once('crash', () => reject(new Error('The main window renderer crashed'))));
    crashed.catch(() => {});
    const onScreen = <T,>(work: Promise<T>) => alive(Promise.race([work, crashed]));
    const skipLogin = main.locator('[data-testid="login-skip-entry"], [data-testid="login-local-mode"]').first();
    const agree = main.locator('[data-testid="login-consent-agree"]');
    if (expected === 'host-client') {
      assert.ok(host?.endpoint && host.token, 'Bundled Host must be running for host-client verification');
      const expectedInstanceId = host.endpoint.instanceId;
      const connection = await onScreen(poll('The Host client connection', deadline, async () => {
        const state = await main.evaluate(() => new Promise<{
          ready: boolean;
          hostClientMode: boolean;
          status?: string;
          instanceId?: string;
        }>((resolve) => {
          const api = (window as unknown as {
            electronAPI?: {
              hostClientMode?: boolean;
              hostConnection?: {
                onStateChanged?: (cb: (next: { status?: string; instanceId?: string }) => void) => (() => void);
              };
            };
          }).electronAPI;
          if (!api) {
            resolve({ ready: false, hostClientMode: false });
            return;
          }
          if (api.hostClientMode !== true || typeof api.hostConnection?.onStateChanged !== 'function') {
            resolve({ ready: true, hostClientMode: Boolean(api.hostClientMode) });
            return;
          }
          let done = false;
          let unsubscribe: (() => void) | undefined;
          const finish = (value: { ready: boolean; hostClientMode: boolean; status?: string; instanceId?: string }) => {
            if (done) return;
            done = true;
            clearTimeout(timer);
            unsubscribe?.();
            resolve(value);
          };
          const timer = setTimeout(() => finish({ ready: true, hostClientMode: true }), 1_000);
          unsubscribe = api.hostConnection.onStateChanged((next) => {
            if (next && typeof next.status === 'string') {
              finish({ ready: true, hostClientMode: true, status: next.status, instanceId: next.instanceId });
            }
          });
        }));
        if (!state.ready) return undefined;
        if (!state.hostClientMode) return { ok: false as const, error: 'Desktop did not start in Host client mode' };
        if (state.status === 'authorization-required') return { ok: false as const, error: 'Host rejected Desktop client authorization' };
        if (state.status !== 'connected') return undefined;
        if (state.instanceId !== expectedInstanceId) {
          return {
            ok: false as const,
            error: `Desktop connected to unexpected Host instance ${state.instanceId ?? '(missing)'} (expected ${expectedInstanceId})`,
          };
        }
        return { ok: true as const };
      }));
      if (!connection.ok) throw new Error(connection.error);
      await onScreen(poll('The Host-attached main window', deadline, async () => {
        if (await main.locator(startupCover).count() !== 0) return undefined;
        if (new URL(main.url()).hash.startsWith('#/cc-agent')) {
          return await main.locator(composer).first().isVisible() ? true : undefined;
        }
        return await skipLogin.isVisible() ? true : undefined;
      }));
      await alive(verifyHostHealth(host.endpoint, host.token, host.expected));
      if (cookieCheck === 'seed') {
        await onScreen(main.context().addCookies([{
          ...STARTUP_PERSISTENCE_COOKIE,
          expires: Math.floor(Date.now() / 1000) + 86_400,
        }]));
        const seeded = await onScreen(main.context().cookies(STARTUP_PERSISTENCE_COOKIE.url));
        assert.ok(hasStartupPersistenceCookie(seeded), `Failed to seed persistence cookie in ${step}`);
        await delay(500, undefined, { ref: false });
      } else if (cookieCheck === 'verify') {
        const persisted = await onScreen(main.context().cookies(STARTUP_PERSISTENCE_COOKIE.url));
        assert.ok(
          hasStartupPersistenceCookie(persisted),
          `Persistence cookie ${STARTUP_PERSISTENCE_COOKIE.name} was lost after restart in ${step}`,
        );
      }
    } else {
      if (expected === 'login') {
        await onScreen(poll('The sign-in screen', deadline, async () => await skipLogin.isVisible() || undefined));
        await main.screenshot({ path: path.join(evidence, `${step}-login.png`) });
      }
      await onScreen(poll('The workspace composer', deadline, async () => {
        if (new URL(main.url()).hash.startsWith('#/cc-agent')) {
          if (!await main.locator(composer).first().isVisible()) return undefined;
          assert.equal(await main.locator(startupCover).count(), 0, 'The startup cover is still over the workspace');
          return true;
        }
        if (expected === 'login') {
          if (await agree.isVisible()) await agree.click({ timeout: 2_000 });
          else if (await skipLogin.isEnabled({ timeout: 2_000 })) await skipLogin.click({ timeout: 2_000 });
        }
        return undefined;
      }));
    }
    await main.screenshot({ path: path.join(evidence, `${step}.png`) });
    settled = true;
    const elapsed = Date.now() - startedAt;
    console.log(
      expected === 'host-client'
        ? `[startup] ${step}: opened main window and connected to bundled Host in ${elapsed}ms`
        : `[startup] ${step}: reached the workspace in ${elapsed}ms`,
    );
    return elapsed;
  } catch (error) {
    settled = true;
    await page?.screenshot({ path: path.join(evidence, `${step}-failed.png`), timeout: 5_000 }).catch(warn('could not capture the failed window'));
    console.error(`[startup] last page: ${page?.url() ?? '(none)'}`);
    console.error(`[startup] --- process output ---\n${tail(outputFile, 60)}`);
    if (host) console.error(`[startup] --- host output ---\n${tail(host.outputFile, 60)}`);
    console.error(`[startup] --- main log ---\n${tail(path.join(profile, 'logs', 'current.log'), 60)}`);
    throw new Error(`${step}: ${(error as Error).message}`, { cause: error });
  } finally {
    await browser?.close().catch(warn('could not close the debugging connection'));
    await stop(child);
    if (running === child) running = undefined;
  }
}

setTimeout(async () => {
  console.error(`[startup] FAIL the whole check took longer than ${totalMs / 1000}s; evidence: ${evidence}`);
  if (running) await stop(running).catch(warn('could not stop the app'));
  if (runningHost) await stopBundledHost(runningHost).catch(warn('could not stop the host'));
  process.exit(1);
}, totalMs).unref();

try {
  const bundle = launchableBundle();
  if (managedHost) {
    const firstLaunchMs = await verifyLaunch(bundle.executable, 'first-launch', 'login');
    const gpuPolicyPath = writeDisabledHardwareAccelerationPolicy(profile);
    let hwAccelDisabledLaunchMs: number;
    try {
      hwAccelDisabledLaunchMs = await verifyLaunch(bundle.executable, 'hw-accel-disabled', 'workspace');
    } finally {
      rmSync(gpuPolicyPath, { force: true });
    }
    const { host, startedMs: hostStartMs } = await startBundledHost(bundle.root);
    let relaunchMs: number;
    let relaunchPersist1Ms: number;
    let relaunchPersist2Ms: number;
    try {
      relaunchMs = await verifyLaunch(bundle.executable, 'relaunch', 'host-client', host, 'seed');
      relaunchPersist1Ms = await verifyLaunch(bundle.executable, 'relaunch-persist-1', 'host-client', host, 'verify');
      relaunchPersist2Ms = await verifyLaunch(bundle.executable, 'relaunch-persist-2', 'host-client', host, 'verify');
    } finally {
      await stopBundledHost(host);
      if (runningHost === host) runningHost = undefined;
    }
    if (values.report) {
      writeFileSync(values.report, JSON.stringify({
        firstLaunchMs,
        hwAccelDisabledLaunchMs,
        hostStartMs,
        relaunchMs,
        relaunchPersist1Ms,
        relaunchPersist2Ms,
        managedHostMode: 'bundled-host-attach',
      }));
    }
    console.log('[startup] PASS: the managed-Host packaged app reaches the workspace (with and without hardware acceleration), starts its bundled Host, and preserves cookies across two Host-attached restarts');
  } else {
    const firstLaunchMs = await verifyLaunch(bundle.executable, 'first-launch', 'login');
    const relaunchMs = await verifyLaunch(bundle.executable, 'relaunch', 'workspace');
    if (values.report) writeFileSync(values.report, JSON.stringify({ firstLaunchMs, relaunchMs }));
    console.log('[startup] PASS: the packaged app starts, reaches the workspace and restarts on the same profile');
  }
} catch (error) {
  process.exitCode = 1;
  console.error(`[startup] FAIL ${(error as Error).message}`);
  console.error(inspect(error, { depth: null }));
} finally {
  if (runningHost) {
    await stopBundledHost(runningHost).catch(warn('could not stop the host'));
    runningHost = undefined;
  }
  if (evidence.startsWith(runRoot) && process.exitCode) console.error(`[startup] evidence: ${evidence}`);
  else {
    await rm(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
      .catch(warn(`could not remove ${runRoot}`));
  }
}

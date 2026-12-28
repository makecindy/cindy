import assert from 'node:assert/strict';
import { execFileSync, spawn, spawnSync, type ChildProcess } from 'node:child_process';
import { once } from 'node:events';
import {
  closeSync, existsSync, mkdirSync, mkdtempSync, openSync, readFileSync, realpathSync, statSync, writeFileSync,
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
import { packagedDesktopLayout } from './ci/package-lib.mjs';

type Expected = 'login' | 'workspace';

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
  },
});
const platform = values.platform as NodeJS.Platform;
const timeoutMs = Number(values['timeout-seconds']) * 1000;
assert.ok(Number.isFinite(timeoutMs) && timeoutMs > 0, '--timeout-seconds must be a positive number');
const totalMs = Number(values['total-seconds']) * 1000;
assert.ok(Number.isFinite(totalMs) && totalMs > 0, '--total-seconds must be a positive number');
assert.equal(platform, process.platform, 'The packaged app must run on its own platform');

const packagedDir = path.resolve(values['out-dir'] ?? path.join(desktopRoot, 'out', `${values['app-name']}-${platform}-${values.arch}`));
const layout = packagedDesktopLayout(platform, values['app-name']);
const packagedExecutable = path.join(packagedDir, ...layout.executable.split('/'));
assert.ok(statSync(packagedExecutable, { throwIfNoEntry: false })?.isFile(), `Packaged executable not found: ${packagedExecutable}`);

const runRoot = realpathSync(mkdtempSync(path.join(os.tmpdir(), 'cindy-startup-')));
const evidence = path.resolve(values.evidence ?? path.join(runRoot, 'evidence'));
const profile = path.join(runRoot, 'profile');
const home = path.join(runRoot, 'home');
const windowsAppData = {
  APPDATA: path.join(home, 'AppData', 'Roaming'),
  LOCALAPPDATA: path.join(home, 'AppData', 'Local'),
};
for (const directory of [
  evidence, home, path.join(profile, 'claude-code'), ...(platform === 'win32' ? Object.values(windowsAppData) : []),
]) mkdirSync(directory, { recursive: true });

function launchableExecutable() {
  if (platform !== 'darwin') return packagedExecutable;
  const applications = path.join(runRoot, 'Applications');
  mkdirSync(applications);
  execFileSync('ditto', [path.join(packagedDir, layout.app), path.join(applications, layout.app)]);
  return path.join(applications, ...layout.executable.split('/'));
}

function launchEnv() {
  const env: NodeJS.ProcessEnv = { ...isolatedEnv(home), ...(platform === 'win32' ? windowsAppData : {}) };
  for (const key of Object.keys(env)) {
    if (/^(?:XDT_|CINDY_|VITE_|ELECTRON_|APPLE_)|TOKEN|SECRET|PASSWORD|CREDENTIAL|_KEY(?:_|$)/i.test(key)) delete env[key];
  }
  if (values['disable-sandbox']) env.ELECTRON_DISABLE_SANDBOX = '1';
  return env;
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

const tail = (file: string, lines: number) =>
  existsSync(file) ? readFileSync(file, 'utf8').trimEnd().split('\n').slice(-lines).join('\n') : '(missing)';

const composer = '[role="textbox"], textarea';
const startupCover = '[data-testid="splash-root"]';

async function verifyLaunch(executable: string, step: string, expected: Expected) {
  const startedAt = Date.now();
  const deadline = startedAt + timeoutMs;
  const port = await freePort();
  const outputFile = path.join(evidence, `${step}.log`);
  const output = openSync(outputFile, 'w');
  const child = spawn(executable, [
    '--no-protocol-registration', '--use-mock-keychain', `--user-data-dir=${profile}`,
    `--remote-debugging-port=${port}`, '--remote-debugging-address=127.0.0.1', '--enable-logging=stderr',
    '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
    ...(platform === 'linux' ? ['--password-store=basic'] : []),
  ], { cwd: runRoot, env: launchEnv(), stdio: ['ignore', output, output] });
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
  const alive = <T,>(work: Promise<T>) => Promise.race([work, died]);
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
    await main.screenshot({ path: path.join(evidence, `${step}.png`) });
    settled = true;
    const elapsed = Date.now() - startedAt;
    console.log(`[startup] ${step}: reached the workspace in ${elapsed}ms`);
    return elapsed;
  } catch (error) {
    settled = true;
    await page?.screenshot({ path: path.join(evidence, `${step}-failed.png`), timeout: 5_000 }).catch(warn('could not capture the failed window'));
    console.error(`[startup] last page: ${page?.url() ?? '(none)'}`);
    console.error(`[startup] --- process output ---\n${tail(outputFile, 60)}`);
    console.error(`[startup] --- main log ---\n${tail(path.join(profile, 'logs', 'current.log'), 60)}`);
    throw new Error(`${step}: ${(error as Error).message}`, { cause: error });
  } finally {
    await browser?.close().catch(warn('could not close the debugging connection'));
    await stop(child);
  }
}

setTimeout(async () => {
  console.error(`[startup] FAIL the whole check took longer than ${totalMs / 1000}s; evidence: ${evidence}`);
  if (running) await stop(running).catch(warn('could not stop the app'));
  process.exit(1);
}, totalMs).unref();

try {
  const executable = launchableExecutable();
  const firstLaunchMs = await verifyLaunch(executable, 'first-launch', 'login');
  const relaunchMs = await verifyLaunch(executable, 'relaunch', 'workspace');
  if (values.report) writeFileSync(values.report, JSON.stringify({ firstLaunchMs, relaunchMs }));
  console.log('[startup] PASS: the packaged app starts, reaches the workspace and restarts on the same profile');
} catch (error) {
  process.exitCode = 1;
  console.error(`[startup] FAIL ${(error as Error).message}`);
  console.error(inspect(error, { depth: null }));
} finally {
  if (evidence.startsWith(runRoot) && process.exitCode) console.error(`[startup] evidence: ${evidence}`);
  else {
    await rm(runRoot, { recursive: true, force: true, maxRetries: 10, retryDelay: 500 })
      .catch(warn(`could not remove ${runRoot}`));
  }
}

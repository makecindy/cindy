import assert from 'node:assert/strict';
import { execFileSync, spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { closeSync, openSync, watch } from 'node:fs';
import { copyFile, mkdir, readFile, readdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { once } from 'node:events';
import { createServer, type AddressInfo } from 'node:net';
import { BRAND_IDENTITY } from '@cindy/maker-shared/brand-identity';
import { closeAttachedWindow, closeBrowser, DEFAULT_BROWSER_CLOSE_MS, readBrowserProcessPid, type PendingDesktop } from './pending-desktop.ts';
import { chromium } from 'playwright-core';
import { verifyDesktopPackage } from '../../apps/desktop/scripts/desktop-package-ci.mts';
import { listProcesses, readProcessIdentity } from '../../apps/host/scripts/host-package-launch.ts';
import { handoffElectronArgs } from '../shared/desktop-handoff-test.mjs';
import { checkWriterFiles, desktopLaunchPlatformOptions, desktopPackageDest, formatDesktopAttachmentExit, formatDesktopWindowEvidence, isExpectedHostConnection, isPackagedMainRendererUrl, parseDesktopWindowEvidence, samePath, waitForAttachmentStage, writerDescendants, type AttachmentStage } from './window-checks.ts';
import { appendTimeline, assertRunAllowed, fail, until } from './run-dir.mts';

export function windowPreflight(env: NodeJS.ProcessEnv) {
  assertRunAllowed(env);
  if (process.platform === 'linux' && (!env.DISPLAY || !env.DBUS_SESSION_BUS_ADDRESS))
    fail('environment', 'Packaged windows require a display and a private D-Bus session');
  if (process.platform === 'win32') {
    const available = execFileSync('powershell.exe', ['-NoProfile', '-NonInteractive', '-Command',
      '[Environment]::UserInteractive -and ((Get-Process -Id $PID).SessionId -gt 0)'], { encoding: 'utf8', timeout: 10_000 });
    if (available.trim() !== 'True') fail('environment', 'Windows has no interactive desktop');
  }
}

export async function prepareWindow(output: string, runDir: string, commit: string, region: string) {
  const dest = desktopPackageDest(runDir);
  await mkdir(dest);
  const pkg = await verifyDesktopPackage(output, dest, { commit, target: process.platform + '-' + process.arch })
    .catch(() => fail('artifact', 'Desktop package verification failed'));
  if (pkg.index.region !== region) fail('artifact', 'Host and Desktop package regions differ');
  return pkg;
}

export async function launchWindow(pkg: Awaited<ReturnType<typeof prepareWindow>>, runDir: string, env: NodeJS.ProcessEnv,
  host: { baseUrl: string; instanceId: string }, deadline: number, pending: PendingDesktop, signedOut = false) {
  windowPreflight(process.env);
  const profile = path.join(runDir, 'desktop-profile');
  await mkdir(profile, { recursive: true });
  await copyFile(path.join(runDir, 'profile', 'host-api-token'), path.join(profile, 'host-api-token'));
  const reservation = createServer();
  reservation.listen(0, '127.0.0.1');
  await once(reservation, 'listening');
  const port = (reservation.address() as AddressInfo).port;
  await new Promise<void>((resolve, reject) => reservation.close(error => error ? reject(error) : resolve()));
  const observed = new Set<string>();
  const watcher = watch(profile, (_evt, name) => { if (name) observed.add(String(name)); });
  const log = openSync(path.join(runDir, 'desktop.log'), 'a', 0o600);
  const platformLaunch = desktopLaunchPlatformOptions(process.platform, env);
  try {
    return await pending.attach(() => spawn(pkg.executable, ['--no-protocol-registration', '--enable-logging=stderr', '--remote-debugging-port=' + port, '--remote-debugging-address=127.0.0.1',
        '--proxy-server=http://127.0.0.1:9', '--proxy-bypass-list=localhost;127.0.0.1;[::1]',
        ...platformLaunch.args, ...handoffElectronArgs(profile, randomUUID())],
      { env: { ...env, ...platformLaunch.env, CINDY_HOST_API: host.baseUrl, CINDY_HOST_INSTANCE: host.instanceId }, cwd: profile, stdio: ['ignore', log, log] }), connect);
  } catch (error) {
    watcher.close();
    throw error;
  } finally { closeSync(log); }

  async function connect(child: ReturnType<typeof spawn>, setStage: (stage: AttachmentStage) => void) {
    child.once('close', () => watcher.close());
    const closed = new Promise<void>(resolve => child.once('close', () => resolve()));
    const closeInfo = new Promise<{ code: number | null; signal: NodeJS.Signals | null }>((resolve, reject) => {
      child.once('error', reject);
      child.once('close', (code, signal) => resolve({ code, signal }));
    });
    closeInfo.catch(() => {});
    const exit = closeInfo.then(info => info.code);
    exit.catch(() => {});
    const running = async <T,>(stage: AttachmentStage, work: Promise<T>) => {
      setStage(stage);
      return Promise.race([
        work,
        closeInfo.then(info => fail('assertion', formatDesktopAttachmentExit(stage, info))),
      ]);
    };
    const url = await running('cdp', until('loopback window debugging endpoint', deadline, async () => {
      if (child.exitCode !== null || child.signalCode !== null) {
        fail('assertion', formatDesktopAttachmentExit('cdp', { code: child.exitCode, signal: child.signalCode }));
      }
      const base = '127.0.0.1:' + port;
      const version = await fetch('http://' + base + '/json/version', { redirect: 'error', signal: AbortSignal.timeout(1000) }).catch(() => undefined);
      if (!version?.ok) return undefined;
      const endpoint = new URL((await version.json()).webSocketDebuggerUrl);
      assert.ok(endpoint.protocol === 'ws:' && endpoint.host === base && !endpoint.username && !endpoint.password &&
        endpoint.pathname.startsWith('/devtools/browser/'), 'CDP endpoint belongs to the reserved loopback port');
      return endpoint.href;
    }));
    const browser = await chromium.connectOverCDP(url, { timeout: Math.max(1, deadline - Date.now()) });
    try {
      const pid = await readBrowserProcessPid(browser);
      assert.ok(pid && pid === child.pid, 'A1 CDP belongs to the launched Desktop');
      const identity = readProcessIdentity(pid);
      assert.ok(identity && samePath(identity.executable, pkg.executable), 'A1 verified Desktop executable');
      const page = await running('main-renderer', until('packaged main renderer', deadline, () =>
        browser.contexts().flatMap(c => c.pages()).find(page => isPackagedMainRendererUrl(page.url(), pkg.resources))));
      await running('preload-ready', waitForAttachmentStage('preload-ready', 'preload hostClientMode', deadline, timeout =>
        page.waitForFunction(() => !!window.electronAPI?.hostClientMode, undefined, { timeout })));
      await page.evaluate(() => {
        window.attachEvents = [];
        window.electronAPI.terminal.onExit(event => { window.attachTerminalExit = event.id; });
        window.electronAPI.hostConnection.onStateChanged(state => { window.attachConnection = state; });
        window.electronAPI.localDb.messages.onCreated(e => window.attachEvents.push({ type: 'message_created', sessionId: e.sessionId }));
      });
      const connectionHandle = await running('host-connection', waitForAttachmentStage(
        'host-connection',
        signedOut ? 'signed-out Host connection state' : 'Host event stream handshake',
        deadline,
        timeout => page.waitForFunction(
          ({ expectedInstanceId, signedOut: isSignedOut }) => {
            const state = window.attachConnection;
            if (!state) return false;
            if (!isSignedOut) {
              return state.status === 'connected' && state.connection > 0 && state.reason !== 'legacy' ? state : false;
            }
            return expectedInstanceId
              && state.instanceId === expectedInstanceId
              && state.connection > 0
              && state.status !== 'authorization-required'
              ? state
              : false;
          },
          { expectedInstanceId: host.instanceId, signedOut },
          { timeout },
        ),
      ));
      const connectionState = await connectionHandle.jsonValue().finally(() => connectionHandle.dispose().catch(() => {}));
      assert.ok(connectionState && isExpectedHostConnection(connectionState, host.instanceId, signedOut), 'A1 unexpected Host connection state');
      const receipt = { desktopPid: pid, started: identity.started, version: pkg.index.version, exe: pkg.index.entry.executable, cdpPort: port };
      await appendTimeline(runDir, { event: 'attached', ...receipt });
      return { receipt, page, alive: () => child.exitCode === null && child.signalCode === null, async writers(dbPrefix: string) {
        checkWriterFiles([...observed, ...await readdir(profile)], dbPrefix);
        const writers = writerDescendants(pid, listProcesses(pid));
        await appendTimeline(runDir, { event: 'desktop-writer-check', desktopPid: pid, writerPids: writers });
        assert.deepEqual(writers, [], 'A9 Desktop started another writer');
      }, close(closeDeadline = deadline) {
        return closeAttachedWindow({
          pid,
          child,
          exit,
          closed,
          requestQuit: () => page.evaluate(mac => window.electronAPI.windowClose(mac ? undefined : 'quit'), process.platform === 'darwin'),
          browser,
          quitTimeoutMs: Math.max(1, closeDeadline - Date.now()),
          browserCloseMs: Math.min(DEFAULT_BROWSER_CLOSE_MS, Math.max(2000, closeDeadline - Date.now())),
          onCleanExit: async () => {
            checkWriterFiles([...observed, ...await readdir(profile)], BRAND_IDENTITY.dbFilePrefix);
            await appendTimeline(runDir, { event: 'desktop-exited', desktopPid: pid });
          },
        }).finally(() => watcher.close());
      } };
    } catch (error) {
      await closeBrowser(browser, Math.min(DEFAULT_BROWSER_CLOSE_MS, Math.max(2000, deadline - Date.now()))).catch(() => {});
      throw error;
    }
  }
}

export async function collectWindowLogs(runDir: string, baseUrl: string) {
  const logs = path.join(runDir, 'desktop-profile', 'logs');
  const files = (await readdir(logs).catch((error: NodeJS.ErrnoException) => { if (error.code === 'ENOENT') return []; throw error; })).filter(name => /^main-.*\.log$/.test(name));
  const lines = (await Promise.all(files.map(name => readFile(path.join(logs, name), 'utf8')))).join('\n');
  const desktopLog = await readFile(path.join(runDir, 'desktop.log'), 'utf8').catch(() => '');
  const evidence = parseDesktopWindowEvidence(lines, desktopLog, baseUrl);
  await writeFile(path.join(runDir, 'desktop.evidence.log'), formatDesktopWindowEvidence(evidence));
  const hostLog = await readFile(path.join(runDir, 'host.log'), 'utf8');
  const listening = hostLog.includes('cindy-host listening on ' + baseUrl);
  await writeFile(path.join(runDir, 'host.evidence.log'), `listeningOnExpectedLoopback=${listening}\n`);
  return { listening, ...evidence };
}

export async function checkWindowLog(runDir: string, baseUrl: string) {
  const { listening, attached, refused, localWriter } = await collectWindowLogs(runDir, baseUrl);
  assert.ok(listening && attached, 'A1 missing Host or packaged window attachment log');
  assert.ok(refused, 'A7 missing pinned-instance refusal');
  assert.ok(!localWriter, 'A9 Desktop writer started');
}

export type PackagedWindow = Awaited<ReturnType<typeof launchWindow>>;
declare const window: import('./renderer.ts').Renderer;

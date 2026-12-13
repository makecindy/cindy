import assert from 'node:assert/strict';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { chromium } from 'playwright-core';
import { DriverError, until } from '../run-dir.mts';
import type { Renderer } from '../renderer.ts';
import type { Candidate, UpgradeHost, WindowObservation } from './handoff.ts';
import { observeMacSuccessor } from './mac-observers.ts';

declare const window: Renderer & { electronAPI: Renderer['electronAPI'] & { appVersion: string } };
type Reader = Parameters<typeof observeMacSuccessor>[2];
export function isMainDocument(url: string, document: string) {
  return url === document || url.startsWith(document + '#/');
}

export function checkLiveWindow(observed: { version: string; owner: string | null; client: boolean }, build: Candidate, host: UpgradeHost) {
  assert.equal(observed.version, build.version, 'unexpected running app version');
  assert.ok(observed.client && observed.owner === host.owner, 'wrong renderer mode or owner');
}

export async function waitForMacMainPage<T>(deadline: number, read: () => T | undefined) {
  try {
    return await until('main renderer', deadline, read);
  } catch (error) {
    if (error instanceof DriverError && error.kind === 'deadline') throw Error('window-not-ready');
    throw error;
  }
}

export async function readMacRenderer(build: Candidate, host: UpgradeHost, oldPid: number,
  launch: { pid: number; inspectorPort: number; birth: string }, deadline: number, reader: Reader,
  publish: (marker: string) => Promise<void>, subscription: (pid: number) => Promise<{ protocol: number; seq: number; instance: string; generation: number }>) {
  const { pid, inspectorPort, birth } = launch;
  assert.ok(Number.isInteger(inspectorPort) && inspectorPort > 0 && inspectorPort < 65536);
  const base = '127.0.0.1:' + inspectorPort;
  const response = await fetch('http://' + base + '/json/version', { redirect: 'error', signal: AbortSignal.timeout(5000) });
  assert.equal(response.status, 200);
  const ws = new URL((await response.json()).webSocketDebuggerUrl);
  assert.ok(ws.protocol === 'ws:' && ws.host === base && !ws.username && !ws.password && ws.pathname.startsWith('/devtools/browser/'));
  const browser = await chromium.connectOverCDP(ws.href, { timeout: Math.max(1, deadline - Date.now()) });
  try {
    const session = await browser.newBrowserCDPSession();
    const processes = await session.send('SystemInfo.getProcessInfo');
    assert.equal(processes.processInfo.find(p => p.type === 'browser')?.id, pid, 'inspector not owned by LaunchServices PID');
    const document = pathToFileURL(path.join(build.bundle, 'Contents/Resources/app.asar/.vite/renderer/main_window/index.html')).href;
    const page = await waitForMacMainPage(deadline, () => browser.contexts().flatMap(c => c.pages()).find(p => isMainDocument(p.url(), document)));
    const live = await page.evaluate(async () => ({ version: window.electronAPI.appVersion,
      client: window.electronAPI.hostClientMode, owner: (await window.electronAPI.authInitialize()).dataOwnerId }));
    checkLiveWindow(live, build, host);
    const ax = await observeMacSuccessor({ ...build, pid, started: birth, oldPid }, publish, reader);
    assert.equal(ax.status, 'observed', 'main window identity or fresh marker missing');
    const sub = await subscription(pid);
    assert.ok(sub.instance === host.instance && sub.generation === host.generation && sub.protocol === 2 && Number.isSafeInteger(sub.seq) && sub.seq >= 0);
    const record: WindowObservation = { ...build, version: live.version, pid, started: birth, rendererPidOwner: pid,
      host, clientMode: live.client, protocol: sub.protocol, attachedSeq: sub.seq };
    return { record, page, disconnect: () => browser.close() };
  } catch (error) { await browser.close().catch(() => {}); throw error; }
}

import assert from 'node:assert/strict';
import type { ChildProcess } from 'node:child_process';
import { DriverError, fail } from './run-dir.mts';
import { formatDesktopAttachmentExit, type AttachmentStage } from './window-checks.ts';

export type ReapTimeouts = { termMs?: number; killMs?: number };
export type ReapableChild = Pick<ChildProcess, 'pid' | 'exitCode' | 'signalCode' | 'kill'> & Partial<Pick<ChildProcess, 'once' | 'off'>>;

function isChildAlive(child: Pick<ChildProcess, 'exitCode' | 'signalCode'>) {
  return child.exitCode === null && child.signalCode === null;
}

function waitForChildClose(child: ReapableChild, closed: Promise<unknown>, ms: number) {
  if (!isChildAlive(child)) return Promise.resolve(true);
  let timer: ReturnType<typeof setTimeout>;
  let settled = false;
  return new Promise<boolean>(resolve => {
    const finish = (done: boolean) => {
      if (settled) return;
      settled = true;
      clearTimeout(timer);
      child.off?.('close', onClose);
      resolve(done);
    };
    const onClose = () => {
      if (!isChildAlive(child)) finish(true);
    };
    child.once?.('close', onClose);
    void closed.then(
      () => { if (!isChildAlive(child)) finish(true); },
      () => { if (!isChildAlive(child)) finish(true); },
    );
    timer = setTimeout(() => finish(!isChildAlive(child)), Math.max(1, ms));
  });
}

export async function reapChild(child: ReapableChild, closed: Promise<unknown>, timeouts: ReapTimeouts = {}) {
  if (!isChildAlive(child)) return;
  if (child.pid) child.kill('SIGTERM');
  if (!await waitForChildClose(child, closed, timeouts.termMs ?? 2000)) {
    if (child.pid && isChildAlive(child)) child.kill('SIGKILL');
    if (!await waitForChildClose(child, closed, timeouts.killMs ?? 3000)) fail('cleanup', `Failed to reap spawned Desktop PID ${child.pid}`);
  }
}

export const DEFAULT_BROWSER_CLOSE_MS = 35_000;

export interface BrowserCdpSession {
  send(method: 'SystemInfo.getProcessInfo'): Promise<{ processInfo: { type: string; id: number }[] }>;
  detach(): Promise<unknown>;
}

export async function readBrowserProcessPid(browser: { newBrowserCDPSession(): Promise<BrowserCdpSession> }) {
  const session = await browser.newBrowserCDPSession();
  try {
    const system = await session.send('SystemInfo.getProcessInfo');
    return system.processInfo.find(p => p.type === 'browser')?.id;
  } finally {
    await session.detach().catch(() => {});
  }
}

export async function closeBrowser(browser: { close(): Promise<unknown> }, ms = DEFAULT_BROWSER_CLOSE_MS) {
  let timer: ReturnType<typeof setTimeout>;
  const close = Promise.resolve().then(() => browser.close());
  close.catch(() => {});
  const timeout = new Promise<never>((_, reject) => {
    timer = setTimeout(() => reject(new DriverError('cleanup', 'Timed out closing Desktop CDP connection')), Math.max(1, ms));
  });
  try {
    await Promise.race([close, timeout]);
  } finally {
    clearTimeout(timer!);
  }
}

export interface AttachedWindowClose {
  pid: number;
  child: ReapableChild;
  exit: Promise<number | null>;
  closed?: Promise<unknown>;
  requestQuit: () => Promise<unknown>;
  browser: { close(): Promise<unknown> };
  quitTimeoutMs: number;
  reapTimeouts?: ReapTimeouts;
  browserCloseMs?: number;
  onCleanExit?: () => Promise<void>;
}

export async function closeAttachedWindow(input: AttachedWindowClose) {
  const { pid, child, exit, requestQuit, browser, quitTimeoutMs, reapTimeouts, browserCloseMs = DEFAULT_BROWSER_CLOSE_MS, onCleanExit } = input;
  const closed = input.closed ?? new Promise<void>(() => {});
  const cleanExit = exit.then(code => {
    assert.equal(code, 0, 'Desktop exited cleanly');
    return code;
  });
  cleanExit.catch(() => {});
  let failed = false;
  let failure: unknown;
  try {
    if (isChildAlive(child)) {
      const quit = Promise.resolve().then(requestQuit).catch(error => {
        if (/target.*closed|context was destroyed/i.test(String(error))) return;
        throw error;
      });
      quit.catch(() => {});
      let timer: ReturnType<typeof setTimeout>;
      const timeout = new Promise<never>((_, reject) => {
        timer = setTimeout(() => reject(new DriverError('cleanup', `Desktop PID ${pid} did not exit after the quit request`)), Math.max(1, quitTimeoutMs));
      });
      try {
        await Promise.race([Promise.all([cleanExit, quit]), timeout]);
      } finally {
        clearTimeout(timer!);
      }
    } else {
      await cleanExit;
    }
  } catch (error) {
    failed = true;
    failure = error;
  }
  let browserFailed = false;
  let browserError: unknown;
  try {
    if (failed) {
      await reapChild(child, closed, reapTimeouts).catch(reapError => {
        if (failure instanceof Error && failure.cause === undefined) failure.cause = reapError;
      });
    }
  } finally {
    await closeBrowser(browser, browserCloseMs).catch(error => {
      browserFailed = true;
      browserError = error;
    });
  }
  if (failed) throw failure;
  if (browserFailed) throw browserError;
  if (onCleanExit) await onCleanExit();
  return { desktopPid: pid, exited: true };
}

export class PendingDesktop {
  private stopping = false;
  private pending?: { child: ChildProcess; closed: Promise<void> };

  async attach<T>(
    launch: () => ChildProcess,
    connect: (child: ChildProcess, setStage: (stage: AttachmentStage) => void) => Promise<T>,
  ) {
    if (this.stopping) fail('cleanup', 'Driver has stopped accepting Desktop attachments');
    if (this.pending) fail('cleanup', 'Previous Desktop attachment still owns a child');
    const child = launch();
    let stage: AttachmentStage | undefined;
    let closeInfo: { code: number | null; signal: NodeJS.Signals | null } = { code: null, signal: null };
    const closed = new Promise<void>(resolve => child.once('close', (code, signal) => {
      closeInfo = { code, signal };
      resolve();
    }));
    this.pending = { child, closed };
    let active = true;
    const exited = closed
      .then(() => new Promise<void>(resolve => setImmediate(resolve)))
      .then(() => active
        ? fail('assertion', formatDesktopAttachmentExit(stage, closeInfo))
        : new Promise<never>(() => {}));
    exited.catch(() => {});
    try {
      const attached = await Promise.race([
        connect(child, next => { stage = next; }),
        exited,
      ]);
      active = false;
      this.pending = undefined;
      return attached;
    } catch (error) {
      active = false;
      await this.reap().catch(reapError => {
        if (error instanceof Error && error.cause === undefined) error.cause = reapError;
      });
      throw error;
    }
  }

  async stop() {
    this.stopping = true;
    await this.reap();
  }

  async reap() {
    const pending = this.pending;
    if (!pending) return;
    await reapChild(pending.child, pending.closed);
    this.pending = undefined;
  }
}

import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_DB_SLIMMING_STARTUP_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import {
  DB_SLIMMING_STARTUP_PROGRESS_CHANGED_CHANNEL as changed,
  type DbSlimmingStartupProgress,
} from '../../../shared/localDbMaintenance.js';
import { createMigrationProgress } from '../../../../../host/src/assembly/migration-progress.js';
import { delegatedHostAuth, readDelegatedWorkspaceMigrationScope } from '../../delegatedHostAuth.js';
import { registerDbSlimmingStartupWindow } from '../dbSlimmingStartupWindow.js';
import { beginDbSlimmingStartupProgress } from '../dbSlimmingStartupState.js';
import type { DbSlimmingRequestRecord } from '../maintenanceStore.js';

function createFakeWebContents() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const mainFrame = { detached: false, send: (channel: string, payload: unknown) => { sent.push({ channel, payload }); } };
  const webContents = {
    mainFrame,
    isDestroyed: () => false,
    on(event: string, fn: (...args: unknown[]) => void) {
      let bucket = listeners.get(event);
      if (!bucket) { bucket = new Set(); listeners.set(event, bucket); }
      bucket.add(fn);
    },
    once(event: string, fn: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => { webContents.off(event, wrapped); fn(...args); };
      webContents.on(event, wrapped);
    },
    off(event: string, fn: (...args: unknown[]) => void) { listeners.get(event)?.delete(fn); },
    emit(event: string, ...args: unknown[]) { for (const fn of [...(listeners.get(event) ?? [])]) fn(...args); },
  };
  return { webContents, mainFrame, sent };
}

type FakeWindow = ReturnType<typeof createFakeWebContents>;

const eventOf = (window: FakeWindow) => ({ sender: window.webContents, senderFrame: window.mainFrame }) as never;

function authState(ownerGeneration: number) {
  return {
    authenticated: true, isAuthenticated: true, user: { id: 'user-db' }, realm: 'global', owner: 'user-db',
    dataOwnerId: 'user-db', mode: 'cloud', canEnterApp: true, ownerGeneration, isCanary: false,
    deviceId: 'dev-db', hasAccountDeletionReceipt: false, accountDeletionRestored: false, credentialStoreUnavailable: false,
  } as never;
}

function heldRequest(id: string): DbSlimmingRequestRecord {
  const now = Date.now();
  return {
    version: 1, id, ownerId: 'user-db', createdAt: now, scannedAt: now, archivedBeforeMs: now - 1_000,
    archiveAgeMonths: 1, includeActiveTasks: false, deletedTaskCount: 0, archivedTaskCount: 1, messageCount: 4,
    beforeBytes: 1_000_000, backupEnabled: false, phase: 'scheduled',
  };
}

async function startFixture(instanceId: string) {
  const token = `${instanceId}-token`;
  const projection = createMigrationProgress();
  const server = createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.headers.authorization !== `Bearer ${token}` || req.headers['x-cindy-host-instance'] !== instanceId) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'PERMISSION_DENIED' }));
      return;
    }
    void projection.serve(req, res, pathname, () => false);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;
  const main = createFakeWebContents();
  let handler!: (event: unknown) => Promise<DbSlimmingStartupProgress | null>;
  const window = registerDbSlimmingStartupWindow(
    { handle(channel: string, fn: typeof handler) { if (channel === route.desktopChannel) handler = fn; } } as never,
    { baseUrl, token, instanceId },
    () => ({ webContents: main.webContents }) as never,
    readDelegatedWorkspaceMigrationScope,
    () => {},
  );
  return {
    projection,
    main,
    handler,
    window,
    close() {
      projection.finish();
      server.closeAllConnections();
      server.close();
    },
  };
}

const lastPhase = (window: FakeWindow) => (window.sent.at(-1)?.payload as DbSlimmingStartupProgress | null | undefined)?.phase;

describe('registerDbSlimmingStartupWindow', () => {
  const prevAuth = delegatedHostAuth.state;
  afterEach(() => {
    delegatedHostAuth.state = prevAuth;
    vi.restoreAllMocks();
  });

  it('cancels the Host cleanup shown in the original window through the pre-ready channel and leaves other cancels to the proxy', async () => {
    const f = await startFixture('host-db-1');
    const stopped = Promise.withResolvers<void>();
    let job!: ReturnType<typeof beginDbSlimmingStartupProgress>;
    const opening = f.projection.open({ owner: 'user-db', realm: 'global', generation: 3 }, () => true, async () => {
      job = beginDbSlimmingStartupProgress(heldRequest('job-db-1'), Date.now, true);
      job.update({ phase: 'copying', progress: 30, cancellable: true });
      await stopped.promise;
      job.finish();
    });
    delegatedHostAuth.state = authState(3);
    const proxy = vi.fn(async () => ({ cancelled: false }));

    const secondary = createFakeWebContents();
    await expect(f.handler(eventOf(secondary))).rejects.toThrow(/main window/);
    await expect(f.window.cancel(eventOf(secondary), proxy)).resolves.toEqual({ cancelled: false });
    expect(proxy).toHaveBeenCalledTimes(1);

    const snapshot = await f.handler(eventOf(f.main));
    expect(snapshot).toMatchObject({ requestId: 'job-db-1', phase: 'copying', cancellable: true });
    await vi.waitFor(() => { expect(lastPhase(f.main)).toBe('copying'); });

    await expect(f.window.cancel(eventOf(f.main), proxy)).resolves.toEqual({ cancelled: true });
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(job.signal.aborted).toBe(true);
    await vi.waitFor(() => { expect(lastPhase(f.main)).toBe('cancelling'); });

    stopped.resolve();
    await opening;
    await vi.waitFor(() => { expect(f.main.sent.at(-1)).toEqual({ channel: changed, payload: null }); });
    await expect(f.window.cancel(eventOf(f.main), proxy)).resolves.toEqual({ cancelled: false });
    expect(proxy).toHaveBeenCalledTimes(2);
    f.close();
  });

  it('answers a cleanup past its cancel point locally and stops using the Host channel after the owner changes', async () => {
    const f = await startFixture('host-db-2');
    const stopped = Promise.withResolvers<void>();
    let job!: ReturnType<typeof beginDbSlimmingStartupProgress>;
    const opening = f.projection.open({ owner: 'user-db', realm: 'global', generation: 4 }, () => true, async () => {
      job = beginDbSlimmingStartupProgress(heldRequest('job-db-2'), Date.now, false);
      job.update({ phase: 'finalizing', progress: 96, cancellable: false });
      await stopped.promise;
      job.finish();
    });
    delegatedHostAuth.state = authState(4);
    const proxy = vi.fn(async () => ({ cancelled: false }));

    expect(await f.handler(eventOf(f.main))).toMatchObject({ requestId: 'job-db-2', cancellable: false });
    await expect(f.window.cancel(eventOf(f.main), proxy)).resolves.toEqual({ cancelled: false });
    expect(proxy).not.toHaveBeenCalled();
    expect(job.signal.aborted).toBe(false);

    delegatedHostAuth.state = authState(5);
    await vi.waitFor(() => { expect(f.main.sent.at(-1)).toEqual({ channel: changed, payload: null }); });
    await expect(f.window.cancel(eventOf(f.main), proxy)).resolves.toEqual({ cancelled: false });
    expect(proxy).toHaveBeenCalledTimes(1);
    expect(job.signal.aborted).toBe(false);

    stopped.resolve();
    await opening;
    f.close();
  });
});

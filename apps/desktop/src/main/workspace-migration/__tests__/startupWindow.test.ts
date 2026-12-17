import { once } from 'node:events';
import { createServer } from 'node:http';
import type { AddressInfo } from 'node:net';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { HOST_WORKSPACE_MIGRATION_PROGRESS as route } from '@cindy/maker-shared/host-channel-contract';
import {
  WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL,
  type WorkspaceMigrationStartupProgress,
} from '../../../shared/workspaceMigration.js';
import { createMigrationProgress } from '../../../../../host/src/assembly/migration-progress.js';
import { delegatedHostAuth, readDelegatedWorkspaceMigrationScope } from '../../delegatedHostAuth.js';
import { registerWorkspaceMigrationWindow } from '../startupWindow.js';
import { beginWorkspaceMigrationStartupProgress } from '../startupState.js';

function startProgressServer(
  projection: ReturnType<typeof createMigrationProgress>,
  token: string,
  instanceId: string,
) {
  return createServer((req, res) => {
    const pathname = new URL(req.url ?? '/', 'http://127.0.0.1').pathname;
    if (req.headers.authorization !== `Bearer ${token}` || req.headers['x-cindy-host-instance'] !== instanceId) {
      res.writeHead(403, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'PERMISSION_DENIED' }));
      return;
    }
    void projection.serve(req, res, pathname, () => false);
  });
}

function createFakeWebContents() {
  const listeners = new Map<string, Set<(...args: unknown[]) => void>>();
  const sent: Array<{ channel: string; payload: unknown }> = [];
  const mainFrame = {
    detached: false,
    send(channel: string, payload: unknown) {
      sent.push({ channel, payload });
    },
  };
  const webContents = {
    mainFrame,
    isDestroyed: () => false,
    on(event: string, fn: (...args: unknown[]) => void) {
      let bucket = listeners.get(event);
      if (!bucket) {
        bucket = new Set();
        listeners.set(event, bucket);
      }
      bucket.add(fn);
    },
    once(event: string, fn: (...args: unknown[]) => void) {
      const wrapped = (...args: unknown[]) => {
        webContents.off(event, wrapped);
        fn(...args);
      };
      webContents.on(event, wrapped);
    },
    off(event: string, fn: (...args: unknown[]) => void) {
      listeners.get(event)?.delete(fn);
    },
    emit(event: string, ...args: unknown[]) {
      for (const fn of [...(listeners.get(event) ?? [])]) fn(...args);
    },
  };
  return { webContents, mainFrame, sent };
}

describe('registerWorkspaceMigrationWindow', () => {
  const prevAuth = delegatedHostAuth.state;
  afterEach(() => {
    delegatedHostAuth.state = prevAuth;
    vi.restoreAllMocks();
  });

  it('forwards initial snapshot and live SSE progress updates to the main window main frame only', async () => {
    const projection = createMigrationProgress();
    const server = startProgressServer(projection, 'win-token', 'host-win-1');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const stepGate = Promise.withResolvers<void>();
    const doneGate = Promise.withResolvers<void>();
    const opening = projection.open(
      { owner: 'user-win', realm: 'global', generation: 3, ownerRoot: '/tmp/ws-win-owner' },
      () => true,
      async () => {
        const job = beginWorkspaceMigrationStartupProgress('req-win-1', 1, Date.now, '/tmp/ws-win-owner');
        job.update({ phase: 'copying', progress: 25, copiedBytes: 250, totalBytes: 1000 });
        await stepGate.promise;
        job.update({ phase: 'verifying', progress: 80, copiedBytes: 800, totalBytes: 1000 });
        await doneGate.promise;
        job.finish();
      },
    );

    delegatedHostAuth.state = {
      authenticated: true,
      isAuthenticated: true,
      user: { id: 'user-win' },
      realm: 'global',
      owner: 'user-win',
      dataOwnerId: 'user-win',
      mode: 'cloud',
      canEnterApp: true,
      ownerGeneration: 3,
      isCanary: false,
      deviceId: 'dev-win',
      hasAccountDeletionReceipt: false,
      accountDeletionRestored: false,
      credentialStoreUnavailable: false,
    } as never;

    const main = createFakeWebContents();
    const secondary = createFakeWebContents();
    let registeredHandler: ((event: unknown) => Promise<WorkspaceMigrationStartupProgress | null>) | undefined;
    const ipc = {
      handle(channel: string, handler: (event: unknown) => Promise<WorkspaceMigrationStartupProgress | null>) {
        if (channel === route.desktopChannel) registeredHandler = handler;
      },
    };

    registerWorkspaceMigrationWindow(
      ipc as never,
      { baseUrl, token: 'win-token', instanceId: 'host-win-1' },
      () => ({ webContents: main.webContents }) as never,
      readDelegatedWorkspaceMigrationScope,
      () => {},
    );

    expect(registeredHandler).toBeDefined();
    await expect(
      registeredHandler!({ sender: secondary.webContents, senderFrame: secondary.mainFrame }),
    ).rejects.toThrow(/main window/);

    const snapshot = await registeredHandler!({ sender: main.webContents, senderFrame: main.mainFrame });
    expect(snapshot?.requestId).toBe('req-win-1');
    expect(snapshot?.progress).toBe(25);

    await vi.waitFor(() => {
      expect(main.sent.some(msg => msg.channel === WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL && (msg.payload as WorkspaceMigrationStartupProgress | null)?.progress === 25)).toBe(true);
    });

    stepGate.resolve();
    await vi.waitFor(() => {
      expect(main.sent.some(msg => msg.channel === WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL && (msg.payload as WorkspaceMigrationStartupProgress | null)?.phase === 'verifying')).toBe(true);
    });

    doneGate.resolve();
    await opening;

    await vi.waitFor(() => {
      expect(main.sent.at(-1)).toEqual({
        channel: WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL,
        payload: null,
      });
    });

    projection.finish();
    server.closeAllConnections();
    server.close();
  });

  it('invalidates active observer on owner switch and stops forwarding on main-frame navigation', async () => {
    const projection = createMigrationProgress();
    const server = startProgressServer(projection, 'win-token-2', 'host-win-2');
    server.listen(0, '127.0.0.1');
    await once(server, 'listening');
    const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

    const navStep = Promise.withResolvers<void>();
    const navApplied = Promise.withResolvers<void>();
    const doneGate = Promise.withResolvers<void>();
    const opening = projection.open(
      { owner: 'local', realm: null, generation: 5, ownerRoot: '/tmp/ws-local-owner' },
      () => true,
      async () => {
        const job = beginWorkspaceMigrationStartupProgress('req-local-1', 1, Date.now, '/tmp/ws-local-owner');
        job.update({ phase: 'copying', progress: 40, copiedBytes: 400, totalBytes: 1000 });
        await navStep.promise;
        job.update({ phase: 'switching', progress: 90, copiedBytes: 900, totalBytes: 1000 });
        navApplied.resolve();
        await doneGate.promise;
        job.finish();
      },
    );

    const localState = {
      authenticated: false,
      isAuthenticated: false,
      user: null,
      realm: 'cn',
      owner: 'local',
      dataOwnerId: 'local',
      mode: 'local',
      canEnterApp: true,
      ownerGeneration: 5,
      isCanary: false,
      deviceId: 'dev-local',
      hasAccountDeletionReceipt: false,
      accountDeletionRestored: false,
      credentialStoreUnavailable: false,
    };
    delegatedHostAuth.state = localState as never;

    const main = createFakeWebContents();
    let registeredHandler: ((event: unknown) => Promise<WorkspaceMigrationStartupProgress | null>) | undefined;
    const ipc = {
      handle(channel: string, handler: (event: unknown) => Promise<WorkspaceMigrationStartupProgress | null>) {
        if (channel === route.desktopChannel) registeredHandler = handler;
      },
    };

    registerWorkspaceMigrationWindow(
      ipc as never,
      { baseUrl, token: 'win-token-2', instanceId: 'host-win-2' },
      () => ({ webContents: main.webContents }) as never,
      readDelegatedWorkspaceMigrationScope,
      () => {},
    );

    const snapshot = await registeredHandler!({ sender: main.webContents, senderFrame: main.mainFrame });
    expect(snapshot?.requestId).toBe('req-local-1');
    await vi.waitFor(() => {
      expect(main.sent.some(msg => (msg.payload as WorkspaceMigrationStartupProgress | null)?.progress === 40)).toBe(true);
    });

    expect(projection.workspaceBindingCount).toBe(2);
    main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await vi.waitFor(() => {
      expect(projection.workspaceBindingCount).toBe(1);
    });
    const countAfterNav = main.sent.length;
    navStep.resolve();
    await navApplied.promise;
    expect(main.sent.length).toBe(countAfterNav);

    const secondSnapshot = await registeredHandler!({ sender: main.webContents, senderFrame: main.mainFrame });
    expect(secondSnapshot?.progress).toBe(90);
    await vi.waitFor(() => {
      expect(main.sent.some(msg => (msg.payload as WorkspaceMigrationStartupProgress | null)?.progress === 90)).toBe(true);
    });

    delegatedHostAuth.state = {
      ...localState,
      owner: 'other-user',
      dataOwnerId: 'other-user',
      mode: 'cloud',
      ownerGeneration: 6,
    } as never;

    await vi.waitFor(() => {
      expect(main.sent.at(-1)).toEqual({
        channel: WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL,
        payload: null,
      });
    });

    doneGate.resolve();
    await opening;
    projection.finish();
    server.closeAllConnections();
    server.close();
  });
});

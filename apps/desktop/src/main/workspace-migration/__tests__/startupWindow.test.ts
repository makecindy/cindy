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
import { bindDelegatedMigrationAttachmentAuth, delegatedHostAuth, readDelegatedWorkspaceMigrationScope } from '../../delegatedHostAuth.js';
import { registerWorkspaceMigrationWindow } from '../startupWindow.js';
import { beginWorkspaceMigrationStartupProgress } from '../startupState.js';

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

function makeAuthState(overrides: Record<string, unknown>) {
  return {
    authenticated: true, isAuthenticated: true, user: null, realm: 'global', owner: 'user-win',
    dataOwnerId: 'user-win', mode: 'cloud', canEnterApp: true, ownerGeneration: 1, isCanary: false,
    deviceId: 'dev-win', hasAccountDeletionReceipt: false, accountDeletionRestored: false, credentialStoreUnavailable: false,
    ...overrides,
  };
}

async function startFixture(token: string, instanceId: string, attachmentSignal?: () => AbortSignal) {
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
  let handler!: (event: unknown) => Promise<WorkspaceMigrationStartupProgress | null>;
  registerWorkspaceMigrationWindow(
    { handle(channel: string, fn: typeof handler) { if (channel === route.desktopChannel) handler = fn; } } as never,
    { baseUrl, token, instanceId, attachmentSignal },
    () => ({ webContents: main.webContents }) as never,
    readDelegatedWorkspaceMigrationScope,
    () => {},
  );
  return {
    projection,
    main,
    handler,
    close() {
      projection.finish();
      server.closeAllConnections();
      server.close();
    },
  };
}

describe('registerWorkspaceMigrationWindow', () => {
  const prevAuth = delegatedHostAuth.state;
  afterEach(() => {
    delegatedHostAuth.state = prevAuth;
    vi.restoreAllMocks();
  });

  it('forwards initial snapshot and live SSE progress updates to the main window main frame only', async () => {
    const f = await startFixture('win-token', 'host-win-1');
    const stepGate = Promise.withResolvers<void>();
    const doneGate = Promise.withResolvers<void>();
    const opening = f.projection.open(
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
    delegatedHostAuth.state = makeAuthState({ user: { id: 'user-win' }, ownerGeneration: 3 }) as never;

    const secondary = createFakeWebContents();
    expect(f.handler).toBeDefined();
    await expect(f.handler({ sender: secondary.webContents, senderFrame: secondary.mainFrame })).rejects.toThrow(/main window/);

    const snapshot = await f.handler({ sender: f.main.webContents, senderFrame: f.main.mainFrame });
    expect(snapshot?.requestId).toBe('req-win-1');
    expect(snapshot?.progress).toBe(25);
    await vi.waitFor(() => {
      expect(f.main.sent.some(msg => msg.channel === WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL && (msg.payload as WorkspaceMigrationStartupProgress | null)?.progress === 25)).toBe(true);
    });

    stepGate.resolve();
    await vi.waitFor(() => {
      expect(f.main.sent.some(msg => msg.channel === WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL && (msg.payload as WorkspaceMigrationStartupProgress | null)?.phase === 'verifying')).toBe(true);
    });

    doneGate.resolve();
    await opening;
    await vi.waitFor(() => {
      expect(f.main.sent.at(-1)).toEqual({ channel: WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL, payload: null });
    });
    f.close();
  });

  it.each(['authenticated', 'opening', 'revoked'])('handles a delayed migration after snapshot timeout (%s)', async mode => {
    const attachment = new AbortController();
    const client = { instanceId: 'host-win-slow' };
    const f = await startFixture('win-token-slow', client.instanceId, () => attachment.signal);
    const originalTimeout = AbortSignal.timeout.bind(AbortSignal);
    const timeout = vi.spyOn(AbortSignal, 'timeout').mockImplementation(ms =>
      originalTimeout(ms === 5000 ? 5 : ms),
    );
    const clock = vi.spyOn(performance, 'now').mockReturnValue(0);
    delegatedHostAuth.state = mode === 'authenticated'
      ? makeAuthState({ user: { id: 'user-win' }, ownerGeneration: 3 }) as never
      : bindDelegatedMigrationAttachmentAuth(
        makeAuthState({ authenticated: false, isAuthenticated: false, owner: null, dataOwnerId: null,
          mode: 'signed-out', canEnterApp: false, ownerGeneration: 3 }) as never,
        client as never, () => client as never, attachment.signal,
      );

    expect(await f.handler({ sender: f.main.webContents, senderFrame: f.main.mainFrame })).toBeNull();
    timeout.mockRestore();
    clock.mockReturnValue(5500);

    const stepGate = Promise.withResolvers<void>();
    const doneGate = Promise.withResolvers<void>();
    const opening = f.projection.open(
      { owner: 'user-win', realm: 'global', generation: 3, ownerRoot: '/tmp/ws-win-owner' },
      () => true,
      async () => {
        const job = beginWorkspaceMigrationStartupProgress('req-win-slow', 1, Date.now, '/tmp/ws-win-owner');
        job.update({ phase: 'copying', progress: 35, copiedBytes: 350, totalBytes: 1000 });
        await stepGate.promise;
        job.update({ phase: 'verifying', progress: 75, copiedBytes: 750, totalBytes: 1000 });
        await doneGate.promise;
        job.finish();
      },
    );

    await vi.waitFor(() => {
      expect(f.main.sent.some(msg => msg.channel === WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL && (msg.payload as WorkspaceMigrationStartupProgress | null)?.progress === 35)).toBe(true);
    });
    if (mode === 'revoked') {
      attachment.abort();
      expect(f.main.sent.at(-1)).toEqual({ channel: WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL, payload: null });
      const count = f.main.sent.length;
      stepGate.resolve();
      doneGate.resolve();
      await opening;
      expect(f.main.sent).toHaveLength(count);
      f.close();
      return;
    }
    stepGate.resolve();
    await vi.waitFor(() => {
      expect(f.main.sent.some(msg => msg.channel === WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL && (msg.payload as WorkspaceMigrationStartupProgress | null)?.phase === 'verifying')).toBe(true);
    });
    doneGate.resolve();
    await opening;
    await vi.waitFor(() => {
      expect(f.main.sent.at(-1)).toEqual({ channel: WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL, payload: null });
    });
    f.close();
  });

  it('invalidates active observer on owner switch and stops forwarding on main-frame navigation', async () => {
    const f = await startFixture('win-token-2', 'host-win-2');
    const navStep = Promise.withResolvers<void>();
    const navApplied = Promise.withResolvers<void>();
    const doneGate = Promise.withResolvers<void>();
    const opening = f.projection.open(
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
    const localState = makeAuthState({
      authenticated: false, isAuthenticated: false, realm: 'cn', owner: 'local', dataOwnerId: 'local', mode: 'local', ownerGeneration: 5,
    });
    delegatedHostAuth.state = localState as never;

    const snapshot = await f.handler({ sender: f.main.webContents, senderFrame: f.main.mainFrame });
    expect(snapshot?.requestId).toBe('req-local-1');
    await vi.waitFor(() => {
      expect(f.main.sent.some(msg => (msg.payload as WorkspaceMigrationStartupProgress | null)?.progress === 40)).toBe(true);
    });

    expect(f.projection.workspaceBindingCount).toBe(2);
    f.main.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    await vi.waitFor(() => { expect(f.projection.workspaceBindingCount).toBe(1); });
    const countAfterNav = f.main.sent.length;
    navStep.resolve();
    await navApplied.promise;
    expect(f.main.sent.length).toBe(countAfterNav);

    const secondSnapshot = await f.handler({ sender: f.main.webContents, senderFrame: f.main.mainFrame });
    expect(secondSnapshot?.progress).toBe(90);
    await vi.waitFor(() => {
      expect(f.main.sent.some(msg => (msg.payload as WorkspaceMigrationStartupProgress | null)?.progress === 90)).toBe(true);
    });

    delegatedHostAuth.state = { ...localState, owner: 'other-user', dataOwnerId: 'other-user', mode: 'cloud', ownerGeneration: 6 } as never;
    await vi.waitFor(() => {
      expect(f.main.sent.at(-1)).toEqual({ channel: WORKSPACE_MIGRATION_STARTUP_PROGRESS_CHANGED_CHANNEL, payload: null });
    });

    doneGate.resolve();
    await opening;
    f.close();
  });
});

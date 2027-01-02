import fs from 'node:fs';
import path from 'node:path';
import os from 'node:os';
import { EventEmitter } from 'node:events';
import { afterEach, expect, it, vi } from 'vitest';
import Database from 'better-sqlite3';
import { eq } from 'drizzle-orm';
import * as sessionState from '../appSessionState.js';
import * as currentDb from '../localDb/client/current.js';
import { upsertRecentWorkdir } from '../localDb/ipc/recentWorkdirsCore.js';
import { createDbClientForHandle } from '../localDb/client/createDbClientForHandle.js';
import { sessions } from '../localDb/schema.js';
import { createDrizzleProxy } from '../localDb/client/drizzleProxy.js';
import { withSessionRouteLock } from '../localDb/sessionRouteLock.js';
import { createAgentHandoffPendingRegistry } from '../maker-ipc/agentHandoff.js';
import { withLocalProjectContext } from '../mcp-integrations/localProjectContext.js';
import { isIpcErrorCode } from '../../shared/ipc-errors.js';
import { createGhostProductionCallbacks } from '../cindy-brain/__tests__/ghostProductionCallbacksFixture.js';
import { createNativeOAuthCommands, type CredentialLease } from '../stage5CredentialsCore.js';
import { createProjectFromTaskHandlers, type CreateProjectFromTaskDeps } from '../createProjectFromTask.js';
import { requestWindowLocalMode } from '../host-window-adapters/m8LocalModeRequest.js';
import { matchesHostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { isDataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../profile/profileRegistryModel.js';
import { setHostClientMode } from '../host-client-mode.js';
import { configureWorktreeAutoCleanupPolicyStore } from '../worktree/autoCleanupPolicyCore.js';
import { runIdleWorktreeAutoCleanupIfEnabled, scheduleIdleWorktreeAutoCleanupAfterPolicyChange } from '../worktree/idleWorktreeCleanup.js';
import { onWebContentsEvent, onceWebContentsEvent } from '../webContentsEventHubCore.js';

const bind = createGhostProductionCallbacks<{
  loginNativeProvider(event: object, provider: string, key?: string, method?: string): Promise<unknown>;
  captureWindowAction(event: object): CredentialLease;
  nativeOAuth: ReturnType<typeof createNativeOAuthCommands>;
  enter(event: object): Promise<unknown>;
  exit(event: object): Promise<unknown>;
  runProjectFromTask(event: object, action: string, input?: unknown): Promise<unknown>;
  startReadyWorktreeMaintenance(): void;
}>({
  source: new URL('../bootstrap-electron.ts', import.meta.url),
  functions: ['captureWindowAction', 'embeddedDocument', 'embeddedDocumentCurrent', 'loginNativeProvider', 'changeHostMode',
    'runProjectFromTask', 'startReadyWorktreeMaintenance'],
  variables: ['windowDocuments', 'windowOwners', 'sessionLifetime', 'nativeOAuth'],
  callbacks: { enter: ['ipcMain.handle', 'auth:enter-local'], exit: ['ipcMain.handle', 'auth:exit-local'] },
  initialize: 'let stopIdleImMaintenance, stopBotCanonicalRotation;',
});

function fixture(hostClientMode = false, extra: Record<string, unknown> = {}) {
  const sender = Object.assign(new EventEmitter(), { send: vi.fn() });
  const event = { sender, senderFrame: {} };
  const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
  const native = { id: 'fixture-document', signal: new AbortController().signal };
  const authManager = { getActiveAuthRealm: () => 'cn', getAuthState: () => owner,
    waitForSessionInvalidation: vi.fn(), enterLocalMode: vi.fn(), exitLocalMode: vi.fn() };
  const startIdleWorktreeMaintenance = vi.fn();
  const startBotCanonicalRotationMaintenance =
    vi.fn<typeof import('../localDb/ipc/botCanonicalRotationCore.js').startBotCanonicalRotationMaintenance>(() => vi.fn());
  const startWorktreeRecycleMaintenance = vi.fn();
  const mainWindowRef = { isDestroyed: () => false };
  const api = bind({
    hostClientMode, createNativeOAuthCommands, requestWindowLocalMode, localModeHost: undefined, localModeWindow: undefined, authManager,
    onWebContentsEvent, onceWebContentsEvent,
    matchesHostIpcOwnerStamp, isDataOwnerPushStamp, LOCAL_PROFILE_DATA_OWNER_ID,
    isCloudManagementInvocation: () => false, isAppSessionBoundaryPending: () => false,
    projectWindowOwnerStamp: () => owner, assertTrustedAppRendererEvent: vi.fn(),
    getActiveAppSession: () => ({ mode: 'cloud' }), capturePickerDocument: () => native,
    isQuitting: false, mainWindowRef, worktreeMaintenanceReadyWindows: new Set([mainWindowRef]),
    worktreeRuntimeCloseReady: true, getMakerIfReady: () => ({ closeSession: vi.fn() }), tryGetDbClient: () => ({}),
    captureDataOwnerBroadcastScope: () => owner,
    broadcastSessionPatched: vi.fn(),
    broadcastBotProfileChanged: vi.fn(),
    broadcastWorktreeChanged: vi.fn(),
    startIdleWorktreeMaintenance, startBotCanonicalRotationMaintenance, startWorktreeRecycleMaintenance,
    dbClientLog: { warn: vi.fn() },
    MAKER_PUSH: { PROVIDER_OAUTH_PROGRESS: 'progress' }, hasGrokOAuthLogin: () => true,
    ...extra,
  });
  const navigate = () => {
    sender.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
    sender.emit('did-navigate');
  };
  return { api, event, authManager, navigate, startIdleWorktreeMaintenance, startBotCanonicalRotationMaintenance,
    startWorktreeRecycleMaintenance, owner, native };
}

it.each(['navigation', 'account', 'cancel', 'current'])('binds xAI device progress and publication to the original document: %s', async scenario => {
  const write = vi.fn(), broadcast = vi.fn();
  let resume!: () => void;
  const gate = new Promise<void>(resolve => { resume = resolve; });
  let entered!: () => void;
  const ready = new Promise<void>(resolve => { entered = resolve; });
  const f = fixture(false, {
    async runGrokOAuthLogin(opts: { assertCurrent(): void; onDeviceCode(code: object): void }) {
      entered();
      await gate;
      try { opts.onDeviceCode({}); } catch {}
      try { opts.assertCurrent(); write(); } catch {}
      return { ok: true };
    },
    retainProviderPresentationAfterAuthChange: vi.fn(), resetProviderModelAutoRefreshCooldowns: vi.fn(),
    clearXaiSubscriptionUsageSnapshot: vi.fn(), clearXaiDiscoveredModels: vi.fn(), discardXaiModelsDiskCache: vi.fn(),
    clearXaiMediaModels: vi.fn(), clearXaiRateLimitSnapshot: vi.fn(), syncXaiSubscriptionUsageForAuthChange: vi.fn(),
    broadcastXaiAuthStateChanged: broadcast, refreshXaiAfterLogin: vi.fn(),
  });
  const pending = f.api.loginNativeProvider(f.event, 'xai', undefined, 'device');
  await ready;
  const cancel = f.api.nativeOAuth.captureCancel('xai', f.api.captureWindowAction(f.event));
  if (scenario === 'navigation') f.navigate();
  if (scenario === 'account') f.owner.ownerGeneration++;
  if (scenario === 'cancel') cancel();
  resume();
  const result = await pending.catch(() => ({ ok: false }));
  expect(result).toMatchObject({ ok: scenario === 'current' });
  for (const fn of [write, f.event.sender.send, broadcast])
    expect(fn).toHaveBeenCalledTimes(scenario === 'current' ? 1 : 0);
});

it('drops late Claude CLI success after navigation without binding or notifying', async () => {
  const connect = vi.fn(), broadcast = vi.fn();
  const f = fixture(false, {
    beginClaudeCliLogin: () => new AbortController().signal, randomUUID: () => 'request',
    runClaudeCliLogin: async (signal: AbortSignal) => {
      f.navigate();
      expect(signal.aborted).toBe(true);
      return { ok: true };
    },
    connectClaudeNativeLogin: connect, broadcastClaudeAuthStateChanged: broadcast,
  });
  await expect(f.api.loginNativeProvider(f.event, 'claude')).resolves.toMatchObject({ ok: false });
  expect(connect).not.toHaveBeenCalled();
  expect(broadcast).not.toHaveBeenCalled();
});

it.each(['disconnected', 'reconnected', 'superseded'])('confirms a signed-out Host entry when %s', async scenario => {
  const source = { mode: 'signed-out', owner: null, dataOwnerId: null, ownerGeneration: 3,
    isAuthenticated: false, authenticated: false, user: null, canEnterApp: false };
  const local = { ...source, mode: 'local', owner: LOCAL_PROFILE_DATA_OWNER_ID, dataOwnerId: LOCAL_PROFILE_DATA_OWNER_ID,
    ownerGeneration: 4, canEnterApp: true };
  const client = { instanceId: 'instance', request: vi.fn() };
  const apply = vi.fn(async (state: object) => { Object.assign(f.owner, state); });
  const f = fixture(true, {
    localModeHost: { instance: () => client.instanceId, connectedClient: () => undefined, authClient: () => client, apply },
  });
  Object.assign(f.owner, source);
  client.request.mockResolvedValueOnce(source)
    .mockResolvedValueOnce({ instance: 'instance', document: f.native.id, ticket: 'once' })
    .mockImplementationOnce(async () => {
      if (scenario === 'reconnected') Object.assign(f.owner, local);
      return { instance: 'instance', document: 'once', state: local };
    })
    .mockResolvedValueOnce(scenario === 'superseded' ? { ...source, ownerGeneration: 5 } : local);
  const result = f.api.enter(f.event);
  if (scenario === 'superseded') await expect(result).rejects.toThrow('PRECONDITION_FAILED');
  else await expect(result).resolves.toEqual(local);
  expect(client.request.mock.calls.map(([path, body]) => [path, body])).toEqual([
    ['/api/auth/state', null],
    ['/api/auth/enter-local', { window: f.native.id, source: { mode: 'signed-out', dataOwnerId: null, ownerGeneration: 3 } }],
    ['/api/auth/enter-local', { document: 'once' }],
    ...(scenario === 'reconnected' ? [] : [['/api/auth/state', null]]),
  ]);
  if (scenario === 'disconnected') expect(apply).toHaveBeenCalledExactlyOnceWith(local);
  else expect(apply).not.toHaveBeenCalled();
  expect(f.owner).toMatchObject(scenario === 'superseded' ? source : local);
  expect(f.authManager.enterLocalMode).not.toHaveBeenCalled();
});

it.each(['pending', 'generation', 'instance', 'navigation', 'owner', 'unavailable', 'credentials'])(
  'refuses a signed-out Host preflight after %s changes', async fault => {
    const source = { mode: 'signed-out', owner: null, dataOwnerId: null, ownerGeneration: 3,
      isAuthenticated: false, authenticated: false, user: null, canEnterApp: false };
    let instance = 'host';
    const client = { instanceId: instance, request: vi.fn() };
    const apply = vi.fn();
    const f = fixture(true, { localModeHost: { instance: () => instance, connectedClient: () => undefined, authClient: () => client, apply } });
    Object.assign(f.owner, source);
    client.request.mockImplementationOnce(async () => {
      if (fault === 'pending') Object.assign(f.owner, { ownerBoundaryPending: true });
      if (fault === 'instance') instance = 'replacement';
      if (fault === 'navigation') f.event.senderFrame = {};
      if (fault === 'generation') return { ...source, ownerGeneration: 4 };
      if (fault === 'unavailable') return { ...source, hostUnavailable: {} };
      if (fault === 'credentials') return { ...source, credentialStoreUnavailable: true };
      if (fault === 'owner') return { ...source, mode: 'cloud', owner: 'account', dataOwnerId: 'account' };
      return source;
    });
    await expect(f.api.enter(f.event)).rejects.toThrow('PRECONDITION_FAILED');
    expect(client.request).toHaveBeenCalledExactlyOnceWith('/api/auth/state', null, f.native.signal);
    expect(apply).not.toHaveBeenCalled();
    expect(f.authManager.enterLocalMode).not.toHaveBeenCalled();
  },
);

it('requires the Host handoff and exact native mode receipt, with no local fallback', async () => {
  const client = { instanceId: 'instance', request: vi.fn() };
  let attached = false;
  const opened: string[] = [];
  const f = fixture(true, {
    localModeHost: { instance: () => client.instanceId, connectedClient: () => attached ? { ...client } : undefined,
      authClient: () => client, apply: async (auth: object) => { Object.assign(f.owner, auth); } },
    localModeWindow: async (document: { id: string }) => { opened.push(document.id); return { instance: 'instance', stream: 'stream' }; },
  });
  Object.assign(f.owner, { mode: 'cloud' });
  await expect(f.api.enter(f.event)).rejects.toThrow('PRECONDITION_FAILED');
  expect(client.request).not.toHaveBeenCalled();
  attached = true;
  client.request.mockRejectedValueOnce(Error('UNSUPPORTED_CAPABILITY'));
  await expect(f.api.enter(f.event)).rejects.toThrow('UNSUPPORTED_CAPABILITY');
  client.request.mockResolvedValueOnce({ instance: 'instance', document: 'old', ticket: 'ticket-old' });
  await expect(f.api.enter(f.event)).rejects.toThrow('PRECONDITION_FAILED');
  const state = (mode: string, owner: string | null, ownerGeneration: number) => ({ mode, owner, dataOwnerId: owner, ownerGeneration,
    isAuthenticated: false, authenticated: false, user: null, canEnterApp: mode === 'local' });
  const local = state('local', LOCAL_PROFILE_DATA_OWNER_ID, 2);
  const signedOut = state('signed-out', null, 3);
  const cloudSource = { mode: 'cloud', dataOwnerId: 'a', ownerGeneration: 1 };
  client.request.mockResolvedValueOnce({ instance: 'instance', document: f.native.id, ticket: 'ticket-enter' })
    .mockImplementationOnce(async () => {
      Object.assign(f.owner, local);
      attached = false;
      return { instance: 'instance', document: 'ticket-enter', state: local };
    });
  await expect(f.api.enter(f.event)).resolves.toEqual(local);
  attached = true;
  client.request.mockResolvedValueOnce({ instance: 'instance', document: f.native.id, ticket: 'ticket-exit' })
    .mockResolvedValueOnce({ instance: 'instance', document: 'ticket-exit', state: signedOut });
  await expect(f.api.exit(f.event)).resolves.toEqual(signedOut);
  Object.assign(f.owner, signedOut);
  client.request.mockResolvedValueOnce(signedOut)
    .mockResolvedValueOnce({ instance: 'instance', document: f.native.id, ticket: 'ticket-stale' })
    .mockResolvedValueOnce({ instance: 'instance', document: 'ticket-stale', state: local });
  await expect(f.api.enter(f.event)).rejects.toThrow('PRECONDITION_FAILED');
  expect(client.request).toHaveBeenCalledWith('/api/auth/enter-local',
    { window: f.native.id, source: cloudSource, stream: 'stream' }, f.native.signal);
  expect(client.request).toHaveBeenCalledWith('/api/auth/exit-local',
    { window: f.native.id, source: { mode: 'local', dataOwnerId: LOCAL_PROFILE_DATA_OWNER_ID, ownerGeneration: 2 }, stream: 'stream' }, f.native.signal);
  expect(client.request).toHaveBeenCalledWith('/api/auth/enter-local',
    { window: f.native.id, source: { mode: 'signed-out', dataOwnerId: null, ownerGeneration: 3 } }, f.native.signal);
  for (const [action, ticket] of [['enter-local', 'ticket-enter'], ['exit-local', 'ticket-exit'], ['enter-local', 'ticket-stale']])
    expect(client.request).toHaveBeenCalledWith('/api/auth/' + action, { document: ticket }, f.native.signal);
  expect(client.request.mock.calls.some(([, body]) => body?.document === f.native.id)).toBe(false);
  expect(opened).toEqual(Array(4).fill(f.native.id));
  expect(f.authManager.enterLocalMode).not.toHaveBeenCalled();
  expect(f.authManager.exitLocalMode).not.toHaveBeenCalled();
  const embedded = fixture();
  await embedded.api.enter(embedded.event);
  expect(embedded.authManager.waitForSessionInvalidation).toHaveBeenCalledBefore(embedded.authManager.enterLocalMode);
});

it.each(['wait', 'commit', 'current'])('binds embedded local mode entry to the original document: navigation during %s', async scenario => {
  const f = fixture();
  let validate: (() => boolean) | undefined;
  f.authManager.waitForSessionInvalidation.mockImplementation(async () => { if (scenario === 'wait') f.navigate(); });
  f.authManager.enterLocalMode.mockImplementation(async (check?: () => boolean) => {
    validate = check;
    if (scenario === 'commit') f.navigate();
    return { mode: 'local' };
  });
  const result = f.api.enter(f.event);
  if (scenario === 'wait') {
    await expect(result).rejects.toThrow('PRECONDITION_FAILED');
    expect(f.authManager.enterLocalMode).not.toHaveBeenCalled();
    return;
  }
  await expect(result).resolves.toEqual({ mode: 'local' });
  expect(validate?.()).toBe(scenario === 'current');
  f.navigate();
  expect(validate?.()).toBe(false);
});

it('binds embedded local mode exit to the original document', async () => {
  const f = fixture(false, { getActiveAppSession: () => ({ mode: 'local' }) });
  await f.api.exit(f.event);
  const [validate] = f.authManager.exitLocalMode.mock.calls[0] as unknown as [() => boolean];
  expect(validate()).toBe(true);
  f.navigate();
  expect(validate()).toBe(false);
});

it('rejects the previous document’s selected directory before the project lock or creation', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h2-project-'));
  const lock = vi.fn();
  try {
    const handlers = createProjectFromTaskHandlers({
      service: { withTaskLock: lock } as unknown as CreateProjectFromTaskDeps,
      chooseDirectory: async () => root, writeRoot: vi.fn(),
      resolveRoot: async () => ({ path: path.join(root, 'default'), source: 'default', exists: false }),
    });
    const f = fixture(false, { projectFromTaskHandlers: handlers });
    await expect(f.api.runProjectFromTask(f.event, 'chooseParent')).resolves.toBe(root);
    const action = f.api.captureWindowAction(f.event);
    expect(f.api.captureWindowAction(f.event).document).toBe(action.document);
    f.navigate();
    expect(() => action.assertCurrent()).toThrow('PRECONDITION_FAILED');
    await expect(f.api.runProjectFromTask(f.event, 'create', { name: 'stale', parentDir: root, sessionId: 'task' }))
      .rejects.toThrow('INVALID_PARAMS');
    expect(lock).not.toHaveBeenCalled();
    expect(fs.readdirSync(root)).toEqual([]);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

afterEach(() => {
  vi.useRealTimers();
  setHostClientMode(false);
  configureWorktreeAutoCleanupPolicyStore(null);
});

it('prevents client worktree and bot session maintenance even when ready', async () => {
  vi.useFakeTimers();
  const get = vi.fn(() => ({ enabled: true }));
  configureWorktreeAutoCleanupPolicyStore({ get, set: vi.fn() });
  setHostClientMode(true);
  const client = fixture(true);
  const timers = vi.getTimerCount();
  scheduleIdleWorktreeAutoCleanupAfterPolicyChange();
  expect(vi.getTimerCount()).toBe(timers);
  await expect(runIdleWorktreeAutoCleanupIfEnabled()).resolves.toBe(0);
  expect(get).not.toHaveBeenCalled();
  client.api.startReadyWorktreeMaintenance();
  expect(client.startIdleWorktreeMaintenance).not.toHaveBeenCalled();
  expect(client.startBotCanonicalRotationMaintenance).not.toHaveBeenCalled();
  expect(client.startWorktreeRecycleMaintenance).not.toHaveBeenCalled();
  const broadcastWorktreeChanged = vi.fn();
  const embedded = fixture(false, { broadcastWorktreeChanged });
  embedded.api.startReadyWorktreeMaintenance();
  expect(embedded.startIdleWorktreeMaintenance).toHaveBeenCalledOnce();
  expect(embedded.startBotCanonicalRotationMaintenance).toHaveBeenCalledOnce();
  expect(embedded.startWorktreeRecycleMaintenance).toHaveBeenCalledOnce();
  const [options] = embedded.startWorktreeRecycleMaintenance.mock.calls[0];
  options.onWorktreeChanged('locked-wt');
  expect(broadcastWorktreeChanged).toHaveBeenCalledExactlyOnceWith('locked-wt');
});

it('wires desktop draft checks, runtime close, and broadcasts for companion native rotation', async () => {
  const getDesktopComposerDraft = vi.fn(async (id: string) => ({
    draft: id === 'with-draft' ? { text: 'unsent' } : null,
  }));
  const closeSession = vi.fn(async () => {});
  const broadcastSessionPatched = vi.fn();
  const broadcastBotProfileChanged = vi.fn();
  const emit = vi.fn();
  const scheduleReplyOrigins = { snapshotForRestore: vi.fn(), restoreCanonicalTarget: vi.fn() };
  const agentHandoffPending = createAgentHandoffPendingRegistry(async () => null);
  const embedded = fixture(false, {
    agentHandoffPending,
    scheduleReplyOrigins, getSchedulerIfInitialized: () => ({ emit }),
    ensureSchedulerQueueRestored: async (id: string) => id === 'ready',
    hasPendingSchedulerTargetInput: (id: string) => id === 'busy',
    getDesktopComposerDraft,
    getMakerIfReady: () => ({ closeSession }),
    broadcastSessionPatched,
    broadcastBotProfileChanged,
  });
  embedded.api.startReadyWorktreeMaintenance();
  const [readPorts] = embedded.startBotCanonicalRotationMaintenance.mock.calls[0];
  const ports = readPorts()!;
  expect(ports.pendingHandoff).toBe(agentHandoffPending);
  expect(ports.assertWritable).toBe(ports.assertCurrent);
  expect(await ports.ensureQueueRestored('ready')).toBe(true);
  expect(ports.hasPendingInput('busy')).toBe(true);
  expect(ports.getScheduleReplyOrigins()).toBe(scheduleReplyOrigins);
  ports.onScheduleChanged('daily');
  expect(emit).toHaveBeenCalledWith('changed', { type: 'changed', scheduleId: 'daily' });
  await expect(ports.hasDraft!('with-draft')).resolves.toBe(true);
  await expect(ports.hasDraft!('without-draft')).resolves.toBe(false);
  expect(getDesktopComposerDraft.mock.calls).toEqual([['with-draft'], ['without-draft']]);
  await ports.closeSession('sess-1');
  expect(closeSession).toHaveBeenCalledWith('sess-1');
  ports.onSessionPatched!('sess-1', { sdkSessionId: null, contextTokens: 0, updatedAt: '2026-12-15T00:00:00.000Z' });
  expect(broadcastSessionPatched).toHaveBeenCalledWith(
    'sess-1',
    { sdkSessionId: null, contextTokens: 0, updatedAt: '2026-12-15T00:00:00.000Z' },
    embedded.owner,
  );
  ports.onBotProfileChanged!('bot-1');
  expect(broadcastBotProfileChanged).toHaveBeenCalledWith({ botId: 'bot-1', change: 'updated' });
});

it.each(['navigation', 'account', 'occupied', 'replaced'])('recovers the interrupted task move using only original entries: %s', async scenario => {
  const base = fs.mkdtempSync(path.join(os.tmpdir(), 'h2-move-'));
  const task = path.join(base, 'task');
  const other = path.join(base, 'other');
  const project = path.join(base, 'project');
  const rename = fs.promises.rename;
  const hook = vi.spyOn(fs.promises, 'rename');
  try {
    for (const dir of [task, other]) fs.mkdirSync(dir);
    const names = ['a', 'b'];
    for (const name of names) fs.writeFileSync(path.join(task, name), name);
    const snapshot = (dir: string) => fs.readdirSync(dir).sort().map(name => {
      const file = path.join(dir, name);
      return [name, fs.statSync(file, { bigint: true }).ino, fs.readFileSync(file, 'utf8')];
    });
    const original = snapshot(task);
    const registerProject = vi.fn(async (_id: string, workingDir: string) => ({ ok: true as const, workingDir }));
    const moveTask = vi.fn(async (_id: string, workingDir: string) => ({ ok: true as const, workingDir, projectDir: null }));
    let active = task;
    const projectFromTaskHandlers = createProjectFromTaskHandlers({
      service: {
        withTaskLock: (_id, run) => run(), assertMovable: async () => {},
        readTask: async () => ({ title: null, workspaceKind: 'dialogue', workingDir: active }),
        isManagedDialogueWorkspace: dir => dir === active,
        validateProjectDirectory: async workingDir => ({ ok: true, workingDir }),
        registerProject, moveTask, hideProject: vi.fn(),
      },
      resolveRoot: async () => ({ path: base, source: 'setting', exists: true }),
      chooseDirectory: vi.fn(), writeRoot: vi.fn(),
    });
    const f = fixture(false, { projectFromTaskHandlers });
    const create = () => f.api.runProjectFromTask(f.event, 'create', { sessionId: 'id', name: 'project', parentDir: base });
    let moved = '';
    hook.mockImplementationOnce(async (from, to) => {
      await rename(from, to);
      moved = path.basename(String(to));
      if (scenario === 'navigation') f.navigate();
      else {
        active = other;
        Object.assign(f.owner, { dataOwnerId: 'b', ownerGeneration: 2 });
        if (scenario === 'occupied') fs.writeFileSync(from, 'new task entry');
        if (scenario === 'replaced') {
          fs.renameSync(to, path.join(base, 'saved'));
          fs.writeFileSync(to, 'new project entry');
        }
      }
    });
    await expect(create()).rejects.toThrow('PRECONDITION_FAILED');
    expect(names).toContain(moved);
    expect(hook).toHaveBeenCalledOnce();
    expect(registerProject).not.toHaveBeenCalled();
    expect(moveTask).not.toHaveBeenCalled();
    expect(snapshot(other)).toEqual([]);
    if (scenario === 'occupied') {
      expect(fs.readFileSync(path.join(task, moved), 'utf8')).toBe('new task entry');
      expect(fs.readFileSync(path.join(project, moved), 'utf8')).toBe(moved);
      return;
    }
    if (scenario === 'replaced') {
      expect(fs.existsSync(path.join(task, moved))).toBe(false);
      expect(fs.readFileSync(path.join(project, moved), 'utf8')).toBe('new project entry');
      return;
    }
    expect(snapshot(task)).toEqual(original);
    expect(fs.existsSync(project)).toBe(false);
    active = task;
    Object.assign(f.owner, { dataOwnerId: 'a', ownerGeneration: 3 });
    await expect(create()).resolves.toMatchObject({ movedEntries: 2, workingDir: project });
    expect(snapshot(project)).toEqual(original);
    expect(registerProject).toHaveBeenCalledOnce();
    expect(moveTask).toHaveBeenCalledOnce();
  } finally {
    hook.mockRestore();
    fs.rmSync(base, { recursive: true, force: true });
  }
});

const bindProjectHost = createGhostProductionCallbacks<Pick<typeof import('../createProjectFromTaskHost.js'), 'createLocalProjectFromTaskHandlers'>>({
  source: new URL('../createProjectFromTaskHost.ts', import.meta.url),
  functions: ['createLocalProjectFromTaskHandlers'],
});

it.each(['select', 'select-account', 'recent-navigation', 'recent-account', 'root-lock', 'root-lock-account', 'sql-queued', 'root-published', 'dispatched'])('checks project registration at the original write boundary: %s', async phase => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'h2-registration-'));
  const source = path.join(root, 'task'), target = path.join(root, 'project');
  const db = new Database(':memory:');
  try {
    fs.mkdirSync(source);
    for (const name of ['a', 'b']) fs.writeFileSync(path.join(source, name), name);
    const entries = (dir: string) => fs.readdirSync(dir).sort().map(name => {
      const file = path.join(dir, name);
      return [name, fs.statSync(file, { bigint: true }).ino, fs.readFileSync(file, 'utf8')];
    });
    const before = entries(source);
    db.exec('CREATE TABLE sessions (id TEXT, remote_host_id TEXT, title TEXT, working_dir TEXT, project_dir TEXT, workspace_kind TEXT); CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT); CREATE TABLE recent_workdirs (path TEXT PRIMARY KEY, last_used_at INTEGER NOT NULL)');
    db.prepare('INSERT INTO sessions VALUES (?, NULL, ?, ?, NULL, ?)').run('id', 'title', source, 'dialogue');
    let atSelect: ReturnType<typeof entries> | undefined;
    const roots = path.join(root, 'a', 'project-directories.json');
    const writes = vi.fn();
    const interrupt = () => {
      if (phase.endsWith('account')) Object.assign(f.owner, { dataOwnerId: 'b', ownerGeneration: 2 });
      else f.navigate();
    };
    if (phase.startsWith('root-lock')) {
      const open = fs.promises.open;
      let interrupted = false;
      vi.spyOn(fs.promises, 'open').mockImplementation(async (file, flags, mode) => {
        const handle = await open(file, flags, mode);
        if (!interrupted && String(file) === roots + '.lock') {
          interrupted = true;
          interrupt();
        }
        return handle;
      });
    }
    const beforeSql = (check?: () => void) => {
      if (phase === 'root-published' || (phase === 'sql-queued' && f.owner.ownerGeneration === 1)) f.navigate();
      check?.();
      writes();
    };
    const afterSql = () => {
      if (phase === 'dispatched') throw Error('registration reply lost');
    };
    const proxy = (check?: () => void) => createDrizzleProxy({
      async send<T>(op: string, payload: { sql: string; params: unknown[] }) {
        const statement = db.prepare(payload.sql);
        if (op === 'run') {
          beforeSql(check);
          const result = statement.run(...payload.params);
          afterSql();
          return result as T;
        }
        if (op !== 'rawAll') throw Error('unexpected query');
        const rows = statement.raw().all(...payload.params);
        const selecting = phase.startsWith('recent') ? 'recent_workdirs' : 'remote_host_id';
        if (!atSelect && payload.sql.includes(selecting) && fs.existsSync(path.join(target, 'b'))) {
          atSelect = entries(target);
          if (phase.startsWith('select') || phase.startsWith('recent')) interrupt();
        }
        return rows as T;
      },
    });
    const handle = createDbClientForHandle({ db, drizzle: proxy() });
    const client = { ...handle, drizzle: proxy(), drizzleWithPreSend: proxy };
    const tx = client.tx;
    vi.spyOn(client, 'tx').mockImplementation(async (name, args, transfer, check) => {
      const result = await tx(name, args, transfer, () => beforeSql(check));
      afterSql();
      return result;
    });
    vi.spyOn(currentDb, 'tryGetDbClient').mockReturnValue(client);
    vi.spyOn(currentDb, 'getCurrentDbClientSnapshot').mockReturnValue({ client, userId: 'a', clientEpoch: 1 });
    vi.spyOn(sessionState, 'isAppSessionBoundaryPending').mockReturnValue(false);
    vi.spyOn(sessionState, 'getActiveDataOwnerPushStamp').mockImplementation(() => ({ ...f.owner }));
    vi.spyOn(sessionState, 'activeOwnerScopeKey').mockImplementation(() => root + f.owner.ownerGeneration);
    vi.spyOn(sessionState, 'ownerScopedUserDataPath').mockImplementation((...parts) => path.join(root, f.owner.dataOwnerId, ...parts));
    vi.spyOn(sessionState, 'peekCommittedAppSession').mockImplementation(() =>
      (phase === 'dispatched' || phase === 'sql-queued') && f.owner.ownerGeneration === 1 ? null :
        { mode: 'cloud', dataOwnerId: f.owner.dataOwnerId, generation: f.owner.ownerGeneration });
    const register = vi.fn(upsertRecentWorkdir);
    const publish = vi.fn(), show = vi.fn();
    const move = vi.fn(async (_busy: unknown, _id: string, workingDir: string) => ({ ok: true, workingDir, projectDir: workingDir }));
    const host = bindProjectHost({
      createProjectFromTaskHandlers, withLocalProjectContext, withSessionRouteLock, sessions, eq, isIpcErrorCode,
      resolveCurrentProjectsRoot: async () => ({ path: root, source: 'setting', exists: true }),
      isManagedDialogueWorkspace: (dir: string) => dir === source, assertSessionMovable: vi.fn(),
      validateExistingLocalProjectDirectory: async (workingDir: string) => ({ ok: true, workingDir }),
      captureDataOwnerBroadcastScope: vi.fn(), upsertRecentWorkdir: register,
      setProjectHidden: show, broadcastProjectAliasesChanged: publish, moveSessionProjectFromHost: move,
    });
    const f = fixture(false, { projectFromTaskHandlers: host.createLocalProjectFromTaskHandlers({
      isSessionBusy: () => false, chooseDirectory: async () => root,
    }) });
    const create = () => f.api.runProjectFromTask(f.event, 'create', { sessionId: 'id', name: 'project', parentDir: root });
    await expect(create()).rejects.toThrow(phase === 'dispatched' ? 'INTERNAL' : 'PRECONDITION_FAILED');
    expect(atSelect).toEqual(before);
    for (const fn of [move, show, publish]) expect(fn).not.toHaveBeenCalled();
    const rows = () => db.prepare('SELECT path FROM recent_workdirs').pluck().all();
    expect(fs.existsSync(path.join(root, 'b'))).toBe(false);
    if (phase === 'root-published') {
      expect(fs.existsSync(roots)).toBe(true);
      expect(rows()).toEqual([]);
      expect(writes).not.toHaveBeenCalled();
      expect(entries(source)).toEqual([]);
      expect(entries(target)).toEqual(before);
      return;
    }
    if (phase === 'dispatched') {
      expect(rows()).toEqual([target.replaceAll('\\', '/')]);
      expect(entries(source)).toEqual([]);
      expect(entries(target)).toEqual(before);
      return;
    }
    expect(register).toHaveBeenCalledTimes(phase.startsWith('select') ? 0 : 1);
    expect(writes).not.toHaveBeenCalled();
    expect(fs.existsSync(roots)).toBe(false);
    expect(rows()).toEqual([]);
    expect(entries(source)).toEqual(before);
    expect(fs.existsSync(target)).toBe(false);
    Object.assign(f.owner, { dataOwnerId: 'a', ownerGeneration: 3 });
    register.mockClear();
    await expect(create()).resolves.toMatchObject({ movedEntries: 2, workingDir: target });
    expect(fs.existsSync(roots)).toBe(true);
    expect(rows()).toEqual([target.replaceAll('\\', '/')]);
    expect(entries(target)).toEqual(before);
    for (const fn of [register, move, show, publish]) expect(fn).toHaveBeenCalledOnce();
  } finally {
    vi.restoreAllMocks();
    db.close();
    fs.rmSync(root, { recursive: true, force: true });
  }
});

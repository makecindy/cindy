import { EventEmitter } from 'node:events';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
vi.mock('../remoteCatalog.js', () => ({ remoteLocalAgentModels: vi.fn(async () => []) }));

const mock = vi.hoisted(() => ({
  boundaries: new Set<() => void>(),
  deps: undefined as any,
  owner: 'owner-a',
  generation: 1,
  extra: false,
  startupError: undefined as Error | undefined,
  confirm: vi.fn<(...args: any[]) => Promise<unknown>>(async () => true),
  window: undefined as any,
  handlers: new Map<string, (...args: any[]) => any>(),
  listeners: new Map<string, Set<(...args: any[]) => any>>(),
  revoke: vi.fn(async (_id: string) => true),
  revokeAll: vi.fn(async () => {}),
  setVisible: vi.fn(async (_id: string, _enabled: boolean, check: () => void) => { check(); return true; }),
  close: vi.fn(async () => {}),
  send: vi.fn(),
  trusted: true,
  lockHeld: true,
  packaged: false,
  personal: false,
  region: 'cn',
  nonce: 0,
  startupGate: undefined as Promise<void> | undefined,
  mkdir: vi.fn(async () => {}),
  lockSignal: undefined as AbortSignal | undefined,
}));
vi.mock('electron', () => ({
  app: {
    get isPackaged() {
      return mock.packaged;
    },
    getVersion: () => 'test',
    getPath: () => 'unused',
    getPreferredSystemLanguages: () => ['zh-CN'],
  },
  BrowserWindow: {
    getAllWindows: () => [mock.window],
    fromWebContents: (contents: any) => contents === mock.window.webContents ? mock.window : null,
  },
  ipcMain: {
    handle: (channel: string, handler: (...args: any[]) => any) => mock.handlers.set(channel, handler),
    removeHandler: (channel: string) => mock.handlers.delete(channel),
    on: (channel: string, listener: (...args: any[]) => any) => {
      let set = mock.listeners.get(channel);
      if (!set) {
        set = new Set();
        mock.listeners.set(channel, set);
      }
      set.add(listener);
    },
    removeListener: (channel: string, listener: (...args: any[]) => any) => {
      mock.listeners.get(channel)?.delete(listener);
    },
  },
}));
vi.mock('../../../shared/brandRegion.js', () => ({
  get CURRENT_CINDY_REGION() {
    return mock.region;
  },
}));
vi.mock('../../cindy-make/versionRuntimeIdentity.js', () => ({
  isCindyPersonalRuntime: () => mock.personal,
}));
vi.mock('node:fs/promises', () => ({ default: { mkdir: mock.mkdir } }));
vi.mock('../../device-link/crossProcessLock.js', () => ({
  withCrossProcessLock: async (
    _path: string,
    _options: unknown,
    task: (status: unknown) => Promise<unknown>,
    signal?: AbortSignal,
  ) => {
    mock.lockSignal = signal;
    return task({ held: mock.lockHeld, reason: 'busy' });
  },
}));
vi.mock('../../appSessionState.js', () => ({
  getDataOwnerLifetime: () => 0,
  onAppSessionInvalidated: (listener: () => void) => {
    mock.boundaries.add(listener);
    return () => { mock.boundaries.delete(listener); };
  },
  getActiveAppSession: () => ({ mode: 'local', dataOwnerId: mock.owner }),
  activeOwnerScopeKey: () => `local:${mock.owner}:${mock.generation}`,
  isAppSessionBoundaryPending: () => false,
  ownerScopedUserDataPath: () => 'unused',
}));
vi.mock('../../windowFocusClassifier.js', () => ({
  isAppContentWindow: (window: any) => window === mock.window && mock.trusted,
}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({
  getDesktopProviderService: vi.fn(),
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../runtime.js', () => ({ openLocalAgentRuntime: vi.fn() }));
vi.mock('../server.js', () => ({
  LocalAgentError: class extends Error {
    constructor(
      public code: string,
      message: string,
    ) {
      super(message);
    }
  },
  createLocalAgentServer: async (deps: any) => {
    mock.deps = deps;
    await mock.startupGate;
    if (mock.startupError) throw mock.startupError;
    return {
      rpc: { protocol: 1, port: 12345, instance: 'n'.repeat(42) + (++mock.nonce % 10) },
      captureGrantAuthority: () => {
        const generation = mock.generation;
        return () => generation === mock.generation;
      },
      connections: () => [
        { id: 'grant-a', name: 'Notes', clientId: 'notes' },
        { id: 'grant-b', name: 'Board', clientId: 'board' },
        ...(mock.extra ? [{ id: 'next', name: 'Next', clientId: 'next' }] : []),
      ],
      revoke: mock.revoke,
      revokeAll: mock.revokeAll,
      setCreateVisibleSessions: mock.setVisible,
      close: mock.close,
    };
  },
}));
import { registerLocalAgentConfirmationIpc, cancelLocalAgentConfirmations } from '../confirmation.js';

function answer(requestId: string, value: unknown, event?: any) {
  const contents = mock.window.webContents;
  return mock.handlers.get('local-agent:confirmation:answer')!(event ?? { sender: contents, senderFrame: contents.mainFrame }, requestId, value);
}

import {
  captureLocalAgentInstallation,
  localAgentServiceStamp,
  disposeLocalAgentHost,
  installLocalAgentHost,
  localAgentConnections,
  localAgentDeveloperConnection,
  revokeLocalAgentConnections,
  setLocalAgentCreateVisibleSessions,
} from '../service.js';

beforeEach(async () => {
  vi.clearAllMocks();
  vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173');
  vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
  const contents = Object.assign(new EventEmitter(), { id: 1, send: mock.send, isDestroyed: () => false,
    mainFrame: { url: 'http://localhost:5173', parent: null } });
  mock.window = Object.assign(new EventEmitter(), { webContents: contents, isVisible: () => true, isDestroyed: () => false });
  registerLocalAgentConfirmationIpc(() => mock.window);
  mock.send.mockImplementation((channel: string, payload: any) => {
    if (channel === 'local-agent:confirmation') void mock.confirm(payload).then(value => answer(payload.requestId, value));
  });
  mock.owner = 'owner-a';
  mock.generation = 1;
  mock.extra = false;
  mock.trusted = true;
  mock.lockHeld = true;
  mock.packaged = false;
  mock.personal = false;
  mock.region = 'cn';
  mock.nonce = 0;
  mock.startupGate = undefined;
  mock.startupError = undefined;
  mock.confirm.mockResolvedValue(true);
  installLocalAgentHost({} as any);
  await localAgentConnections();
  mock.send.mockClear();
});
afterEach(async () => {
  await disposeLocalAgentHost();
  vi.useRealTimers();
  vi.unstubAllGlobals();
});

describe('generic local app Cindy authorization', () => {
  it('changes only the requested connection and rejects malformed or stale-owner settings writes', async () => {
    expect(await setLocalAgentCreateVisibleSessions('grant-a', true)).toBe(true);
    expect(mock.setVisible).toHaveBeenCalledExactlyOnceWith('grant-a', true, expect.any(Function));
    await expect(setLocalAgentCreateVisibleSessions('grant-a', 'true')).rejects.toThrow('[INVALID_PARAMS]');
    mock.setVisible.mockClear();
    const pending = setLocalAgentCreateVisibleSessions('grant-a', false);
    mock.generation++;
    expect(await pending).toBe(false);
    expect(mock.setVisible).not.toHaveBeenCalled();
  });
  it.each(['abort', 'close', 'destroyed', 'render-process-gone', 'navigation', 'in-page', 'timeout', 'owner'] as const)(
    'retires a pending confirmation on %s and rejects its late approval', async reason => {
      vi.useFakeTimers();
      mock.confirm.mockImplementationOnce(() => new Promise<boolean>(() => {}));
      const controller = new AbortController();
      const pending = mock.deps.approve(controller.signal, { id: 'notes', name: 'Notes' });
      const id = mock.confirm.mock.calls[0][0].requestId;
      const contents = mock.window.webContents;
      if (reason === 'abort') controller.abort();
      else if (reason === 'close') mock.window.emit('close');
      else if (reason === 'navigation' || reason === 'in-page')
        contents.emit('did-start-navigation', {}, 'http://localhost:5173/#/elsewhere', reason === 'in-page', true);
      else if (reason === 'timeout') await vi.runOnlyPendingTimersAsync();
      else if (reason === 'owner') { mock.generation++; cancelLocalAgentConfirmations(); }
      else contents.emit(reason);
      expect(await pending).toBe(false);
      expect(answer(id, true)).toBe(false);
      expect(mock.send).toHaveBeenCalledWith('local-agent:confirmation:dismissed', id);
    },
  );

  it('rejects subframe, foreign window and malformed replies without approving the pending request', async () => {
    mock.confirm.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    const pending = mock.deps.approve(new AbortController().signal, { id: 'notes', name: 'Notes' });
    const id = mock.confirm.mock.calls[0][0].requestId;
    const contents = mock.window.webContents;
    expect(() => answer(id, true, { sender: contents, senderFrame: { ...contents.mainFrame, parent: contents.mainFrame } })).toThrow('PERMISSION_DENIED');
    const foreign = { ...contents, id: 999, mainFrame: contents.mainFrame };
    expect(() => answer(id, true, { sender: foreign, senderFrame: foreign.mainFrame })).toThrow('PERMISSION_DENIED');
    expect(answer(id, 'true')).toBe(false);
    expect(answer('unknown-request', true)).toBe(false);
    expect(answer(id, false)).toBe(true);
    expect(await pending).toBe(false);
  });

  it('keeps concurrent allow and revoke decisions separate and cancels all on host disposal', async () => {
    mock.confirm.mockImplementation(() => new Promise<boolean>(() => {}));
    const allow = mock.deps.approve(new AbortController().signal, { id: 'notes', name: 'Notes' });
    const revoke = revokeLocalAgentConnections('grant-b');
    await Promise.resolve();
    const [a, b] = mock.confirm.mock.calls.map(call => call[0].requestId);
    expect(a).not.toBe(b);
    expect(answer(b, true)).toBe(true);
    expect(await revoke).toBe(true);
    expect(mock.revoke).toHaveBeenCalledExactlyOnceWith('grant-b');
    await disposeLocalAgentHost();
    expect(await allow).toBe(false);
    expect(answer(a, true)).toBe(false);
  });

  it('shows the unverified client identity literally without expanding replacement metacharacters', async () => {
    expect(
      await mock.deps.approve(new AbortController().signal, {
        id: 'org.example.notes',
        name: 'Notes $&',
        version: '1.2',
      }),
    ).toBe(true);
    const options = mock.confirm.mock.calls[0][0];
    expect(options.message).toContain('Notes $&');
    expect(options.message).not.toContain('{{app}}');
    expect(options.detail).toContain('org.example.notes');
    expect(options.detail).toContain('工作目录不限制访问范围');
    expect(options.detail).toContain('1.2');
    expect(options.detail).not.toMatch(/\{\{(?:id|version)\}\}/);
  });
  it('revokes only the selected connection through the Cindy confirmation', async () => {
    expect(await revokeLocalAgentConnections('grant-b')).toBe(true);
    expect(mock.revoke).toHaveBeenCalledWith('grant-b');
    expect(mock.revokeAll).not.toHaveBeenCalled();
    expect(mock.confirm.mock.calls[0][0].message).toContain('Board');
  });
  it('keeps connections on cancellation and does not turn invalid IDs into revoke-all', async () => {
    mock.confirm.mockResolvedValue(false);
    expect(await revokeLocalAgentConnections('grant-a')).toBe(false);
    expect(await revokeLocalAgentConnections('gone')).toBe(false);
    await expect(revokeLocalAgentConnections({})).rejects.toThrow('INVALID_PARAMS');
    expect(mock.revoke).not.toHaveBeenCalled();
    expect(mock.revokeAll).not.toHaveBeenCalled();
  });
  it('rejects Cindy consent if the account changed while the prompt was open', async () => {
    mock.confirm.mockImplementationOnce(async () => {
      mock.owner = 'owner-b';
      return true;
    });
    expect(
      await mock.deps.approve(new AbortController().signal, { id: 'notes', name: 'Notes' }),
    ).toBe(false);
  });
  it('notifies local settings without sending app identities and suppresses notifications after account changes', () => {
    mock.deps.changed();
    expect(mock.send).toHaveBeenCalledWith('local-agent:connections-changed');
    mock.owner = 'owner-b';
    mock.deps.changed();
    expect(mock.send).toHaveBeenCalledTimes(1);
  });
  it('rejects stale consent after the same owner is recommitted', async () => {
    mock.confirm.mockImplementationOnce(async () => {
      mock.generation++;
      return true;
    });
    expect(
      await mock.deps.approve(new AbortController().signal, { id: 'notes', name: 'Notes' }),
    ).toBe(false);
  });
  it('rechecks the IPC caller after Cindy confirmation and keeps raw storage errors out of IPC', async () => {
    const assertCaller = vi.fn();
    mock.confirm.mockImplementationOnce(async () => {
      assertCaller.mockImplementation(() => {
        throw new Error('caller navigated');
      });
      return true;
    });
    await expect(revokeLocalAgentConnections('grant-a', assertCaller)).rejects.toThrow(
      '[INTERNAL]',
    );
    expect(mock.revoke).not.toHaveBeenCalled();
    mock.revoke.mockRejectedValueOnce(new Error('PRIVATE storage path or credential'));
    await expect(revokeLocalAgentConnections('grant-a')).rejects.toThrow('[INTERNAL]');
  });
  it('uses trusted app windows for Cindy consent and local notifications', async () => {
    mock.trusted = false;
    expect(
      await mock.deps.approve(new AbortController().signal, { id: 'notes', name: 'Notes' }),
    ).toBe(false);
    mock.deps.changed();
    expect(mock.confirm).not.toHaveBeenCalled();
    expect(mock.send).not.toHaveBeenCalled();
  });
  it('does not load another grant snapshot when a shared-profile instance already owns discovery', async () => {
    vi.useFakeTimers();
    await disposeLocalAgentHost();
    mock.lockHeld = false;
    mock.deps = undefined;
    installLocalAgentHost({} as any);
    await expect(localAgentConnections()).rejects.toThrow('[PRECONDITION_FAILED]');
    expect(mock.deps).toBeUndefined();
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'host-in-use' });
    await vi.advanceTimersByTimeAsync(60_000);
    expect(mock.deps).toBeUndefined();
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'host-in-use' });
  });
  it('waits for the previous endpoint to close before replacing Maker on the same profile', async () => {
    const previous = mock.deps;
    const oldCode = await localAgentDeveloperConnection();
    let finish!: () => void;
    mock.close.mockImplementationOnce(
      () =>
        new Promise<void>((resolve) => {
          finish = resolve;
        }),
    );
    const stopping = disposeLocalAgentHost();
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'stopped' });
    installLocalAgentHost({} as any);
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'starting' });
    const connections = localAgentConnections();
    await vi.waitFor(() => expect(finish).toBeTypeOf('function'));
    expect(mock.deps).toBe(previous);
    finish();
    await stopping;
    await connections;
    expect(mock.deps).not.toBe(previous);
    expect(await localAgentDeveloperConnection()).not.toEqual(oldCode);
  });
  it.each([
    [true, false, 'cn', 'installed'],
    [true, false, 'global', 'installed'],
    [false, false, 'cn', 'development'],
    [true, true, 'global', 'development'],
    [true, false, 'dev', 'development'],
  ])('projects build identity %s/%s/%s as %s', async (packaged, personal, region, kind) => {
    await disposeLocalAgentHost();
    Object.assign(mock, { packaged, personal, region });
    installLocalAgentHost({} as any);
    await localAgentConnections();
    expect(mock.deps.instanceInfo).toEqual({ kind, region });
    const value = await localAgentDeveloperConnection();
    if (kind === 'installed') expect(value).toBeNull();
    else
      expect(value).toEqual({
        state: 'ready',
        code: 'cindy-local:v1:12345:' + 'n'.repeat(42) + '2',
      });
  });
  it('never returns an old owner endpoint or raw startup error from the code query', async () => {
    vi.useFakeTimers();
    mock.generation++;
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'owner-unavailable' });
    await disposeLocalAgentHost();
    mock.owner = '';
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'owner-unavailable' });
    mock.owner = 'owner-a';
    mock.startupError = new Error('PRIVATE PATH');
    installLocalAgentHost({} as any);
    await expect(localAgentConnections()).rejects.toThrow('[INTERNAL]');
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'failed' });
    await vi.advanceTimersByTimeAsync(2_000);
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'failed' });
    await expect(
      localAgentDeveloperConnection(() => {
        throw new Error('untrusted');
      }),
    ).rejects.toThrow('[INTERNAL]');
  });

  it('retries while a stale profile lock clears and then publishes the endpoint', async () => {
    const maker = {} as unknown as Parameters<typeof installLocalAgentHost>[0];
    vi.useFakeTimers();
    await disposeLocalAgentHost();
    mock.lockHeld = false;
    mock.deps = undefined;
    installLocalAgentHost(maker);
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.deps).toBeUndefined();
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'host-in-use' });

    mock.lockHeld = true;
    await vi.advanceTimersByTimeAsync(1_000);
    expect(mock.deps).toBeDefined();
    await expect(localAgentConnections()).resolves.toHaveLength(2);
    expect(await localAgentDeveloperConnection()).not.toEqual({ state: 'host-in-use' });
  });

  it('waits for the owner to be claimed instead of dropping the host for the whole process', async () => {
    const maker = {} as unknown as Parameters<typeof installLocalAgentHost>[0];
    vi.useFakeTimers();
    await disposeLocalAgentHost();
    mock.owner = '';
    mock.deps = undefined;
    installLocalAgentHost(maker);
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.deps).toBeUndefined();
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'owner-unavailable' });

    mock.owner = 'owner-a';
    await vi.advanceTimersByTimeAsync(500);
    expect(mock.deps).toBeDefined();
    await expect(localAgentConnections()).resolves.toHaveLength(2);
  });

  it('cancels an in-flight lock wait when the host is retired', async () => {
    const maker = {} as unknown as Parameters<typeof installLocalAgentHost>[0];
    vi.useFakeTimers();
    await disposeLocalAgentHost();
    mock.lockHeld = false;
    mock.deps = undefined;
    installLocalAgentHost(maker);
    await vi.advanceTimersByTimeAsync(0);
    const signal = mock.lockSignal;
    expect(signal?.aborted).toBe(false);

    await disposeLocalAgentHost();
    expect(signal?.aborted).toBe(true);
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'stopped' });
  });

  it('stops retrying once the host is retired', async () => {
    const maker = {} as unknown as Parameters<typeof installLocalAgentHost>[0];
    vi.useFakeTimers();
    await disposeLocalAgentHost();
    mock.lockHeld = false;
    mock.deps = undefined;
    mock.mkdir.mockClear();
    installLocalAgentHost(maker);
    await vi.advanceTimersByTimeAsync(0);
    expect(mock.mkdir).toHaveBeenCalledTimes(1);

    await disposeLocalAgentHost();
    mock.lockHeld = true;
    await vi.advanceTimersByTimeAsync(5 * 60_000);
    expect(mock.mkdir).toHaveBeenCalledTimes(1);
    expect(mock.deps).toBeUndefined();
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'stopped' });
  });
  it('closes a late startup instead of publishing its code after the host was retired', async () => {
    await disposeLocalAgentHost();
    let release!: () => void;
    mock.startupGate = new Promise<void>((resolve) => {
      release = resolve;
    });
    mock.deps = undefined;
    installLocalAgentHost({} as any);
    const query = localAgentConnections().catch(() => undefined);
    await vi.waitFor(() => expect(mock.deps).toBeDefined());
    const stopping = disposeLocalAgentHost();
    release();
    await stopping;
    await query;
    expect(await localAgentDeveloperConnection()).toEqual({ state: 'stopped' });
    expect(mock.close).toHaveBeenCalled();
  });
});

describe('local agent installation ownership', () => {
  it.each(['window', 'frame', 'owner', 'boundary'] as const)('retires confirmation on %s replacement', async loss => {
    mock.confirm.mockImplementationOnce(() => new Promise<boolean>(() => {}));
    const decision = mock.deps.approve(new AbortController().signal, { id: 'a', name: 'Notes' });
    const id = mock.confirm.mock.calls[0][0].requestId;
    if (loss === 'window') mock.window = { ...mock.window, webContents: { ...mock.window.webContents } };
    if (loss === 'frame') mock.window.webContents.mainFrame = { ...mock.window.webContents.mainFrame };
    if (loss === 'owner') mock.generation++;
    if (loss === 'boundary') for (const invalidate of mock.boundaries) invalidate();
    expect(answer(id, true)).toBe(false);
    expect(await decision).toBe(false);
  });

  it('cannot admit a new prompt through a disposed installation or expose its connections', async () => {
    const old = mock.deps;
    const read = localAgentConnections();
    const check = expect(read).rejects.toThrow('[PERMISSION_DENIED]');
    await disposeLocalAgentHost();
    installLocalAgentHost({} as Parameters<typeof installLocalAgentHost>[0]);
    await localAgentConnections();
    await check;
    expect(await old.approve(new AbortController().signal, { id: 'old', name: 'Old' })).toBe(false);
    expect(mock.confirm).not.toHaveBeenCalled();
  });

  it('will not prompt on an expired service or list rows after a generation change', async () => {
    mock.generation++;
    await expect(localAgentConnections()).rejects.toThrow('[PERMISSION_DENIED]');
    expect(await revokeLocalAgentConnections()).toBe(false);
    expect(await setLocalAgentCreateVisibleSessions('grant-a', true)).toBe(false);
    expect(mock.confirm).not.toHaveBeenCalled();
    expect(mock.revokeAll).not.toHaveBeenCalled();
    expect(mock.setVisible).not.toHaveBeenCalled();
  });

  it('does not revoke a successor arriving while the revoke-all question is visible', async () => {
    mock.confirm.mockImplementationOnce(async () => { mock.extra = true; return true; });
    expect(await revokeLocalAgentConnections()).toBe(false);
    expect(mock.revokeAll).not.toHaveBeenCalled();
  });
});

it('invalidates both a captured installation and queued writer during a completed account boundary', async () => {
  const original = captureLocalAgentInstallation();
  const queued = original.settings.setLocalAgentCreateVisibleSessions('grant-a', true);
  for (const invalidate of mock.boundaries) invalidate();
  expect(await queued).toBe(false);
  expect(original.current()).toBe(false);
  expect(mock.setVisible).not.toHaveBeenCalled();
  expect(await original.settings.revokeLocalAgentConnections()).toBe(false);
  expect(mock.confirm).not.toHaveBeenCalled();
  expect(await setLocalAgentCreateVisibleSessions('grant-a', true)).toBe(true);
});

it('changes the service stamp on reinstall without exposing the live connection code', async () => {
  const before = localAgentServiceStamp();
  const captured = captureLocalAgentInstallation();
  await disposeLocalAgentHost();
  expect(captured.current()).toBe(false);
  installLocalAgentHost({} as Parameters<typeof installLocalAgentHost>[0]);
  await localAgentConnections();
  const after = localAgentServiceStamp();
  expect(after.serviceInstance).not.toBe(before.serviceInstance);
  expect(after.serviceGeneration).toBeGreaterThan(before.serviceGeneration);
  expect(await captured.settings.setLocalAgentCreateVisibleSessions('grant-a', true)).toBe(false);
  expect(mock.setVisible).not.toHaveBeenCalled();
  expect(Object.keys(after).sort()).toEqual(['serviceGeneration', 'serviceInstance']);
});

it.each(['navigation', 'close', 'account'])('cancels a prompt on %s between answer and acceptance', async loss => {
  mock.confirm.mockImplementationOnce(() => new Promise<boolean>(() => {}));
  const pending = mock.deps.approve(new AbortController().signal, { id: 'a', name: 'Notes' });
  const id = mock.confirm.mock.calls[0][0].requestId;
  expect(answer(id, true)).toBe(true);
  if (loss === 'account') for (const invalidate of mock.boundaries) invalidate();
  if (loss === 'navigation') mock.window.webContents.emit('did-start-navigation', {}, '', false, true);
  if (loss === 'close') mock.window.emit('close');
  expect(await pending).toBe(false);
});

it.each(['frame', 'reinstall', 'navigation', 'account'])('rechecks %s at the pairing commit point', async loss => {
  const register = vi.fn<(check: () => boolean) => void>();
  const approved = await mock.deps.approve(new AbortController().signal, { id: 'a', name: 'Notes' }, register);
  expect(approved).toBe(true);
  expect(register).toHaveBeenCalledOnce();
  const check = register.mock.calls[0][0];
  expect(check()).toBe(true);
  if (loss === 'frame') mock.window.webContents.mainFrame = { ...mock.window.webContents.mainFrame };
  if (loss === 'navigation') mock.window.webContents.emit('did-start-navigation', {}, '', false, true);
  if (loss === 'account') for (const invalidate of mock.boundaries) invalidate();
  if (loss === 'reinstall') {
    await disposeLocalAgentHost();
    installLocalAgentHost({} as Parameters<typeof installLocalAgentHost>[0]);
    await localAgentConnections();
  }
  expect(check()).toBe(false);
});

it('refuses a replacement frame with the same webContents id and consumes only the original decision', async () => {
  mock.confirm.mockImplementationOnce(() => new Promise<boolean>(() => {}));
  const pending = revokeLocalAgentConnections('grant-b');
  await Promise.resolve();
  const id = mock.confirm.mock.calls[0][0].requestId;
  const contents = mock.window.webContents;
  const frame = contents.mainFrame;
  contents.mainFrame = { ...frame };
  expect(answer(id, true)).toBe(false);
  cancelLocalAgentConfirmations();
  expect(await pending).toBe(false);
  expect(mock.revoke).not.toHaveBeenCalled();
});

it('wakes a hidden or minimized main window before prompting for local app authorization', async () => {
  let visible = false;
  let minimized = true;
  const events: string[] = [];
  const focusWindow = vi.fn((win: any) => {
    events.push('focus');
    win.show();
    win.restore();
    return true;
  });
  mock.window.isVisible = () => visible;
  mock.window.isMinimized = () => minimized;
  mock.window.show = vi.fn(() => {
    events.push('show');
    visible = true;
  });
  mock.window.restore = vi.fn(() => {
    events.push('restore');
    minimized = false;
  });
  registerLocalAgentConfirmationIpc(() => mock.window, { focusWindow });
  const approved = await mock.deps.approve(new AbortController().signal, { id: 'cn.taptap.pc', name: 'TapTap PC' });
  expect(approved).toBe(true);
  expect(focusWindow).toHaveBeenCalledExactlyOnceWith(mock.window);
  expect(events).toEqual(['focus', 'show', 'restore']);
  expect(mock.confirm).toHaveBeenCalledOnce();
});

it('creates a missing main window and waits for confirmation host readiness before prompting', async () => {
  let currentWindow: any = null;
  let visible = false;
  const focusWindow = vi.fn(() => {
    visible = true;
    return true;
  });
  const ensureWindow = vi.fn(() => {
    const contents = Object.assign(new EventEmitter(), {
      id: 42,
      send: mock.send,
      isDestroyed: () => false,
      mainFrame: { url: 'http://localhost:5173', parent: null },
    });
    currentWindow = Object.assign(new EventEmitter(), {
      webContents: contents,
      isVisible: () => visible,
      isMinimized: () => false,
      isDestroyed: () => false,
    });
    mock.window = currentWindow;
    return currentWindow;
  });
  registerLocalAgentConfirmationIpc(() => currentWindow, { focusWindow, ensureWindow });
  const pending = mock.deps.approve(new AbortController().signal, { id: 'cn.taptap.pc', name: 'TapTap PC' });
  await Promise.resolve();
  expect(ensureWindow).toHaveBeenCalledOnce();
  expect(mock.confirm).not.toHaveBeenCalled();
  const readyListeners = [...(mock.listeners.get('local-agent:confirmation:ready') ?? [])];
  expect(readyListeners).toHaveLength(1);
  readyListeners[0]({ sender: currentWindow.webContents, senderFrame: currentWindow.webContents.mainFrame }, true);
  expect(await pending).toBe(true);
  expect(focusWindow).toHaveBeenCalledExactlyOnceWith(currentWindow);
  expect(mock.confirm).toHaveBeenCalledOnce();
});

it('rejects cleanly when a recreated main window is aborted before becoming ready', async () => {
  let currentWindow: any = null;
  const ensureWindow = vi.fn(() => {
    const contents = Object.assign(new EventEmitter(), {
      id: 43,
      send: mock.send,
      isDestroyed: () => false,
      mainFrame: { url: 'http://localhost:5173', parent: null },
    });
    currentWindow = Object.assign(new EventEmitter(), {
      webContents: contents,
      isVisible: () => false,
      isMinimized: () => false,
      isDestroyed: () => false,
    });
    mock.window = currentWindow;
    return currentWindow;
  });
  registerLocalAgentConfirmationIpc(() => currentWindow, { ensureWindow });
  const controller = new AbortController();
  const pending = mock.deps.approve(controller.signal, { id: 'cn.taptap.pc', name: 'TapTap PC' });
  await Promise.resolve();
  controller.abort();
  expect(await pending).toBe(false);
  expect(mock.confirm).not.toHaveBeenCalled();
});

it('holds concurrent approval requests until a recreated window reports confirmation host readiness', async () => {
  let currentWindow: any = null;
  let visible = false;
  const focusWindow = vi.fn(() => {
    visible = true;
    return true;
  });
  const ensureWindow = vi.fn(() => {
    const contents = Object.assign(new EventEmitter(), {
      id: 44,
      send: mock.send,
      isDestroyed: () => false,
      mainFrame: { url: 'http://localhost:5173', parent: null },
    });
    currentWindow = Object.assign(new EventEmitter(), {
      webContents: contents,
      isVisible: () => visible,
      isMinimized: () => false,
      isDestroyed: () => false,
    });
    mock.window = currentWindow;
    return currentWindow;
  });
  registerLocalAgentConfirmationIpc(() => currentWindow, { focusWindow, ensureWindow });
  const first = mock.deps.approve(new AbortController().signal, { id: 'cn.taptap.pc', name: 'TapTap PC' });
  const second = mock.deps.approve(new AbortController().signal, { id: 'org.example.notes', name: 'Notes' });
  await Promise.resolve();
  expect(ensureWindow).toHaveBeenCalledOnce();
  expect(focusWindow).not.toHaveBeenCalled();
  expect(mock.confirm).not.toHaveBeenCalled();
  const readyListeners = [...(mock.listeners.get('local-agent:confirmation:ready') ?? [])];
  readyListeners[0]({ sender: currentWindow.webContents, senderFrame: currentWindow.webContents.mainFrame }, true);
  expect(await Promise.all([first, second])).toEqual([true, true]);
  expect(mock.confirm).toHaveBeenCalledTimes(2);
});

it('does not wake a hidden or minimized window for revoke confirmations', async () => {
  const focusWindow = vi.fn(() => true);
  mock.window.isVisible = () => false;
  mock.window.isMinimized = () => true;
  registerLocalAgentConfirmationIpc(() => mock.window, { focusWindow });
  expect(await revokeLocalAgentConnections('grant-a')).toBe(false);
  expect(focusWindow).not.toHaveBeenCalled();
  expect(mock.confirm).not.toHaveBeenCalled();
  expect(mock.revoke).not.toHaveBeenCalled();
});

it('keeps readiness across window hide and same-document navigation but resets on cross-document navigation', async () => {
  let visible = true;
  const focusWindow = vi.fn(() => {
    visible = true;
    return true;
  });
  mock.window.isVisible = () => visible;
  registerLocalAgentConfirmationIpc(() => mock.window, { focusWindow });
  const readyListeners = [...(mock.listeners.get('local-agent:confirmation:ready') ?? [])];
  readyListeners[0]({ sender: mock.window.webContents, senderFrame: mock.window.webContents.mainFrame }, true);
  visible = false;
  mock.window.emit('close');
  mock.window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: true });
  expect(await mock.deps.approve(new AbortController().signal, { id: 'cn.taptap.pc', name: 'TapTap PC' })).toBe(true);
  mock.window.webContents.emit('did-start-navigation', { isMainFrame: true, isSameDocument: false });
  const pending = mock.deps.approve(new AbortController().signal, { id: 'cn.taptap.pc', name: 'TapTap PC' });
  await Promise.resolve();
  expect(mock.confirm).toHaveBeenCalledTimes(1);
  readyListeners[0]({ sender: mock.window.webContents, senderFrame: mock.window.webContents.mainFrame }, true);
  expect(await pending).toBe(true);
  expect(mock.confirm).toHaveBeenCalledTimes(2);
});

it('sends three-button authorization options and defaults visible sessions on for always and once decisions', async () => {
  mock.confirm.mockResolvedValueOnce({ decision: 'always' });
  const alwaysResult = await mock.deps.approve(new AbortController().signal, {
    id: 'cn.taptap.pc',
    name: 'TapTap PC',
    version: '1.0',
  });
  expect(alwaysResult).toEqual({ mode: 'always', createVisibleSessions: true });
  expect(mock.confirm.mock.calls[0][0]).toMatchObject({
    tertiaryText: expect.any(String),
  });
  expect(mock.confirm.mock.calls[0][0]).not.toHaveProperty('checkboxLabel');
  expect(mock.confirm.mock.calls[0][0]).not.toHaveProperty('checkboxDefaultChecked');

  mock.confirm.mockResolvedValueOnce({ decision: 'once' });
  const onceResult = await mock.deps.approve(new AbortController().signal, {
    id: 'cn.taptap.pc',
    name: 'TapTap PC',
  });
  expect(onceResult).toEqual({ mode: 'once', createVisibleSessions: true });

  mock.confirm.mockResolvedValueOnce({ decision: 'deny' });
  const denyResult = await mock.deps.approve(new AbortController().signal, {
    id: 'cn.taptap.pc',
    name: 'TapTap PC',
  });
  expect(denyResult).toBe(false);
});

it('rejects malformed structured confirmation answers while allowing valid decisions', async () => {
  mock.confirm.mockImplementationOnce(() => new Promise<boolean>(() => {}));
  const pending = mock.deps.approve(new AbortController().signal, { id: 'a', name: 'Notes' });
  const id = mock.confirm.mock.calls[0][0].requestId;
  expect(answer(id, { decision: 'once', createVisibleSessions: true })).toBe(false);
  expect(answer(id, { decision: 'unknown' })).toBe(false);
  expect(answer(id, { decision: 'deny', extra: true })).toBe(false);
  expect(answer(id, { decision: 'once' })).toBe(true);
  expect(await pending).toEqual({ mode: 'once', createVisibleSessions: true });
});

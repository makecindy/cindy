import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, ...args: unknown[]) => unknown>(),
  create: vi.fn(), list: vi.fn(), broadcast: vi.fn(), fromWebContents: vi.fn(),
  db: {},
}));
vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: (event: unknown, ...args: unknown[]) => unknown) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: mocks.fromWebContents },
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../maker-orchestration/fork.desktop.js', () => ({
  createSideChat: mocks.create, listSideChats: mocks.list,
  forkSessionAtMessage: vi.fn(), forkSessionStripEncrypted: vi.fn(),
}));
vi.mock('../../localDb/ipc/sessionCreatedBroadcast.js', () => ({ emitSessionCreated: mocks.broadcast }));
vi.mock('../../localDb/client/current.js', async importOriginal => ({ ...await importOriginal<object>(), getDbClient: () => mocks.db }));

import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context';
import { markAppContentWindow } from '../../windowFocusClassifier';
import { configureOwnerContext } from '../../ownerContext';
import { registerMakerForkIpc } from '../fork';
import { MAKER_INVOKE } from '../channels';
import { forkError } from '../../maker-orchestration/sessionBranchCreationCore';
import { extractIpcError } from '../../../shared/ipcError';

describe('side chat IPC caller boundary', () => {
  const channels = [MAKER_INVOKE.SIDE_CHAT, MAKER_INVOKE.SIDE_CHAT_LIST];
  let generation: number;
  function event(kind = 'trusted') {
    const frame = { url: kind === 'external' ? 'https://untrusted.example/' : 'http://localhost:5173/', parent: null };
    const win = { isDestroyed: () => false };
    if (kind !== 'unregistered') markAppContentWindow(win as never);
    mocks.fromWebContents.mockReturnValue(win);
    return { sender: { mainFrame: frame }, senderFrame: kind === 'child' ? { ...frame, parent: frame } : frame };
  }
  function invoke(channel: string, caller: unknown) {
    return Promise.resolve().then(() => mocks.handlers.get(channel)!(caller, 'parent'));
  }
  beforeEach(() => {
    generation = 1;
    configureOwnerContext({ read: () => ({ dataOwnerId: 'test-user', generation, boundaryPending: false }), fallbackBaseDir: () => '/unused' });
    vi.stubGlobal('MAIN_WINDOW_VITE_DEV_SERVER_URL', 'http://localhost:5173/');
    vi.stubGlobal('MAIN_WINDOW_VITE_NAME', 'main_window');
    mocks.handlers.clear();
    mocks.create.mockReset().mockResolvedValue({ id: 'child', source: 'side-chat' });
    mocks.list.mockReset().mockResolvedValue([{ id: 'child', source: 'side-chat' }]);
    mocks.broadcast.mockClear();
    registerMakerForkIpc();
  });
  afterEach(() => vi.unstubAllGlobals());

  it.each(['child', 'external', 'unregistered'])('rejects a %s frame on both routes before data access', async kind => {
    for (const channel of channels) await expect(invoke(channel, event(kind))).rejects.toThrow('[PERMISSION_DENIED]');
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('allows a registered top-level app frame to create and list follow-ups', async () => {
    await expect(invoke(channels[0], event())).resolves.toMatchObject({ id: 'child' });
    await expect(invoke(channels[1], event())).resolves.toEqual([{ id: 'child', source: 'side-chat' }]);
    expect(mocks.broadcast).toHaveBeenCalledExactlyOnceWith('child');
  });
  it('probes fork capabilities only through a trusted owner channel and validates target options', async () => {
    const handler = mocks.handlers.get(MAKER_INVOKE.FORK)!;
    await expect(handler(event('external'), { action: 'capabilities' })).rejects.toThrow('PERMISSION_DENIED');
    await expect(runDeviceLinkInvokeContext({ channel: MAKER_INVOKE.FORK, controllerDeviceId: 'phone', sharedTask: {} as never },
      () => handler({}, { action: 'capabilities' }))).rejects.toThrow('PERMISSION_DENIED');
    await expect(handler(event(), { action: 'capabilities' })).resolves.toMatchObject({ forkRequestVersion: 1 });
    await expect(handler(event(), { version: 1, action: 'create', requestId: 'not-a-uuid',
      sourceSessionId: 'source', messageClientId: 'anchor', target: { agentKind: 'pi', model: 'model' } })).rejects.toThrow('INVALID_PARAMS');
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('validates the reserved UUID before starting a fork', async () => {
    const handler = mocks.handlers.get(MAKER_INVOKE.SIDE_CHAT)!;
    const caller = event();
    const childId = '1262e2db-f2b9-408d-9523-ee4e4d781409';
    for (const invalid of ['not-a-uuid', '', null]) {
      await expect(handler(caller, { parentSessionId: 'parent', childId: invalid })).rejects.toThrow('INVALID_PARAMS');
    }
    expect(mocks.create).not.toHaveBeenCalled();
    await handler(caller, { parentSessionId: 'parent', childId });
    expect(mocks.create).toHaveBeenCalledExactlyOnceWith('parent', childId, expect.any(Function));
  });

  it('rejects publishing when the admitted writer has changed', async () => {
    mocks.create.mockImplementationOnce(async (_parent, _child, assertOwner: () => void) => {
      expect(assertOwner).not.toThrow();
      generation++;
      expect(assertOwner).toThrow('[PERMISSION_DENIED]');
      return { id: 'child' };
    });
    await expect(invoke(channels[0], event())).rejects.toThrow('[PERMISSION_DENIED]');
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it('preserves authorized same-account device-link calls without an Electron frame', async () => {
    for (const channel of channels) {
      await expect(runDeviceLinkInvokeContext({ controllerDeviceId: 'phone', channel }, () => invoke(channel, {})))
        .resolves.toEqual(channel === channels[0] ? { id: 'child', source: 'side-chat' } : [{ id: 'child', source: 'side-chat' }]);
    }
  });

  it('preserves wire IPC prefixes when side chat creation fails with forkError codes', async () => {
    const invokeFailure = async (): Promise<Error> => {
      try {
        await invoke(channels[0], event());
      } catch (err) {
        expect(err).toBeInstanceOf(Error);
        return err as Error;
      }
      throw new Error('Expected side chat invocation to reject');
    };

    mocks.create.mockRejectedValueOnce(forkError('NO_PRIOR_ASSISTANT', 'Wait for the first completed reply'));
    const noAssistant = await invokeFailure();
    expect(extractIpcError(new Error(noAssistant.message))).toEqual({
      code: 'NO_PRIOR_ASSISTANT',
      message: 'Wait for the first completed reply',
    });

    mocks.create.mockRejectedValueOnce(forkError('CODEX_FORK_STATE_UNAVAILABLE', 'codex archived'));
    const codexFailed = await invokeFailure();
    expect(extractIpcError(new Error(codexFailed.message))).toEqual({
      code: 'PRECONDITION_FAILED',
      message: 'Could not create a side chat from this history',
    });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it.each([
    ['unsupported history', forkError('UNSUPPORTED_HISTORY', 'private engine detail'), 'The current history cannot be used for a side chat'],
    ['unsupported history with a remote reason', forkError('UNSUPPORTED_HISTORY', '[REMOTE_AGENT_BUSY] private engine detail'), '[REMOTE_AGENT_BUSY] Could not create a side chat from this history'],
    ['unavailable Codex state', forkError('CODEX_FORK_STATE_UNAVAILABLE', 'private engine detail'), 'Could not create a side chat from this history'],
    ['disk failure', Object.assign(new Error('private disk detail'), { code: 'ENOSPC' }), 'Could not create a side chat from this history'],
    ['unknown failure naming the code', new Error('UNSUPPORTED_HISTORY private detail'), 'Could not create a side chat from this history'],
    ['foreign error reusing the code', Object.assign(new Error('private detail'), { code: 'UNSUPPORTED_HISTORY' }), 'Could not create a side chat from this history'],
  ])('returns only the controlled message for %s', async (_label, failure, message) => {
    mocks.create.mockRejectedValueOnce(failure);
    await expect(invoke(channels[0], event())).rejects.toMatchObject({
      code: 'PRECONDITION_FAILED',
      message: `[PRECONDITION_FAILED] ${message}`,
    });
    expect(mocks.broadcast).not.toHaveBeenCalled();
  });

  it.each(['wrong-channel', 'shared-task'])('rejects %s remote context on both routes', async kind => {
    for (const channel of channels) {
      const context = { controllerDeviceId: 'phone', channel: kind === 'wrong-channel' ? 'other' : channel,
        ...(kind === 'shared-task' ? { sharedTask: {} as never } : {}) };
      await expect(runDeviceLinkInvokeContext(context, () => invoke(channel, event())))
        .rejects.toThrow('[PERMISSION_DENIED]');
    }
    expect(mocks.create).not.toHaveBeenCalled();
    expect(mocks.list).not.toHaveBeenCalled();
  });
});

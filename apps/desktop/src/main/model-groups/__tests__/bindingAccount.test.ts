import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { modelGroupCandidateKey } from '../../../shared/modelGroups.js';
import { bindModelGroupSession, readModelGroupRoutedAccount, readModelGroupSessionBinding } from '../sessionBindings.js';
import { desktopModelGroupHandlers, registerModelGroupPendingSelection } from '../ipc.js';

const task = vi.hoisted(() => ({
  dir: '',
  account: undefined as string | undefined,
  target: { agentKind: '', providerId: '', model: 'gpt' },
  plugin: vi.fn(),
  subscription: vi.fn(),
}));

vi.mock('electron', () => ({ ipcMain: {} }));
vi.mock('../../localDb/ipc/messages.js', () => ({}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ warn: vi.fn() }) }));
vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  activeDataOwnerId: () => 'owner',
  ownerScopedPath: (name: string) => join(task.dir, name),
}));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner',
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../device-link/invoke-context.js', () => ({
  isDeviceLinkInvoke: () => true,
  readDeviceLinkModelSelectionOrigin: () => 'owner',
}));
vi.mock('../../localDb/sessionDispatchSnapshot.js', () => ({ getSessionRowSnapshot: async () => task.target }));
vi.mock('../../subscription-accounts/runtime.js', () => ({ bindSessionSubscriptionAccount: task.subscription }));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({ bindSessionPluginEngineAccount: task.plugin }));
vi.mock('../../provider-group/store.js', () => ({ readProviderGroup: () => null }));
vi.mock('../../provider-group/bindings.desktop.js', () => ({}));
vi.mock('../desktopResolver.js', () => ({ readDesktopModelGroupTaskAccount: () => task.account }));

beforeEach(() => {
  task.dir = mkdtempSync(join(tmpdir(), 'route-account-'));
  task.account = undefined;
});

afterEach(() => {
  rmSync(task.dir, { recursive: true, force: true });
  registerModelGroupPendingSelection(null);
  task.plugin.mockReset();
  task.subscription.mockReset();
});

for (const [agentKind, providerId, pin] of [
  ['codex', 'openai', task.subscription],
  ['acp', 'acp-plugin:test:engine', task.plugin],
] as const) {
  it.each(['native', 'proxy', 'refused', 'implicit', 'other'])('binds a pending local ' + agentKind + ' account from another device (%s)', async mode => {
    const sessionId = 'return-to-local';
    const target = { agentKind, providerId, model: 'gpt' };
    const route = { ...target, accountId: 'next' };
    const source = { ...target, agentDeviceId: 'worker', sdkSessionId: mode === 'proxy' ? null : 'remote-id' };
    task.target = source;
    const agentDeviceId = mode === 'implicit' ? undefined : mode === 'other' ? 'other' : null;
    let pickedKey: string | undefined;
    const rebuild = vi.fn();
    registerModelGroupPendingSelection({
      hasLiveSession: () => mode === 'proxy',
      rebuildForAccountChange: rebuild,
      readPendingSessionTarget: () => ({ ...target, agentDeviceId, pickedKey }),
      markPendingModelGroupPick: (_id, key) => { pickedKey = key; },
    });
    pin.mockImplementation(async (_id, _provider, account, options) => {
      if (mode === 'refused' || (options.prepareChange && !await options.prepareChange())) return false;
      task.account = account;
      return true;
    });
    const receipt = await desktopModelGroupHandlers.bindSession({
      sessionId, selection: { type: 'route', id: 'r' }, route, confirmBinding: true,
    });
    const saved = mode === 'native' || mode === 'proxy';
    expect(pickedKey).toBe(saved ? modelGroupCandidateKey(route) : undefined);
    expect(receipt).toEqual(saved ? expect.objectContaining({ deferred: false, pickedKey }) : undefined);
    expect(task.target).toBe(source);
    expect(task.account).toBe(saved ? 'next' : undefined);
    expect(await readModelGroupRoutedAccount(sessionId, providerId)).toBe(task.account);
    expect(pin).toHaveBeenCalledTimes(Number(agentDeviceId === null));
    expect(rebuild).not.toHaveBeenCalled();
  });

  it.each([
    ['refused', undefined], ['threw', undefined], ['missing', undefined], ['saved', undefined],
    ['refused', 'previous'], ['threw', 'previous'], ['stale', 'previous'], ['saved', 'previous'],
    ['refused', 'next'], ['immediate', 'previous'], ['legacy', 'previous'],
    ['rebuild', 'previous'], ['busy', 'previous'], ['live', 'previous'],
  ] as const)('checks %s for ' + agentKind + ' before replacing account %s', async (mode, initial) => {
    const sessionId = 'switch-account';
    const selection = { type: 'route' as const, id: 'r' };
    const target = { agentKind, providerId, model: 'gpt' };
    const route = { ...target, accountId: 'next' };
    const native = mode === 'rebuild' || mode === 'busy';
    let live = mode === 'live';
    task.target = { ...target, ...(native ? { sdkSessionId: 'old' } : {}) };
    task.account = initial;
    const previous = initial && modelGroupCandidateKey({ ...target, accountId: initial });
    if (previous) expect(bindModelGroupSession(sessionId, selection, previous)).toBe(true);
    let pending = previous;
    const mark = vi.fn((_id: string, key: string) => { pending = key; });
    const rebuild = vi.fn(async () => {
      if (mode === 'busy') throw new Error('Task is running');
      task.target = target;
      live = false;
    });
    registerModelGroupPendingSelection({
      hasLiveSession: () => live,
      rebuildForAccountChange: rebuild,
      readPendingSessionTarget: () => previous && mode !== 'immediate' ? { ...target, pickedKey: pending } : null,
      markPendingModelGroupPick: mark,
    });
    const saved = mode === 'saved' || mode === 'immediate' || mode === 'rebuild' || mode === 'live';
    const during = vi.fn();
    pin.mockImplementation(async (_sessionId, _providerId, id, options) => {
      during(await readModelGroupRoutedAccount(sessionId, providerId), pending);
      if (mode === 'threw') throw new Error('storage unavailable');
      if (mode === 'refused' || (initial && !options?.replace)) return false;
      if (options.prepareChange && !await options.prepareChange()) return false;
      if (saved || mode === 'legacy') task.account = id;
      return true;
    });
    const receipt = await desktopModelGroupHandlers.bindSession({
      sessionId, selection, route, ...(mode !== 'legacy' ? { confirmBinding: true } : {}),
    });
    expect(pin).toHaveBeenCalledOnce();
    expect(rebuild).toHaveBeenCalledTimes(Number(native || mode === 'live'));
    const next = modelGroupCandidateKey(route);
    expect(receipt).toEqual(saved ? { sessionId, selection, deferred: false, pickedKey: next } : undefined);
    expect(task.account).toBe(saved ? 'next' : initial);
    if (mode === 'legacy') return;
    expect(during).toHaveBeenCalledExactlyOnceWith(initial, previous);
    expect(await readModelGroupRoutedAccount(sessionId, providerId)).toBe(saved ? 'next' : initial);
    expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(saved ? next : previous);
    expect(pending).toBe(saved ? next : previous);
    expect(mark).toHaveBeenCalledTimes(Number(saved));
  });
}

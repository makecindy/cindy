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
  activeDataOwnerId: () => 'owner',
  ownerScopedPath: (name: string) => join(task.dir, name),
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
  registerModelGroupPendingSelection({});
  task.plugin.mockReset();
  task.subscription.mockReset();
});

for (const [agentKind, providerId, pin] of [
  ['codex', 'openai', task.subscription],
  ['acp', 'acp-plugin:test:engine', task.plugin],
] as const) {
  it.each(['refused', 'threw', 'stale', 'saved'])(
    'publishes the ' + agentKind + ' dispatch account and pending pick only after verification (%s)', async mode => {
      const sessionId = 'switch-account';
      const selection = { type: 'route' as const, id: 'r' };
      const target = { agentKind, providerId, model: 'gpt' };
      task.target = target;
      task.account = 'previous';
      const route = { ...target, accountId: 'next' };
      const previous = modelGroupCandidateKey({ ...target, accountId: 'previous' });
      expect(bindModelGroupSession(sessionId, selection, previous)).toBe(true);
      let pickedKey = previous;
      const mark = vi.fn((_id: string, key: string) => { pickedKey = key; });
      registerModelGroupPendingSelection({
        readPendingSessionTarget: () => ({ ...target, pickedKey }),
        markPendingModelGroupPick: mark,
      });
      const started = Promise.withResolvers<void>();
      const release = Promise.withResolvers<void>();
      pin.mockImplementation(async () => {
        started.resolve();
        await release.promise;
        if (mode === 'threw') throw new Error('storage unavailable');
        if (mode === 'saved') task.account = 'next';
        return mode !== 'refused';
      });
      const result = desktopModelGroupHandlers.bindSession({ sessionId, selection, route, confirmBinding: true });
      await started.promise;
      const during = await readModelGroupRoutedAccount(sessionId, providerId);
      const pendingDuring = pickedKey;
      release.resolve();
      const receipt = await result;
      const saved = mode === 'saved';
      const expected = saved ? modelGroupCandidateKey(route) : previous;
      expect(receipt?.deferred === false).toBe(saved);
      expect(await readModelGroupRoutedAccount(sessionId, providerId)).toBe(saved ? 'next' : 'previous');
      expect(readModelGroupSessionBinding(sessionId)?.pickedKey).toBe(expected);
      expect(pickedKey).toBe(expected);
      expect(mark).toHaveBeenCalledTimes(Number(saved));
      expect(during).toBe('previous');
      expect(pendingDuring).toBe(previous);
    },
  );

  it.each(['refused', 'refusedSame', 'threw', 'missing', 'stale', 'saved', 'replaced', 'legacy'])(
    'checks the task account through the ' + agentKind + ' adapter (%s)', async mode => {
      const target = { agentKind, providerId, model: 'gpt' };
      task.target = target;
      const sessionId = 'task';
      const selection = { type: 'route' as const, id: 'r' };
      const route = { ...target, accountId: 'next' };
      if (mode === 'refusedSame') task.account = 'next';
      if (mode === 'replaced' || mode === 'stale' || mode === 'legacy') task.account = 'previous';
      pin.mockImplementation(async (_sessionId, _providerId, id, options) => {
        if (mode === 'threw') throw new Error('storage unavailable');
        if (mode === 'refused' || mode === 'refusedSame' || (task.account && !options?.replace)) return false;
        if (mode !== 'missing' && mode !== 'stale') task.account = id;
        return true;
      });
      const receipt = await desktopModelGroupHandlers.bindSession({
        sessionId, selection, route, ...(mode !== 'legacy' ? { confirmBinding: true } : {}),
      });
      expect(pin).toHaveBeenCalledOnce();
      if (mode === 'saved' || mode === 'replaced') {
        expect(task.account).toBe('next');
        expect(receipt).toEqual({ sessionId, selection, deferred: false, pickedKey: modelGroupCandidateKey(route) });
      } else {
        expect(receipt).toBeUndefined();
        if (mode === 'legacy') expect(task.account).toBe('previous');
      }
    },
  );
}

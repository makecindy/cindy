import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../../shared/scheduledModelBaseline.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import {
  applyScheduledModelSelection, createScheduledModelScope, ScheduledModelSelectionBusyError, type ScheduledModelSelection,
} from '../scheduledModelSelection.js';

vi.mock('electron', () => ({ app: { getPath: () => '/unused' }, ipcMain: {}, safeStorage: {} }));
vi.mock('../../subscription-accounts/placement.js', () => ({
  isMissingSubscriptionProvider: (id: string) => id === 'anthropic-sub-aaaaaaaa', resolveSubscriptionPoolProvider: () => null,
}));
const { createScheduledTaskAccounts } = await import('../scheduledTaskAccounts.js');

const REMOVED = '[SUBSCRIPTION_ACCOUNT_UNAVAILABLE] The task subscription account is unavailable';
const TASK = 'task';
const route = (providerId: string, accountId?: string | null): ScheduledModelSelection => ({
  agentKind: providerId.startsWith('acp') ? 'acp' : providerId.startsWith('openai') ? 'codex' : 'claude-code',
  agentDeviceId: null, model: 'model', providerId, effort: null, fastMode: false,
  ...(accountId === undefined ? {} : { accountId }),
});
const saved = (providerId: string, priorTaskAccounts?: Record<string, string | null>): ScheduledModelBaseline =>
  ({ ...route(providerId), scopeId: 'scope', ...(priorTaskAccounts ? { priorTaskAccounts } : {}) }) as ScheduledModelBaseline;

let offered: Record<string, string[]>;
let bound: Map<string, string>;
let row: string | null;
let grouped: boolean;
const slotOf = (providerId: string | null | undefined) => providerId?.startsWith('acp') ? 'acp'
  : providerId?.startsWith('openai') ? 'openai' : providerId?.startsWith('anthropic') ? 'anthropic' : null;
const write = vi.fn(async (next: string, expected: string) => {
  if (row !== expected) return { changes: 0 };
  row = next;
  return { changes: 1 };
});
const pin = vi.fn(async (_id: string, providerId: string, accountId: string, onReplaced?: (restore: () => Promise<void>) => void) => {
  if (!offered[providerId]?.includes(accountId)) return false;
  const [slot, previous] = [slotOf(providerId)!, bound.get(slotOf(providerId)!)];
  bound.set(slot, accountId);
  onReplaced?.(async () => { if (previous) bound.set(slot, previous); else bound.delete(slot); });
  return true;
});
const unpin = vi.fn(async (_id: string, providerId: string) => { bound.delete(slotOf(providerId)!); });
const accounts = createScheduledTaskAccounts({
  getDb: () => ({
    exec: async (_sql: string, [next, , expected]: [string, string, string]) => write(next, expected),
    drizzle: { select: () => ({ from: () => ({ where: () => ({ limit: async () => [{ baseline: row, providerId: 'anthropic', agentDeviceId: null }] }) }) }) },
  }) as never,
  readTaskAccount: (_id, providerId) => bound.get(slotOf(providerId)!),
  slotOf, pin, unpin, isGrouped: () => grouped,
  find: (providerId, accountId) => offered[providerId]?.includes(accountId) ? 'here'
    : Object.values(offered).some(ids => ids.includes(accountId)) ? 'elsewhere' : 'removed',
});
const scope = (apply = vi.fn(async (_id: string, selection: ScheduledModelSelection) => {
  const change = accounts.switchTo(TASK, selection, true);
  change?.validate();
  await change?.prepare();
  return selection;
}), extra: Partial<Parameters<typeof createScheduledModelScope>[0]> = {}) => ({
  apply,
  ...createScheduledModelScope({
    createId: () => 'scope', isBusy: () => false,
    read: async () => ({ profile: route('anthropic'), baseline: row }) as never,
    write: async (_id, next) => { row = next ? JSON.stringify(next) : null; },
    apply, resolveRestoreProfile: accounts.resolveRestoreProfile, restorePriorTaskAccounts: accounts.restore,
    removedAccount: accounts.removedAccount, ...extra,
  }),
});

beforeEach(() => {
  offered = { anthropic: ['own', 'borrowed'], openai: ['codex-own', 'codex-borrowed'], 'acp-plugin:tool': ['tool-own', 'tool-borrowed'] };
  bound = new Map();
  row = null;
  grouped = false;
  vi.clearAllMocks();
});

describe('switching a task to an account', () => {
  it.each([['anthropic', 'own', 'borrowed'], ['openai', 'codex-own', 'codex-borrowed'], ['acp-plugin:tool', 'tool-own', 'tool-borrowed']])(
    'refuses a removed %s account and leaves the task as it was', async (providerId, own, borrowed) => {
      bound.set(slotOf(providerId)!, own);
      row = JSON.stringify(saved(providerId));
      const before = row;
      const change = accounts.switchTo(TASK, route(providerId, borrowed))!;
      offered[providerId] = [own];
      expect(change.validate).toThrow(REMOVED);
      await expect(change.prepare()).rejects.toThrow(REMOVED);
      expect([bound.get(slotOf(providerId)!), row]).toEqual([own, before]);
      expect(pin).not.toHaveBeenCalled();
    });

  it.each([true, false])('puts the previous account back when the chosen one disappears while it is being saved (saved first: %s)', async savedFirst => {
    bound.set('anthropic', 'own');
    row = JSON.stringify(saved('anthropic'));
    pin.mockImplementationOnce(async (id, providerId, accountId, onReplaced) => {
      if (savedFirst) await pin(id, providerId, accountId, onReplaced);
      offered.anthropic = ['own'];
      return savedFirst;
    });
    await expect(accounts.switchTo(TASK, route('anthropic', 'borrowed'))!.prepare()).rejects.toThrow(REMOVED);
    expect(bound.get('anthropic')).toBe('own');
  });

  it('puts the previous account back when the task itself could not be saved', async () => {
    bound.set('anthropic', 'own');
    row = JSON.stringify(saved('anthropic'));
    for (const accountId of ['borrowed', null]) {
      const rollback = await accounts.switchTo(TASK, route('anthropic', accountId))!.prepare();
      expect(bound.get('anthropic')).toBe(accountId ?? undefined);
      await rollback();
      expect(bound.get('anthropic')).toBe('own');
    }
    expect(parseScheduledModelBaseline(row)?.priorTaskAccounts).toEqual({ anthropic: 'own' });
  });

  it('reports a failed account write instead of continuing on another account', async () => {
    bound.set('anthropic', 'own');
    pin.mockRejectedValueOnce(new Error('disk full'));
    await expect(accounts.switchTo(TASK, route('anthropic', 'borrowed'))!.prepare()).rejects.toThrow('disk full');
    unpin.mockRejectedValueOnce(new Error('disk full'));
    await expect(accounts.switchTo(TASK, route('anthropic', null))!.prepare()).rejects.toThrow('disk full');
    expect(bound.get('anthropic')).toBe('own');
  });

  it('stops before changing the account when another writer changed the saved choice', async () => {
    bound.set('anthropic', 'own');
    row = JSON.stringify(saved('anthropic'));
    write.mockResolvedValueOnce({ changes: 0 });
    await expect(accounts.switchTo(TASK, route('anthropic', 'borrowed'))!.prepare()).rejects.toBeInstanceOf(ScheduledModelSelectionBusyError);
    expect(bound.get('anthropic')).toBe('own');
  });

  it.each([['the same account', false], ['a changed account', true]])('checks %s before and after the model is applied', async (_name, changes) => {
    const target = { ...route('anthropic'), status: 'active', source: 'desktop', remoteHostId: null, subscriptionAccountChanges: changes };
    const run = (applyModel: () => Promise<void>) => applyScheduledModelSelection(route('anthropic', 'own'), {
      getTarget: async () => target as never, isBusy: () => false, resolveSelection: async selection => selection,
      switchHarness: async () => ({ engineReady: true }), applyModel, assertAccount: accounts.assertAvailable,
    });
    await expect(run(async () => {})).resolves.toMatchObject({ accountId: 'own' });
    await expect(run(async () => { offered.anthropic = []; })).rejects.toThrow(REMOVED);
    const applyModel = vi.fn(async () => {});
    await expect(run(applyModel)).rejects.toThrow(REMOVED);
    expect(applyModel).not.toHaveBeenCalled();
  });

  it('leaves routes without a named local account alone', () => {
    offered = {};
    for (const selection of [route('anthropic'), route('anthropic', null), { ...route('anthropic', 'gone'), agentDeviceId: 'other-computer' }]) {
      expect(() => accounts.assertAvailable(selection)).not.toThrow();
    }
  });
});

describe('returning a task to its own account', () => {
  const borrow = () => {
    bound.set('anthropic', 'borrowed');
    row = JSON.stringify(saved('anthropic', { anthropic: 'own' }));
  };

  it('keeps refusing while the account is gone, then returns once it is back', async () => {
    borrow();
    const before = row;
    const s = scope();
    offered.anthropic = ['borrowed'];
    for (const options of [{}, { scheduled: true }]) await expect(s.restoreBeforeSend(TASK, options)).rejects.toThrow(REMOVED);
    expect([row, bound.get('anthropic')]).toEqual([before, 'borrowed']);
    expect(s.apply).not.toHaveBeenCalled();
    offered.anthropic = ['own', 'borrowed'];
    await s.restoreBeforeSend(TASK);
    expect([row, bound.get('anthropic')]).toEqual([null, 'own']);
  });

  it('refuses when the account the task still uses was removed before any swap', async () => {
    bound.set('anthropic', 'own');
    row = JSON.stringify(saved('anthropic'));
    offered.anthropic = ['borrowed'];
    await expect(scope().restoreBeforeSend(TASK)).rejects.toThrow(REMOVED);
    offered.elsewhere = ['own'];
    await expect(scope().restoreBeforeSend(TASK)).resolves.toBeUndefined();
  });

  it('continues with an automatic account after the user picks again', async () => {
    borrow();
    offered.anthropic = ['borrowed'];
    const released = accounts.releaseRemoved(TASK, parseScheduledModelBaseline(row)!);
    expect(released.priorTaskAccounts).toEqual({ anthropic: null });
    row = JSON.stringify(released);
    await scope().restoreBeforeSend(TASK);
    expect([row, bound.has('anthropic')]).toEqual([null, false]);
  });

  it('does not release an account that is still there', () => {
    const baseline = saved('anthropic', { anthropic: 'own' });
    expect(accounts.releaseRemoved(TASK, baseline)).toBe(baseline);
  });

  it('lets a model group choose again when the account it picked is gone', async () => {
    borrow();
    grouped = true;
    offered.anthropic = ['borrowed'];
    const s = scope();
    await s.restoreBeforeSend(TASK);
    expect(s.apply).toHaveBeenCalledWith(TASK, expect.objectContaining({ providerId: 'anthropic', accountId: null }));
    expect([row, bound.has('anthropic')]).toEqual([null, false]);
  });

  it('drops a borrowed account on another provider when the old one there is gone', async () => {
    bound.set('openai', 'codex-borrowed');
    offered.openai = ['codex-borrowed'];
    row = JSON.stringify(saved('anthropic', { openai: 'codex-own' }));
    await scope().restoreBeforeSend(TASK);
    expect([row, bound.has('openai')]).toEqual([null, false]);
  });

  it.each([
    ['a saved replacement', false, true, null], ['no replacement', false, false, REMOVED], ['a model group', true, false, null],
  ])('handles a removed separate connection with %s', async (_name, inGroup, recovers, message) => {
    grouped = inGroup;
    row = JSON.stringify(saved('anthropic-sub-aaaaaaaa'));
    const before = row;
    const onRestoreDeferred = vi.fn();
    const unavailable = vi.fn(async () => throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'provider is unavailable'));
    const attempt = scope(unavailable as never, { onRestoreDeferred, recoverUnavailableBaseline: async () => recovers }).restoreBeforeSend(TASK);
    if (message) await expect(attempt).rejects.toThrow(message);
    else await expect(attempt).resolves.toBeUndefined();
    expect(row).toBe(before);
    expect(onRestoreDeferred).toHaveBeenCalledTimes(Number(inGroup));
  });

  it('still postpones the return for other reasons', async () => {
    borrow();
    const onRestoreDeferred = vi.fn();
    const signedOut = vi.fn(async () => throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'signed out'));
    await scope(signedOut as never, { onRestoreDeferred }).restoreBeforeSend(TASK);
    expect(onRestoreDeferred).toHaveBeenCalledOnce();
  });
});

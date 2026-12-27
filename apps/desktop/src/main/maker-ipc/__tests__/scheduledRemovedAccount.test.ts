import { beforeEach, describe, expect, it, vi } from 'vitest';
import { parseScheduledModelBaseline, type ScheduledModelBaseline } from '../../../shared/scheduledModelBaseline.js';
import { throwIpcError } from '../../utils/ipcValidate.js';
import {
  applyScheduledModelSelection, createScheduledModelScope, ScheduledModelSelectionBusyError, type ScheduledModelSelection,
} from '../scheduledModelSelection.js';

vi.mock('electron', () => ({ app: { getPath: () => '/unused' }, ipcMain: {}, safeStorage: {} }));
vi.mock('../../subscription-accounts/placement.js', () => ({
  missingSubscriptionProviderKind: (id: string) => id === 'anthropic-sub-aaaaaaaa' ? 'anthropic' : undefined,
  resolveSubscriptionPoolProvider: () => null,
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
let through: string | undefined;
let gone: string[];
const slotOf = (providerId: string | null | undefined) => !providerId || gone.includes(providerId) ? null
  : providerId.startsWith('acp') ? 'acp' : providerId?.startsWith('openai') ? 'openai' : providerId?.startsWith('anthropic') ? 'anthropic' : null;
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
  offers: (providerId, accountId) => offered[providerId]?.includes(accountId) ?? false,
  boundThrough: (_id, providerId) => through ?? providerId,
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
  through = undefined;
  gone = [];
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

  it('leaves a task that never left its account to the ordinary checks', async () => {
    bound.set('anthropic', 'own');
    row = JSON.stringify(saved('anthropic'));
    await accounts.recordBeforeMove(TASK, route('anthropic'));
    expect(write).not.toHaveBeenCalled();
    offered.anthropic = ['borrowed'];
    await expect(scope().restoreBeforeSend(TASK)).resolves.toBeUndefined();
    expect(bound.get('anthropic')).toBe('own');
  });

  it.each([
    ['another connection of the same service', route('anthropic-second')], ['another service', route('openai')],
    ['another computer', { ...route('anthropic'), agentDeviceId: 'other-computer' }],
  ])('remembers the account when an automation without a named account moves the task to %s', async (_name, selection) => {
    offered['anthropic-second'] = ['second'];
    bound.set('anthropic', 'own');
    row = JSON.stringify(saved('anthropic'));
    await accounts.recordBeforeMove(TASK, selection);
    expect(parseScheduledModelBaseline(row)?.priorTaskAccounts).toEqual({ anthropic: 'own' });
    bound.set('anthropic', 'second');
    offered['anthropic-second'] = [];
    await scope().restoreBeforeSend(TASK);
    expect([row, bound.get('anthropic')]).toEqual([null, 'own']);
  });

  it('does not take an account of another connection for the one the task owns', async () => {
    through = 'anthropic';
    bound.set('anthropic', 'own');
    offered['anthropic-second'] = ['second'];
    row = JSON.stringify(saved('anthropic-second'));
    await accounts.switchTo(TASK, route('anthropic', 'borrowed'))!.prepare();
    expect(parseScheduledModelBaseline(row)?.priorTaskAccounts).toEqual({ 'anthropic-second': null });
    await scope().restoreBeforeSend(TASK);
    expect([row, bound.has('anthropic')]).toEqual([null, false]);
  });

  it('keeps refusing after the connection itself disappears, until the user picks another one', async () => {
    bound.set('openai', 'codex-borrowed');
    offered['openai-old'] = ['old-own'];
    row = JSON.stringify(saved('openai-old', { 'openai-old': 'old-own' }));
    offered['openai-old'] = [];
    await expect(scope().restoreBeforeSend(TASK)).rejects.toThrow(REMOVED);
    gone = ['openai-old'];
    const unavailable = vi.fn(async () => throwIpcError('MODEL_SELECTION_UNAVAILABLE', 'provider is unavailable'));
    await expect(scope(unavailable as never).restoreBeforeSend(TASK)).rejects.toThrow(REMOVED);
    expect(unavailable).toHaveBeenCalledOnce();
    const previous = parseScheduledModelBaseline(row)!;
    row = JSON.stringify(accounts.releaseRemoved(previous, { ...previous, providerId: 'openai' }));
    await scope().restoreBeforeSend(TASK);
    expect([row, bound.has('openai')]).toEqual([null, false]);
  });

  it('refuses when the account disappears while the task is being moved back', async () => {
    bound.set('anthropic', 'own');
    row = JSON.stringify(saved('anthropic', { anthropic: 'own' }));
    const before = row;
    const apply = vi.fn(async (_id: string, selection: ScheduledModelSelection) => { offered.anthropic = []; return selection; });
    await expect(scope(apply).restoreBeforeSend(TASK)).rejects.toThrow(REMOVED);
    expect(row).toBe(before);
  });

  it('continues with an automatic account after the user picks again', async () => {
    borrow();
    offered.anthropic = ['borrowed'];
    const previous = parseScheduledModelBaseline(row)!;
    const released = accounts.releaseRemoved(previous, previous);
    expect(released.priorTaskAccounts).toEqual({ anthropic: null });
    row = JSON.stringify(released);
    await scope().restoreBeforeSend(TASK);
    expect([row, bound.has('anthropic')]).toEqual([null, false]);
  });

  it('releases only what the newly picked source cannot offer', () => {
    const own = saved('anthropic', { anthropic: 'own', openai: 'codex-own' });
    expect(accounts.releaseRemoved(own, own).priorTaskAccounts).toEqual(own.priorTaskAccounts);
    offered.openai = [];
    expect(accounts.releaseRemoved(own, { ...own, providerId: 'openai' }).priorTaskAccounts).toEqual({ anthropic: 'own', openai: null });
    const unrecorded = saved('anthropic');
    expect(accounts.releaseRemoved(unrecorded, unrecorded)).toBe(unrecorded);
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

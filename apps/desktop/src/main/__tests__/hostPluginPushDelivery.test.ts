import { describe, expect, it, onTestFinished, vi } from 'vitest';

import { SKILLHUB_LOCAL_STATE_CHANGED } from '@cindy/maker-shared/host-channel-contract';
import { SESSION_IMPORT_PROGRESS_CHANNEL, type ImportJobView } from '../../shared/sessionImport';
import { CardActionPendingTracker } from '../cindy-brain/cardActionPending';
import {
  MARKET_REMOVAL_NOTICE_PUSH_CHANNEL,
  MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL,
} from '../../../../../packages/maker-shared/src/hostMarketInstallProtocol';
import { ORCA_SAVED_TEAMS_CHANGED } from '@cindy/maker-shared/host-ipc-registry';
import { PROJECT_IMPORTS_CHANGED_CHANNEL } from '@cindy/maker-shared/project-alias-sync';
import { HOOK_CONTROL_EVENT } from '../../shared/hookControlIpc';
import { MODEL_ACCESS_STATUS_CHANNEL } from '../../shared/modelAccess';
import { PEER_INBOX_CHANGED_CHANNEL } from '../../shared/peerInbox';
import { PLUGIN_ENGINES_PUSH } from '../../shared/pluginEngines';
import { TASK_ARCHIVE_NOTICE, TASK_MANAGEMENT_CHANGED } from '../../shared/taskManagement';
import { MAKER_PUSH } from '../maker-ipc/channels';
import { deliverHostPluginPush, deliverHostPreferencePush, deliverHostSkillhubRefresh, isHostActiveOwnerPush, type HostPluginPushWindow } from '../hostPluginPushDelivery';

const activeOwner = { dataOwnerId: 'account-a', ownerGeneration: 7 };

type Fixture = HostPluginPushWindow & { trusted: boolean };

function windowFixture(trusted: boolean): Fixture {
  return { webContents: { send: vi.fn() }, trusted };
}

type Overrides = Partial<{
  channel: string;
  payload: unknown;
  ownerStamp: unknown;
  activeOwner: { dataOwnerId: string | null; ownerGeneration: number };
  boundaryPending: boolean;
}>;

function deliver(windows: Fixture[], overrides: Overrides = {}): number {
  return deliverHostPluginPush({
    channel: 'ghosts:card-updated',
    payload: { card: 'fixture' },
    ownerStamp: { ...activeOwner },
    windows,
    isTrusted: window => window.trusted,
    activeOwner,
    boundaryPending: false,
    ...overrides,
  });
}

describe('deliverHostPluginPush', () => {
  const importJob: ImportJobView = { requestId: 'job', status: 'done', startedAt: 1, finishedAt: 2, items: [] };
  it.each([
    ['ghosts:session-activity', { sessionId: 'session-fixture', busy: true }],
    ['ghosts:session-activity', { sessionId: 'session-fixture', busy: false }],
    [SESSION_IMPORT_PROGRESS_CHANNEL, importJob],
    ['maker:cross-agent:step', { itemId: 'mcp:demo', status: 'success' }],
    ['ghosts:card-pending', { callId: 'card', sessionId: 'task', pending: null }],
    ['worktree:changed', { sessionId: 'task' }],
  ])('routes %s only to trusted windows in the active account generation', (channel, payload) => {
    expect(isHostActiveOwnerPush(channel)).toBe(true);
    expect(isHostActiveOwnerPush(channel + ':other')).toBe(false);
    const main = windowFixture(true);
    const secondary = windowFixture(true);
    const untrusted = windowFixture(false);
    const windows = [main, secondary, untrusted];
    const signedOut = { ...activeOwner, dataOwnerId: null };
    for (const overrides of [
      { ownerStamp: undefined },
      { ownerStamp: { ...activeOwner, dataOwnerId: 'account-b' } },
      { ownerStamp: { ...activeOwner, ownerGeneration: 6 } },
      { activeOwner: signedOut, ownerStamp: signedOut },
      { boundaryPending: true },
    ]) expect(deliver(windows, { channel, payload, ...overrides })).toBe(0);
    expect(deliver(windows, { channel, payload })).toBe(2);
    for (const window of [main, secondary]) {
      expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, payload, activeOwner);
    }
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    MARKET_REMOVAL_NOTICE_PUSH_CHANNEL,
    MARKET_UPDATE_CONSENT_HOLDS_PUSH_CHANNEL,
  ])('routes %s only to trusted windows in the active owner generation', channel => {
    expect(isHostActiveOwnerPush(channel)).toBe(true);
    const main = windowFixture(true);
    const secondary = windowFixture(true);
    const untrusted = windowFixture(false);
    const windows = [main, secondary, untrusted];
    const signedOut = { ...activeOwner, dataOwnerId: null };
    for (const overrides of [
      { ownerStamp: undefined },
      { ownerStamp: { ...activeOwner, dataOwnerId: 'account-b' } },
      { ownerStamp: { ...activeOwner, ownerGeneration: 6 } },
      { activeOwner: signedOut, ownerStamp: signedOut },
      { boundaryPending: true },
    ]) expect(deliver(windows, { channel, payload: undefined, ...overrides })).toBe(0);
    expect(deliver(windows, { channel, payload: undefined })).toBe(2);
    for (const window of [main, secondary]) {
      expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, undefined);
    }
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    ['done', 'Saving', [['pending', undefined], [null, undefined]]],
    ['rejected', 'Saving', [['pending', undefined], ['rejected', 'Declined']]],
    ['revoked', 'Saving', [['pending', undefined], [null, undefined]]],
    ['timeout', 'Saving', [['pending', undefined], ['slow', undefined], ['unconfirmed', undefined]]],
    ['timeout', undefined, [['pending', undefined], [null, undefined]]],
  ] as const)('forwards a card action that ends as %s with label %s to its own account windows', (end, label, expected) => {
    vi.useFakeTimers();
    onTestFinished(() => { vi.useRealTimers(); });
    const windows = [windowFixture(true), windowFixture(true), windowFixture(false)];
    let current = activeOwner;
    const tracker = new CardActionPendingTracker({
      now: Date.now, newClickId: () => 'cardclick1',
      setTimer: (fn, ms) => setTimeout(fn, ms), clearTimer: timer => clearTimeout(timer as ReturnType<typeof setTimeout>),
      onChange: payload => {
        const channel = 'ghosts:card-pending';
        if (isHostActiveOwnerPush(channel)) deliver(windows, { channel, payload, activeOwner: current });
      },
    });
    onTestFinished(() => tracker.clear());
    const run = () => {
      const clickId = tracker.begin({ callId: 'card', spawnCallId: 'next', ghostId: 'demo', sessionId: 'task', actionId: 'save', label });
      if (end === 'timeout') vi.advanceTimersByTime(45_000);
      else if (end === 'revoked') tracker.cancel('card', clickId);
      else tracker.acknowledge('demo', { clickId, status: end, note: 'Declined' });
    };
    run();
    for (const window of windows.slice(0, 2)) {
      expect(vi.mocked(window.webContents.send).mock.calls.map(([, change]) => {
        const { pending } = change as { pending: { phase: string; note?: string } | null };
        return [pending?.phase ?? null, pending?.note];
      })).toEqual(expected);
    }
    current = { dataOwnerId: 'account-b', ownerGeneration: 8 };
    run();
    for (const window of windows.slice(0, 2)) expect(window.webContents.send).toHaveBeenCalledTimes(expected.length);
    expect(windows[2]!.webContents.send).not.toHaveBeenCalled();
  });

  it('delivers a Host ghost push once to each trusted window of the same owner generation', () => {
    const trusted = [windowFixture(true), windowFixture(true)];
    const untrusted = windowFixture(false);

    expect(deliver([...trusted, untrusted])).toBe(2);
    for (const window of trusted) expect(window.webContents.send).toHaveBeenCalledTimes(1);
    expect(trusted[0].webContents.send).toHaveBeenCalledWith('ghosts:card-updated', { card: 'fixture' },
      { ...activeOwner });
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });

  it('forwards pending and release for a visible card action only to trusted windows of the active owner', () => {
    const channel = 'ghosts:card-pending';
    expect(isHostActiveOwnerPush(channel)).toBe(true);
    expect(isHostActiveOwnerPush(channel + ':other')).toBe(false);

    const main = windowFixture(true);
    const secondary = windowFixture(true);
    const untrusted = windowFixture(false);
    const windows = [main, secondary, untrusted];
    const released = { callId: 'original-card', sessionId: 'task', pending: null };
    const pending = { ...released, pending: { clickId: 'action-click', actionId: 'run', phase: 'pending' } };
    const signedOut = { dataOwnerId: null, ownerGeneration: 8 };

    for (const overrides of [
      { ownerStamp: undefined },
      { ownerStamp: { ...activeOwner, dataOwnerId: 'account-b' } },
      { ownerStamp: { ...activeOwner, ownerGeneration: 6 } },
      { ownerStamp: signedOut, activeOwner: signedOut },
      { boundaryPending: true },
    ]) {
      expect(deliver(windows, { channel, payload: released, ...overrides })).toBe(0);
    }
    expect(deliver(windows, { channel, payload: pending })).toBe(2);
    expect(deliver(windows, { channel, payload: released })).toBe(2);
    for (const window of [main, secondary]) {
      expect(window.webContents.send).toHaveBeenCalledTimes(2);
      expect(window.webContents.send).toHaveBeenNthCalledWith(1, channel, pending, activeOwner);
      expect(window.webContents.send).toHaveBeenNthCalledWith(2, channel, released, activeOwner);
    }
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });

  it('drops a push produced for another account', () => {
    const windows = [windowFixture(true)];

    expect(deliver(windows, { ownerStamp: { dataOwnerId: 'account-b', ownerGeneration: 7 } })).toBe(0);
    expect(windows[0].webContents.send).not.toHaveBeenCalled();
  });

  it('drops a push from the same account but an older generation', () => {
    const windows = [windowFixture(true)];

    expect(deliver(windows, { ownerStamp: { dataOwnerId: 'account-a', ownerGeneration: 6 } })).toBe(0);
    expect(windows[0].webContents.send).not.toHaveBeenCalled();
  });

  it('drops a ghost push that carries no owner stamp', () => {
    const windows = [windowFixture(true)];

    expect(deliver(windows, { ownerStamp: undefined })).toBe(0);
    expect(windows[0].webContents.send).not.toHaveBeenCalled();
  });

  it('drops a ghost push while an account switch is pending', () => {
    const windows = [windowFixture(true)];

    expect(deliver(windows, { boundaryPending: true })).toBe(0);
    expect(windows[0].webContents.send).not.toHaveBeenCalled();
  });

  it('forwards preference and recommendation invalidations without a mirror or cached payloads', () => {
    const windows = [windowFixture(true), windowFixture(false)];
    expect(deliver(windows, { channel: 'ghosts:errand-prefs-changed', payload: { ghostId: 'demo', config: {} } })).toBe(1);
    expect(deliver(windows, { channel: 'ghosts:errand-prefs-changed', payload: {} })).toBe(1);
    expect(deliver(windows, { channel: 'ghosts:recommendations-changed', payload: { sources: [] } })).toBe(1);
    expect(windows[0].webContents.send).toHaveBeenNthCalledWith(1, 'ghosts:errand-prefs-changed', { ghostId: 'demo' }, activeOwner);
    expect(windows[0].webContents.send).toHaveBeenNthCalledWith(2, 'ghosts:errand-prefs-changed', { ghostId: null }, activeOwner);
    expect(windows[0].webContents.send).toHaveBeenNthCalledWith(3, 'ghosts:recommendations-changed', {}, activeOwner);
    expect(windows[1].webContents.send).not.toHaveBeenCalled();
  });

  it('keeps group roster changes in the matching trusted window owner scope', () => {
    const trusted = windowFixture(true);
    const untrusted = windowFixture(false);
    const windows = [trusted, untrusted];
    const group = { channel: 'maker:bot-group:changed', payload: { groupId: 'group-fixture', change: 'updated' } };

    expect(deliver(windows, { ...group, ownerStamp: undefined })).toBe(0);
    expect(deliver(windows, { ...group, ownerStamp: { ...activeOwner, ownerGeneration: 6 } })).toBe(0);
    expect(deliver(windows, { ...group, boundaryPending: true })).toBe(0);
    expect(deliver(windows, group)).toBe(1);
    expect(trusted.webContents.send).toHaveBeenCalledExactlyOnceWith(group.channel, group.payload, activeOwner);
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });

  it('keeps delivering the other Host pushes, stamped or not', () => {
    const windows = [windowFixture(true), windowFixture(true)];

    expect(deliver(windows, { channel: 'usage:today-spend-changed', ownerStamp: undefined })).toBe(2);
    expect(deliver(windows, { channel: 'usage:today-spend-changed',
      ownerStamp: { dataOwnerId: 'account-b', ownerGeneration: 1 } })).toBe(2);
    expect(windows[0].webContents.send).toHaveBeenCalledWith('usage:today-spend-changed', { card: 'fixture' });
    expect(windows[0].webContents.send).toHaveBeenLastCalledWith('usage:today-spend-changed', { card: 'fixture' },
      { dataOwnerId: 'account-b', ownerGeneration: 1 });
  });

  it('scopes a recent directory removal push and accepts legacy unstamped refreshes', () => {
    const trusted = windowFixture(true);
    const windows = [trusted, windowFixture(false)];
    const event = { channel: 'local-db:recent-workdirs:changed', payload: {} };
    const legacy = { ...event, payload: { path: '/fixture/project' }, ownerStamp: undefined };
    expect(deliver(windows, { ...event, ownerStamp: { ...activeOwner, ownerGeneration: 6 } })).toBe(0);
    expect(deliver(windows, { ...event, boundaryPending: true })).toBe(0);
    expect(deliver(windows, event)).toBe(1);
    expect(deliver(windows, legacy)).toBe(1);
    expect(trusted.webContents.send).toHaveBeenNthCalledWith(1, event.channel, event.payload, activeOwner);
    expect(trusted.webContents.send).toHaveBeenNthCalledWith(2, legacy.channel, legacy.payload);
  });

  it('only refreshes companion profiles for a trusted window on the producing owner generation', () => {
    const windows = [windowFixture(true), windowFixture(false)];
    const event = { channel: 'maker:bot-profile:changed', payload: { botId: 'cindy-default', change: 'created' } };
    expect(deliver(windows, { ...event, ownerStamp: undefined })).toBe(0);
    expect(deliver(windows, { ...event, ownerStamp: { ...activeOwner, ownerGeneration: 6 } })).toBe(0);
    expect(deliver(windows, { ...event, boundaryPending: true })).toBe(0);
    expect(deliver(windows, event)).toBe(1);
    expect(windows[0].webContents.send).toHaveBeenCalledExactlyOnceWith(event.channel, event.payload, activeOwner);
    expect(windows[1].webContents.send).not.toHaveBeenCalled();
  });

  it.each(['pause', 'resume'])('routes a Host companion %s only to trusted windows of the active owner generation', action => {
    const windows = [windowFixture(true), windowFixture(true), windowFixture(false)];
    const event = { channel: 'maker:bot-lifecycle:changed', payload: { botId: 'cindy-default', action } };
    const signedOut = { dataOwnerId: null, ownerGeneration: 7 };
    expect(isHostActiveOwnerPush(event.channel)).toBe(true);
    expect(isHostActiveOwnerPush(event.channel + ':other')).toBe(false);
    expect(deliver(windows, { ...event, activeOwner: signedOut, ownerStamp: signedOut })).toBe(0);
    expect(deliver(windows, { ...event, ownerStamp: undefined })).toBe(0);
    expect(deliver(windows, { ...event, ownerStamp: { dataOwnerId: 'account-b', ownerGeneration: 7 } })).toBe(0);
    expect(deliver(windows, { ...event, ownerStamp: { ...activeOwner, ownerGeneration: 6 } })).toBe(0);
    expect(deliver(windows, { ...event, boundaryPending: true })).toBe(0);
    expect(deliver(windows, event)).toBe(2);
    expect(windows[0].webContents.send).toHaveBeenCalledExactlyOnceWith(event.channel, event.payload, activeOwner);
    expect(windows[1].webContents.send).toHaveBeenCalledExactlyOnceWith(event.channel, event.payload, activeOwner);
    expect(windows[2].webContents.send).not.toHaveBeenCalled();
  });

  it('refreshes a task change card in every trusted window only on the producing owner generation', () => {
    const main = windowFixture(true);
    const secondary = windowFixture(true);
    const untrusted = windowFixture(false);
    const windows = [main, secondary, untrusted];
    const event = {
      channel: 'maker:turn-change-set:updated',
      payload: { sessionId: 'task-fixture', summary: { id: 'change-fixture', sessionId: 'task-fixture', workspaceState: 'undone' } },
    };
    expect(deliver(windows, { ...event, ownerStamp: undefined })).toBe(0);
    expect(deliver(windows, { ...event, ownerStamp: { dataOwnerId: 'account-b', ownerGeneration: 7 } })).toBe(0);
    expect(deliver(windows, { ...event, ownerStamp: { ...activeOwner, ownerGeneration: 6 } })).toBe(0);
    expect(deliver(windows, { ...event, boundaryPending: true })).toBe(0);
    const signedOut = { dataOwnerId: null, ownerGeneration: activeOwner.ownerGeneration };
    expect(deliver(windows, { ...event, activeOwner: signedOut, ownerStamp: signedOut })).toBe(0);
    expect(deliver(windows, event)).toBe(2);
    expect(main.webContents.send).toHaveBeenCalledExactlyOnceWith(event.channel, event.payload, activeOwner);
    expect(secondary.webContents.send).toHaveBeenCalledExactlyOnceWith(event.channel, event.payload, activeOwner);
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });

  it('keeps bot-group outbox changes in the matching trusted window owner scope', () => {
    const windows = [windowFixture(true), windowFixture(false)];
    const event = {
      channel: 'maker:bot-group:outbox-changed',
      payload: { owner: { dataOwnerId: activeOwner.dataOwnerId, generation: activeOwner.ownerGeneration }, instanceId: 'host-1', revision: 2 },
    };
    expect(deliver(windows, { ...event, ownerStamp: undefined })).toBe(0);
    expect(deliver(windows, { ...event, ownerStamp: { ...activeOwner, ownerGeneration: 6 } })).toBe(0);
    expect(deliver(windows, { ...event, boundaryPending: true })).toBe(0);
    expect(deliver(windows, event)).toBe(1);
    expect(windows[0].webContents.send).toHaveBeenCalledExactlyOnceWith(event.channel, event.payload, activeOwner);
    expect(windows[1].webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    [MAKER_PUSH.BOT_WORKBENCH_CHANGED, { botId: 'bot-fixture' }],
    [PEER_INBOX_CHANGED_CHANNEL, null],
    [PROJECT_IMPORTS_CHANGED_CHANNEL, { jobs: [] }],
    [ORCA_SAVED_TEAMS_CHANGED, 3],
    [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_APPLIED, { sessionId: 'task' }],
    [MAKER_PUSH.SESSION_CREDENTIAL_SWITCH_FAILED, { sessionId: 'task' }],
    [HOOK_CONTROL_EVENT.STATUS_CHANGED, { enabled: true }],
    [HOOK_CONTROL_EVENT.SHARED_PREFS_CHANGED, { prefs: {} }],
    [HOOK_CONTROL_EVENT.TELEGRAM_BEHAVIOR_CHANGED, { bindingId: 'binding' }],
    [HOOK_CONTROL_EVENT.WORKSPACE_PROVIDER_SOURCE_CHANGED, []],
    [PLUGIN_ENGINES_PUSH.CHANGED, []],
    [MODEL_ACCESS_STATUS_CHANNEL, { state: 'ok', source: 'server', endpoint: null, accountTier: 'free' }],
    [TASK_ARCHIVE_NOTICE, { ownerId: 'account-a', batchId: 'batch', count: 2 }],
    [TASK_MANAGEMENT_CHANGED, { ownerId: 'account-a' }],
  ])('forwards host live push %s only to trusted windows in the active account generation', (channel, payload) => {
    expect(isHostActiveOwnerPush(channel)).toBe(true);
    expect(isHostActiveOwnerPush(channel + ':other')).toBe(false);
    const main = windowFixture(true);
    const secondary = windowFixture(true);
    const untrusted = windowFixture(false);
    const windows = [main, secondary, untrusted];
    const signedOut = { ...activeOwner, dataOwnerId: null };
    for (const overrides of [
      { ownerStamp: undefined },
      { ownerStamp: { ...activeOwner, dataOwnerId: 'account-b' } },
      { ownerStamp: { ...activeOwner, ownerGeneration: 6 } },
      { activeOwner: signedOut, ownerStamp: signedOut },
      { boundaryPending: true },
    ]) expect(deliver(windows, { channel, payload, ...overrides })).toBe(0);
    expect(deliver(windows, { channel, payload })).toBe(2);
    for (const window of [main, secondary]) {
      expect(window.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, payload, activeOwner);
    }
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });
});

describe('deliverHostSkillhubRefresh', () => {
  it.each([
    [SKILLHUB_LOCAL_STATE_CHANGED, []],
    ['skillhub:usage-analytics-refreshed', [{}]],
  ] as const)('delivers %s only to trusted windows with its existing payload', (channel, args) => {
    const trusted = windowFixture(true);
    const untrusted = windowFixture(false);
    deliverHostSkillhubRefresh({ channel, ownerStamp: activeOwner, activeOwner,
      windows: [trusted, untrusted], isTrusted: window => window.trusted, boundaryPending: false });
    expect(trusted.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, ...args);
    expect(untrusted.webContents.send).not.toHaveBeenCalled();
  });

  it.each([
    { ownerStamp: activeOwner, boundaryPending: true },
    { ownerStamp: { ...activeOwner, dataOwnerId: 'account-b' }, boundaryPending: false },
    { ownerStamp: { ...activeOwner, ownerGeneration: 6 }, boundaryPending: false },
    { ownerStamp: undefined, boundaryPending: false },
  ])('drops a refresh outside its active owner scope (%j)', ({ ownerStamp, boundaryPending }) => {
    const window = windowFixture(true);
    deliverHostSkillhubRefresh({ channel: SKILLHUB_LOCAL_STATE_CHANGED, ownerStamp, activeOwner,
      windows: [window], isTrusted: candidate => candidate.trusted, boundaryPending });
    expect(window.webContents.send).not.toHaveBeenCalled();
  });
});

describe('native preference mirrors', () => {
  const worker = 'maker:worker-creation-prefs:apply';
  const branch = 'maker:new-maker-worktree-branch:changed';
  const prior = { ...activeOwner, ownerGeneration: 5 };
  const reset = { workerPermissionMode: null, ownerStamp: activeOwner };
  it.each([worker, branch])('delivers %s once per trusted window only on the producing generation', channel => {
    const windows = [windowFixture(true), windowFixture(true), windowFixture(false)];
    const payload = channel === worker ? reset : { baseRepo: '/repo', sourceBranch: 'main', revision: 7 };
    const push = (stamp: unknown, current: typeof activeOwner | null) =>
      deliverHostPreferencePush(channel, payload, stamp, windows, w => w.trusted, () => current);
    push(undefined, activeOwner);
    push(prior, activeOwner);
    push(activeOwner, null);
    push(activeOwner, { ...activeOwner, dataOwnerId: 'other' });
    push(activeOwner, activeOwner);
    for (const w of windows.slice(0, 2))
      expect(w.webContents.send).toHaveBeenCalledExactlyOnceWith(channel, payload, activeOwner);
    expect(windows[2]!.webContents.send).not.toHaveBeenCalled();
  });
  it('refuses unknown channels and absent or conflicting worker stamps, rechecking between sends', () => {
    const windows = [windowFixture(true), windowFixture(true)];
    let current = activeOwner;
    const send = (channel: string, payload: unknown) =>
      deliverHostPreferencePush(channel, payload, activeOwner, windows, w => w.trusted, () => current);
    send(worker + ':other', reset);
    send(worker, {});
    send(worker, { ...reset, ownerStamp: prior });
    vi.mocked(windows[0]!.webContents.send).mockImplementation(() => { current = { ...activeOwner, ownerGeneration: 9 }; });
    send(worker, reset);
    expect(windows[0]!.webContents.send).toHaveBeenCalledExactlyOnceWith(worker, reset, activeOwner);
    expect(windows[1]!.webContents.send).not.toHaveBeenCalled();
  });
});

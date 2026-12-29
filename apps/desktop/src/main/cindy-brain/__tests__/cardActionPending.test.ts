import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GhostCardActionDispatcher, type CardActionDispatchDeps } from '../cardActionDispatch';
import { CardActionPendingTracker, type CardActionPendingChange } from '../cardActionPending';
import { GhostCardService } from '../cardService';
import { sanitizeGhostCardHtml } from '../cardSanitizer';
import { GhostSessionActivityTracker } from '../ghostSessionActivity';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture';
import { GhostRuntime, type SandboxHandle } from '../runtime/GhostRuntime';
import { ghostRequiresCindyAccount, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';

const PUBLISH = '<button data-ghost-action="pr:publish" data-ghost-pending-label="Publishing…">Create PR</button>';
const PLAY = '<button data-ghost-action="open_phone" data-ghost-pending-label="Opening…" data-ghost-restore-workspace>Play</button>' +
  '<button data-ghost-action="stop">Stop</button>';
const PUBLISHING = '<div>Publishing the PR…</div>';

function ghost(id: string): InstalledGhost {
  return {
    manifest: { schemaVersion: 2, id, name: id, version: '1.0.0', kind: 'chip', entry: 'main.js', card: {} },
    dir: `/fake/${id}`,
    enabled: true,
  } as InstalledGhost;
}

function setup(initialHtml = PUBLISH, overrides: Partial<CardActionDispatchDeps> = {}) {
  const stored = new Map<string, string>([['call', sanitizeGhostCardHtml(initialHtml).ok ? (sanitizeGhostCardHtml(initialHtml) as { html: string }).html : '']]);
  const changes: CardActionPendingChange[] = [];
  let ids = 0;
  const tracker = new CardActionPendingTracker({
    now: () => Date.now(),
    newClickId: () => `click${String(++ids).padStart(6, '0')}`,
    setTimer: (fn, ms) => setTimeout(fn, ms),
    clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
    onChange: change => changes.push(change),
  });
  const cards = new GhostCardService({
    hasCardSlot: () => true,
    sanitize: sanitizeGhostCardHtml,
    persist: async row => {
      stored.set(row.callId, row.html);
      tracker.cardUpdated(row.callId, row.html);
    },
    broadcast: () => {},
  });
  const sendToGhost = vi.fn();
  const dispatcher = new GhostCardActionDispatcher({
    resolveLiveInfo: () => ({ ghostId: 'github', sessionId: 's' }),
    resolvePersistedCard: async callId => stored.has(callId) ? { ghostId: 'github', sessionId: 's', html: stored.get(callId) } : null,
    reopenForAction: (callId, info) => cards.reopenForAction(callId, info),
    getGhost: id => ghost(id),
    isRunning: () => true,
    wake: async () => {},
    sendToGhost,
    pending: tracker,
    ...overrides,
  });
  const update = async (callId: string, html: string) => {
    expect(cards.handleCardUpdate('github', { type: 'card-update', callId, html, v: 2 }).accepted).toBe(true);
    await cards.flushWrites();
  };
  const lastClickId = () => sendToGhost.mock.calls.at(-1)?.[1].clickId as string;
  return { tracker, dispatcher, sendToGhost, update, changes, lastClickId };
}

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

describe('card click lifecycle', () => {
  it('fences old-account snapshots, timers and saves when a call ID is reused', async () => {
    const load = createGhostProductionCallbacks<{
      getCardActionPendingTracker: () => CardActionPendingTracker;
      getGhostCardService: () => GhostCardService;
    }>({
      functions: ['getCardActionPendingTracker', 'clearCardActionPending', 'getGhostCardService'],
      initialize: 'let cardActionPendingSingleton = null, cardServiceSingleton = null;',
    });
    let owner = { dataOwnerId: 'first', generation: 1 };
    const pendingPush = vi.fn();
    const remoteChange = vi.fn();
    const persist = Promise.withResolvers<void>();
    let ids = 0;
    const api = load({
      getActiveAppSession: () => owner,
      isSameAppSession: (left: typeof owner, right: typeof owner) => left === right,
      isSameGhostMutationOwner: (expected: typeof owner) => owner === expected,
      getGhostOwnerPushStamp: () => ({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }),
      GHOST_CARD_PENDING_CHANNEL: 'pending', GHOST_CARD_UPDATED_CHANNEL: 'updated',
      CardActionPendingTracker, GhostCardService, sanitizeGhostCardHtml,
      randomUUID: () => 'click-id-0000000' + ++ids, log: undefined,
      broadcastGhostWindowPush: pendingPush,
      notifyGhostCardRemoteChanged: remoteChange,
      findGhostForPhysicalStoragePart: ghost,
      getGhostSessionActivityTracker: () => new GhostSessionActivityTracker({ broadcast: vi.fn() }),
      persistGhostCardWithRemoteChange: () => persist.promise,
    });
    const click = { callId: 'call', spawnCallId: 'call', ghostId: 'github', sessionId: 'session', actionId: 'pr:publish', label: 'Publishing…' };
    const first = api.getCardActionPendingTracker();
    first.begin(click);
    const cards = api.getGhostCardService();
    cards.reopenForAction('call', click);
    expect(cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html: PUBLISHING, v: 2 }).accepted).toBe(true);
    pendingPush.mockClear();
    remoteChange.mockClear();
    owner = { dataOwnerId: 'second', generation: 2 };
    await vi.advanceTimersByTimeAsync(4000);
    expect(pendingPush).not.toHaveBeenCalled();
    expect(remoteChange).not.toHaveBeenCalled();
    const second = api.getCardActionPendingTracker();
    expect(second.snapshot()).toEqual({});
    expect(first.snapshot()).toEqual({});
    expect(vi.getTimerCount()).toBe(0);
    const clickId = second.begin(click);
    persist.resolve();
    await cards.flushWrites();
    expect(second.view('call')).toMatchObject({ clickId });
    expect(pendingPush).toHaveBeenCalledExactlyOnceWith('pending', { callId: 'call', pending: second.view('call') },
      { dataOwnerId: 'second', ownerGeneration: 2 });
  });

  it('keeps a slow click locked with its processing text, then reports it unconfirmed instead of reverting', async () => {
    const { tracker, dispatcher, sendToGhost, changes, lastClickId } = setup();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    expect(tracker.hasPendingForGhost('github')).toBe(true);
    expect(lastClickId()).toMatch(/^click\d{6}$/);
    expect(tracker.view('call')).toMatchObject({ actionId: 'pr:publish', label: 'Publishing…', phase: 'pending' });

    vi.advanceTimersByTime(8_000);
    expect(tracker.view('call')?.phase).toBe('slow');
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: false, reason: 'action-pending' });
    expect(sendToGhost).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(37_000);
    expect(tracker.view('call')?.phase).toBe('unconfirmed');
    expect(tracker.hasPendingForGhost('github')).toBe(false);
    expect(changes.map(c => c.pending?.phase ?? null)).toEqual(['pending', 'slow', 'unconfirmed']);
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
  });

  it('ignores a background refresh that still offers the clicked button until the plugin accepts the click', async () => {
    const { tracker, dispatcher, update, lastClickId } = setup();
    await dispatcher.dispatch('call', 'pr:publish');
    vi.advanceTimersByTime(1_500);
    await update('call', PUBLISH.replace('Create PR', 'Create PR · 2 checks'));
    expect(tracker.view('call')?.phase).toBe('pending');

    expect(tracker.acknowledge('github', { type: 'card-action-ack', clickId: lastClickId(), status: 'accepted' })).toBe(true);
    vi.advanceTimersByTime(60_000);
    expect(tracker.view('call')?.phase).toBe('slow');
    vi.advanceTimersByTime(1_000);
    await update('call', PUBLISH);
    expect(tracker.view('call')).toBeNull();
  });

  it('ends the click when the new card no longer offers the button or a new card grows below it', async () => {
    const replaced = setup();
    await replaced.dispatcher.dispatch('call', 'pr:publish');
    await replaced.update('call', PUBLISHING);
    expect(replaced.tracker.view('call')).toBeNull();

    const spawned = setup();
    await spawned.dispatcher.dispatch('call', 'pr:publish');
    const spawnCallId = spawned.sendToGhost.mock.calls[0][1].spawnCallId as string;
    await spawned.update(spawnCallId, PUBLISHING);
    expect(spawned.tracker.view('call')).toBeNull();
  });

  it('shows a refusal at once with the plugin note and only accepts replies from the plugin that got the click', async () => {
    const { tracker, dispatcher, lastClickId } = setup();
    await dispatcher.dispatch('call', 'pr:publish');
    expect(tracker.acknowledge('other-plugin', { clickId: lastClickId(), status: 'rejected' })).toBe(false);
    expect(tracker.acknowledge('github', { clickId: lastClickId(), status: 'rejected', note: '  Branch\nis behind  ' })).toBe(true);
    expect(tracker.view('call')).toMatchObject({ phase: 'rejected', note: 'Branch is behind' });
    expect(tracker.acknowledge('github', { clickId: lastClickId(), status: 'done' })).toBe(true);
    expect(tracker.view('call')).toMatchObject({ phase: 'rejected', note: 'Branch is behind' });
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
  });

  it('ends a click the plugin handled without changing the card', async () => {
    const { tracker, dispatcher, lastClickId } = setup();
    await dispatcher.dispatch('call', 'pr:publish');
    expect(tracker.acknowledge('github', { clickId: lastClickId(), status: 'accepted' })).toBe(true);
    expect(tracker.view('call')?.phase).toBe('pending');
    expect(tracker.acknowledge('other-plugin', { clickId: lastClickId(), status: 'done' })).toBe(false);
    expect(tracker.acknowledge('github', { clickId: lastClickId(), status: 'done' })).toBe(true);
    expect(tracker.view('call')).toBeNull();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
  });

  it.each([false, true])('clears the unconfirmed notice on a late done receipt (accepted: %s)', async (accepted) => {
    const { tracker, dispatcher, changes, lastClickId } = setup();
    await dispatcher.dispatch('call', 'pr:publish');
    const clickId = lastClickId();
    if (accepted) expect(tracker.acknowledge('github', { clickId, status: 'accepted' })).toBe(true);
    vi.advanceTimersByTime(accepted ? 300_000 : 45_000);
    expect(tracker.view('call')?.phase).toBe('unconfirmed');
    expect(tracker.acknowledge('github', { clickId, status: 'done' })).toBe(true);
    expect(tracker.view('call')).toBeNull();
    expect(changes.at(-1)).toEqual({ callId: 'call', sessionId: 's', pending: null });
  });

  it('keeps a retry pending when the original click reports done', async () => {
    const { tracker, dispatcher, lastClickId } = setup();
    await dispatcher.dispatch('call', 'pr:publish');
    const originalClickId = lastClickId();
    vi.advanceTimersByTime(45_000);
    await dispatcher.dispatch('call', 'pr:publish');
    const retryClickId = lastClickId();
    expect(retryClickId).not.toBe(originalClickId);
    expect(tracker.acknowledge('github', { clickId: originalClickId, status: 'done' })).toBe(false);
    expect(tracker.view('call')).toMatchObject({ clickId: retryClickId, phase: 'pending' });
  });

  it('keeps the earlier 8 s lock for buttons without processing text and never reports them slow', async () => {
    const { tracker, dispatcher, changes } = setup('<button data-ghost-action="refresh">Refresh</button>');
    await dispatcher.dispatch('call', 'refresh');
    expect(tracker.view('call')).toMatchObject({ actionId: 'refresh', phase: 'pending' });
    expect(tracker.isLocked('call')).toBe(false);
    vi.advanceTimersByTime(8_000);
    expect(tracker.view('call')).toBeNull();
    expect(changes.map(c => c.pending?.phase ?? null)).toEqual(['pending', null]);
  });

  it('drops the record when the click could not be delivered', async () => {
    const { tracker, dispatcher, sendToGhost, changes } = setup();
    sendToGhost.mockImplementationOnce(() => { throw new Error('pipe closed'); });
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: false, reason: 'deliver-failed' });
    expect(tracker.view('call')).toBeNull();
    expect(changes.at(-1)).toEqual({ callId: 'call', sessionId: 's', pending: null });
  });

  it('cancels every pending click of one stopped plugin and leaves other plugins and timers alone', () => {
    const { tracker, changes } = setup();
    tracker.begin({ callId: 'first', spawnCallId: 'first', ghostId: 'github', sessionId: 's1', actionId: 'pr:publish', label: 'Publishing…' });
    tracker.begin({ callId: 'second', spawnCallId: 'second', ghostId: 'github', sessionId: 's2', actionId: 'pr:publish', label: 'Publishing…' });
    tracker.begin({ callId: 'other', spawnCallId: 'other', ghostId: 'linear', sessionId: 's3', actionId: 'issue:create', label: 'Creating…' });
    changes.length = 0;
    expect(tracker.isLocked('first')).toBe(true);
    expect(tracker.isLocked('second')).toBe(true);
    expect(vi.getTimerCount()).toBe(3);

    tracker.cancelGhost('github');

    expect(tracker.view('first')).toBeNull();
    expect(tracker.view('second')).toBeNull();
    expect(tracker.isLocked('first')).toBe(false);
    expect(tracker.isLocked('second')).toBe(false);
    expect(tracker.view('other')).toMatchObject({ actionId: 'issue:create', phase: 'pending' });
    expect(tracker.isLocked('other')).toBe(true);
    expect(changes).toEqual([
      { callId: 'first', sessionId: 's1', pending: null },
      { callId: 'second', sessionId: 's2', pending: null },
    ]);
    expect(vi.getTimerCount()).toBe(1);
    vi.advanceTimersByTime(4_000);
    expect(changes.map(change => change.callId)).toEqual(['first', 'second', 'other']);
    expect(changes.at(-1)).toMatchObject({ callId: 'other', pending: { phase: 'slow' } });
  });

  it('cancels a stopped plugin only while the pending tracker belongs to the current owner', () => {
    const load = createGhostProductionCallbacks<{
      cancelCardActionPendingForGhost: (ghostId: string) => void;
    }>({ functions: ['cancelCardActionPendingForGhost'] });
    const changes: CardActionPendingChange[] = [];
    let ids = 0;
    const tracker = new CardActionPendingTracker({
      now: () => Date.now(),
      newClickId: () => `click${String(++ids).padStart(6, '0')}`,
      setTimer: (fn, ms) => setTimeout(fn, ms),
      clearTimer: handle => clearTimeout(handle as ReturnType<typeof setTimeout>),
      onChange: change => changes.push(change),
    });
    tracker.begin({ callId: 'call', spawnCallId: 'call', ghostId: 'github', sessionId: 's', actionId: 'pr:publish', label: 'Publishing…' });
    changes.length = 0;
    const first = { dataOwnerId: 'first', generation: 1 };
    let current = first;
    const api = load({
      cardActionPendingSingleton: { owner: first, tracker },
      isSameGhostMutationOwner: (expected: typeof first) => expected === current,
    });

    current = { dataOwnerId: 'second', generation: 2 };
    api.cancelCardActionPendingForGhost('github');
    expect(tracker.view('call')).toMatchObject({ phase: 'pending' });
    expect(changes).toEqual([]);

    current = first;
    api.cancelCardActionPendingForGhost('github');
    expect(tracker.view('call')).toBeNull();
    expect(changes).toEqual([{ callId: 'call', sessionId: 's', pending: null }]);
  });

  it.each(['suspend', 'stop', 'crash'] as const)('cancels a running plugin’s pending click when its runtime %s stops without retirement', async cause => {
    const load = createGhostProductionCallbacks<{
      getGhostRuntime(): GhostRuntime;
      suspendCindyAccountGhosts(): void;
      getCardActionPendingTracker(): CardActionPendingTracker;
      getGhostSessionActivityTracker(): GhostSessionActivityTracker;
      getGhostCardActionDispatcher(): GhostCardActionDispatcher;
    }>({
      functions: ['getGhostRuntime', 'disposePluginRuntimeHostServices', 'cancelCardActionPendingForGhost',
        'suspendCindyAccountGhosts', 'getCardActionPendingTracker', 'clearCardActionPending',
        'getGhostSessionActivityTracker', 'getGhostCardActionDispatcher'],
      initialize: 'let runtimeSingleton = null, managerSingleton = deps.manager, cardActionPendingSingleton = null, sessionActivityTrackerSingleton = null, cardActionDispatcherSingleton = null;',
    });
    const account = ghost('github');
    account.manifest.network = {
      hosts: ['api.example.test'],
      secrets: [{ key: 'token', label: 'Token', source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
    };
    const other = ghost('linear');
    const accountKey = installedGhostStoragePart(account);
    const otherKey = installedGhostStoragePart(other);
    const handles = new Map<string, SandboxHandle>();
    const noop = () => {};
    const pendingPush = vi.fn();
    const remoteChange = vi.fn();
    const nodeStop = vi.fn();
    let ids = 0;
    const owner = { mode: 'cloud' as const, dataOwnerId: 'owner', generation: 1 };
    const api = load({
      GhostRuntime,
      ghostRequiresCindyAccount,
      manager: { list: () => [account, other] },
      electronSandboxAdapter: {
        create(installed: InstalledGhost) {
          let onGone: ((details: { reason: string }) => void) | null = null;
          const handle: SandboxHandle = {
            load: async () => {},
            destroy: noop,
            crashForTest: () => onGone?.({ reason: 'crashed' }),
            onGone: callback => { onGone = callback; },
          };
          handles.set(installed.manifest.id, handle);
          return handle;
        },
      },
      pluginRetirement: { admit: () => null, retire: async () => {} },
      log: { info: noop, warn: noop, debug: noop },
      hostToolPollGuardSingleton: null,
      pluginDeviceSync: { invalidate: noop },
      pluginLiveScreenViews: { invalidate: noop },
      releasePluginUiRegions: noop,
      releasePluginAppearance: noop,
      getGhostPipeDispatcher: () => ({ onRuntimeState: noop }),
      getGhostGrantConfirmBridge: () => null,
      getGhostConfirmDialogBridge: () => null,
      getGhostFormDialogBridge: () => null,
      networkSlotSingleton: null,
      fsSlotSingleton: null,
      liveScreenHostSingleton: null,
      getDesktopHostTerminalService: () => ({ disposePlugin: noop }),
      disposePluginHostTools: noop,
      modelPickerSingleton: null,
      pluginInvocations: { invalidate: noop },
      broadcastGhostRuntimeStates: noop,
      getGhostNodeRuntimeBroker: () => ({ stop: nodeStop }),
      getActiveAppSession: () => owner,
      isSameAppSession: (left: typeof owner, right: typeof owner) => left === right,
      isSameGhostMutationOwner: (expected: typeof owner) => expected === owner,
      getGhostOwnerPushStamp: () => ({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }),
      GHOST_CARD_PENDING_CHANNEL: 'ghosts:card-pending',
      CardActionPendingTracker,
      randomUUID: () => 'click-id-00000000000' + ++ids,
      broadcastGhostWindowPush: (channel: string, ...args: unknown[]) => { if (channel === 'ghosts:card-pending') pendingPush(channel, ...args); },
      notifyGhostCardRemoteChanged: remoteChange,
      GHOST_SESSION_ACTIVITY_CHANNEL: 'ghosts:session-activity',
      GhostSessionActivityTracker, GhostCardActionDispatcher,
      ghostOwnerScope: { capture: () => 'owner', isCurrent: () => true, isStable: () => true },
      getGhostCardService: () => ({
        callInfoOf: (callId: string) => callId.startsWith('account') ? { ghostId: accountKey, sessionId: 's1' } : { ghostId: otherKey, sessionId: 's2' },
        reopenForAction: noop,
      }),
      getGhostCard: async () => ({ html: PUBLISH }),
      findGhostForPhysicalStoragePart: (id: string) => id === accountKey ? account : other,
      sendToGhostLogic: () => true,
      prepareMissingWorkspaceRestore: async () => null, t: (key: string) => key,
      getGhostAgentSlot: () => ({ issueUserActionToken: () => null }), recordAcceptedPluginUsage: noop,
      prepareMailAttachmentUpload: noop, isPluginModelRouteAvailableNow: noop,
    });
    const runtime = api.getGhostRuntime();
    const activity = api.getGhostSessionActivityTracker();
    expect(await runtime.spawn(account)).toEqual({ ok: true, state: 'running' });
    expect(await runtime.spawn(other)).toEqual({ ok: true, state: 'running' });
    const tracker = api.getCardActionPendingTracker();
    for (const callId of ['account-call', 'other-call']) {
      expect(await api.getGhostCardActionDispatcher().dispatch(callId, 'pr:publish')).toEqual({ ok: true });
    }
    expect([activity.isSessionBusy('s1'), activity.isSessionBusy('s2')]).toEqual([true, true]);
    expect(tracker.isLocked('account-call')).toBe(true);
    pendingPush.mockClear();
    remoteChange.mockClear();

    if (cause === 'suspend') api.suspendCindyAccountGhosts();
    else if (cause === 'stop') runtime.stop(accountKey);
    else handles.get('github')?.crashForTest();
    await Promise.resolve();

    expect(tracker.view('account-call')).toBeNull();
    expect([activity.isSessionBusy('s1'), activity.isSessionBusy('s2')]).toEqual([false, true]);
    expect(tracker.isLocked('account-call')).toBe(false);
    expect(tracker.view('other-call')).toMatchObject({ actionId: 'pr:publish', phase: 'pending' });
    expect(tracker.isLocked('other-call')).toBe(true);
    expect(pendingPush).toHaveBeenCalledExactlyOnceWith('ghosts:card-pending',
      { callId: 'account-call', pending: null },
      { dataOwnerId: 'owner', ownerGeneration: 1 });
    expect(remoteChange).toHaveBeenCalledExactlyOnceWith('s1', 'account-call');
    if (cause === 'suspend') expect(nodeStop).toHaveBeenCalledExactlyOnceWith(accountKey);
  });
});

describe('buttons that need the task workspace', () => {
  const restoring = (run: () => Promise<boolean>) => {
    const restore = vi.fn(run);
    const prepareWorkspaceRestore = vi.fn(async () => restore);
    return { restore, prepareWorkspaceRestore, restoringWorkspaceLabel: () => 'Restoring…' };
  };

  it('answers the click at once, keeps the button locked while restoring, then delivers the click', async () => {
    const ready = Promise.withResolvers<boolean>();
    const { restore, ...ports } = restoring(() => ready.promise);
    const { tracker, dispatcher, sendToGhost } = setup(PLAY, ports);
    expect(await dispatcher.dispatch('call', 'open_phone', undefined, 'phone-page')).toEqual({ ok: true });
    expect(ports.prepareWorkspaceRestore).toHaveBeenCalledExactlyOnceWith('s');
    expect(tracker.view('call')).toMatchObject({ actionId: 'open_phone', label: 'Restoring…', phase: 'pending' });
    vi.advanceTimersByTime(60_000);
    expect(tracker.view('call')?.phase).toBe('slow');
    expect(await dispatcher.dispatch('call', 'open_phone')).toEqual({ ok: false, reason: 'action-pending' });
    expect(sendToGhost).not.toHaveBeenCalled();

    ready.resolve(true);
    await vi.waitFor(() => expect(sendToGhost).toHaveBeenCalledOnce());
    expect(restore).toHaveBeenCalledOnce();
    expect(sendToGhost.mock.calls[0][1]).toMatchObject({ actionId: 'open_phone', mobilePageId: 'phone-page', sessionId: 's' });
    expect(tracker.view('call')?.phase).toBe('slow');
  });

  it('keeps the button locked through card updates while restoring, so the click is delivered once', async () => {
    const ready = Promise.withResolvers<boolean>();
    const { restore, ...ports } = restoring(() => ready.promise);
    const { tracker, dispatcher, sendToGhost, update } = setup(PLAY, ports);
    await dispatcher.dispatch('call', 'open_phone');
    await update('call', PLAY);
    expect(tracker.view('call')).toMatchObject({ actionId: 'open_phone', label: 'Restoring…' });
    expect(await dispatcher.dispatch('call', 'open_phone')).toEqual({ ok: false, reason: 'action-pending' });

    ready.resolve(true);
    await vi.waitFor(() => expect(sendToGhost).toHaveBeenCalledOnce());
    expect(restore).toHaveBeenCalledOnce();
    tracker.cardUpdated('call', PLAY.replace('>Play<', '>Play again<'));
    expect(tracker.view('call')).toBeNull();
  });

  it('still tells the plugin when restoring fails', async () => {
    for (const run of [async () => false, async () => { throw new Error('disk full'); }]) {
      const { dispatcher, sendToGhost } = setup(PLAY, { prepareWorkspaceRestore: async () => run });
      expect(await dispatcher.dispatch('call', 'open_phone')).toEqual({ ok: true });
      await vi.waitFor(() => expect(sendToGhost).toHaveBeenCalledOnce());
    }
  });

  it('leaves other buttons, present workspaces and failed checks on the normal path', async () => {
    const { restore, ...ports } = restoring(async () => true);
    const other = setup(PLAY, ports);
    await other.dispatcher.dispatch('call', 'stop');
    expect(ports.prepareWorkspaceRestore).not.toHaveBeenCalled();
    expect(other.sendToGhost).toHaveBeenCalledOnce();

    for (const prepareWorkspaceRestore of [async () => null, async () => { throw new Error('db closed'); }]) {
      const present = setup(PLAY, { ...ports, prepareWorkspaceRestore });
      await present.dispatcher.dispatch('call', 'open_phone');
      expect(present.sendToGhost).toHaveBeenCalledOnce();
      expect(present.tracker.view('call')).toMatchObject({ label: 'Opening…', phase: 'pending' });
    }
    expect(restore).not.toHaveBeenCalled();
  });

  it('does not deliver to a plugin that was turned off, or for an account that left, while restoring', async () => {
    for (const change of ['plugin', 'account'] as const) {
      const ready = Promise.withResolvers<boolean>();
      let gone = false;
      const { tracker, dispatcher, sendToGhost } = setup(PLAY, {
        prepareWorkspaceRestore: async () => () => ready.promise,
        getGhost: id => gone && change === 'plugin' ? { ...ghost(id), enabled: false } : ghost(id),
        ownerScope: { capture: () => 'owner', isCurrent: () => !gone || change === 'plugin', isStable: () => !gone || change === 'plugin' },
      });
      expect(await dispatcher.dispatch('call', 'open_phone')).toEqual({ ok: true });
      gone = true;
      ready.resolve(true);
      await vi.waitFor(() => expect(tracker.view('call')?.phase).toBe('rejected'));
      expect(sendToGhost).not.toHaveBeenCalled();
    }
  });

  it('does not forward a click to a new plugin revision approved during restore', async () => {
    const ready = Promise.withResolvers<boolean>();
    let revision = 'original';
    const { tracker, dispatcher, sendToGhost } = setup(PLAY, {
      ...restoring(() => ready.promise),
      getGhost: id => ({ ...ghost(id), approval: { state: 'approved', revision } }),
    });
    expect(await dispatcher.dispatch('call', 'open_phone')).toEqual({ ok: true });
    revision = 'replacement';
    ready.resolve(true);
    await vi.waitFor(() => expect(tracker.view('call')?.phase).toBe('rejected'));
    expect(sendToGhost).not.toHaveBeenCalled();
  });

  it('switches from restoring text back to the button’s own processing text once the workspace is back', async () => {
    const { tracker, dispatcher, sendToGhost } = setup(PLAY, restoring(async () => true));
    expect(await dispatcher.dispatch('call', 'open_phone')).toEqual({ ok: true });
    await vi.waitFor(() => expect(sendToGhost).toHaveBeenCalledOnce());
    expect(tracker.view('call')).toMatchObject({ actionId: 'open_phone', label: 'Opening…', phase: 'pending' });
    vi.advanceTimersByTime(60_000);
    expect(tracker.view('call')?.phase).toBe('slow');
  });

  it('returns a restored button without processing text to the normal short lock', async () => {
    const ready = Promise.withResolvers<boolean>();
    const { tracker, dispatcher, sendToGhost } = setup(
      '<button data-ghost-action="open" data-ghost-restore-workspace>Open</button>',
      restoring(() => ready.promise),
    );
    expect(await dispatcher.dispatch('call', 'open')).toEqual({ ok: true });
    vi.advanceTimersByTime(5_000);
    expect(tracker.view('call')).toMatchObject({ actionId: 'open', label: 'Restoring…', phase: 'slow' });
    ready.resolve(true);
    await vi.waitFor(() => expect(sendToGhost).toHaveBeenCalledOnce());
    expect(tracker.view('call')).toMatchObject({ actionId: 'open', phase: 'pending' });
    expect(tracker.view('call')?.label).toBeUndefined();
    vi.advanceTimersByTime(3_000);
    expect(tracker.view('call')).toBeNull();
  });

  it('keeps the declaration only on a real action button', () => {
    const clean = (html: string) => (sanitizeGhostCardHtml(html) as { html: string }).html;
    expect(clean(PLAY)).toContain('data-ghost-restore-workspace=""');
    expect(clean('<div data-ghost-action="open" data-ghost-restore-workspace>x</div>')).not.toContain('restore-workspace');
    expect(clean('<button data-ghost-restore-workspace>x</button>')).not.toContain('restore-workspace');
  });
});

describe('task activity started by a card click', () => {
  const OPEN = '<button data-ghost-action="open">Open</button>';
  const loadCards = createGhostProductionCallbacks<{
    getCardActionPendingTracker(): CardActionPendingTracker;
    getGhostCardService(): GhostCardService;
    getGhostSessionActivityTracker(): GhostSessionActivityTracker;
    getGhostCardActionDispatcher(): GhostCardActionDispatcher;
    cancelCardActionPendingForGhost(ghostId: string): void;
    clearCardActionPending(): void;
  }>({
    functions: ['getCardActionPendingTracker', 'clearCardActionPending', 'cancelCardActionPendingForGhost',
      'getGhostCardService', 'getGhostSessionActivityTracker', 'getGhostCardActionDispatcher'],
    initialize: 'let cardActionPendingSingleton = null, cardServiceSingleton = null, sessionActivityTrackerSingleton = null, cardActionDispatcherSingleton = null;',
  });

  function production(html = PUBLISH) {
    const stored = new Map([['call', (sanitizeGhostCardHtml(html) as { html: string }).html]]);
    const owner = { dataOwnerId: 'owner', generation: 1 };
    const sent: Array<{ clickId: string; spawnCallId: string }> = [];
    const state = { running: true, wake: async () => {}, save: async () => {}, restore: null as (() => Promise<boolean>) | null };
    let ids = 0;
    const api = loadCards({
      CardActionPendingTracker, GhostCardService, GhostSessionActivityTracker, GhostCardActionDispatcher, sanitizeGhostCardHtml,
      getActiveAppSession: () => owner, isSameAppSession: () => true, isSameGhostMutationOwner: () => true,
      getGhostOwnerPushStamp: () => ({}), randomUUID: () => 'click-id-0000000' + ++ids, log: undefined,
      GHOST_CARD_PENDING_CHANNEL: 'pending', GHOST_CARD_UPDATED_CHANNEL: 'updated', GHOST_SESSION_ACTIVITY_CHANNEL: 'activity',
      broadcastGhostWindowPush: vi.fn(), notifyGhostCardRemoteChanged: vi.fn(),
      ghostOwnerScope: { capture: () => 'owner', isCurrent: () => true, isStable: () => true },
      findGhostForPhysicalStoragePart: ghost,
      getGhostRuntime: () => ({ stateOf: () => state.running ? 'running' : 'off', spawnForTool: async () => { await state.wake(); return { ok: true }; } }),
      sendToGhostLogic: (_id: string, event: (typeof sent)[number]) => { sent.push(event); return true; },
      getGhostCard: async (callId: string) => stored.has(callId) ? { ghostId: 'github', sessionId: 's', html: stored.get(callId) } : null,
      persistGhostCardWithRemoteChange: async (row: { callId: string; html: string }) => { await state.save(); stored.set(row.callId, row.html); },
      prepareMissingWorkspaceRestore: async () => state.restore, t: (key: string) => key,
      getGhostAgentSlot: () => ({ issueUserActionToken: () => null }), recordAcceptedPluginUsage: vi.fn(),
      prepareMailAttachmentUpload: vi.fn(), isPluginModelRouteAvailableNow: vi.fn(),
    });
    const pending = api.getCardActionPendingTracker();
    const activity = api.getGhostSessionActivityTracker();
    const cards = api.getGhostCardService();
    return {
      api, pending, activity, cards, sent, state,
      stored,
      click: (action = 'pr:publish', fields?: Record<string, string>, callId = 'call') =>
        api.getGhostCardActionDispatcher().dispatch(callId, action, undefined, undefined, fields),
      async update(callId: string, next: string, phase?: 'working' | 'done') {
        vi.advanceTimersByTime(1_000);
        expect(cards.handleCardUpdate('github', { type: 'card-update', callId, html: next, v: 2, ...(phase ? { state: phase } : {}) })).toEqual({ accepted: true });
        await cards.flushWrites();
      },
      reply: (index: number, status: string) => pending.acknowledge('github', { type: 'card-action-ack', clickId: sent[index]!.clickId, status }),
    };
  }

  it.each([
    ['an in-place refresh without a state', card => card.update('call', PUBLISHING)],
    ['a done reply', async card => { card.reply(0, 'done'); }],
    ['a refusal', async card => { card.reply(0, 'rejected'); }],
    ['no answer within the time limit', async () => { vi.advanceTimersByTime(45_000); }],
    ['the plugin stopping', async card => { card.api.cancelCardActionPendingForGhost('github'); }],
    ['the account changing', async card => { card.api.clearCardActionPending(); }],
  ] as [string, (card: ReturnType<typeof production>) => Promise<void>][])('ends with %s', async (_name, answer) => {
    for (const fields of [undefined, { note: 'hi' }]) {
      const card = production();
      expect(await card.click('pr:publish', fields)).toEqual({ ok: true });
      expect(card.activity.isSessionBusy('s')).toBe(true);
      await answer(card);
      expect(card.pending.isLocked('call')).toBe(false);
      expect(card.activity.activeCount()).toBe(0);
    }
  });

  it('counts a working refresh without the clicked button as the answer and leaves only the card busy', async () => {
    const card = production();
    await card.click();
    await card.update('call', PUBLISHING, 'working');
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.isActive('call')).toBe(true);
    expect(card.activity.activeCount()).toBe(1);
    await card.update('call', PUBLISHING, 'done');
    expect(card.activity.activeCount()).toBe(0);
  });

  it.each([undefined, 'accepted'])('releases a click made on a working card as soon as that card is done (reply: %s)', async reply => {
    const card = production();
    card.cards.reopenForAction('call', { ghostId: 'github', sessionId: 's' });
    await card.update('call', PUBLISH, 'working');
    await card.click();
    if (reply) card.reply(0, reply);
    expect(card.pending.isLocked('call')).toBe(true);
    await card.update('call', reply ? PUBLISH : PUBLISHING, 'done');
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.activeCount()).toBe(0);
  });

  it('gives an in-place answer to the current click, not to an older one that is still unanswered', async () => {
    const card = production(OPEN + PUBLISH);
    await card.click('open');
    vi.advanceTimersByTime(8_000);
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.activeCount()).toBe(1);
    await card.click();
    await card.update('call', PUBLISHING, 'done');
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.activeCount()).toBe(1);
    await card.update(card.sent[0]!.spawnCallId, PUBLISHING, 'done');
    expect(card.activity.activeCount()).toBe(0);
  });

  it('keeps an older click busy until its own card is done after a newer click is answered', async () => {
    const card = production();
    await card.click();
    await card.update(card.sent[0]!.spawnCallId, PUBLISHING, 'working');
    vi.advanceTimersByTime(1);
    await card.click();
    expect(card.activity.activeCount()).toBe(2);
    card.reply(1, 'done');
    expect(card.activity.activeCount()).toBe(1);
    await card.update(card.sent[0]!.spawnCallId, PUBLISHING, 'done');
    expect(card.activity.activeCount()).toBe(0);
  });

  it('does not take a card refresh as the answer to a click the plugin has not received yet', async () => {
    const card = production();
    const ready = Promise.withResolvers<void>();
    card.state.running = false;
    card.state.wake = () => ready.promise;
    const clicked = card.click();
    await vi.waitFor(() => expect(card.pending.isLocked('call')).toBe(true));
    await card.update('call', PUBLISHING);
    expect(card.pending.isLocked('call')).toBe(true);
    expect(await card.click()).toEqual({ ok: false, reason: 'action-pending' });
    expect(card.sent).toHaveLength(0);
    ready.resolve();
    expect(await clicked).toEqual({ ok: true });
    expect(card.sent).toHaveLength(1);
    expect(card.activity.activeCount()).toBe(1);
    await card.update('call', PUBLISHING);
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.activeCount()).toBe(0);
  });

  it('does not take a card saved before the click as its answer', async () => {
    const card = production();
    const saved = Promise.withResolvers<void>();
    card.cards.reopenForAction('call', { ghostId: 'github', sessionId: 's' });
    card.state.save = () => saved.promise;
    expect(card.cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html: PUBLISHING, v: 2 }).accepted).toBe(true);
    await card.click();
    saved.resolve();
    await card.cards.flushWrites();
    expect(card.pending.isLocked('call')).toBe(true);
    expect(card.activity.activeCount()).toBe(1);
    card.reply(0, 'done');
    expect(card.activity.activeCount()).toBe(0);
  });

  it('ends a click delivered after its time limit when the plugin refuses it', async () => {
    const card = production();
    const ready = Promise.withResolvers<void>();
    card.state.running = false;
    card.state.wake = () => ready.promise;
    const clicked = card.click();
    await vi.waitFor(() => expect(card.pending.isLocked('call')).toBe(true));
    vi.advanceTimersByTime(45_000);
    ready.resolve();
    expect(await clicked).toEqual({ ok: true });
    expect(card.activity.activeCount()).toBe(1);
    expect(card.reply(0, 'rejected')).toBe(true);
    expect(card.activity.activeCount()).toBe(0);
  });

  it('keeps a locked click busy when an older one on the same card is done', async () => {
    const card = production(OPEN + PUBLISH);
    await card.click('open');
    vi.advanceTimersByTime(170_000);
    await card.click();
    await card.update('call', PUBLISH, 'done');
    expect(card.pending.isLocked('call')).toBe(true);
    expect(card.activity.isSessionBusy('s')).toBe(true);
    vi.advanceTimersByTime(9_000);
    expect(card.pending.isLocked('call')).toBe(true);
    expect(card.activity.isSessionBusy('s')).toBe(true);
    card.reply(1, 'done');
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  it('keeps two form clicks on one card apart', async () => {
    const card = production(OPEN + PUBLISH);
    await card.click('open', { note: 'first' });
    vi.advanceTimersByTime(8_000);
    await card.click('pr:publish', { note: 'second' });
    card.reply(1, 'done');
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.isSessionBusy('s')).toBe(true);
    await card.update('call', OPEN, 'done');
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  it('keeps clicks on a card and its child apart when they share the next card', async () => {
    const card = production();
    card.stored.set('call::spchild', card.stored.get('call')!);
    await card.click();
    await card.click('pr:publish', undefined, 'call::spchild');
    expect(card.sent[0]!.spawnCallId).toBe(card.sent[1]!.spawnCallId);
    card.reply(0, 'done');
    expect(card.pending.isLocked('call::spchild')).toBe(true);
    expect(card.activity.isSessionBusy('s')).toBe(true);
    card.reply(1, 'done');
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  it.each([undefined, 'done'] as const)('does not report idle when saving the answer fails (state: %s)', async phase => {
    const card = production();
    await card.click();
    card.state.save = async () => { throw new Error('disk full'); };
    await card.update('call', PUBLISHING, phase);
    expect(card.pending.isLocked('call')).toBe(true);
    expect(card.activity.isSessionBusy('s')).toBe(true);
  });

  it('does not report idle before the answer is saved', async () => {
    const card = production();
    await card.click();
    const saved = Promise.withResolvers<void>();
    card.state.save = () => saved.promise;
    vi.advanceTimersByTime(1_000);
    expect(card.cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html: PUBLISHING, v: 2, state: 'done' })).toEqual({ accepted: true });
    expect(card.activity.isSessionBusy('s')).toBe(true);
    saved.resolve();
    await card.cards.flushWrites();
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  it.each([undefined, 'working', 'done'] as const)('unlocks an accepted retry on a late refresh but stays busy (state: %s)', async phase => {
    const card = production();
    await card.click();
    vi.advanceTimersByTime(45_000);
    expect(card.pending.view('call')?.phase).toBe('unconfirmed');
    expect(card.activity.isSessionBusy('s')).toBe(false);
    await card.click();
    card.reply(1, 'accepted');
    await card.update('call', PUBLISH, phase);
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.isSessionBusy('s')).toBe(true);
    await card.update('call', PUBLISHING, 'done');
    if (phase !== 'done') await card.update('call', PUBLISHING, 'done');
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  it('keeps a click without a next card busy while its own card reports progress', async () => {
    const card = production(OPEN);
    const long = 'c'.repeat(128);
    card.stored.set(long, card.stored.get('call')!);
    await card.click('open', undefined, long);
    expect(card.sent[0]!.spawnCallId).toBe(long);
    vi.advanceTimersByTime(170_000);
    await card.update(long, OPEN);
    vi.advanceTimersByTime(20_000);
    expect(card.activity.isSessionBusy('s')).toBe(true);
    await card.update(long, OPEN, 'done');
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  describe('while an update is being saved', () => {
    async function saving(card: ReturnType<typeof production>, html: string, phase?: 'done') {
      const saved = Promise.withResolvers<void>();
      card.state.save = () => saved.promise;
      vi.advanceTimersByTime(1_000);
      expect(card.cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html, v: 2, ...(phase ? { state: phase } : {}) }).accepted).toBe(true);
      return async () => { saved.resolve(); await card.cards.flushWrites(); };
    }

    it('does not settle an ambiguous update on the retry once the older click is forgotten', async () => {
      const card = production();
      await card.click();
      vi.advanceTimersByTime(45_000);
      vi.advanceTimersByTime(178_000);
      await card.click();
      card.reply(1, 'accepted');
      const finish = await saving(card, PUBLISH);
      vi.advanceTimersByTime(2_000);
      await finish();
      expect(card.pending.view('call')).toBeNull();
      expect(card.activity.isSessionBusy('s')).toBe(true);
    });

    it('leaves a click busy when it starts its own card meanwhile', async () => {
      const card = production();
      await card.click();
      const finish = await saving(card, PUBLISHING);
      expect(card.cards.handleCardUpdate('github', { type: 'card-update', callId: card.sent[0]!.spawnCallId, html: PUBLISHING, v: 2 }).accepted).toBe(true);
      await finish();
      expect(card.activity.isSessionBusy('s')).toBe(true);
      await card.update(card.sent[0]!.spawnCallId, PUBLISHING, 'done');
      expect(card.activity.isSessionBusy('s')).toBe(false);
    });

    it('does not end an older click when the answered one also reports done', async () => {
      const card = production(OPEN + PUBLISH);
      await card.click('open');
      vi.advanceTimersByTime(8_000);
      await card.click();
      const finish = await saving(card, PUBLISHING, 'done');
      card.reply(1, 'done');
      await finish();
      expect(card.pending.view('call')).toBeNull();
      expect(card.activity.isSessionBusy('s')).toBe(true);
    });
  });

  it('stays busy when a refresh after restoring the workspace may predate the click', async () => {
    const card = production(PLAY);
    card.state.restore = async () => true;
    await card.click('open_phone');
    await vi.waitFor(() => expect(card.sent).toHaveLength(1));
    await card.update('call', PLAY);
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.isSessionBusy('s')).toBe(true);
    await card.update('call', PLAY, 'done');
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  it('does not take a refresh received before the click was accepted as its answer', async () => {
    const card = production();
    await card.click();
    vi.advanceTimersByTime(45_000);
    await card.click();
    const saved = Promise.withResolvers<void>();
    card.state.save = () => saved.promise;
    vi.advanceTimersByTime(1_000);
    expect(card.cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html: PUBLISH, v: 2 }).accepted).toBe(true);
    card.reply(1, 'accepted');
    saved.resolve();
    await card.cards.flushWrites();
    expect(card.pending.isLocked('call')).toBe(true);
    expect(card.activity.isSessionBusy('s')).toBe(true);
    card.reply(1, 'done');
    expect(card.activity.isSessionBusy('s')).toBe(false);
  });

  it('leaves a click without processing text busy after its short lock, up to the activity limit', async () => {
    const card = production(OPEN);
    await card.click('open');
    vi.advanceTimersByTime(8_000);
    expect(card.pending.view('call')).toBeNull();
    expect(card.activity.isSessionBusy('s')).toBe(true);
    await card.update('call', OPEN);
    expect(card.activity.isSessionBusy('s')).toBe(true);
    vi.advanceTimersByTime(171_000);
    expect(card.activity.activeCount()).toBe(0);
  });
});

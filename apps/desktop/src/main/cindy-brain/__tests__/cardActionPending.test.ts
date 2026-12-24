import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GhostCardActionDispatcher } from '../cardActionDispatch';
import { CardActionPendingTracker, type CardActionPendingChange } from '../cardActionPending';
import { GhostCardService } from '../cardService';
import { sanitizeGhostCardHtml } from '../cardSanitizer';
import { GHOST_SESSION_ACTIVITY_TTL_MS, GhostSessionActivityTracker } from '../ghostSessionActivity';
import { createCardReplyOwnership } from '../pluginInteractionCommandsCore';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture';
import { GhostRuntime, type SandboxHandle } from '../runtime/GhostRuntime';
import { ghostRequiresCindyAccount, type InstalledGhost } from '../../../shared/ghost';
import { installedGhostStoragePart } from '../../../shared/pluginIdentity';

const PUBLISH = '<button data-ghost-action="pr:publish" data-ghost-pending-label="Publishing…">Create PR</button>';
const PUBLISHING = '<div>Publishing the PR…</div>';

function ghost(id: string): InstalledGhost {
  return {
    manifest: { schemaVersion: 2, id, name: id, version: '1.0.0', kind: 'chip', entry: 'main.js', card: {} },
    dir: `/fake/${id}`,
    enabled: true,
  } as InstalledGhost;
}

function setup(initialHtml = PUBLISH) {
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
      getGhostSessionActivityTracker: () => ({ noteCardUpdate: vi.fn() }),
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
    expect(lastClickId()).toMatch(/^click\d{6}$/);
    expect(tracker.view('call')).toMatchObject({ actionId: 'pr:publish', label: 'Publishing…', phase: 'pending' });

    vi.advanceTimersByTime(8_000);
    expect(tracker.view('call')?.phase).toBe('slow');
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: false, reason: 'action-pending' });
    expect(sendToGhost).toHaveBeenCalledTimes(1);

    vi.advanceTimersByTime(37_000);
    expect(tracker.view('call')?.phase).toBe('unconfirmed');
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
    }>({
      functions: ['getGhostRuntime', 'disposePluginRuntimeHostServices', 'cancelCardActionPendingForGhost',
        'suspendCindyAccountGhosts', 'getCardActionPendingTracker', 'clearCardActionPending'],
      initialize: 'let runtimeSingleton = null, managerSingleton = deps.manager, cardActionPendingSingleton = null;',
    });
    const account = ghost('github');
    account.manifest.network = {
      hosts: ['api.example.test'],
      secrets: [{ key: 'token', label: 'Token', source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
    };
    const other = ghost('linear');
    const handles = new Map<string, SandboxHandle>();
    const noop = () => {};
    const pendingPush = vi.fn();
    const remoteChange = vi.fn();
    const nodeStop = vi.fn();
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
      log: { info: noop, warn: noop },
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
      randomUUID: () => 'click-id-000000000001',
      broadcastGhostWindowPush: pendingPush,
      notifyGhostCardRemoteChanged: remoteChange,
      cardReplies: { clear: noop, forget: noop },
    });
    const runtime = api.getGhostRuntime();
    expect(await runtime.spawn(account)).toEqual({ ok: true, state: 'running' });
    expect(await runtime.spawn(other)).toEqual({ ok: true, state: 'running' });
    const tracker = api.getCardActionPendingTracker();
    const accountKey = installedGhostStoragePart(account);
    const otherKey = installedGhostStoragePart(other);
    tracker.begin({ callId: 'account-call', spawnCallId: 'account-call', ghostId: accountKey, sessionId: 's1', actionId: 'pr:publish', label: 'Publishing…' });
    tracker.begin({ callId: 'other-call', spawnCallId: 'other-call', ghostId: otherKey, sessionId: 's2', actionId: 'issue:create', label: 'Creating…' });
    expect(tracker.isLocked('account-call')).toBe(true);
    pendingPush.mockClear();
    remoteChange.mockClear();

    if (cause === 'suspend') api.suspendCindyAccountGhosts();
    else if (cause === 'stop') runtime.stop(accountKey);
    else handles.get('github')?.crashForTest();
    await Promise.resolve();

    expect(tracker.view('account-call')).toBeNull();
    expect(tracker.isLocked('account-call')).toBe(false);
    expect(tracker.view('other-call')).toMatchObject({ actionId: 'issue:create', phase: 'pending' });
    expect(tracker.isLocked('other-call')).toBe(true);
    expect(pendingPush).toHaveBeenCalledExactlyOnceWith('ghosts:card-pending',
      { callId: 'account-call', pending: null },
      { dataOwnerId: 'owner', ownerGeneration: 1 });
    expect(remoteChange).toHaveBeenCalledExactlyOnceWith('s1', 'account-call');
    if (cause === 'suspend') expect(nodeStop).toHaveBeenCalledExactlyOnceWith(accountKey);
  });

  function setupProductionCardActivity(
    initialHtml = PUBLISH,
    options: {
      persistGate?: () => Promise<void>;
      isRunning?: () => boolean;
      wake?: (g: InstalledGhost) => Promise<{ ok: boolean; reason?: string }>;
      isModelRouteAvailable?: () => Promise<boolean>;
    } = {},
  ) {
    const load = createGhostProductionCallbacks<{
      getGhostSessionActivityTracker: () => GhostSessionActivityTracker;
      activeGhostSessionActivityTracker: () => GhostSessionActivityTracker | null;
      endGhostSessionActivityForClick: (key: string) => void;
      endGhostSessionActivityForRuntime: (ghostId: string) => void;
      clearGhostSessionActivity: (broadcast?: boolean) => void;
      clearStaleGhostSessionActivity: () => void;
      getGhostCardService: () => GhostCardService;
      getCardActionPendingTracker: () => CardActionPendingTracker;
      getGhostCardActionDispatcher: () => GhostCardActionDispatcher;
      clearCardActionPending: () => void;
      cancelCardActionPendingForGhost: (ghostId: string) => void;
    }>({
      functions: [
        'getGhostSessionActivityTracker',
        'activeGhostSessionActivityTracker',
        'endGhostSessionActivityForClick',
        'endGhostSessionActivityForRuntime',
        'clearGhostSessionActivity',
        'clearStaleGhostSessionActivity',
        'getGhostCardService',
        'getCardActionPendingTracker',
        'getGhostCardActionDispatcher',
        'clearCardActionPending',
        'cancelCardActionPendingForGhost',
      ],
      initialize: 'let sessionActivityTrackerSingleton = null, cardServiceSingleton = null, cardActionPendingSingleton = null, cardActionDispatcherSingleton = null;',
    });
    const sanitizedInitial = sanitizeGhostCardHtml(initialHtml);
    const stored = new Map<string, { ghostId: string; sessionId: string | null; html: string }>([
      ['call', { ghostId: 'github', sessionId: 's1', html: sanitizedInitial.ok ? sanitizedInitial.html : initialHtml }],
    ]);
    let owner = { dataOwnerId: 'owner', generation: 1 };
    let boundaryPending = false;
    let sendShouldFail = false;
    const sent: Array<{ ghostId: string; payload: Record<string, unknown> }> = [];
    const pushes: Array<{ channel: string; payload: unknown; stamp?: unknown }> = [];
    const warns: Array<{ msg: string; meta?: Record<string, unknown> }> = [];
    const cardReplies = createCardReplyOwnership();
    const invocationRuntimeGenerations = new Map<string, number>();
    let ids = 0;
    const api = load({
      GhostSessionActivityTracker,
      GhostCardService,
      CardActionPendingTracker,
      GhostCardActionDispatcher,
      sanitizeGhostCardHtml,
      GHOST_CARD_UPDATED_CHANNEL: 'ghosts:card-updated',
      GHOST_SESSION_ACTIVITY_CHANNEL: 'ghosts:session-activity',
      GHOST_CARD_PENDING_CHANNEL: 'ghosts:card-pending',
      cardReplies,
      invocationRuntimeGenerations,
      captureGhostMutationOwner: () => owner,
      getActiveAppSession: () => owner,
      isSameAppSession: (left: typeof owner, right: typeof owner) => left === right,
      isSameGhostMutationOwner: (expected: typeof owner) => expected === owner,
      getGhostOwnerPushStamp: () => ({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }),
      isAppSessionBoundaryPending: () => boundaryPending,
      findGhostForPhysicalStoragePart: (id: string) => ghost(id),
      installedGhostStoragePart,
      ghostInstallApprovalToken: () => 'rev-1',
      getGhostRuntime: () => ({
        stateOf: () => (options.isRunning ? (options.isRunning() ? 'running' : 'off') : 'running'),
        spawn: async (g: InstalledGhost) => (options.wake ? options.wake(g) : { ok: true }),
      }),
      sendToGhostLogic: (ghostId: string, payload: Record<string, unknown>) => {
        if (sendShouldFail) return false;
        sent.push({ ghostId, payload });
        return true;
      },
      getGhostAgentSlot: () => ({ issueUserActionToken: () => 'token-1' }),
      recordAcceptedPluginUsage: () => {},
      prepareMailAttachmentUpload: vi.fn(),
      isPluginModelRouteAvailableNow: async () => (options.isModelRouteAvailable ? options.isModelRouteAvailable() : true),
      isCurrentPluginInteraction: () => true,
      ghostOwnerScope: { capture: () => owner, isCurrent: (captured: unknown) => captured === owner, isStable: (captured: unknown) => !boundaryPending && captured === owner },
      getGhostCard: async (callId: string) => stored.get(callId) ?? null,
      persistGhostCardWithRemoteChange: async (row: { callId: string; ghostId: string; sessionId: string | null; html: string }) => {
        if (options.persistGate) await options.persistGate();
        stored.set(row.callId, { ghostId: row.ghostId, sessionId: row.sessionId, html: row.html });
      },
      broadcastGhostWindowPush: (channel: string, payload: unknown, stamp?: unknown) => { pushes.push({ channel, payload, stamp }); },
      notifyGhostCardRemoteChanged: () => {},
      randomUUID: () => `click-id-${String(++ids).padStart(8, '0')}`,
      log: {
        debug: () => {},
        info: () => {},
        warn: (msg: string, meta?: Record<string, unknown>) => { warns.push({ msg, meta }); },
      },
    });
    return {
      api,
      activity: api.getGhostSessionActivityTracker(),
      cards: api.getGhostCardService(),
      pending: api.getCardActionPendingTracker(),
      dispatcher: api.getGhostCardActionDispatcher(),
      cardReplies,
      invocationRuntimeGenerations,
      ack: (ghostId: string, payload: unknown) =>
        !boundaryPending && cardReplies.acknowledge(payload, () => api.getCardActionPendingTracker().acknowledge(ghostId, payload) === true),
      restartGhost: (ghostId: string) => {
        api.cancelCardActionPendingForGhost(ghostId);
        api.endGhostSessionActivityForRuntime(ghostId);
        invocationRuntimeGenerations.set(ghostId, (invocationRuntimeGenerations.get(ghostId) ?? 0) + 1);
      },
      setOwner: (next: typeof owner) => { owner = next; },
      setBoundaryPending: (next: boolean) => { boundaryPending = next; },
      setSendShouldFail: (next: boolean) => { sendShouldFail = next; },
      sent,
      pushes,
      warns,
    };
  }

  it('ends spawn session activity once an in-place stateless card update answers the click without TTL expiry', async () => {
    const { activity, cards, pending, dispatcher, sent, warns } = setupProductionCardActivity();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const clickId = sent[0]!.payload.clickId as string;
    expect(activity.isSessionBusy('s1')).toBe(true);
    expect(activity.hasActivityForRuntime('github')).toBe(true);

    expect(pending.acknowledge('github', { type: 'card-action-ack', clickId, status: 'accepted' })).toBe(true);
    expect(cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html: PUBLISH, v: 2 }).accepted).toBe(true);
    await cards.flushWrites();

    expect(pending.view('call')).toBeNull();
    expect(activity.activeCount()).toBe(0);
    expect(activity.isSessionBusy('s1')).toBe(false);
    expect(activity.hasActivityForRuntime('github')).toBe(false);
    expect(activity.anySessionBusy()).toBe(false);

    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 1_000);
    expect(warns).toEqual([]);
  });

  it('keeps click activity alive across an unrelated pre-accept background refresh', async () => {
    const { activity, cards, pending, dispatcher } = setupProductionCardActivity();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    expect(activity.isSessionBusy('s1')).toBe(true);

    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: PUBLISH.replace('Create PR', 'Create PR · 2 checks'),
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();

    expect(pending.view('call')?.phase).toBe('pending');
    expect(activity.isSessionBusy('s1')).toBe(true);
  });

  it('hands off spawn click activity to the root card when an in-place update enters working state', async () => {
    const { activity, cards, pending, dispatcher, sent, pushes } = setupProductionCardActivity();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const clickId = sent[0]!.payload.clickId as string;
    expect(pending.acknowledge('github', { type: 'card-action-ack', clickId, status: 'accepted' })).toBe(true);

    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: PUBLISHING,
      state: 'working',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();

    expect(activity.activeCount()).toBe(1);
    expect(activity.isSessionBusy('s1')).toBe(true);
    expect(pushes.filter(p => p.channel === 'ghosts:session-activity').map(p => p.payload)).toEqual([
      { sessionId: 's1', busy: true },
    ]);

    vi.advanceTimersByTime(1_000);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: '<div>Published</div>',
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(activity.activeCount()).toBe(0);
    expect(activity.isSessionBusy('s1')).toBe(false);
  });

  it.each(['done', 'rejected'] as const)('ends session activity immediately on card-action-ack %s without card update', async (status) => {
    const { activity, pending, dispatcher, sent, warns } = setupProductionCardActivity();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const clickId = sent[0]!.payload.clickId as string;
    expect(activity.isSessionBusy('s1')).toBe(true);

    expect(pending.acknowledge('github', { type: 'card-action-ack', clickId, status })).toBe(true);
    expect(activity.activeCount()).toBe(0);
    expect(activity.isSessionBusy('s1')).toBe(false);

    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 1_000);
    expect(warns).toEqual([]);
  });

  it('ends session activity when a labeled click times out unconfirmed, but preserves unlabeled clicks past 8s legacy lock', async () => {
    const labeled = setupProductionCardActivity();
    expect(await labeled.dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    vi.advanceTimersByTime(45_000);
    expect(labeled.pending.view('call')?.phase).toBe('unconfirmed');
    expect(labeled.activity.activeCount()).toBe(0);
    expect(labeled.activity.isSessionBusy('s1')).toBe(false);

    const unlabeled = setupProductionCardActivity('<button data-ghost-action="refresh">Refresh</button>');
    expect(await unlabeled.dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    vi.advanceTimersByTime(8_000);
    expect(unlabeled.pending.view('call')).toBeNull();
    expect(unlabeled.activity.activeCount()).toBe(1);
    expect(unlabeled.activity.isSessionBusy('s1')).toBe(true);
  });

  it('keeps spawned working card activity alive after cardUpdated clears pending', async () => {
    const { activity, cards, pending, dispatcher, sent } = setupProductionCardActivity();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const spawnCallId = sent[0]!.payload.spawnCallId as string;

    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: spawnCallId,
      html: PUBLISHING,
      state: 'working',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();

    expect(pending.view('call')).toBeNull();
    expect(activity.activeCount()).toBe(1);
    expect(activity.isSessionBusy('s1')).toBe(true);

    vi.advanceTimersByTime(1_000);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: spawnCallId,
      html: '<div>Done</div>',
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(activity.activeCount()).toBe(0);
    expect(activity.isSessionBusy('s1')).toBe(false);
  });

  it('ends form submission root activity on stateless in-place reply while keeping working form replies busy', async () => {
    const formHtml = '<form><input name="note" value="hi" /><button data-ghost-action="save" data-ghost-pending-label="Saving…">Save</button></form>';
    const stateless = setupProductionCardActivity(formHtml);
    expect(await stateless.dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'hi' })).toEqual({ ok: true });
    const clickId = stateless.sent[0]!.payload.clickId as string;
    expect(stateless.pending.acknowledge('github', { type: 'card-action-ack', clickId, status: 'accepted' })).toBe(true);
    expect(stateless.cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html: '<div>Saved</div>', v: 2 }).accepted).toBe(true);
    await stateless.cards.flushWrites();
    expect(stateless.activity.activeCount()).toBe(0);
    expect(stateless.activity.isSessionBusy('s1')).toBe(false);

    const working = setupProductionCardActivity(formHtml);
    expect(await working.dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'hi' })).toEqual({ ok: true });
    const workingClickId = working.sent[0]!.payload.clickId as string;
    expect(working.pending.acknowledge('github', { type: 'card-action-ack', clickId: workingClickId, status: 'accepted' })).toBe(true);
    expect(working.cards.handleCardUpdate('github', { type: 'card-update', callId: 'call', html: PUBLISHING, state: 'working', v: 2 }).accepted).toBe(true);
    await working.cards.flushWrites();
    expect(working.activity.activeCount()).toBe(1);
    expect(working.activity.isSessionBusy('s1')).toBe(true);
  });

  it.each(['stop', 'crash', 'suspend'] as const)('clears ghost session activity for the stopped plugin on %s without touching other plugins', async (cause) => {
    const load = createGhostProductionCallbacks<{
      getGhostRuntime: () => GhostRuntime;
      suspendCindyAccountGhosts: () => void;
      getGhostSessionActivityTracker: () => GhostSessionActivityTracker;
      getCardActionPendingTracker: () => CardActionPendingTracker;
      cancelCardActionPendingForGhost: (ghostId: string) => void;
      clearCardActionPending: () => void;
    }>({
      functions: [
        'getGhostRuntime',
        'disposePluginRuntimeHostServices',
        'cancelCardActionPendingForGhost',
        'activeGhostSessionActivityTracker',
        'endGhostSessionActivityForRuntime',
        'endGhostSessionActivityForClick',
        'clearGhostSessionActivity',
        'clearStaleGhostSessionActivity',
        'suspendCindyAccountGhosts',
        'getGhostSessionActivityTracker',
        'getCardActionPendingTracker',
        'clearCardActionPending',
      ],
      initialize: 'let runtimeSingleton = null, managerSingleton = deps.manager, cardActionPendingSingleton = null, sessionActivityTrackerSingleton = null;',
    });
    const account = ghost('github');
    account.manifest.network = {
      hosts: ['api.example.test'],
      secrets: [{ key: 'token', label: 'Token', source: 'oidc-token', inject: { header: 'Authorization', format: 'Bearer {value}' } }],
    };
    const other = ghost('linear');
    const handles = new Map<string, SandboxHandle>();
    const noop = () => {};
    const pushes: Array<{ channel: string; payload: unknown }> = [];
    const owner = { mode: 'cloud' as const, dataOwnerId: 'owner', generation: 1 };
    const api = load({
      GhostRuntime,
      GhostSessionActivityTracker,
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
      log: { debug: noop, info: noop, warn: noop },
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
      getGhostNodeRuntimeBroker: () => ({ stop: noop }),
      getActiveAppSession: () => owner,
      isSameAppSession: (left: typeof owner, right: typeof owner) => left === right,
      isSameGhostMutationOwner: (expected: typeof owner) => expected === owner,
      getGhostOwnerPushStamp: () => ({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }),
      GHOST_CARD_PENDING_CHANNEL: 'ghosts:card-pending',
      GHOST_SESSION_ACTIVITY_CHANNEL: 'ghosts:session-activity',
      CardActionPendingTracker,
      randomUUID: () => 'click-id-000000000001',
      broadcastGhostWindowPush: (channel: string, payload: unknown) => { pushes.push({ channel, payload }); },
      notifyGhostCardRemoteChanged: noop,
      cardReplies: { clear: noop, forget: noop },
    });
    const runtime = api.getGhostRuntime();
    expect(await runtime.spawn(account)).toEqual({ ok: true, state: 'running' });
    expect(await runtime.spawn(other)).toEqual({ ok: true, state: 'running' });
    const activity = api.getGhostSessionActivityTracker();
    const accountKey = installedGhostStoragePart(account);
    const otherKey = installedGhostStoragePart(other);
    activity.noteCardUpdate('account-working', 's1', 'working', accountKey);
    activity.noteCardUpdate('other-working', 's2', 'working', otherKey);
    pushes.length = 0;

    if (cause === 'suspend') api.suspendCindyAccountGhosts();
    else if (cause === 'stop') runtime.stop(accountKey);
    else handles.get('github')?.crashForTest();
    await Promise.resolve();

    expect(activity.hasActivityForRuntime(accountKey)).toBe(false);
    expect(activity.isSessionBusy('s1')).toBe(false);
    expect(activity.hasActivityForRuntime(otherKey)).toBe(true);
    expect(activity.isSessionBusy('s2')).toBe(true);
    expect(pushes).toContainEqual({ channel: 'ghosts:session-activity', payload: { sessionId: 's1', busy: false } });
  });

  it('keeps new click activity alive across pre-accept working/done background refreshes and existing root working heartbeats', async () => {
    const { activity, cards, pending, dispatcher } = setupProductionCardActivity();
    cards.reopenForAction('call', { ghostId: 'github', sessionId: 's1' });
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: PUBLISH,
      state: 'working',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(activity.activeCount()).toBe(1);

    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    expect(activity.activeCount()).toBe(2);

    vi.advanceTimersByTime(1_000);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: PUBLISH.replace('Create PR', 'Create PR · 1 check'),
      state: 'working',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(pending.view('call')?.phase).toBe('pending');
    expect(activity.activeCount()).toBe(2);

    vi.advanceTimersByTime(1_000);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: PUBLISH.replace('Create PR', 'Create PR · ready'),
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(pending.view('call')?.phase).toBe('pending');
    expect(activity.activeCount()).toBe(1);
    expect(activity.isSessionBusy('s1')).toBe(true);
  });

  it('ends only one concurrent unlabeled click on a single in-place done update instead of double-clearing both', async () => {
    const { activity, cards, dispatcher } = setupProductionCardActivity('<button data-ghost-action="refresh">Refresh</button>');
    expect(await dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    vi.advanceTimersByTime(10);
    expect(await dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    expect(activity.activeCount()).toBe(2);

    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: '<div>First done</div>',
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(activity.activeCount()).toBe(1);
    expect(activity.isSessionBusy('s1')).toBe(true);

    vi.advanceTimersByTime(1_000);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: '<div>Second done</div>',
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(activity.activeCount()).toBe(0);
    expect(activity.isSessionBusy('s1')).toBe(false);
  });

  it('ends activity on stateless spawned card reply and on form submission answered via spawned card', async () => {
    const spawnedStateless = setupProductionCardActivity();
    expect(await spawnedStateless.dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const spawnCallId = spawnedStateless.sent[0]!.payload.spawnCallId as string;
    expect(spawnedStateless.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: spawnCallId,
      html: '<div>Result</div>',
      v: 2,
    }).accepted).toBe(true);
    await spawnedStateless.cards.flushWrites();
    expect(spawnedStateless.activity.activeCount()).toBe(0);
    expect(spawnedStateless.activity.isSessionBusy('s1')).toBe(false);

    const formHtml = '<form><input name="note" value="hi" /><button data-ghost-action="save" data-ghost-pending-label="Saving…">Save</button></form>';
    const formSpawned = setupProductionCardActivity(formHtml);
    expect(await formSpawned.dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'hi' })).toEqual({ ok: true });
    const formSpawnCallId = formSpawned.sent[0]!.payload.spawnCallId as string;
    expect(formSpawnCallId).not.toBe('call');
    expect(formSpawned.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: formSpawnCallId,
      html: '<div>Saved in spawned card</div>',
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await formSpawned.cards.flushWrites();
    expect(formSpawned.activity.activeCount()).toBe(0);
    expect(formSpawned.activity.isSessionBusy('s1')).toBe(false);
  });

  it('fences ghost session activity across owner switches and ignores boundary-pending card updates', async () => {
    const { api, activity, cards, dispatcher, setOwner, setBoundaryPending, pushes } = setupProductionCardActivity();
    expect(await dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    expect(activity.activeCount()).toBe(1);
    pushes.length = 0;

    setBoundaryPending(true);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: PUBLISHING,
      state: 'working',
      v: 2,
    }).accepted).toBe(true);
    expect(activity.activeCount()).toBe(1);
    expect(pushes.filter(p => p.channel === 'ghosts:session-activity')).toEqual([]);

    setOwner({ dataOwnerId: 'second', generation: 2 });
    setBoundaryPending(false);
    expect(api.activeGhostSessionActivityTracker()).toBeNull();
    api.getCardActionPendingTracker();
    expect(activity.activeCount()).toBe(0);
    expect(api.getGhostSessionActivityTracker().anySessionBusy()).toBe(false);
    expect(pushes.filter(p => p.channel === 'ghosts:session-activity')).toEqual([]);

    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 1_000);
    expect(pushes.filter(p => p.channel === 'ghosts:session-activity')).toEqual([]);
  });

  it('does not clear prior form activity when a subsequent form delivery fails before send', async () => {
    const formHtml = '<form><input name="note" value="hi" /><button data-ghost-action="save">Save</button></form>';
    const { activity, dispatcher, setSendShouldFail } = setupProductionCardActivity(formHtml);
    expect(await dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'hi' })).toEqual({ ok: true });
    expect(activity.activeCount()).toBe(1);

    setSendShouldFail(true);
    expect(await dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'hi2' })).toEqual({ ok: false, reason: 'deliver-failed' });
    expect(activity.activeCount()).toBe(1);
    expect(activity.isSessionBusy('s1')).toBe(true);
  });

  it('keeps concurrent unlabeled click A active when click B takes over the root card working -> done', async () => {
    const html = '<button data-ghost-action="refresh">Refresh</button>';
    const { activity, cards, dispatcher, ack, sent, pushes, warns } = setupProductionCardActivity(html);
    expect(await dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    vi.advanceTimersByTime(10);
    expect(await dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    const clickA = sent[0]!.payload.clickId as string;
    const clickB = sent[1]!.payload.clickId as string;
    expect(activity.activeCount()).toBe(2);
    pushes.length = 0;

    expect(ack('github', { type: 'card-action-ack', clickId: clickB, status: 'accepted' })).toBe(true);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: '<div>Working B</div>',
      state: 'working',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(activity.activeCount()).toBe(2);
    expect(activity.isSessionBusy('s1')).toBe(true);
    expect(activity.hasActivityForRuntime('github')).toBe(true);
    expect(activity.anySessionBusy()).toBe(true);

    vi.advanceTimersByTime(1_000);
    expect(cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: '<div>Done B</div>',
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await cards.flushWrites();
    expect(activity.activeCount()).toBe(1);
    expect(activity.isSessionBusy('s1')).toBe(true);
    expect(activity.hasActivityForRuntime('github')).toBe(true);
    expect(activity.anySessionBusy()).toBe(true);
    expect(pushes.filter(p => p.channel === 'ghosts:session-activity' && (p.payload as { busy?: boolean }).busy === false)).toEqual([]);

    expect(ack('github', { type: 'card-action-ack', clickId: clickA, status: 'done' })).toBe(true);
    expect(activity.activeCount()).toBe(0);
    expect(activity.isSessionBusy('s1')).toBe(false);
    expect(activity.hasActivityForRuntime('github')).toBe(false);
    expect(activity.anySessionBusy()).toBe(false);
    expect(pushes).toContainEqual(expect.objectContaining({
      channel: 'ghosts:session-activity',
      payload: { sessionId: 's1', busy: false },
    }));

    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);
  });

  it('tracks concurrent unlabeled forms, labeled pre-accept done, and same-millisecond clicks independently', async () => {
    const unlabeledForm = '<form><input name="note" value="hi" /><button data-ghost-action="save">Save</button></form>';
    const forms = setupProductionCardActivity(unlabeledForm);
    expect(await forms.dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'a' })).toEqual({ ok: true });
    vi.advanceTimersByTime(10);
    expect(await forms.dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'b' })).toEqual({ ok: true });
    const formClickA = forms.sent[0]!.payload.clickId as string;
    const formClickB = forms.sent[1]!.payload.clickId as string;
    expect(forms.activity.activeCount()).toBe(2);
    forms.pushes.length = 0;

    expect(forms.ack('github', { type: 'card-action-ack', clickId: formClickB, status: 'done' })).toBe(true);
    expect(forms.activity.activeCount()).toBe(1);
    expect(forms.activity.isSessionBusy('s1')).toBe(true);
    expect(forms.pushes.filter(p => p.channel === 'ghosts:session-activity' && (p.payload as { busy?: boolean }).busy === false)).toEqual([]);

    expect(forms.ack('github', { type: 'card-action-ack', clickId: formClickA, status: 'done' })).toBe(true);
    expect(forms.activity.activeCount()).toBe(0);
    expect(forms.activity.isSessionBusy('s1')).toBe(false);
    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(forms.warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);

    const labeledForm = '<form><input name="note" value="hi" /><button data-ghost-action="save" data-ghost-pending-label="Saving…">Save</button></form>';
    const labeled = setupProductionCardActivity(labeledForm);
    expect(await labeled.dispatcher.dispatch('call', 'save', undefined, undefined, { note: 'a' })).toEqual({ ok: true });
    const labeledClick = labeled.sent[0]!.payload.clickId as string;
    expect(labeled.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: labeledForm,
      state: 'done',
      v: 2,
    }).accepted).toBe(true);
    await labeled.cards.flushWrites();
    expect(labeled.pending.view('call')?.phase).toBe('pending');
    expect(labeled.activity.activeCount()).toBe(1);
    expect(labeled.activity.isSessionBusy('s1')).toBe(true);
    expect(labeled.ack('github', { type: 'card-action-ack', clickId: labeledClick, status: 'done' })).toBe(true);
    expect(labeled.activity.activeCount()).toBe(0);

    const sameMs = setupProductionCardActivity('<button data-ghost-action="refresh">Refresh</button>');
    vi.setSystemTime(1_700_000_000_000);
    expect(await sameMs.dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    expect(await sameMs.dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    const spawnA = sameMs.sent[0]!.payload.spawnCallId as string;
    const spawnB = sameMs.sent[1]!.payload.spawnCallId as string;
    expect(spawnA).not.toBe(spawnB);
    expect(sameMs.activity.activeCount()).toBe(2);

    expect(sameMs.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: spawnB,
      html: '<div>Result B</div>',
      v: 2,
    }).accepted).toBe(true);
    await sameMs.cards.flushWrites();
    expect(sameMs.activity.activeCount()).toBe(1);
    expect(sameMs.activity.isSessionBusy('s1')).toBe(true);

    expect(sameMs.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: spawnA,
      html: '<div>Result A</div>',
      v: 2,
    }).accepted).toBe(true);
    await sameMs.cards.flushWrites();
    expect(sameMs.activity.activeCount()).toBe(0);
    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(sameMs.warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);
  });

  it('snapshots card-update settlement at receipt time so suspended writes cannot clear accepted or restarted clicks', async () => {
    let gateA = Promise.withResolvers<void>();
    const preAccept = setupProductionCardActivity(PUBLISH, { persistGate: () => gateA.promise });
    expect(await preAccept.dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const click1 = preAccept.sent[0]!.payload.clickId as string;
    expect(preAccept.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: PUBLISH.replace('Create PR', 'Create PR · refreshed'),
      v: 2,
    }).accepted).toBe(true);
    expect(preAccept.ack('github', { type: 'card-action-ack', clickId: click1, status: 'accepted' })).toBe(true);
    gateA.resolve();
    await preAccept.cards.flushWrites();
    expect(preAccept.pending.view('call')?.clickId).toBe(click1);
    expect(preAccept.activity.activeCount()).toBe(1);
    expect(preAccept.activity.isSessionBusy('s1')).toBe(true);
    expect(preAccept.ack('github', { type: 'card-action-ack', clickId: click1, status: 'done' })).toBe(true);
    expect(preAccept.activity.activeCount()).toBe(0);

    let gateB = Promise.withResolvers<void>();
    const acrossRestart = setupProductionCardActivity(PUBLISH, { persistGate: () => gateB.promise });
    expect(await acrossRestart.dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const clickA = acrossRestart.sent[0]!.payload.clickId as string;
    expect(acrossRestart.ack('github', { type: 'card-action-ack', clickId: clickA, status: 'accepted' })).toBe(true);
    expect(acrossRestart.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: 'call',
      html: '<div>Stale A reply</div>',
      v: 2,
    }).accepted).toBe(true);

    acrossRestart.restartGhost('github');
    expect(acrossRestart.activity.activeCount()).toBe(0);
    expect(await acrossRestart.dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const clickB = acrossRestart.sent[1]!.payload.clickId as string;
    expect(acrossRestart.pending.view('call')?.clickId).toBe(clickB);
    expect(acrossRestart.activity.activeCount()).toBe(1);

    gateB.resolve();
    await acrossRestart.cards.flushWrites();
    expect(acrossRestart.pending.view('call')?.clickId).toBe(clickB);
    expect(acrossRestart.activity.activeCount()).toBe(1);
    expect(acrossRestart.ack('github', { type: 'card-action-ack', clickId: clickB, status: 'done' })).toBe(true);
    expect(acrossRestart.activity.activeCount()).toBe(0);
    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(acrossRestart.warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);
  });

  it('preserves ACK and spawned-card correlation after UI replacement and after 8s legacy UI unlock', async () => {
    const html = '<button data-ghost-action="refresh">Refresh</button>';
    const replaced = setupProductionCardActivity(html);
    expect(await replaced.dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    vi.advanceTimersByTime(10);
    expect(await replaced.dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    const clickA = replaced.sent[0]!.payload.clickId as string;
    const clickB = replaced.sent[1]!.payload.clickId as string;
    expect(replaced.pending.view('call')?.clickId).toBe(clickB);
    expect(replaced.activity.activeCount()).toBe(2);

    expect(replaced.ack('github', { type: 'card-action-ack', clickId: clickA, status: 'done' })).toBe(true);
    expect(replaced.activity.activeCount()).toBe(1);
    expect(replaced.pending.view('call')?.clickId).toBe(clickB);
    expect(replaced.ack('github', { type: 'card-action-ack', clickId: clickB, status: 'done' })).toBe(true);
    expect(replaced.activity.activeCount()).toBe(0);
    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(replaced.warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);

    const unlocked = setupProductionCardActivity(html);
    expect(await unlocked.dispatcher.dispatch('call', 'refresh')).toEqual({ ok: true });
    const spawnCallId = unlocked.sent[0]!.payload.spawnCallId as string;
    vi.advanceTimersByTime(8_000);
    expect(unlocked.pending.view('call')).toBeNull();
    expect(unlocked.activity.activeCount()).toBe(1);

    vi.advanceTimersByTime(1_000);
    expect(unlocked.cards.handleCardUpdate('github', {
      type: 'card-update',
      callId: spawnCallId,
      html: '<div>Late stateless spawned card</div>',
      v: 2,
    }).accepted).toBe(true);
    await unlocked.cards.flushWrites();
    expect(unlocked.activity.activeCount()).toBe(0);
    expect(unlocked.activity.isSessionBusy('s1')).toBe(false);
    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(unlocked.warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);
  });

  it('aborts late delivery after 45s unconfirmed timeout and does not disturb an interleaved retry click', async () => {
    let running = false;
    const wakeStarted = Promise.withResolvers<void>();
    const wakeGate = Promise.withResolvers<{ ok: boolean }>();
    const slowWake = setupProductionCardActivity(PUBLISH, {
      isRunning: () => running,
      wake: async () => {
        wakeStarted.resolve();
        return wakeGate.promise;
      },
    });
    const pendingDispatch = slowWake.dispatcher.dispatch('call', 'pr:publish');
    await wakeStarted.promise;
    vi.advanceTimersByTime(45_000);
    expect(slowWake.pending.view('call')?.phase).toBe('unconfirmed');

    running = true;
    wakeGate.resolve({ ok: true });
    expect(await pendingDispatch).toEqual({ ok: false, reason: 'action-expired' });
    expect(slowWake.sent).toEqual([]);
    expect(slowWake.activity.activeCount()).toBe(0);
    expect(slowWake.pending.view('call')?.phase).toBe('unconfirmed');
    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(slowWake.warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);

    let wakeCount = 0;
    const firstWakeStarted = Promise.withResolvers<void>();
    const firstWake = Promise.withResolvers<{ ok: boolean }>();
    let retryRunning = false;
    const retryCase = setupProductionCardActivity(PUBLISH, {
      isRunning: () => retryRunning,
      wake: async () => {
        wakeCount += 1;
        if (wakeCount === 1) {
          firstWakeStarted.resolve();
          return firstWake.promise;
        }
        retryRunning = true;
        return { ok: true };
      },
    });
    const firstDispatch = retryCase.dispatcher.dispatch('call', 'pr:publish');
    await firstWakeStarted.promise;
    vi.advanceTimersByTime(45_000);
    expect(retryCase.pending.view('call')?.phase).toBe('unconfirmed');

    expect(await retryCase.dispatcher.dispatch('call', 'pr:publish')).toEqual({ ok: true });
    const retryClickId = retryCase.sent[0]!.payload.clickId as string;
    expect(retryCase.activity.activeCount()).toBe(1);

    firstWake.resolve({ ok: true });
    expect(await firstDispatch).toEqual({ ok: false, reason: 'action-expired' });
    expect(retryCase.sent).toHaveLength(1);
    expect(retryCase.pending.view('call')?.clickId).toBe(retryClickId);
    expect(retryCase.activity.activeCount()).toBe(1);
    expect(retryCase.ack('github', { type: 'card-action-ack', clickId: retryClickId, status: 'done' })).toBe(true);
    expect(retryCase.activity.activeCount()).toBe(0);
    vi.advanceTimersByTime(GHOST_SESSION_ACTIVITY_TTL_MS + 10_000);
    expect(retryCase.warns.filter(w => w.msg === 'ghost session activity: ttl expired')).toEqual([]);
  });

  it('does not stop account B runtime or clear account B activity when a remote account A dispatch settles stale', async () => {
    const load = createGhostProductionCallbacks<{
      getGhostRuntime: () => GhostRuntime;
      getGhostSessionActivityTracker: () => GhostSessionActivityTracker;
      activeGhostSessionActivityTracker: () => GhostSessionActivityTracker | null;
      getCardActionPendingTracker: () => CardActionPendingTracker;
      getGhostCardActionDispatcher: () => GhostCardActionDispatcher;
      clearCardActionPending: () => void;
      cancelCardActionPendingForGhost: (ghostId: string) => void;
    }>({
      functions: [
        'getGhostRuntime',
        'disposePluginRuntimeHostServices',
        'cancelCardActionPendingForGhost',
        'activeGhostSessionActivityTracker',
        'endGhostSessionActivityForRuntime',
        'endGhostSessionActivityForClick',
        'clearGhostSessionActivity',
        'clearStaleGhostSessionActivity',
        'getGhostSessionActivityTracker',
        'getCardActionPendingTracker',
        'getGhostCardActionDispatcher',
        'clearCardActionPending',
        'captureGhostMutationOwner',
        'isSameGhostMutationOwner',
        'isSameAppSession',
      ],
      variables: ['ghostOwnerScope'],
      initialize: 'let runtimeSingleton = null, sessionActivityTrackerSingleton = null, cardActionPendingSingleton = null, cardActionDispatcherSingleton = null;',
    });
    const modelCardHtml = '<button data-ghost-action="pr:publish" data-ghost-model-select="" type="button">Publish</button>';
    let owner = { mode: 'cloud' as const, dataOwnerId: 'account-a', generation: 1 };
    let boundaryPending = false;
    const pushes: Array<{ channel: string; payload: unknown; stamp?: unknown }> = [];
    const modelCheckStarted = Promise.withResolvers<void>();
    const modelGateA = Promise.withResolvers<boolean>();
    let modelCalls = 0;
    let ids = 0;
    const noop = () => {};
    const api = load({
      GhostRuntime,
      GhostSessionActivityTracker,
      CardActionPendingTracker,
      GhostCardActionDispatcher,
      electronSandboxAdapter: {
        create() {
          return {
            load: async () => {},
            destroy: noop,
            onGone: noop,
          };
        },
      },
      pluginRetirement: { admit: () => null, retire: async () => {} },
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
      getGhostNodeRuntimeBroker: () => ({ stop: noop }),
      getActiveAppSession: () => owner,
      getGhostOwnerPushStamp: () => ({ dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.generation }),
      isAppSessionBoundaryPending: () => boundaryPending,
      findGhostForPhysicalStoragePart: (id: string) => ghost(id),
      installedGhostStoragePart,
      ghostInstallApprovalToken: () => 'rev-1',
      getGhostCardService: () => ({ callInfoOf: () => null, reopenForAction: noop }),
      getGhostCard: async () => ({
        ghostId: 'github',
        sessionId: owner.dataOwnerId === 'account-a' ? 'session-a' : 'session-b',
        html: modelCardHtml,
      }),
      sendToGhostLogic: () => true,
      getGhostAgentSlot: () => ({ issueUserActionToken: () => 'token-1' }),
      recordAcceptedPluginUsage: noop,
      prepareMailAttachmentUpload: vi.fn(),
      isPluginModelRouteAvailableNow: async () => {
        modelCalls += 1;
        if (modelCalls === 1) {
          modelCheckStarted.resolve();
          return modelGateA.promise;
        }
        return true;
      },
      isCurrentPluginInteraction: () => true,
      GHOST_CARD_PENDING_CHANNEL: 'ghosts:card-pending',
      GHOST_SESSION_ACTIVITY_CHANNEL: 'ghosts:session-activity',
      broadcastGhostWindowPush: (channel: string, payload: unknown, stamp?: unknown) => { pushes.push({ channel, payload, stamp }); },
      notifyGhostCardRemoteChanged: noop,
      randomUUID: () => `remote-click-${String(++ids).padStart(8, '0')}`,
      log: { debug: noop, info: noop, warn: noop },
    });

    const runtime = api.getGhostRuntime();
    const dispatcher = api.getGhostCardActionDispatcher();
    expect(await runtime.spawn(ghost('github'))).toEqual({ ok: true, state: 'running' });

    const staleRemoteDispatch = dispatcher.dispatch(
      'call',
      'pr:publish',
      undefined,
      'mobile-page-a',
      undefined,
      false,
      undefined,
      { agentKind: 'cc', providerId: 'anthropic', model: 'm', effort: 'low', fastMode: false },
    );
    await modelCheckStarted.promise;

    boundaryPending = true;
    runtime.stop('github');
    api.clearCardActionPending();
    owner = { mode: 'cloud', dataOwnerId: 'account-b', generation: 2 };
    boundaryPending = false;

    expect(await runtime.spawn(ghost('github'))).toEqual({ ok: true, state: 'running' });
    expect(await dispatcher.dispatch('call', 'pr:publish', undefined, 'mobile-page-b')).toEqual({ ok: true });
    const activityB = api.getGhostSessionActivityTracker();
    expect(activityB.isSessionBusy('session-b')).toBe(true);
    expect(activityB.hasActivityForRuntime('github')).toBe(true);
    pushes.length = 0;

    modelGateA.resolve(true);
    expect(await staleRemoteDispatch).toEqual({ ok: false, reason: 'owner-boundary' });
    expect(runtime.stateOf('github')).toBe('running');
    expect(activityB.isSessionBusy('session-b')).toBe(true);
    expect(activityB.hasActivityForRuntime('github')).toBe(true);
    expect(pushes.filter(p => p.channel === 'ghosts:session-activity')).toEqual([]);
  });
});

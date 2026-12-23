import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GhostCardActionDispatcher } from '../cardActionDispatch';
import { CardActionPendingTracker, type CardActionPendingChange } from '../cardActionPending';
import { GhostCardService } from '../cardService';
import { sanitizeGhostCardHtml } from '../cardSanitizer';
import { createGhostProductionCallbacks } from './ghostProductionCallbacksFixture';
import type { InstalledGhost } from '../../../shared/ghost';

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
});

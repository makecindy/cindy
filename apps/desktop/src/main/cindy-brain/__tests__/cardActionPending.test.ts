// Why: on a slow network the PR card's "Create PR" button came back after a fixed 8 s lock while the
// plugin was still working, so the click looked lost. The host now keeps one record per click and only
// the plugin's answer (a new card or a reply) ends it.
// Entry: the production click path — GhostCardActionDispatcher → CardActionPendingTracker, with card
// updates arriving through GhostCardService exactly as plugin `card-update` messages do.
// Tier: unit, fake clock.
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { GhostCardActionDispatcher } from '../cardActionDispatch';
import { CardActionPendingTracker, type CardActionPendingChange } from '../cardActionPending';
import { GhostCardService } from '../cardService';
import { sanitizeGhostCardHtml } from '../cardSanitizer';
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
    persist: async row => { stored.set(row.callId, row.html); },
    broadcast: () => {},
    onStored: (callId, html) => tracker.cardUpdated(callId, html),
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
  /** Plugin pushes a new version of a card; resolves once it is stored. */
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
    // The user may try again once the click is reported unconfirmed.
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
});

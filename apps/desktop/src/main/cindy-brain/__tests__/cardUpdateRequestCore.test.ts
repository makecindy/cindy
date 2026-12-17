import { describe, expect, it, vi } from 'vitest';
import { markGhostCardSuperseded } from '@cindy/maker-shared/ghost-card-form';

import type { InstalledGhost } from '../../../shared/ghost';
import { GhostCardService, type GhostCardPush, type GhostCardRow } from '../cardService';
import { handleCardUpdateRequest, type PersistedGhostCardRef } from '../cardUpdateRequestCore';
import { renderMailCard } from '../mailCards';

const PLUGIN = 'feishu';
const SESSION = 'session-a';
const CARD = 'call-follow';

function plugin(overrides: { enabled?: boolean; routineEvents?: boolean; card?: boolean; revision?: string } = {}) {
  return {
    enabled: overrides.enabled ?? true,
    approval: { state: 'approved', revision: overrides.revision ?? 'r1' },
    manifest: {
      ...(overrides.card === false ? {} : { card: {} }),
      ...(overrides.routineEvents === false ? {} : { routineEvents: { events: [] } }),
    },
  } as unknown as InstalledGhost;
}

function harness() {
  let nowMs = 1_000_000;
  const warn = vi.fn();
  const persisted: GhostCardRow[] = [];
  const pushes: GhostCardPush[] = [];
  const onActivity = vi.fn();
  const cards = new GhostCardService({
    hasCardSlot: () => true,
    sanitize: (html) => ({ ok: true, html }),
    persist: async (row) => { persisted.push(row); },
    broadcast: (payload) => { pushes.push(payload); },
    onActivity,
    now: () => nowMs,
    log: { debug() {}, warn },
  });
  const rows = new Map<string, PersistedGhostCardRef>();
  const sessions = new Map<string, string>([[SESSION, 'active']]);
  const ghosts = new Map<string, InstalledGhost>([[PLUGIN, plugin()], ['other', plugin()]]);
  const state = { bound: true, beforeCardRead: async () => {}, beforeSessionRead: async () => {} };
  const reads = { card: 0, session: 0 };
  const send = (id: string, payload: Record<string, unknown>) => handleCardUpdateRequest(id, payload, {
    cards,
    getGhost: () => ghosts.get(id) ?? null,
    captureBinding: () => () => state.bound,
    readCard: async (callId) => {
      reads.card += 1;
      await state.beforeCardRead();
      return rows.get(callId) ?? null;
    },
    readSessionStatus: async (sessionId) => {
      reads.session += 1;
      await state.beforeSessionRead();
      return sessions.get(sessionId) ?? null;
    },
  });
  const showCard = async (callId = CARD, ghostId = PLUGIN) => {
    cards.registerCall(callId, { ghostId, toolUseId: 'tool-1', sessionId: SESSION });
    cards.handleCardUpdate(ghostId, { type: 'card-update', callId, html: '<p>following</p>' });
    cards.finalizeCall(callId);
    rows.set(callId, { ghostId, sessionId: SESSION, html: '<p>following</p>' });
    nowMs += 15 * 60_000;
  };
  const tick = (ms: number) => { nowMs += ms; };
  const rejectedWarns = () => warn.mock.calls.filter(([message]) => String(message).startsWith('ghost card-update rejected'));
  return { cards, warn, persisted, pushes, onActivity, rows, sessions, ghosts, state, reads, send, showCard, tick, rejectedWarns };
}

const check = (callId = CARD, extra: Record<string, unknown> = {}) => ({
  type: 'card-update', callId, v: 2, state: 'done', html: '<p>checked</p>', height: 120, ...extra,
});

describe('handleCardUpdateRequest background refresh of long-running monitor cards', () => {
  it('accepts the owning routine plugin refreshing its swept card in place and persists it', async () => {
    const h = harness();
    await h.showCard();

    expect(await h.send(PLUGIN, check())).toEqual({ ok: true, accepted: true });

    expect(h.persisted.at(-1)).toMatchObject({ callId: CARD, ghostId: PLUGIN, sessionId: SESSION, html: '<p>checked</p>', v: 2 });
    expect(h.pushes.at(-1)).toMatchObject({ callId: CARD, sessionId: SESSION, html: '<p>checked</p>', turnCard: true, toolUseId: null });
    expect(h.onActivity).toHaveBeenCalledTimes(0);
    expect(h.rejectedWarns()).toHaveLength(0);
  });

  it('answers a foreign card as unknown without writing it', async () => {
    const h = harness();
    await h.showCard(CARD, 'other');

    expect(await h.send(PLUGIN, check())).toEqual({ ok: true, accepted: false, reason: 'unknown-call' });
    expect(h.persisted.filter((row) => row.html === '<p>checked</p>')).toHaveLength(0);
  });

  it('keeps plugins without routineEvents, card slot or enablement on the old unknown-call answer without reading the store', async () => {
    for (const ghost of [plugin({ routineEvents: false }), plugin({ card: false }), plugin({ enabled: false })]) {
      const h = harness();
      await h.showCard();
      h.ghosts.set(PLUGIN, ghost);

      expect(await h.send(PLUGIN, check())).toEqual({ ok: true, accepted: false, reason: 'unknown-call' });
      expect(h.reads.card).toBe(0);
    }
  });

  it('refuses background working state and superseded markers', async () => {
    const h = harness();
    await h.showCard();

    expect(await h.send(PLUGIN, check(CARD, { state: 'working' }))).toMatchObject({ accepted: false, reason: 'background-working' });
    expect(await h.send(PLUGIN, check(CARD, { supersededBy: 'call-new' }))).toMatchObject({ accepted: false, reason: 'bad-superseded-by' });
    expect(h.reads.card).toBe(0);

    h.rows.set(CARD, { ghostId: PLUGIN, sessionId: SESSION, html: markGhostCardSuperseded('<p>x</p>', 'call-new') });
    expect(await h.send(PLUGIN, check())).toMatchObject({ accepted: false, reason: 'superseded' });
  });

  it('refuses host-rendered mail cards', async () => {
    const h = harness();
    await h.showCard();
    h.rows.set(CARD, { ghostId: PLUGIN, sessionId: SESSION, html: renderMailCard({
      accountId: 'account', draftId: 'draft', key: '12345678-1234-1234-1234-123456789abc',
      from: 'Sender <sender@example.test>', attachments: [], state: 'draft', status: 'Synced', sendLabel: 'Send', fromLabel: 'From',
      fields: [{ name: 'subject', label: 'subject', value: 'Hi' }],
    }) });

    expect(await h.send(PLUGIN, check())).toEqual({ ok: true, accepted: false, reason: 'host-owned-card' });
    expect(h.persisted.filter((row) => row.html === '<p>checked</p>')).toHaveLength(0);
  });

  it('applies the per-card minimum interval to background refreshes', async () => {
    const h = harness();
    await h.showCard();

    expect((await h.send(PLUGIN, check())).accepted).toBe(true);
    expect(await h.send(PLUGIN, check())).toMatchObject({ accepted: false, reason: 'rate-limited' });
    h.tick(1_000);
    expect((await h.send(PLUGIN, check())).accepted).toBe(true);
  });

  it('closes the race where two refreshes pass the precheck before either commits', async () => {
    const h = harness();
    await h.showCard();

    const [first, second] = await Promise.all([h.send(PLUGIN, check()), h.send(PLUGIN, check())]);

    expect([first.accepted, second.accepted].sort()).toEqual([false, true]);
    expect(h.persisted.filter((row) => row.html === '<p>checked</p>')).toHaveLength(1);
  });

  it('refuses cards whose task was deleted or no longer exists', async () => {
    const h = harness();
    await h.showCard();
    h.sessions.set(SESSION, 'deleted');
    expect(await h.send(PLUGIN, check())).toMatchObject({ accepted: false, reason: 'session-gone' });
    h.sessions.delete(SESSION);
    h.tick(1_000);
    expect(await h.send(PLUGIN, check())).toMatchObject({ accepted: false, reason: 'session-gone' });
  });

  it('refuses when the plugin is disabled, re-approved or unbound while a store read is in flight', async () => {
    const changes: Array<[string, (h: ReturnType<typeof harness>) => void]> = [
      ['disabled', (h) => h.ghosts.set(PLUGIN, plugin({ enabled: false }))],
      ['re-approved', (h) => h.ghosts.set(PLUGIN, plugin({ revision: 'r2' }))],
      ['routineEvents removed', (h) => h.ghosts.set(PLUGIN, plugin({ routineEvents: false }))],
      ['account or sender changed', (h) => { h.state.bound = false; }],
    ];
    for (const [, change] of changes) {
      for (const phase of ['beforeCardRead', 'beforeSessionRead'] as const) {
        const h = harness();
        await h.showCard();
        h.state[phase] = async () => change(h);

        expect(await h.send(PLUGIN, check())).toMatchObject({ accepted: false, reason: 'stale' });
        expect(h.persisted.filter((row) => row.html === '<p>checked</p>')).toHaveLength(0);
        if (phase === 'beforeCardRead') expect(h.reads.session).toBe(0);
      }
    }
  });

  it('drops a background refresh when the card was reopened in the foreground while the lookup was in flight', async () => {
    const h = harness();
    await h.showCard();
    h.state.beforeSessionRead = async () => {
      h.cards.registerCall('tool-now', { ghostId: PLUGIN, toolUseId: 'tool-2', sessionId: SESSION });
      h.cards.reopenForTool(PLUGIN, CARD, 'tool-now', { ghostId: PLUGIN, sessionId: SESSION });
    };

    expect(await h.send(PLUGIN, check())).toMatchObject({ accepted: false, reason: 'stale' });
    expect(h.persisted.filter((row) => row.html === '<p>checked</p>')).toHaveLength(0);
  });

  it('reports a failed store read as a controlled lookup failure without writing', async () => {
    const h = harness();
    await h.showCard();
    h.state.beforeCardRead = async () => { throw Object.assign(new Error('database is locked'), { code: 'SQLITE_BUSY' }); };

    expect(await h.send(PLUGIN, check())).toMatchObject({ accepted: false, reason: 'lookup-failed' });
    expect(h.rejectedWarns().at(-1)?.[1]).toMatchObject({ stage: 'card', error: 'SQLITE_BUSY' });
    expect(h.persisted.filter((row) => row.html === '<p>checked</p>')).toHaveLength(0);
  });

  it('routes a card that is still inside its foreground grace through the existing path', async () => {
    const h = harness();
    h.cards.registerCall(CARD, { ghostId: PLUGIN, toolUseId: 'tool-1', sessionId: SESSION });
    h.cards.finalizeCall(CARD);

    expect(await h.send(PLUGIN, check())).toEqual({ ok: true, accepted: true });
    expect(h.reads.card).toBe(0);
    expect(h.pushes.at(-1)?.turnCard).toBeUndefined();
  });

  it('takes the background route for an expired entry the throttled sweep has not removed yet', async () => {
    const h = harness();
    h.cards.registerCall(CARD, { ghostId: PLUGIN, toolUseId: 'tool-1', sessionId: SESSION });
    h.cards.finalizeCall(CARD);
    h.rows.set(CARD, { ghostId: PLUGIN, sessionId: SESSION, html: '<p>following</p>' });
    h.tick(20_000);

    expect(await h.send(PLUGIN, check())).toEqual({ ok: true, accepted: true });
    expect(h.reads.card).toBe(1);
  });

  it('caps store lookups per plugin and counts early rejections against the budget', async () => {
    const h = harness();
    for (let i = 0; i < 60; i += 1) await h.send(PLUGIN, check(`missing-${i}`, i % 2 ? { state: 'working' } : {}));
    const readsBefore = h.reads.card;

    expect(await h.send(PLUGIN, check('missing-x'))).toMatchObject({ accepted: false, reason: 'background-budget' });
    expect(h.reads.card).toBe(readsBefore);
    h.tick(60_000);
    expect(await h.send(PLUGIN, check('missing-y'))).toMatchObject({ reason: 'unknown-call' });
  });

  it('keeps a user-driven sourceCallId reopen working while background polling exhausted its own budget', async () => {
    const h = harness();
    await h.showCard();
    for (let i = 0; i < 61; i += 1) await h.send(PLUGIN, check(`missing-${i}`));
    h.cards.registerCall('tool-now', { ghostId: PLUGIN, toolUseId: 'tool-2', sessionId: SESSION });

    expect(await h.send(PLUGIN, check(CARD, { sourceCallId: 'tool-now' }))).toEqual({ ok: true, accepted: true });
  });

  it('rejects a sourceCallId that is not an in-flight call of the sender before touching the store', async () => {
    const h = harness();
    await h.showCard();
    h.cards.registerCall('tool-other', { ghostId: 'other', toolUseId: 'tool-2', sessionId: SESSION });

    expect(await h.send(PLUGIN, check(CARD, { sourceCallId: 'tool-other' }))).toEqual({ ok: true, accepted: false, reason: 'source-call-mismatch' });
    expect(await h.send(PLUGIN, check(CARD, { sourceCallId: 'nope' }))).toEqual({ ok: true, accepted: false, reason: 'source-call-mismatch' });
    expect(h.reads.card).toBe(0);
  });

  it('logs a repeated rejection once per window per card with the merged count', async () => {
    const h = harness();
    h.ghosts.set(PLUGIN, plugin({ routineEvents: false }));
    await h.showCard('card-1');
    await h.showCard('card-2');

    for (let i = 0; i < 5; i += 1) {
      await h.send(PLUGIN, check('card-1'));
      await h.send(PLUGIN, check('card-2'));
      h.tick(60_000);
    }
    expect(h.rejectedWarns()).toHaveLength(2);

    h.tick(10 * 60_000);
    await h.send(PLUGIN, check('card-1'));
    expect(h.rejectedWarns()).toHaveLength(3);
    expect(h.rejectedWarns().at(-1)?.[1]).toMatchObject({ callId: 'card-1', suppressed: 4 });
  });

  it('collapses card-agnostic rejections across rotating call ids into one log line', async () => {
    const h = harness();
    for (let i = 0; i < 200; i += 1) await h.send(PLUGIN, check(`rotating-${i}`));

    const budgetWarns = h.rejectedWarns().filter(([message]) => String(message).endsWith('background-budget'));
    expect(budgetWarns).toHaveLength(1);
  });

  it('rejects an over-long call id as bad-call-id before eligibility or lookup and never logs the raw value', async () => {
    const h = harness();
    h.ghosts.set(PLUGIN, plugin({ routineEvents: false }));
    const ids = ['a', 'b', 'c'].map((c) => c.repeat(129));

    for (const callId of ids) {
      expect(await h.send(PLUGIN, check(callId))).toEqual({ ok: true, accepted: false, reason: 'bad-call-id' });
    }

    expect(h.reads.card).toBe(0);
    expect(h.rejectedWarns()).toHaveLength(1);
    expect(JSON.stringify(h.warn.mock.calls)).not.toMatch(/a{129}|b{129}|c{129}/);
  });

  it('rejects an over-long call id or source call id on the sourceCallId path without logging it', async () => {
    const h = harness();
    h.cards.registerCall('tool-now', { ghostId: PLUGIN, toolUseId: 'tool-2', sessionId: SESSION });
    const long = 'z'.repeat(129);

    expect(await h.send(PLUGIN, check(long, { sourceCallId: 'tool-now' }))).toMatchObject({ accepted: false, reason: 'bad-call-id' });
    expect(await h.send(PLUGIN, check(CARD, { sourceCallId: long }))).toMatchObject({ accepted: false, reason: 'bad-call-id' });
    expect(h.reads.card).toBe(0);
    expect(JSON.stringify(h.warn.mock.calls)).not.toContain(long);
  });

  it('keeps raw call ids out of budget rejections on both buckets', async () => {
    const h = harness();
    h.cards.registerCall('tool-now', { ghostId: PLUGIN, toolUseId: 'tool-2', sessionId: SESSION });
    for (let i = 0; i < 60; i += 1) {
      await h.send(PLUGIN, check(`missing-${i}`));
      await h.send(PLUGIN, check(`missing-${i}`, { sourceCallId: 'tool-now' }));
    }

    expect(await h.send(PLUGIN, check('marker-background'))).toMatchObject({ reason: 'background-budget' });
    expect(await h.send(PLUGIN, check('marker-source', { sourceCallId: 'tool-now' }))).toMatchObject({ reason: 'source-budget' });
    expect(JSON.stringify(h.warn.mock.calls)).not.toMatch(/marker-/);
  });

  it('still processes a call id at the 128-character limit', async () => {
    const h = harness();
    const callId = 'x'.repeat(128);
    await h.showCard(callId);

    expect(await h.send(PLUGIN, check(callId))).toEqual({ ok: true, accepted: true });
  });

  it('does not reveal another plugin’s recent background refresh through rate limiting', async () => {
    const h = harness();
    await h.showCard();
    expect((await h.send(PLUGIN, check())).accepted).toBe(true);

    expect(await h.send('other', check())).toEqual({ ok: true, accepted: false, reason: 'unknown-call' });
  });

  it('quantifies one hour of five-minute checks on two cards: rejected WARNs vs accepted refreshes', async () => {
    const run = async (eligible: boolean) => {
      const h = harness();
      if (!eligible) h.ghosts.set(PLUGIN, plugin({ routineEvents: false }));
      await h.showCard('card-1');
      await h.showCard('card-2');
      let accepted = 0;
      for (let round = 0; round < 12; round += 1) {
        h.tick(5 * 60_000);
        for (const callId of ['card-1', 'card-2']) if ((await h.send(PLUGIN, check(callId))).accepted) accepted += 1;
      }
      return { accepted, warns: h.rejectedWarns().length };
    };

    expect(await run(true)).toEqual({ accepted: 24, warns: 0 });
    expect(await run(false)).toEqual({ accepted: 0, warns: 12 });
  });
});

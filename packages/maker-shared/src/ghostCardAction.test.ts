// Why: phones and other computers draw the click state from another device's data, and the card must
// not unlock on its own while that device is still waiting on the plugin.
// Entry: the helpers every client calls on received card data (parse, local lock release, busy state).
// Tier: unit.
import { describe, expect, it } from 'vitest';

import {
  GHOST_CARD_PENDING_LEGACY_MS,
  parseGhostCardPendingView,
  readGhostCardPendingLabel,
  resolveGhostCardBusy,
  shouldReleaseGhostCardLocalClick,
} from './ghostCardAction';

describe('ghostCardAction client helpers', () => {
  it('tells an older host (no field) apart from nothing in flight and drops malformed records', () => {
    expect(parseGhostCardPendingView({ items: [] })).toBeUndefined();
    expect(parseGhostCardPendingView({ pending: null })).toBeNull();
    expect(parseGhostCardPendingView({ pending: { clickId: 'x', actionId: 'a', phase: 'slow' } })).toBeNull();
    expect(parseGhostCardPendingView({ pending: { clickId: 'click0001', actionId: 'a', phase: 'done' } })).toBeNull();
    expect(parseGhostCardPendingView({ pending: { clickId: 'click0001', actionId: 'pr:publish', phase: 'slow', label: 'x'.repeat(40) } }))
      .toEqual({ clickId: 'click0001', actionId: 'pr:publish', phase: 'slow', label: 'x'.repeat(32) });
  });

  it('reads the processing text declared on the clicked control only', () => {
    const html = '<button data-ghost-action="pr:draft">Draft</button>' +
      '<button data-ghost-action="pr:publish" data-ghost-pending-label="Publishing &amp; following…">Create PR</button>';
    expect(readGhostCardPendingLabel(html, 'pr:publish')).toBe('Publishing & following…');
    expect(readGhostCardPendingLabel(html, 'pr:draft')).toBeUndefined();
  });

  it('keeps the optimistic lock until the host reports the click, the card changes, or the legacy window ends', () => {
    const local = { actionId: 'pr:publish', label: 'Publishing…', startedAt: 0, revision: 'r1' };
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r1', host: null, now: 3_000 })).toBe(false);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r1', host: { clickId: 'click0001', actionId: 'pr:publish', phase: 'pending' }, now: 100 })).toBe(true);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r2', host: null, now: 100 })).toBe(true);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r1', host: undefined, now: GHOST_CARD_PENDING_LEGACY_MS })).toBe(true);
    // Retrying after "unconfirmed": the old record on screen must not end the new click.
    const retry = { ...local, seenClickId: 'click0001' };
    expect(shouldReleaseGhostCardLocalClick(retry, { revision: 'r1', host: { clickId: 'click0001', actionId: 'pr:publish', phase: 'unconfirmed' }, now: 100 })).toBe(false);
    expect(shouldReleaseGhostCardLocalClick(retry, { revision: 'r1', host: { clickId: 'click0002', actionId: 'pr:publish', phase: 'pending' }, now: 100 })).toBe(true);
  });

  it('on this computer ignores a card refresh but releases a click the host reported and already finished', () => {
    const local = { actionId: 'prset:toggle', startedAt: 0, revision: 'r1', seenSeq: 3 };
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r2', host: null, reportedSeq: 3, now: 100 })).toBe(false);
    expect(shouldReleaseGhostCardLocalClick(local, { revision: 'r2', host: null, reportedSeq: 4, now: 100 })).toBe(true);
  });

  it('draws the host record over the local click and unlocks for finished outcomes', () => {
    const local = { actionId: 'pr:publish', label: 'Publishing…', startedAt: 0, revision: 'r1' };
    expect(resolveGhostCardBusy(local, null)).toEqual({ actionId: 'pr:publish', label: 'Publishing…', slow: false });
    expect(resolveGhostCardBusy(null, { clickId: 'click0001', actionId: 'pr:publish', label: 'Publishing…', phase: 'slow' }))
      .toEqual({ actionId: 'pr:publish', label: 'Publishing…', slow: true });
    expect(resolveGhostCardBusy(null, { clickId: 'click0001', actionId: 'pr:publish', phase: 'unconfirmed' })).toBeNull();
  });
});

import { describe, expect, it, vi } from 'vitest';

import type { SkillPublishConfirmEvent, SkillPublishConfirmRequest } from '../../../shared/skillhubPublishConfirm';
import { SkillPublishConfirmBridge } from '../publishConfirm';

const base: Omit<SkillPublishConfirmRequest, 'requestId'> = {
  ownerStamp: { dataOwnerId: 'owner-1', ownerGeneration: 1 },
  facts: { name: 'release-notes', displayName: null, orgName: 'Acme' },
  initialAudience: { type: 'all' },
  members: [],
  unresolved: [],
};

function open(bridge: SkillPublishConfirmBridge) {
  let requestId = '';
  const decision = bridge.request(base, (request) => { requestId = request.requestId; return true; });
  return { decision, requestId: () => requestId };
}

describe('SkillPublishConfirmBridge', () => {
  it('accepts the user’s departments, members and emails, normalized', async () => {
    const bridge = new SkillPublishConfirmBridge();
    const card = open(bridge);
    expect(bridge.resolve(card.requestId(), {
      confirmed: true,
      audience: { type: 'matchAny', departmentIds: ['d-1'], membershipIds: ['m-2', 'm-1'], emails: ['New@Example.com'] },
    })).toBe(true);
    await expect(card.decision).resolves.toEqual({
      confirmed: true,
      audience: { type: 'matchAny', departmentIds: ['d-1'], membershipIds: ['m-1', 'm-2'], emails: ['new@example.com'] },
    });
  });

  it.each([
    { confirmed: true },
    { confirmed: true, audience: { type: 'matchAny' } },
    { confirmed: true, audience: { type: 'matchAny', roles: ['admin'] } },
    { confirmed: 'yes', audience: { type: 'all' } },
  ])('treats an answer without a valid audience as a refusal: %j', async (answer) => {
    const bridge = new SkillPublishConfirmBridge();
    const card = open(bridge);
    bridge.resolve(card.requestId(), answer);
    await expect(card.decision).resolves.toEqual({ confirmed: false });
  });

  it('refuses at once when no window received the card, and after the timeout', async () => {
    await expect(new SkillPublishConfirmBridge().request(base, () => false)).resolves.toEqual({ confirmed: false });
    vi.useFakeTimers();
    try {
      const events: SkillPublishConfirmEvent[] = [];
      const pending = new SkillPublishConfirmBridge(500).request(base, event => { events.push(event); return true; });
      vi.advanceTimersByTime(500);
      await expect(pending).resolves.toEqual({ confirmed: false });
      expect(events).toEqual([expect.objectContaining(base), { kind: 'settled', requestId: events[0].requestId }]);
    } finally {
      vi.useRealTimers();
    }
  });

  it('dismisses only the answered card across windows, and dismisses remaining cards on cancellation', async () => {
    const events: SkillPublishConfirmEvent[] = [];
    const send = (event: SkillPublishConfirmEvent) => { events.push(event); return true; };
    const bridge = new SkillPublishConfirmBridge();
    const first = bridge.request(base, send);
    const second = bridge.request(base, send);
    const [a, b] = events;
    expect(bridge.resolve(b.requestId, { confirmed: true, audience: { type: 'all' } })).toBe(true);
    expect(bridge.resolve(b.requestId, { confirmed: false })).toBe(false);
    expect(events.slice(2)).toEqual([{ kind: 'settled', requestId: b.requestId }]);
    bridge.cancelAll();
    expect(events[3]).toEqual({ kind: 'settled', requestId: a.requestId });
    await expect(first).resolves.toEqual({ confirmed: false });
    await expect(second).resolves.toEqual({ confirmed: true, audience: { type: 'all' } });
  });

  it('answers each card once', async () => {
    const bridge = new SkillPublishConfirmBridge();
    const card = open(bridge);
    expect(bridge.resolve(card.requestId(), { confirmed: true, audience: { type: 'all' } })).toBe(true);
    expect(bridge.resolve(card.requestId(), { confirmed: false })).toBe(false);
    await expect(card.decision).resolves.toEqual({ confirmed: true, audience: { type: 'all' } });
  });
});

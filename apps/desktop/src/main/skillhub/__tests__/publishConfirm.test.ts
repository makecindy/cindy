import { describe, expect, it, vi } from 'vitest';

import type { SkillPublishConfirmEvent, SkillPublishConfirmRequest } from '../../../shared/skillhubPublishConfirm';
import { beginSkillPublishTask, cancelSkillPublishTasks, matchLegacySkillDepartments, SkillPublishConfirmBridge } from '../publishConfirm';

it('matches only exact department IDs and requires a new selection for partially unknown legacy targets', () => {
  const departments = [{ id: 'd1', name: 'engineering' }, { id: 'd2', name: 'product' }];
  expect(matchLegacySkillDepartments(['d2', 'd1', 'd2'], departments)).toMatchObject({
    departmentIds: ['d2', 'd1'], unresolved: [],
  });
  expect(matchLegacySkillDepartments(['d2', 'engineering'], departments)).toMatchObject({
    departmentIds: [], unresolved: [{ kind: 'department', text: 'engineering', reason: 'not_found' }],
  });
});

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

  it('rejects invalid resolved hints immediately without sending a card or falling back to everyone', async () => {
    const bridge = new SkillPublishConfirmBridge();
    const send = vi.fn(() => false);
    await expect(bridge.request({
      ...base, initialAudience: { type: 'matchAny', emails: ['a'.repeat(243) + '@example.com'] },
    }, send)).rejects.toThrow('Invalid Skill audience hint');
    expect(send).not.toHaveBeenCalled();
  });

  it('dismisses cards only for the stopped session and rejects late answers', async () => {
    const bridge = new SkillPublishConfirmBridge();
    const events: SkillPublishConfirmEvent[] = [];
    const send = (event: SkillPublishConfirmEvent) => { events.push(event); return true; };
    const first = beginSkillPublishTask('first');
    const other = beginSkillPublishTask('other');
    try {
      const pending = bridge.request(base, send, first.signal);
      const independent = bridge.request(base, send, other.signal);
      const [a, b] = events;
      cancelSkillPublishTasks('first');
      expect(events.slice(2)).toEqual([{ kind: 'settled', requestId: a.requestId }]);
      await expect(pending).resolves.toEqual({ confirmed: false });
      const answer = { confirmed: true, audience: { type: 'all' } };
      expect(bridge.resolve(a.requestId, answer)).toBe(false);
      expect(bridge.resolve(b.requestId, answer)).toBe(true);
      await expect(independent).resolves.toEqual(answer);
      await expect(bridge.request(base, send, first.signal)).resolves.toEqual({ confirmed: false });
      expect(events).toHaveLength(4);
    } finally {
      first.release();
      other.release();
      bridge.cancelAll();
    }
  });

  it('answers each card once', async () => {
    const bridge = new SkillPublishConfirmBridge();
    const card = open(bridge);
    expect(bridge.resolve(card.requestId(), { confirmed: true, audience: { type: 'all' } })).toBe(true);
    expect(bridge.resolve(card.requestId(), { confirmed: false })).toBe(false);
    await expect(card.decision).resolves.toEqual({ confirmed: true, audience: { type: 'all' } });
  });
});

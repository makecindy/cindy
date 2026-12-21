import { describe, expect, it } from 'vitest';

import type { SkillPublishConfirmRequest } from '../../../shared/skillhubPublishConfirm';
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
    await expect(new SkillPublishConfirmBridge(5).request(base, () => true)).resolves.toEqual({ confirmed: false });
  });

  it('answers each card once', async () => {
    const bridge = new SkillPublishConfirmBridge();
    const card = open(bridge);
    expect(bridge.resolve(card.requestId(), { confirmed: true, audience: { type: 'all' } })).toBe(true);
    expect(bridge.resolve(card.requestId(), { confirmed: false })).toBe(false);
    await expect(card.decision).resolves.toEqual({ confirmed: true, audience: { type: 'all' } });
  });
});

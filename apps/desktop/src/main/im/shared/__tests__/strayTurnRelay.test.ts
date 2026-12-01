import { describe, expect, it } from 'vitest';

import { isOwnerDmCanonical, shouldTranspondStrayTurn } from '../strayTurnRelay';

const base = {
  scheduled: false,
  relayedTurn: true,
  channelOwned: false,
  attached: false,
  ownerDm: true,
  scheduler: false,
};

describe('isOwnerDmCanonical', () => {
  it('requires iMessage, a companion canonical route and the owner DM lane', () => {
    expect(isOwnerDmCanonical({ channel: 'imessage', botLane: 'canonical', laneKind: 'owner-dm' }))
      .toBe(true);
    expect(isOwnerDmCanonical({ channel: 'telegram', botLane: 'canonical', laneKind: 'owner-dm' }))
      .toBe(false);
    expect(isOwnerDmCanonical({ channel: 'imessage', botLane: 'channel', laneKind: 'owner-dm' }))
      .toBe(false);
    expect(isOwnerDmCanonical({ channel: 'imessage', botLane: null, laneKind: 'owner-dm' }))
      .toBe(false);
    expect(isOwnerDmCanonical({ channel: 'imessage', botLane: 'canonical', laneKind: 'group' }))
      .toBe(false);
    expect(isOwnerDmCanonical({ channel: 'imessage', botLane: 'canonical', laneKind: null }))
      .toBe(false);
  });
});

describe('shouldTranspondStrayTurn', () => {
  it('relays a cross-task callback into the iMessage owner DM', () => {
    expect(shouldTranspondStrayTurn(base)).toBe(true);
  });

  it('does not relay ordinary desktop turns in the owner DM', () => {
    expect(shouldTranspondStrayTurn({ ...base, relayedTurn: false })).toBe(false);
  });

  it('keeps canonical non-owner sessions quiet', () => {
    expect(shouldTranspondStrayTurn({ ...base, ownerDm: false })).toBe(false);
  });

  it('keeps the existing channel-owned and scheduler rules', () => {
    expect(shouldTranspondStrayTurn({ ...base, ownerDm: false, channelOwned: true })).toBe(true);
    expect(shouldTranspondStrayTurn({
      ...base, ownerDm: false, channelOwned: false, scheduler: true, attached: true,
    })).toBe(true);
    expect(shouldTranspondStrayTurn({
      ...base, ownerDm: false, channelOwned: false, scheduler: true, attached: false,
    })).toBe(false);
    expect(shouldTranspondStrayTurn({ ...base, relayedTurn: false, scheduled: true })).toBe(true);
  });
});

import { expect, it } from 'vitest';

import { acceptBotReadStateHostPush } from '../botReadStateHostPush';

const hostOwner = { dataOwnerId: 'owner-1', ownerGeneration: 7 };

it('forwards the Host generation even though the local app-session counter differs', () => {
  expect(acceptBotReadStateHostPush({ incoming: { dataOwnerId: 'owner-1', ownerGeneration: 7 }, hostOwner, boundaryPending: false }))
    .toEqual({ forward: true, stamp: { dataOwnerId: 'owner-1', ownerGeneration: 7 } });
});

it('drops an old Host generation and a push for another account', () => {
  expect(acceptBotReadStateHostPush({ incoming: { dataOwnerId: 'owner-1', ownerGeneration: 6 }, hostOwner, boundaryPending: false }))
    .toEqual({ forward: false });
  expect(acceptBotReadStateHostPush({ incoming: { dataOwnerId: 'owner-2', ownerGeneration: 7 }, hostOwner, boundaryPending: false }))
    .toEqual({ forward: false });
});

it('fails closed without a Host stamp, while an account boundary is in flight, or before an owner commits', () => {
  expect(acceptBotReadStateHostPush({ incoming: undefined, hostOwner, boundaryPending: false }))
    .toEqual({ forward: false });
  expect(acceptBotReadStateHostPush({ incoming: { dataOwnerId: 'owner-1', ownerGeneration: 7 }, hostOwner, boundaryPending: true }))
    .toEqual({ forward: false });
  expect(acceptBotReadStateHostPush({
    incoming: { dataOwnerId: null, ownerGeneration: 0 },
    hostOwner: { dataOwnerId: null, ownerGeneration: 0 },
    boundaryPending: false,
  })).toEqual({ forward: false });
});


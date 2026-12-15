import type { SendOrigin } from '@cindy/maker-core';

import type { InteractionRoute } from '../maker-ipc/interactionRouter.js';

export interface AppUpdateCallerFacts {
  turnRunning: boolean;
  turnOrigin: SendOrigin | null;
  route: Pick<InteractionRoute, 'origin' | 'requesterAuthority'> | null;
  ownerAuthoredInput: () => boolean;
}

export function isAppUpdateOwnerTurn(facts: AppUpdateCallerFacts): boolean {
  if (!facts.turnRunning) return false;
  const origin = facts.turnOrigin;
  if (origin && origin.kind !== 'user') return false;
  const route = facts.route;
  if (route) {
    if (route.origin.kind === 'im') return route.requesterAuthority === 'owner';
    if (route.origin.kind !== 'desktop') return false;
  } else if (origin?.surface === 'im') {
    return false;
  }
  return facts.ownerAuthoredInput();
}

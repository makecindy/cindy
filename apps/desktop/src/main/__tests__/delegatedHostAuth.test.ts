import { afterEach, expect, it } from 'vitest';
import { projectHostAuthState } from '../../../../host/src/auth-state.js';
import { delegatedHostAuth, readDelegatedMigrationScope } from '../delegatedHostAuth';

const scope = { owner: 'archived-input-owner', generation: 7, realm: 'cn' };
const hostInstanceId = 'fixture-host-instance';

function createHostState(overrides: Partial<NonNullable<typeof delegatedHostAuth.state>> = {}) {
  return {
    user: null,
    mode: 'signed-out' as const,
    dataOwnerId: null,
    ownerGeneration: scope.generation,
    ownerBoundaryPending: false,
    canEnterApp: false,
    isAuthenticated: false,
    isCanary: false,
    deviceId: 'fixture-device',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
    credentialStoreUnavailable: false,
    realm: scope.realm,
    owner: null,
    ...overrides,
  } as NonNullable<typeof delegatedHostAuth.state>;
}

afterEach(() => {
  delegatedHostAuth.state = null;
});

it('allows progress for the matching signed-out Host snapshot before the owner database is installed', () => {
  const hostSnapshot = projectHostAuthState({
    account: { authenticated: true, realm: scope.realm },
    accountUser: null,
    owner: null,
    generation: scope.generation,
    deviceId: 'fixture-device',
  });
  delegatedHostAuth.state = hostSnapshot as NonNullable<typeof delegatedHostAuth.state>;

  expect(hostSnapshot.isAuthenticated).toBe(false);
  expect(hostSnapshot.owner).toBeNull();
  expect(readDelegatedMigrationScope(scope, hostInstanceId)).toBe(true);
});

it('keeps signed-out startup progress inside the current realm, generation, Host, and auth boundary', () => {
  const rejected = [
    { state: createHostState({ realm: 'global' }), target: scope },
    { state: createHostState({ ownerGeneration: scope.generation + 1 }), target: scope },
    { state: createHostState({ ownerBoundaryPending: true }), target: scope },
    { state: createHostState({ credentialStoreUnavailable: true }), target: scope },
    { state: createHostState({ ok: false }), target: scope },
    {
      state: createHostState({ hostUnavailable: { reason: 'HOST_START_FAILED' } }),
      target: scope,
    },
    { state: createHostState({ owner: 'other-owner' }), target: scope },
    { state: createHostState({ owner: scope.owner }), target: { ...scope, owner: 'other-owner' } },
  ];

  for (const item of rejected) {
    delegatedHostAuth.state = item.state;
    expect(readDelegatedMigrationScope(item.target, hostInstanceId)).toBe(false);
  }

  delegatedHostAuth.state = createHostState();
  expect(readDelegatedMigrationScope(scope, undefined)).toBe(false);
});

import { afterEach, expect, it } from 'vitest';
import { projectHostAuthState } from '../../../../host/src/auth-state.js';
import {
  bindDelegatedMigrationAttachmentAuth,
  delegatedHostAuth,
  isRepeatedSignedOutAttachment,
  readDelegatedMigrationScope,
  refreshDelegatedMigrationAuth,
  shouldResetMigrationAttachment,
} from '../delegatedHostAuth';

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

it('suppresses only identical signed-out retries on the same Host instance', () => {
  delegatedHostAuth.state = createHostState();
  expect(isRepeatedSignedOutAttachment(createHostState(), 'a', 'a')).toBe(true);
  expect(isRepeatedSignedOutAttachment(createHostState(), 'a', 'b')).toBe(false);
  expect(isRepeatedSignedOutAttachment(createHostState({ ownerGeneration: 8 }), 'a', 'a')).toBe(false);
  expect(isRepeatedSignedOutAttachment(createHostState({ credentialStoreUnavailable: true }), 'a', 'a')).toBe(false);
  delegatedHostAuth.state = createHostState({ ownerBoundaryPending: true });
  expect(isRepeatedSignedOutAttachment({ ...delegatedHostAuth.state }, 'a', 'a')).toBe(false);
});

it('suppresses repeated signed-out attachment after refresh or auth_changed envelope fields', async () => {
  const hostState = projectHostAuthState({
    account: { authenticated: false, realm: null },
    accountUser: null,
    owner: null,
    generation: scope.generation,
    deviceId: 'fixture-device',
  }) as NonNullable<typeof delegatedHostAuth.state>;

  for (const ok of [false, true]) {
    const attachment = new AbortController();
    const client = {
      instanceId: 'a',
      request: async () => ({ ok, ...hostState }),
    };
    delegatedHostAuth.state = await refreshDelegatedMigrationAuth(client, () => undefined, attachment.signal);
    expect(isRepeatedSignedOutAttachment({ ...hostState }, 'a', 'a')).toBe(true);
    expect(isRepeatedSignedOutAttachment({ ...hostState, ownerGeneration: scope.generation + 1 }, 'a', 'a')).toBe(false);
    expect(isRepeatedSignedOutAttachment({ ...hostState, credentialStoreUnavailable: true }, 'a', 'a')).toBe(false);
  }

  delegatedHostAuth.state = {
    type: 'auth_changed',
    seq: 12,
    ...hostState,
  } as NonNullable<typeof delegatedHostAuth.state>;
  expect(isRepeatedSignedOutAttachment({ ...hostState }, 'a', 'a')).toBe(true);
  expect(isRepeatedSignedOutAttachment({ ...hostState, hostUnavailable: { reason: 'HOST_START_FAILED' } }, 'a', 'a')).toBe(false);
  expect(isRepeatedSignedOutAttachment({ ...hostState }, 'a', 'b')).toBe(false);

  delegatedHostAuth.state = {
    type: 'other_event',
    seq: 12,
    ...hostState,
  } as NonNullable<typeof delegatedHostAuth.state>;
  expect(isRepeatedSignedOutAttachment({ ...hostState }, 'a', 'a')).toBe(false);
});

it('keeps a pinned migration attachment through event loss and resets for detached or switched hosts', () => {
  expect(shouldResetMigrationAttachment({ status: 'disconnected', pinnedInstanceId: 'host-a' })).toBe(false);
  expect(shouldResetMigrationAttachment({ status: 'disconnected' })).toBe(true);
  expect(shouldResetMigrationAttachment({ status: 'connected', currentInstanceId: 'host-a', nextInstanceId: 'host-a' })).toBe(false);
  expect(shouldResetMigrationAttachment({ status: 'connected', currentInstanceId: 'host-a', nextInstanceId: 'host-b' })).toBe(true);
});

it('does not authorize an unbound signed-out Host snapshot', () => {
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
  expect(readDelegatedMigrationScope(scope, hostInstanceId)).toBe(false);
});

it('binds signed-out event auth only to the current Host attachment', () => {
  const firstAttachment = new AbortController();
  const secondAttachment = new AbortController();
  const firstHostClient = { instanceId: 'host-a', request: async () => undefined };
  const secondHostClient = { instanceId: 'host-b', request: async () => undefined };
  let currentHostClient = firstHostClient;

  delegatedHostAuth.state = bindDelegatedMigrationAttachmentAuth(
    createHostState(),
    firstHostClient,
    () => currentHostClient,
    firstAttachment.signal,
  );
  expect(readDelegatedMigrationScope(scope, 'host-a')).toBe(firstAttachment.signal);

  firstAttachment.abort();
  expect(readDelegatedMigrationScope(scope, 'host-a')).toBe(false);
  currentHostClient = secondHostClient;
  delegatedHostAuth.state = bindDelegatedMigrationAttachmentAuth(
    createHostState(),
    firstHostClient,
    () => currentHostClient,
    secondAttachment.signal,
  );
  expect(readDelegatedMigrationScope(scope, 'host-a')).toBe(false);

  delegatedHostAuth.state = bindDelegatedMigrationAttachmentAuth(
    createHostState(),
    secondHostClient,
    () => currentHostClient,
    secondAttachment.signal,
  );
  expect(readDelegatedMigrationScope(scope, 'host-b')).toBe(secondAttachment.signal);
  secondAttachment.abort();
  expect(readDelegatedMigrationScope(scope, 'host-b')).toBe(false);
});

it('does not bind a failed signed-out Host refresh', async () => {
  const attachment = new AbortController();
  const client = {
    instanceId: hostInstanceId,
    request: async () => ({
      ...projectHostAuthState({
        account: { authenticated: true, realm: scope.realm },
        accountUser: null,
        owner: null,
        generation: scope.generation,
        deviceId: 'fixture-device',
      }),
      ok: false,
    }),
  };
  delegatedHostAuth.state = await refreshDelegatedMigrationAuth(client, () => undefined, attachment.signal);

  expect(readDelegatedMigrationScope(scope, hostInstanceId)).toBe(false);
});

it('binds signed-out startup state to the current Host attachment across reconnects', async () => {
  const firstAttachment = new AbortController();
  const firstSnapshot = {
    ...projectHostAuthState({
      account: { authenticated: true, realm: scope.realm },
      accountUser: null,
      owner: null,
      generation: scope.generation,
      deviceId: 'fixture-device',
    }),
    ok: true,
  } as NonNullable<typeof delegatedHostAuth.state>;
  const firstHostClient = {
    instanceId: 'host-a',
    request: async () => firstSnapshot,
  };
  const firstState = await refreshDelegatedMigrationAuth(
    firstHostClient,
    () => undefined,
    firstAttachment.signal,
  );
  delegatedHostAuth.state = firstState;
  expect(readDelegatedMigrationScope(scope, 'host-a')).toBe(firstAttachment.signal);

  firstAttachment.abort();
  expect(readDelegatedMigrationScope(scope, 'host-a')).toBe(false);
  expect(readDelegatedMigrationScope(scope, 'host-b')).toBe(false);

  const secondAttachment = new AbortController();
  const secondSnapshot = { ...firstSnapshot };
  let unpinnedRequests = 0;
  let currentHostRequests = 0;
  const currentHostClient = {
    instanceId: 'host-b',
    request: async () => {
      currentHostRequests += 1;
      return secondSnapshot;
    },
  };
  const unpinnedClient = {
    request: async () => {
      unpinnedRequests += 1;
      return secondSnapshot;
    },
  };
  const secondState = await refreshDelegatedMigrationAuth(
    unpinnedClient,
    () => currentHostClient,
    secondAttachment.signal,
  );
  delegatedHostAuth.state = secondState;

  expect(unpinnedRequests).toBe(0);
  expect(currentHostRequests).toBe(1);
  expect(readDelegatedMigrationScope(scope, 'host-b')).toBe(secondAttachment.signal);
  expect(readDelegatedMigrationScope(scope, 'host-a')).toBe(false);
  secondAttachment.abort();
  expect(readDelegatedMigrationScope(scope, 'host-b')).toBe(false);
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

import assert from 'node:assert/strict';
import test from 'node:test';
import {
  PROVIDER_SHARE_COMMAND_ACTIONS,
  PROVIDER_SHARE_PURE_NODE_ACTIONS,
} from '../../../../desktop/src/main/device-link/providerShareManagementRuntimeCore.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import {
  composeHostShareLocal,
  providerShareLocalActions,
  providerShareLocalRoute,
  PROVIDER_SHARE_LOCAL_ROUTES,
  type ProviderShareLocalRoute,
} from './providerShareCommandRoutesCore.js';
import { createProviderShareGuestLocal } from './providerShareGuestLocalCore.js';
import { createProviderShareGuestReadLocal } from './providerShareGuestReadLocalCore.js';
import { createProviderShareLocalPolicy } from './providerShareLocalPolicyCore.js';
import { createProviderShareOwnerLocal, type ProviderShareLocal } from './providerShareOwnerLocalCore.js';
import { createProviderShareOwnerWriteLocal } from './providerShareOwnerWriteLocalCore.js';
import { createProviderShareQuotaAccountLocal } from './providerShareQuotaAccountLocalCore.js';
import { createProviderShareReshareLocal } from './providerShareReshareLocalCore.js';

const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const never = () => { throw new Error('unused'); };
const owner = { captureOwner: () => () => undefined, assertCurrent: () => undefined };

const cores: Record<ProviderShareLocalRoute, ProviderShareLocal> = {
  'owner-view': createProviderShareOwnerLocal(owner),
  'owner-write': createProviderShareOwnerWriteLocal(owner),
  policy: createProviderShareLocalPolicy({
    ...owner,
    limits: { read: never, save: never },
    access: { read: never, save: never, readLimit: never, setLimit: never },
    pluginEngine: () => undefined,
  }),
  quota: createProviderShareQuotaAccountLocal({ assertCurrent: owner.assertCurrent }),
  reshare: createProviderShareReshareLocal({ assertCurrent: owner.assertCurrent }),
  'guest-request': createProviderShareGuestLocal({ receivedShares: () => null, sha256Hex: value => value, assertCurrent: owner.assertCurrent }),
  'guest-read': createProviderShareGuestReadLocal({ receivedShares: () => null, writable: owner.assertCurrent, assertCurrent: owner.assertCurrent }),
};

test('every non pure-node provider-share action has exactly one local route, and pure-node actions have none', () => {
  const pure = new Set<string>(PROVIDER_SHARE_PURE_NODE_ACTIONS);
  for (const action of PROVIDER_SHARE_COMMAND_ACTIONS) {
    if (pure.has(action)) assert.equal(providerShareLocalRoute(action), undefined, action);
    else assert.ok(providerShareLocalRoute(action), action);
  }
  assert.deepEqual(Object.keys(PROVIDER_SHARE_LOCAL_ROUTES).sort(), PROVIDER_SHARE_COMMAND_ACTIONS.filter(action => !pure.has(action)).sort());
  for (const action of ['__proto__', 'toString', 'constructor', 'unknown', '']) assert.equal(providerShareLocalRoute(action), undefined, action);
});

test('the route table agrees with what each Host local core actually claims', () => {
  for (const [route, core] of Object.entries(cores) as Array<[ProviderShareLocalRoute, ProviderShareLocal]>) {
    for (const action of PROVIDER_SHARE_COMMAND_ACTIONS) {
      const claimed = core(registration, action) !== undefined;
      assert.equal(claimed, providerShareLocalRoute(action) === route, `${route} ${action}`);
    }
  }
  const unclaimed = PROVIDER_SHARE_COMMAND_ACTIONS.filter(action =>
    providerShareLocalRoute(action) && Object.values(cores).every(core => core(registration, action) === undefined));
  assert.deepEqual(unclaimed, []);
  assert.deepEqual(providerShareLocalActions('guest-read').sort(), ['insights', 'received', 'received-snapshot', 'retry-model-catalog']);
  assert.deepEqual(providerShareLocalActions('policy').filter(action => action.includes('token-limit')).sort(),
    ['get-member-token-limit', 'get-owner-token-limit', 'set-member-token-limit', 'set-owner-token-limit']);
});

test('the composed local dispatches by the table, never by registration order, and leaves missing routes unsupported', () => {
  const seen: string[] = [];
  const greedy = (name: string): ProviderShareLocal => (reg, action) => {
    seen.push(`${name}:${action}`);
    return { registration: reg, assertCurrent() {}, prepare: async () => ({ result: name }) };
  };
  const local = composeHostShareLocal({ quota: greedy('quota'), 'owner-write': greedy('owner-write') });
  assert.equal(local(registration, 'approve') !== undefined, true);
  assert.equal(local(registration, 'quota-account') !== undefined, true);
  assert.equal(local(registration, 'insights'), undefined);
  assert.equal(local(registration, 'get-visibility'), undefined);
  assert.equal(local(registration, '__proto__'), undefined);
  assert.deepEqual(seen, ['owner-write:approve', 'quota:quota-account']);
});

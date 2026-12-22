import assert from 'node:assert/strict';
import test from 'node:test';
import { hostAppContext, type HostAppContextInput } from './app-context.ts';

const ORG_USER = { id: 'membership-org', membershipKind: 'org', orgId: 'org-1', orgSlug: 'acme', orgName: 'Acme' };
const OWNED: HostAppContextInput = {
  region: 'global', locale: 'en', authenticated: true, user: ORG_USER, boundaryPending: false,
  session: { mode: 'cloud', dataOwnerId: 'membership-org' },
};
const WITHOUT_ORGANIZATION = { ok: true, context: { region: 'global', locale: 'en' } };

test('Host app-context carries only the organization id for the identity that owns the running plugins', () => {
  assert.deepEqual(hostAppContext(OWNED), { ok: true, context: { region: 'global', locale: 'en', organization: { id: 'org-1' } } });
});

test('Host app-context omits the organization whenever the signed-in identity does not own the session', () => {
  const cases: Array<[string, Partial<HostAppContextInput>]> = [
    ['error state: session signed out while the account still holds the previous user', { session: { mode: 'signed-out', dataOwnerId: null } }],
    ['plugins still owned by another identity', { session: { mode: 'cloud', dataOwnerId: 'membership-personal' } }],
    ['local mode', { session: { mode: 'local', dataOwnerId: 'membership-org' } }],
    ['identity switch in flight', { boundaryPending: true }],
    ['signed out with a stale account user', { authenticated: false }],
    ['no account user', { user: null }],
    ['personal identity', { user: { id: 'membership-org', membershipKind: 'personal', orgId: null } }],
  ];
  for (const [label, patch] of cases) assert.deepEqual(hostAppContext({ ...OWNED, ...patch }), WITHOUT_ORGANIZATION, label);
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { readFileSync } from 'node:fs';
import ts from 'typescript';
import { ghostAppContextOrganization, ghostAppContextSessionUser } from '../../desktop/src/shared/ghost.ts';

const mainText = readFileSync(new URL('./main.ts', import.meta.url), 'utf8');
const source = ts.createSourceFile('main.ts', mainText, ts.ScriptTarget.Latest, true);

function productionFunction(name) {
  let node;
  const visit = (item) => {
    if (ts.isFunctionDeclaration(item) && item.name?.text === name) node = item;
    else if (!node) ts.forEachChild(item, visit);
  };
  visit(source);
  assert.ok(node, `main.ts must declare ${name}`);
  return ts.transpileModule(node.getText(source), { compilerOptions: { target: ts.ScriptTarget.ES2022 } }).outputText;
}

function setup(state) {
  const deps = {
    ghostAppContextSessionUser,
    isAppSessionBoundaryPending: () => state.boundaryPending,
    getActiveAppSession: () => state.session,
    get account() { return { authenticated: state.authenticated }; },
    get accountUser() { return state.accountUser; },
  };
  const hostAppContextUser = new Function('deps', `with (deps) { ${productionFunction('hostAppContextUser')}; return hostAppContextUser; }`)(deps);
  return () => ghostAppContextOrganization(hostAppContextUser());
}

const ORG_USER = { id: 'membership-org', membershipKind: 'org', orgId: 'org-1', orgSlug: 'acme', orgName: 'Acme' };

test('Host app-context carries the organization only for the identity that owns the running plugins', () => {
  const state = { authenticated: true, accountUser: ORG_USER, boundaryPending: false, session: { mode: 'cloud', dataOwnerId: 'membership-org' } };
  const organization = setup(state);
  assert.deepEqual(organization(), { organization: { id: 'org-1' } });

  state.session = { mode: 'signed-out', dataOwnerId: null };
  assert.deepEqual(organization(), {}, 'error state: the session is signed out while the account fields still hold the previous user');

  state.session = { mode: 'cloud', dataOwnerId: 'membership-personal' };
  assert.deepEqual(organization(), {}, 'plugins still owned by another identity');

  state.session = { mode: 'local', dataOwnerId: 'membership-org' };
  assert.deepEqual(organization(), {}, 'local mode');

  state.session = { mode: 'cloud', dataOwnerId: 'membership-org' };
  state.boundaryPending = true;
  assert.deepEqual(organization(), {}, 'identity switch in flight');

  state.boundaryPending = false;
  state.authenticated = false;
  assert.deepEqual(organization(), {}, 'signed out with a stale account user');

  state.authenticated = true;
  state.accountUser = { id: 'membership-org', membershipKind: 'personal', orgId: null };
  assert.deepEqual(organization(), {}, 'personal identity');

  state.accountUser = ORG_USER;
  assert.deepEqual(organization(), { organization: { id: 'org-1' } });
});

test('Host error state signs the session out without clearing the account, and app-context reads through the gate', () => {
  const errorState = /enterErrorState:\s*\(reason\)\s*=>\s*\{([\s\S]*?)\n  \},/.exec(mainText)?.[1] ?? '';
  assert.match(errorState, /commitVolatileAppSession\('signed-out', null, true\)/);
  assert.doesNotMatch(errorState, /accountUser\s*=|account\.authenticated\s*=/);
  assert.match(mainText, /appContext:\s*\(\)\s*=>[\s\S]{0,240}ghostAppContextOrganization\(hostAppContextUser\(\)\)/);
});

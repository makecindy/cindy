import assert from 'node:assert/strict';
import test from 'node:test';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { configureHostOwner } from './claude-auth.mjs';
import { createHostModelContext } from './model-context.ts';
import { getActiveCatalog, getXdGatewayModels, setXdGatewayModels } from '../../../desktop/src/main/maker-host/active-catalog.ts';
import { filterLegacyGptContextProfiles } from '../../../desktop/src/main/maker-host/legacy-context-profiles.ts';
import { commitVolatileAppSession } from '../../../desktop/src/main/appSessionState.ts';
import { hostedProviderOffersModel, setGuestProviderModelCatalogReader } from '../../../desktop/src/main/maker-host/guest-provider-route-store.ts';
import { bindHostedSessionProvider } from '../../../desktop/src/main/maker-host/session-provider-store.ts';
import { lifoCleanup } from '../test-support/cleanup.mjs';

const TEST_TIMEOUT_MS = 120_000;

const context = () => createHostModelContext({
  readGatewayKey: () => null, hasCodexOAuthLogin: () => false, codexAccountState: () => ({ authenticated: false }),
});

test('Host selection and hosted inference follow the desktop account filter', { timeout: TEST_TIMEOUT_MS }, t => {
  t = lifoCleanup(t);
  const profile = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-model-context-'));
  t.after(() => fs.rmSync(profile, { recursive: true, force: true }));
  t.after(() => setGuestProviderModelCatalogReader(getActiveCatalog));
  assert.ok(filterLegacyGptContextProfiles(getActiveCatalog()).providers.some(provider => provider.id === 'xd'),
    'the active catalog has Cindy AI');

  configureHostOwner({ userDataDir: profile, ownerId: 'model-context-cloud' });
  const previous = getXdGatewayModels();
  t.after(() => setXdGatewayModels(previous));
  setXdGatewayModels([{ id: 'deepseek/deepseek-v4-flash', agents: ['codex'] }]);
  const gatewayModel = getActiveCatalog().providers.find(provider => provider.id === 'xd')
    ?.models.codex?.find(model => !model.disabled);
  assert.ok(gatewayModel, 'the fixture publishes an enabled gateway model');
  assert.ok(context().getSelectableCatalog().providers.some(provider => provider.id === 'xd'));
  const binding = bindHostedSessionProvider('model-context-guest', 'xd', () => true);
  t.after(() => binding.release());
  assert.equal(hostedProviderOffersModel('model-context-guest', 'xd', 'codex', gatewayModel.id), true);

  commitVolatileAppSession('local');
  setGuestProviderModelCatalogReader(getActiveCatalog);
  assert.equal(hostedProviderOffersModel('model-context-guest', 'xd', 'codex', gatewayModel.id), true,
    'the old unfiltered reader still offers the gateway model');
  const local = context().getSelectableCatalog();
  assert.equal(local.providers.some(provider => provider.id === 'xd'), false);
  assert.ok(local.providers.length > 0, 'other providers stay selectable');
  assert.equal(hostedProviderOffersModel('model-context-guest', 'xd', 'codex', gatewayModel.id), false,
    'a valid session grant cannot bypass the current owner account filter');
});

import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareCustodyView } from '../../../../desktop/src/shared/providerShareCustody.js';
import type { DocumentRegistration } from '../../assembly/request-document.js';
import { createProviderShareCustodyLocal } from './providerShareCustodyLocalCore.js';

const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-custody', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};

const sampleView = (enabled: boolean): ProviderShareCustodyView => ({
  enabled,
  legacyAllowed: true,
  consoleUrl: enabled ? 'https://console.example/personal/provider-shares' : null,
  consoleUrlPath: '/personal/provider-shares',
  item: null,
});

test('custody local core claims only get-custody and set-custody and splits read prepare from one-shot write commit', async () => {
  const calls: string[] = [];
  const local = createProviderShareCustodyLocal({
    assertCurrent: () => { calls.push('assert'); },
    custody: {
      async getCustody(providerId, assertCurrent) {
        assertCurrent?.();
        calls.push(`get:${providerId}`);
        return sampleView(true);
      },
      async setCustody(providerId, enabled, assertCurrent) {
        assertCurrent?.();
        calls.push(`set:${providerId}:${enabled}`);
        return sampleView(enabled);
      },
    },
  });

  assert.equal(local(registration, 'owned'), undefined);
  const getPort = local(registration, 'get-custody');
  const setPort = local(registration, 'set-custody');
  assert.ok(getPort);
  assert.ok(setPort);

  getPort.assertCurrent();
  const readPrepared = await getPort.prepare(
    { action: 'get-custody', providerId: 'anthropic' },
    { registration, signal: registration.signal, assertCurrent: () => { calls.push('scope'); } },
  );
  assert.ok('result' in readPrepared);
  assert.deepEqual(readPrepared.result, sampleView(true));

  const writePrepared = await setPort.prepare(
    { action: 'set-custody', providerId: 'anthropic', enabled: true },
    { registration, signal: registration.signal, assertCurrent: () => { calls.push('scope-set'); } },
  );
  assert.ok('commit' in writePrepared);
  assert.deepEqual(
    await writePrepared.commit(() => { calls.push('commit-check'); }),
    sampleView(true),
  );
  await assert.rejects(
    writePrepared.commit(() => {}),
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED',
  );
  assert.deepEqual(calls, ['assert', 'scope', 'scope', 'get:anthropic', 'scope', 'scope-set', 'commit-check', 'commit-check', 'set:anthropic:true']);
});

test('custody local core validates parameters and rejects when custody service is absent', async () => {
  const local = createProviderShareCustodyLocal({ assertCurrent: () => {} });
  const setPort = local(registration, 'set-custody')!;
  const scope = { registration, signal: registration.signal, assertCurrent: () => {} };
  await assert.rejects(
    setPort.prepare({ action: 'get-custody', providerId: 'anthropic' }, scope),
    (error: { code?: string }) => error.code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    setPort.prepare({ action: 'set-custody', providerId: 'anthropic', enabled: 'yes' }, scope),
    (error: { code?: string }) => error.code === 'INVALID_PARAMS',
  );
  await assert.rejects(
    setPort.prepare({ action: 'set-custody', providerId: 'anthropic', enabled: true }, scope),
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED',
  );
});

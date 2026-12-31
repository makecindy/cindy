import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import { createRemoteModelAccessStore } from '../../../desktop/src/main/device-link/remoteModelAccessCore.js';
import type { DocumentRegistration, RequestDocumentScope } from './request-document.js';
import { createHostProviderShareLocalPolicy } from './provider-share-local-policy.js';

const src = path.dirname(path.dirname(fileURLToPath(import.meta.url)));
const engine = 'acp-plugin:sample-plugin:sample';

test('the provider share local policy is assembled but no production module loads it yet', () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\.|\.fixture\./.test(entry.name)
        && fs.readFileSync(file, 'utf8').includes('provider-share-local-policy')) importers.push(path.relative(src, file));
    }
  };
  walk(src);
  assert.deepEqual(importers, [path.join('assembly', 'provider-share-command.ts')]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('the assembled policy writes model ranges through the shared store and looks engines up by provider', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-assembly-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remoteModelAccess = createRemoteModelAccessStore({ filePath: () => path.join(root, 'remote-model-access.json'), scopeKey: () => 'owner-a' });
  const saved: string[] = [];
  const policy = createHostProviderShareLocalPolicy({
    remoteModelAccess,
    pluginEngines: () => [{ providerId: engine, name: 'Sample', models: [{ id: 'm1' }, { id: 'm2' }] }],
    captureOwner: () => () => undefined,
    assertCurrent() {},
    afterSaved: async change => { saved.push(change.providerId); },
  });
  const registration: DocumentRegistration = {
    connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    signal: new AbortController().signal,
  };
  const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };
  const prepared = await policy(registration, 'set-model-access')!.prepare({ action: 'set-model-access', providerId: engine, models: ['m2'] }, scope);
  assert.ok('commit' in prepared);
  const view = await prepared.commit(() => undefined) as { providerName: string; models: unknown };
  assert.equal(view.providerName, 'Sample');
  assert.deepEqual(remoteModelAccess.read(engine).models, ['m2']);
  assert.deepEqual(saved, [engine]);
  await assert.rejects(policy(registration, 'get-model-access')!.prepare({ action: 'get-model-access', providerId: 'acp-plugin:gone-plugin:gone' }, scope),
    (error: { code?: string }) => error.code === 'NOT_FOUND');
});

test('model range reads and saves await the requested plugin catalog and keep the allowlist', async t => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'provider-share-range-'));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const remoteModelAccess = createRemoteModelAccessStore({ filePath: () => path.join(root, 'access.json'), scopeKey: () => 'owner-a' });
  const policy = createHostProviderShareLocalPolicy({
    remoteModelAccess,
    pluginEngines: async providerId => {
      assert.equal(providerId, engine);
      return [{ providerId: engine, name: 'Sample', models: [{ id: 'fixed' }, { id: 'extra' }] }];
    },
    captureOwner: () => () => undefined,
    assertCurrent() {},
    afterSaved: async () => {},
  });
  const registration: DocumentRegistration = {
    connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
    signal: new AbortController().signal,
  };
  const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };
  for (const action of ['set-model-access', 'get-model-access'] as const) {
    const prepared = await policy(registration, action)!.prepare({ action, providerId: engine, models: ['fixed'] }, scope);
    const result = 'commit' in prepared ? await prepared.commit(() => undefined) : prepared.result;
    assert.deepEqual((result as { availableModels: { id: string }[] }).availableModels.map(model => model.id), ['fixed', 'extra']);
    assert.deepEqual(remoteModelAccess.read(engine).models, ['fixed']);
  }
});

import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { personalizationAssembly } from './personalization.js';
import type { HostAssemblyContext } from './context.js';
import type { HostIpcHandlerContext } from '../ipc-bindings/index.js';

test('personalization IPC isolates owners, rejects revoked writers and broadcasts committed changes', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-prompt-'));
  const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
  let current = owner;
  let allowed = true;
  const events: unknown[] = [];
  const assembly = { profileDir: root, publish: (value: unknown) => events.push(value), localDbAdmission: {
    readOwnerStamp: () => current, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {},
  } } as unknown as HostAssemblyContext;
  const call = { owner, signal: new AbortController().signal, assertCallerAuthorized() { if (!allowed) throw new Error('revoked'); } } as HostIpcHandlerContext;
  try {
    const handlers = personalizationAssembly.bind(assembly);
    const migrated = await handlers['personalization:migrate']!([owner, 'legacy'], call) as { revision: string; userPrompt: string };
    assert.equal(migrated.userPrompt, 'legacy');
    assert.equal(events.length, 1);
    allowed = false;
    await assert.rejects(async () => handlers['personalization:save']!([owner, 'new', migrated.revision], call), /revoked/);
    allowed = true;
    assert.equal((handlers['personalization:get']!([owner], call) as { userPrompt: string }).userPrompt, 'legacy');
    assert.equal(events.length, 1);
    current = { dataOwnerId: 'b', ownerGeneration: 2 };
    assert.throws(() => handlers['personalization:get']!([owner], call));
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

test('signed-out owner can initialize and broadcast its separate prompt', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-prompt-signed-out-'));
  const owner = { dataOwnerId: null, ownerGeneration: 4 };
  const events: unknown[] = [];
  const assembly = { profileDir: root, publish: (value: unknown) => events.push(value), localDbAdmission: {
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {},
  } } as unknown as HostAssemblyContext;
  const call = { owner, signal: new AbortController().signal, assertCallerAuthorized() {} } as HostIpcHandlerContext;
  try {
    const handlers = personalizationAssembly.bind(assembly);
    const result = await handlers['personalization:migrate']!([owner, 'signed-out prompt'], call) as { userPrompt: string };
    assert.equal(result.userPrompt, 'signed-out prompt');
    assert.deepEqual((events[0] as { ownerStamp: unknown }).ownerStamp, owner);
  } finally { fs.rmSync(root, { recursive: true, force: true }); }
});

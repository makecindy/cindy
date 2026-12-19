import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { deviceAccessProofPath, withDeviceAccessFence } from '../../../desktop/src/main/device-link/deviceAccessFence.js';
import { createWebGrantLiveness } from '../../../desktop/src/main/host-settings/web-personalization-fence.js';
import { HostIpcOwnerScopeChangedError } from '../typed-error.mjs';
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

test('web personalization save commits only with a current owner, profile proof and request deadline', async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-web-prompt-'));
  const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
  const events: unknown[] = [];
  const assembly = { profileDir: root, publish: (value: unknown) => events.push(value), localDbAdmission: {
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {},
  } } as unknown as HostAssemblyContext;
  const call = { owner, signal: new AbortController().signal, assertCallerAuthorized() {} } as HostIpcHandlerContext;
  const nonce = '1'.repeat(32);
  const proofPath = deviceAccessProofPath(root, nonce);
  const proof = '2'.repeat(64);
  let releaseLiveness: (() => void) | undefined;
  try {
    const handlers = personalizationAssembly.bind(assembly);
    const original = await handlers['personalization:migrate']!([owner, 'before'], call) as { revision: string; userPrompt: string };
    const save = (expiresAt: number, requestOwner = owner) => handlers['personalization:web-save']!(
      [requestOwner, 'after', original.revision, expiresAt, nonce], call);
    const deadline = () => Date.now() + 30_000;

    await assert.rejects(async () => save(deadline()), { code: 'ENOENT' });
    fs.writeFileSync(proofPath, proof, { mode: 0o600 });
    releaseLiveness = createWebGrantLiveness(root, nonce);
    await assert.rejects(async () => save(Date.now() - 1), { code: 'PERMISSION_DENIED' });
    await assert.rejects(async () => save(Date.now() + 60_000), { code: 'PERMISSION_DENIED' });
    await assert.rejects(async () => save(deadline(), { ...owner, ownerGeneration: 2 }), HostIpcOwnerScopeChangedError);
    assert.deepEqual(handlers['personalization:get']!([owner], call), original);
    assert.equal(events.length, 1);

    const updated = await save(deadline()) as { revision: string; userPrompt: string };
    assert.equal(updated.userPrompt, 'after');
    assert.notEqual(updated.revision, original.revision);
    assert.deepEqual(handlers['personalization:get']!([owner], call), updated);
    assert.equal(events.length, 2);
    assert.deepEqual((events[1] as { ownerStamp: unknown }).ownerStamp, owner);
    await assert.rejects(async () => save(deadline()), { code: 'PRECONDITION_FAILED' });
    assert.equal(events.length, 2);
  } finally { releaseLiveness?.(); fs.rmSync(root, { recursive: true, force: true }); }
});

for (const withdrawn of ['proof', 'liveness'] as const) test(`web personalization save waiting for the access fence rejects withdrawn ${withdrawn}`, async () => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'host-web-prompt-revoke-'));
  const owner = { dataOwnerId: 'a', ownerGeneration: 1 };
  const events: unknown[] = [];
  const assembly = { profileDir: root, publish: (value: unknown) => events.push(value), localDbAdmission: {
    readOwnerStamp: () => owner, isOwnerBoundaryPending: () => false, profileHoldGeneration: () => 0, assertWritable() {},
  } } as unknown as HostAssemblyContext;
  const call = { owner, signal: new AbortController().signal, assertCallerAuthorized() {} } as HostIpcHandlerContext;
  const nonce = '3'.repeat(32);
  const proofPath = deviceAccessProofPath(root, nonce);
  let releaseLiveness: (() => void) | undefined;
  try {
    const handlers = personalizationAssembly.bind(assembly);
    const original = await handlers['personalization:migrate']!([owner, 'before'], call) as { revision: string };
    fs.writeFileSync(proofPath, '4'.repeat(64), { mode: 0o600 });
    releaseLiveness = createWebGrantLiveness(root, nonce);
    let rejection!: Promise<void>;
    await withDeviceAccessFence(root, async () => {
      rejection = assert.rejects(async () => handlers['personalization:web-save']!(
        [owner, 'after', original.revision, Date.now() + 30_000, nonce], call), { code: 'ENOENT' });
      if (withdrawn === 'proof') fs.unlinkSync(proofPath);
      else {
        releaseLiveness!();
        assert.equal(fs.existsSync(proofPath), true);
      }
    });
    await rejection;
    assert.deepEqual(handlers['personalization:get']!([owner], call), original);
    assert.equal(events.length, 1);
  } finally { releaseLiveness?.(); fs.rmSync(root, { recursive: true, force: true }); }
});

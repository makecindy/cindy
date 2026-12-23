import assert from 'node:assert/strict';
import fs from 'node:fs';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';
import { providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import { HOST_IPC_ENTRIES } from '@cindy/maker-shared/host-ipc-registry';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import type { ProviderShareReshareRecord } from '../../../../desktop/src/main/device-link/providerShareReshareStore.js';
import { createProviderShareReshareLocal, type ProviderShareReshareLocalSources } from './providerShareReshareLocalCore.js';

const src = path.dirname(path.dirname(path.dirname(fileURLToPath(import.meta.url))));
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const scope: RequestDocumentScope = { registration, signal: registration.signal, assertCurrent() {} };

function record(state: ProviderShareReshareRecord['state']): ProviderShareReshareRecord {
  return { id: '00000000-0000-4000-8000-000000000001', shareId: 's1', memberId: 'm1', deviceId: 'd1', key: 'k1', name: 'Friend', avatar: null, state, requestedAt: 1 };
}

function harness(previous: ProviderShareReshareRecord['state'] | null, overrides: Partial<ProviderShareReshareLocalSources> = {}) {
  const calls: string[] = [];
  const matchers: Array<(controller: string) => boolean> = [];
  const sources: ProviderShareReshareLocalSources = {
    reshares: {
      decide: async (id, decision, now, check) => {
        calls.push(`decide:${decision}:${now}`);
        check();
        if (!previous) return null;
        return { previous, record: { ...record(previous), state: decision === 'approve' ? 'approved' : 'rejected', decidedAt: now } };
      },
    },
    abortRuns: async (match, key) => { matchers.push(match); calls.push(`abort:${key}`); },
    now: () => 42,
    assertCurrent() {},
    ...overrides,
  };
  return { calls, matchers, local: createProviderShareReshareLocal(sources) };
}

async function run(local: ReturnType<typeof harness>['local'], raw: Record<string, unknown>, check: () => void = () => undefined) {
  const prepared = await local(registration, 'reshare-decide')!.prepare(raw, scope);
  assert.ok('commit' in prepared);
  return prepared.commit(check);
}

test('the reshare port is built but no production module loads it yet', () => {
  const importers: string[] = [];
  const walk = (dir: string) => {
    for (const entry of fs.readdirSync(dir, { withFileTypes: true })) {
      const file = path.join(dir, entry.name);
      if (entry.isDirectory()) walk(file);
      else if (/\.(ts|mts|mjs)$/.test(entry.name) && !/\.test\./.test(entry.name)
        && fs.readFileSync(file, 'utf8').includes('providerShareReshareLocalCore')) importers.push(path.relative(src, file));
    }
  };
  walk(src);
  assert.deepEqual(importers, [path.join('assembly', 'provider-share-command.ts')]);
  assert.equal(HOST_IPC_ENTRIES.some(entry => entry.channel === 'provider-share:command'), false);
});

test('only reshare-decide is claimed and bad input is refused before any write', async () => {
  const { local, calls } = harness('pending');
  assert.equal(local(registration, 'approve'), undefined);
  for (const raw of [{ action: 'reshare-decide', id: 'r1', decision: 'maybe' }, { action: 'reshare-decide', id: 'x'.repeat(65), decision: 'approve' }, { action: 'reshare-decide', decision: 'approve' }]) {
    await assert.rejects(local(registration, 'reshare-decide')!.prepare(raw, scope), (error: { code?: string }) => error.code === 'INVALID_PARAMS');
  }
  assert.deepEqual(calls, []);
});

test('without the store or a way to stop running reshares the decision is refused', async () => {
  for (const overrides of [{ reshares: undefined }, { abortRuns: undefined }]) {
    const { local, calls } = harness('approved', overrides);
    await assert.rejects(local(registration, 'reshare-decide')!.prepare({ action: 'reshare-decide', id: 'r1', decision: 'reject' }, scope),
      (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
    assert.deepEqual(calls, []);
  }
});

test('rejecting an approved reshare stops that guest device\'s runs for the key', async () => {
  const { local, calls, matchers } = harness('approved');
  assert.deepEqual(await run(local, { action: 'reshare-decide', id: 'r1', decision: 'reject' }), { ok: true });
  assert.deepEqual(calls, ['decide:reject:42', 'abort:k1']);
  assert.equal(matchers[0]!(providerShareGuestPeer('s1', 'm1', 'd1')), true);
  assert.equal(matchers[0]!(providerShareGuestPeer('s1', 'm2', 'd1')), false);
  assert.equal(matchers[0]!(providerShareGuestPeer('s1', 'm1', 'd2')), false);
  assert.equal(matchers[0]!(providerShareHostPeer('s1', 'd1')), false);
});

test('approving, or rejecting a pending one, does not stop runs', async () => {
  for (const [previous, decision] of [['pending', 'approve'], ['pending', 'reject'], ['approved', 'approve']] as const) {
    const { local, calls } = harness(previous);
    await run(local, { action: 'reshare-decide', id: 'r1', decision });
    assert.deepEqual(calls, [`decide:${decision}:42`]);
  }
});

test('a request that is gone reports NOT_FOUND and a stale scope stops before the store', async () => {
  const gone = harness(null);
  await assert.rejects(run(gone.local, { action: 'reshare-decide', id: 'r1', decision: 'approve' }), (error: { code?: string }) => error.code === 'NOT_FOUND');
  const stale = harness('approved');
  await assert.rejects(run(stale.local, { action: 'reshare-decide', id: 'r1', decision: 'reject' }, () => { throw Object.assign(Error('stale'), { code: 'PRECONDITION_FAILED' }); }),
    (error: { code?: string }) => error.code === 'PRECONDITION_FAILED');
  assert.deepEqual(stale.calls, []);
});

test('a failed abort is logged instead of failing the decision', async () => {
  const warnings: string[] = [];
  const { local } = harness('approved', { abortRuns: async () => { throw Error('offline'); }, warn: (message, detail) => { warnings.push(`${message}:${String(detail.error)}`); } });
  assert.deepEqual(await run(local, { action: 'reshare-decide', id: 'r1', decision: 'reject' }), { ok: true });
  await new Promise(resolve => setImmediate(resolve));
  assert.deepEqual(warnings, ['provider share reshare abort failed:offline']);
});

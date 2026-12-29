import assert from 'node:assert/strict';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { bindAccountLifecycleDocument } from './account-lifecycle-stage5.js';
import { assertLifecycleWriteCurrent } from '../../../desktop/src/main/accountLifecycleMutationCore.js';

function gate() {
  let release!: () => void;
  const wait = new Promise<void>(resolve => { release = resolve; });
  return { wait, release };
}

async function fixture(t: TestContext) {
  const root = await fs.mkdtemp(path.join(os.tmpdir(), 'lifecycle-host-'));
  t.after(() => fs.rm(root, { recursive: true, force: true }));
  const profileDir = await fs.realpath(root);
  const owner = { id: 'A' as string | null, realm: 'cn', epoch: 3 };
  const doc = new AbortController();
  const state = { generation: 1, lease: true, notice: true, confirmed: false, cleanups: 0, messages: 0, status: 0 };
  const receipt = { status: 'pending' as const, requestedAt: '2026-01-01T00:00:00Z', deleteAfter: '2026-02-01T00:00:00Z' };
  const contact = { id: 'phone', type: 'phone' as const, value: '***', verifiedAt: '2026-01-01T00:00:00Z', changeable: true };
  const ports = {
    profileDir, owner: () => ({ ...owner }),
    currentLease: () => ({ profile: profileDir, assertCurrent: () => { if (!state.lease) throw new Error('revoked lease'); } }),
    document: () => ({ generation: state.generation, signal: doc.signal, currentGeneration: () => state.generation }),
    deletion: {
      getAvailability: async () => ({ available: true as const, verification: { channel: 'email' as const, maskedTarget: '***' }, manualAppleRevocationRequired: false }),
      requestChallenge: async () => ({ challengeId: 'fixture', channel: 'email' as const, maskedTarget: '***', expiresAt: receipt.deleteAfter }),
      confirm: async () => { state.confirmed = true; return receipt; },
      getStatus: async () => receipt,
      clearReceipt: () => {}, consumeRestoredNotice: () => { const notice = state.notice; state.notice = false; return notice; },
      isConfirmedLocalSessionCurrent: () => state.confirmed && owner.epoch === 3,
      clearLocalSession: async () => { assertLifecycleWriteCurrent(); state.cleanups++; return true; },
      logWarn: () => {},
    },
    contact: {
      getSession: () => ({ realm: 'cn' as const, passportId: 'A', epoch: owner.epoch }),
      isSessionCurrent: (captured: { epoch: number }) => captured.epoch === owner.epoch,
      issueAccountToken: async () => 'synthetic-account-token', now: () => 1000, logWarn: () => {},
      runProtected: async <T>(_scope: unknown, request: () => Promise<T>) => request(),
      reloadProfile: async () => {}, createClient: () => ({
        getAccountContacts: async () => [contact], requestCurrentContactChangeCode: async () => {
          state.messages++;
          return { status: 'sent' as const, channel: 'sms' as const, maskedTarget: '***' };
        },
        verifyCurrentContactChange: async () => ({ changeTicket: 'private-ticket', type: 'phone' as const, expiresAt: receipt.deleteAfter }),
        requestNewContactChangeCode: async () => {}, confirmContactChange: async () => contact,
      }),
    },
    qr: {
      create: async () => ({ success: true as const, handoffId: 'local_fixture_handoff', payload: 'private-code', expiresAt: receipt.deleteAfter }),
      state: async (_id: string) => { state.status++; return { success: true as const, status: 'claimed' as const }; },
      decide: async () => ({ success: true as const }),
    },
  } satisfies Parameters<typeof bindAccountLifecycleDocument>[0];
  return { ports, state, doc, owner, receipt };
}

test('dispatches all fifteen internal operations and exposes only the intended response fields', async t => {
  const { ports, state } = await fixture(t);
  const api = bindAccountLifecycleDocument(ports);
  assert.equal(Object.keys(api).length, 15);
  assert.equal((await api['auth:account-deletion:get-availability']()).success, true);
  assert.equal((await api['auth:account-deletion:request-challenge']()).success, true);
  assert.equal((await api['auth:account-deletion:confirm']({ challengeId: 'c', code: '123456' })).success, true);
  assert.equal((await api['auth:account-deletion:get-status']()).success, true);
  await api['auth:account-deletion:clear-receipt']();
  assert.deepEqual(await Promise.all([api['auth:account-deletion:consume-restored-notice'](),
    bindAccountLifecycleDocument(ports)['auth:account-deletion:consume-restored-notice']()]), [true, false]);
  assert.deepEqual(await api['auth:contact-change:get-availability'](), { available: true, type: 'phone' });
  assert.equal((await api['auth:contact-change:request-current-code']()).success, true);
  assert.deepEqual(await api['auth:contact-change:verify-current-code']('123456'), { success: true, value: { type: 'phone' } });
  assert.equal((await api['auth:contact-change:request-new-code']('13700006666')).success, true);
  assert.deepEqual(await api['auth:contact-change:confirm']({ value: '13700006666', code: '123456' }), { success: true, value: { type: 'phone', maskedValue: '***' } });
  await api['auth:contact-change:cancel']();
  const created = await api['auth:qr-handoff:create']();
  assert.ok(created.success);
  assert.deepEqual(await api['auth:qr-handoff:state'](created.handoffId), { success: true, status: 'claimed' });
  assert.deepEqual(await api['auth:qr-handoff:decide'](created.handoffId, true), { success: true });
  assert.equal(state.cleanups, 1);
  assert.equal(state.messages, 1);
});

for (const boundary of ['navigate', 'destroy', 'switch back', 'lease'] as const) {
  test('discards a response across ' + boundary, async t => {
    const { ports, state, doc, owner, receipt } = await fixture(t);
    const hold = gate();
    const entered = gate();
    ports.deletion.requestChallenge = async () => {
      entered.release();
      await hold.wait;
      assertLifecycleWriteCurrent();
      state.messages++;
      return { challengeId: 'fixture', maskedTarget: '***', channel: 'email', expiresAt: receipt.deleteAfter };
    };
    const result = bindAccountLifecycleDocument(ports)['auth:account-deletion:request-challenge']();
    await entered.wait;
    if (boundary === 'navigate') state.generation++;
    if (boundary === 'destroy') doc.abort();
    if (boundary === 'switch back') { owner.id = 'B'; owner.epoch++; owner.id = 'A'; owner.epoch++; }
    if (boundary === 'lease') state.lease = false;
    hold.release();
    await assert.rejects(result);
    assert.equal(state.messages, 0);
  });
}

test('skips local cleanup when the remote confirmation crosses accounts', async t => {
  const { ports, owner, state, receipt } = await fixture(t);
  ports.deletion.confirm = async () => { state.confirmed = true; owner.id = 'B'; owner.epoch++; return receipt; };
  await assert.rejects(bindAccountLifecycleDocument(ports)['auth:account-deletion:confirm']({ challengeId: 'c', code: '123456' }));
  assert.equal(state.confirmed, true);
  assert.equal(state.cleanups, 0);
});

for (const boundary of ['signed out', 'document', 'lease', 'replacement', 'extra generation', 'realm'] as const) {
  test('rechecks the confirmation response after deletion teardown: ' + boundary, async t => {
    const { ports, owner, state, receipt } = await fixture(t);
    ports.deletion.clearLocalSession = async () => {
      assertLifecycleWriteCurrent();
      state.cleanups++;
      owner.id = boundary === 'replacement' ? 'B' : null;
      owner.epoch += boundary === 'extra generation' ? 2 : 1;
      if (boundary === 'document') state.generation++;
      if (boundary === 'lease') state.lease = false;
      if (boundary === 'realm') owner.realm = 'global';
      return true;
    };
    const confirm = bindAccountLifecycleDocument(ports)['auth:account-deletion:confirm'];
    const first = confirm({ challengeId: 'c', code: '123456' });
    const second = confirm({ challengeId: 'c', code: '123456' });
    if (boundary === 'signed out') {
      assert.deepEqual(await Promise.all([first, second]), [
        { success: true, value: receipt }, { success: true, value: receipt },
      ]);
    } else if (boundary === 'realm') {
      await Promise.all([first, second].map(result => assert.rejects(result, { code: 'AUTH_FLOW_SUPERSEDED' })));
    } else {
      await Promise.all([assert.rejects(first), assert.rejects(second)]);
    }
    assert.equal(state.cleanups, 1);
    await assert.rejects(confirm({ challengeId: 'c', code: '123456' }));
  });
}

test('a different document cannot use another document handoff', async t => {
  const { ports, state } = await fixture(t);
  const first = bindAccountLifecycleDocument(ports);
  const created = await first['auth:qr-handoff:create']();
  assert.ok(created.success);
  state.generation++;
  const second = bindAccountLifecycleDocument(ports);
  await assert.rejects(second['auth:qr-handoff:state'](created.handoffId));
  await assert.rejects(first['auth:qr-handoff:decide'](created.handoffId, true));
  assert.equal(state.status, 0);
});

test('both cold queries run without a write lease and reject an attempted write inside the read', async t => {
  const { ports, state } = await fixture(t);
  state.lease = false;
  ports.deletion.getStatus = async () => { assertLifecycleWriteCurrent(); throw new Error('unexpected write'); };
  const api = bindAccountLifecycleDocument(ports);
  assert.deepEqual(await api['auth:account-deletion:get-status'](), { success: false, code: 'PERMISSION_DENIED' });
  assert.equal((await api['auth:contact-change:get-availability']()).available, true);
  await assert.rejects(api['auth:account-deletion:request-challenge'](), /revoked lease/);
});

test('a code sent before switching accounts cannot establish a flow for the next account', async t => {
  const { ports, state, owner } = await fixture(t);
  const entered = gate();
  const resume = gate();
  const client = ports.contact.createClient();
  client.requestCurrentContactChangeCode = async () => {
    state.messages++;
    entered.release();
    await resume.wait;
    return { status: 'sent', channel: 'sms', maskedTarget: '***' };
  };
  ports.contact.createClient = () => client;
  const api = bindAccountLifecycleDocument(ports);
  const sent = api['auth:contact-change:request-current-code']();
  await entered.wait;
  owner.id = 'B';
  owner.epoch++;
  resume.release();
  await assert.rejects(sent);
  assert.equal(state.messages, 1);
  const next = bindAccountLifecycleDocument(ports);
  assert.deepEqual(await next['auth:contact-change:verify-current-code']('123456'), { success: false, code: 'CONTACT_CHANGE_TICKET_INVALID' });
});

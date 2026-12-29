import assert from 'node:assert/strict';
import test from 'node:test';
import type { ProviderShareReceived } from '@cindy/device-link';
import { providerShareAgentDeviceId } from '../../../../desktop/src/main/device-link/providerShareGuestCore.js';
import { PROVIDER_SHARE_INSIGHTS_CHANNEL } from '../../../../desktop/src/shared/providerShareInsights.js';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createHostGuestShareReads } from '../../assembly/provider-share-guest-read.js';
import type { HostReceivedShareAccess } from './providerShareAccessCore.js';

const agentDeviceId = providerShareAgentDeviceId('share-1');
const share = { shareId: 'share-1', memberId: 'member-1', status: 'active', owner: { region: 'cn' } } as unknown as ProviderShareReceived;
const registration: DocumentRegistration = {
  connection: Symbol('connection'), document: 'doc-a', owner: { dataOwnerId: 'owner-a', ownerGeneration: 1 },
  signal: new AbortController().signal,
};
const owner = { dataOwnerId: 'owner-a', ownerGeneration: 1 };

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function fixture(options: { invoke?: boolean; state?: 'confirmed' | 'unavailable' } = {}) {
  const state = { held: false, stale: false, gone: false, sequence: 4, log: [] as string[], scopeChecks: 0 };
  const received = {
    state: () => options.state ?? 'confirmed',
    list: () => { state.log.push('list'); return [share]; },
    accessEpoch: () => 1,
    requests: () => ({
      find: (shareId: string) => shareId === share.shareId ? share : null,
      refresh: async (reason: string) => { state.log.push(`refresh:${reason}`); },
    }),
    snapshot: (recovery?: unknown) => { state.log.push(`snapshot:${JSON.stringify(recovery ?? null)}`); return { receivedChangeSequence: state.sequence }; },
    reads: () => ({
      changeSequence: () => state.sequence,
      resolveWhenReady: async (id: string, opts: { retryDirectory: true }) => {
        state.log.push(`resolve:${id}:${opts.retryDirectory}`);
        state.sequence++;
        return id;
      },
    }),
  } as unknown as HostReceivedShareAccess;
  const local = createHostGuestShareReads({
    receivedShares: () => state.gone ? null : received,
    ...(options.invoke === false ? {} : {
      invokeShare: () => async (peer: string, channel: string, args: unknown[], opts?: { preSend?: () => void }) => {
        state.log.push(`invoke:${peer}:${channel}:${JSON.stringify(args)}`);
        opts?.preSend?.();
        return { ok: true, result: {
          version: 1, capabilities: { quota: false, usage: true }, status: { quota: 'disabled', usage: 'not-requested' }, quota: null, usage: null,
        } } as never;
      },
    }),
    writable: () => { if (state.held) throw createIpcError('PRECONDITION_FAILED', 'held'); },
    assertCurrent: () => { if (state.stale) throw createIpcError('PRECONDITION_FAILED', 'stale'); },
  });
  const scope: RequestDocumentScope = {
    registration, signal: registration.signal,
    assertCurrent() { state.scopeChecks++; if (state.stale) throw createIpcError('PRECONDITION_FAILED', 'stale'); },
  };
  const port = (action: string) => local(registration, action);
  const prepare = (raw: Record<string, unknown>) => port(String(raw.action))!.prepare(raw, scope);
  return { state, port, prepare };
}

test('only the four guest read actions get a local port', () => {
  const f = fixture();
  for (const action of ['insights', 'retry-model-catalog', 'received', 'received-snapshot']) {
    const port = f.port(action)!;
    assert.equal(port.registration, registration);
  }
  for (const action of ['leave', 'send-request', 'list', 'set-credential-consent']) assert.equal(f.port(action), undefined);
  f.state.stale = true;
  assert.throws(() => f.port('received')!.assertCurrent(), code('PRECONDITION_FAILED'));
});

test('received refreshes and lists, and the snapshot carries favourite recovery, as plain read results', async () => {
  const f = fixture();
  assert.deepEqual(await f.prepare({ action: 'received' }), { result: [share] });
  const favoriteRecovery = { ownerStamp: owner, regions: ['global'], cleanedLeftMemberRevision: 3 };
  assert.deepEqual(await f.prepare({ action: 'received-snapshot', favoriteRecovery }), { result: { receivedChangeSequence: 4 } });
  assert.deepEqual(f.state.log, ['refresh:ui', 'list', `snapshot:${JSON.stringify(favoriteRecovery)}`]);
  const idle = fixture({ state: 'unavailable' });
  await idle.prepare({ action: 'received' });
  assert.deepEqual(idle.state.log, ['list'], 'an unconfirmed list is returned without a refresh');
});

test('reads answer during a profile hold, the directory retry does not', async () => {
  const f = fixture();
  f.state.held = true;
  assert.ok('result' in await f.prepare({ action: 'received' }));
  assert.ok('result' in await f.prepare({ action: 'received-snapshot' }));
  assert.ok('result' in await f.prepare({ action: 'insights', shareId: 'share-1', includeUsage: false }));
  await assert.rejects(f.prepare({ action: 'retry-model-catalog', agentDeviceId }), code('PRECONDITION_FAILED'));
  f.state.held = false;
  const prepared = await f.prepare({ action: 'retry-model-catalog', agentDeviceId });
  assert.ok('commit' in prepared);
  f.state.held = true;
  await assert.rejects(prepared.commit(() => {}), code('PRECONDITION_FAILED'), 'a hold that starts before commit stops the retry');
  assert.ok(!f.state.log.some(line => line.startsWith('resolve:')));
});

test('the directory retry commits through the caller check and reports a moved sequence', async () => {
  const f = fixture();
  const prepared = await f.prepare({ action: 'retry-model-catalog', agentDeviceId });
  assert.ok('commit' in prepared);
  let checks = 0;
  assert.deepEqual(await prepared.commit(() => { checks++; }), { ok: true, receivedChangeSequence: 5 });
  assert.deepEqual(f.state.log, [`resolve:${agentDeviceId}:true`]);
  assert.equal(checks, 2, 'checked when the commit starts and again right before the retry');
  const refused = await f.prepare({ action: 'retry-model-catalog', agentDeviceId });
  assert.ok('commit' in refused);
  await assert.rejects(refused.commit(() => { throw createIpcError('PRECONDITION_FAILED', 'moved'); }), code('PRECONDITION_FAILED'));
  assert.equal(f.state.log.length, 1);
});

test('insights go over the share link with the request scope checked around the call', async () => {
  const f = fixture();
  const prepared = await f.prepare({ action: 'insights', shareId: 'share-1', includeUsage: false });
  assert.ok('result' in prepared);
  assert.deepEqual(f.state.log, [`invoke:share:share-1:${PROVIDER_SHARE_INSIGHTS_CHANNEL}:[{"version":1,"includeUsage":false}]`]);
  assert.ok(f.state.scopeChecks >= 3);
  await assert.rejects(fixture({ invoke: false }).prepare({ action: 'insights', shareId: 'share-1', includeUsage: false }), code('DEVICE_LINK_NOT_CONNECTED'));
  await assert.rejects(f.prepare({ action: 'insights', shareId: 'share-2', includeUsage: false }), code('PERMISSION_DENIED'));
});

test('a stale scope, a missing runtime or a mismatched action is refused before anything runs', async () => {
  const stale = fixture();
  stale.state.stale = true;
  await assert.rejects(stale.prepare({ action: 'received' }), code('PRECONDITION_FAILED'));
  const gone = fixture();
  gone.state.gone = true;
  await assert.rejects(gone.prepare({ action: 'received' }), code('PRECONDITION_FAILED'));
  const f = fixture();
  await assert.rejects(f.port('received')!.prepare({ action: 'received-snapshot' }, { registration, signal: registration.signal, assertCurrent() {} }),
    code('INVALID_PARAMS'));
  await assert.rejects(f.prepare({ action: 'retry-model-catalog', agentDeviceId: 'desk-1' }), code('INVALID_PARAMS'));
  await assert.rejects(f.prepare({ action: 'received-snapshot', favoriteRecovery: null }), code('INVALID_PARAMS'));
  assert.deepEqual([...stale.state.log, ...gone.state.log, ...f.state.log], []);
});

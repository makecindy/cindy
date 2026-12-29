import assert from 'node:assert/strict';
import test from 'node:test';
import { providerShareGuestPeer, providerShareHostPeer } from '@cindy/device-link';
import type { HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { createIpcError } from '../../../../desktop/src/shared/ipc-errors.js';
import type { DocumentRegistration, RequestDocumentScope } from '../../assembly/request-document.js';
import { createShareGuestReceive, type ShareGuestReceiveLocal, type ShareGuestReceivePrepared } from './providerShareGuestReceiveCore.js';

function code(expected: string) {
  return (error: { code?: string }) => error.code === expected;
}

function fixture(prepared: (scope: RequestDocumentScope) => Promise<ShareGuestReceivePrepared> | ShareGuestReceivePrepared = () => ({ result: { status: 'unknown' } })) {
  const log: string[] = [];
  const seen: Array<{ controller: string; registration: DocumentRegistration; scope?: RequestDocumentScope }> = [];
  let stamp: HostIpcOwnerStamp | null = { dataOwnerId: 'owner-a', ownerGeneration: 1 };
  let missing = false;
  let portLive = true;
  const local = (controller: string): ShareGuestReceiveLocal => (registration, action) => {
    log.push(`local:${controller}:${action}`);
    if (missing) return undefined;
    const entry: { controller: string; registration: DocumentRegistration; scope?: RequestDocumentScope } = { controller, registration };
    seen.push(entry);
    return {
      registration,
      assertCurrent() {
        log.push('port');
        if (!portLive) throw createIpcError('PRECONDITION_FAILED', 'Provider share scope changed');
      },
      async prepare(raw, scope) {
        log.push(`prepare:${String(raw.operation)}`);
        entry.scope = scope;
        return prepared(scope);
      },
    };
  };
  const port = createShareGuestReceive({ local, ownerStamp: () => { log.push('owner'); return stamp; } });
  return {
    log, seen, port,
    setStamp: (value: HostIpcOwnerStamp | null) => { stamp = value; },
    drop: () => { missing = true; },
    retirePort: () => { portLive = false; },
    receive: (raw: Record<string, unknown>, check: () => void = () => { log.push('caller'); }, controller = 'phone') =>
      port.receive(controller, { action: 'receive-share', ...raw }, check),
  };
}

test('only your own computers may receive: an empty or scoped controller is refused before anything runs', async () => {
  const f = fixture();
  for (const controller of ['', providerShareGuestPeer('share-1', 'member-1', 'guest-device'), providerShareHostPeer('share-1', 'owner-mac')]) {
    await assert.rejects(f.port.receive(controller, { action: 'receive-share', operation: 'status', requestId: 'r' }, () => { f.log.push('caller'); }), code('PERMISSION_DENIED'));
  }
  await assert.rejects(f.port.receive('phone', { action: 'manage-share' }, () => {}), code('INVALID_PARAMS'));
  await assert.rejects(f.port.receive('phone', ['receive-share'], () => {}), code('INVALID_PARAMS'));
  assert.deepEqual(f.log, []);
});

test('each call checks the caller, then the owner, then its own port, before preparing and again before replying', async () => {
  const f = fixture();
  assert.deepEqual(await f.receive({ operation: 'status', requestId: 'r' }), { status: 'unknown' });
  assert.deepEqual(f.log, ['caller', 'owner', 'local:phone:receive-share', 'caller', 'owner', 'port', 'prepare:status', 'caller', 'owner', 'port']);
});

test('every call gets its own request document, retired when the call ends even if it fails', async () => {
  const f = fixture(async () => ({ result: { status: 'pending' } }));
  await f.receive({ operation: 'status', requestId: 'r' });
  await f.receive({ operation: 'status', requestId: 'r' }, () => {}, 'second-phone');
  const failing = fixture(async () => { throw createIpcError('SHARE_UNAVAILABLE', 'Could not receive provider share'); });
  await assert.rejects(failing.receive({ operation: 'accept', link: 'x' }), code('SHARE_UNAVAILABLE'));
  const [first, second] = f.seen;
  assert.ok(first && second && failing.seen[0]);
  assert.notEqual(first.registration.document, second.registration.document);
  assert.match(first.registration.document, /^receive:\d+$/);
  assert.deepEqual([first.controller, second.controller], ['phone', 'second-phone']);
  assert.deepEqual(first.registration.owner, { dataOwnerId: 'owner-a', ownerGeneration: 1 });
  for (const entry of [first, second, failing.seen[0]]) {
    assert.equal(entry.registration.signal.aborted, true);
    assert.throws(() => entry.scope!.assertCurrent(), code('PRECONDITION_FAILED'));
  }
});

test('a missing owner, a changed owner, a retired port or no port at all refuses the call', async () => {
  const noOwner = fixture();
  noOwner.setStamp(null);
  await assert.rejects(noOwner.receive({ operation: 'status', requestId: 'r' }), code('PRECONDITION_FAILED'));
  assert.equal(noOwner.log.some(entry => entry.startsWith('local:')), false);
  const changed = fixture(async () => {
    changed.setStamp({ dataOwnerId: 'owner-a', ownerGeneration: 2 });
    return { result: { status: 'pending' } };
  });
  await assert.rejects(changed.receive({ operation: 'status', requestId: 'r' }), code('OWNER_CHANGED'));
  const retired = fixture();
  retired.retirePort();
  await assert.rejects(retired.receive({ operation: 'status', requestId: 'r' }), code('PRECONDITION_FAILED'));
  assert.equal(retired.log.some(entry => entry.startsWith('prepare:')), false);
  const absent = fixture();
  absent.drop();
  await assert.rejects(absent.receive({ operation: 'status', requestId: 'r' }), code('UNSUPPORTED_CAPABILITY'));
});

test('a commit runs once with the call check, and a check that fails after it reports the error without running it again', async () => {
  let commits = 0;
  let checks = 0;
  const f = fixture(async () => ({
    async commit(check: () => void) {
      commits++;
      check();
      return { status: 'pending', requestId: 'r' };
    },
  }));
  let revoked = false;
  const caller = () => { checks++; if (revoked) throw createIpcError('PERMISSION_DENIED', 'Remote control is off'); };
  assert.deepEqual(await f.receive({ operation: 'accept', link: 'x' }, caller), { status: 'pending', requestId: 'r' });
  assert.equal(commits, 1);
  const g = fixture(async () => ({
    async commit(check: () => void) {
      commits++;
      check();
      revoked = true;
      return { status: 'pending', requestId: 'r' };
    },
  }));
  await assert.rejects(g.receive({ operation: 'accept', link: 'x' }, caller), code('PERMISSION_DENIED'));
  assert.equal(commits, 2);
  assert.ok(checks > 4);
});

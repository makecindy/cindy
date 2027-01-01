import assert from 'node:assert/strict';
import test from 'node:test';
import type { RemoteAgentHost } from '../../../desktop/src/main/remote-agent/host/runHost.ts';
import {
  createHostProviderShareOwnerDeviceLinkAdapter, type HostDeviceLinkGuestInboundBinding, type HostDeviceLinkGuestInboundHostPorts,
  type HostOwnerDeviceLinkController,
} from './provider-share-owner-device-link.ts';

const runHost = (name: string) => ({ name }) as unknown as RemoteAgentHost;
const PORTS = {} as HostDeviceLinkGuestInboundHostPorts;
const stale = { code: 'PRECONDITION_FAILED' };

function fixture() {
  const seen: string[] = [];
  const state = { attached: null as RemoteAgentHost | null, refuse: false, dispose: (_link: number) => {}, attachFails: false };
  const owner: HostOwnerDeviceLinkController = {
    deviceLink: {},
    attachRunHost(host) {
      if (host && state.attachFails) throw new Error('attach failed');
      state.attached = host;
      seen.push(host ? `attach ${(host as unknown as { name: string }).name}` : 'detach');
    },
    async syncAccess() { seen.push('sync access'); },
    async syncGeneration() { seen.push('sync generation'); },
  };
  const guarded: HostOwnerDeviceLinkController[] = [];
  const adapter = createHostProviderShareOwnerDeviceLinkAdapter({
    owner,
    createSeam(next) {
      const link = guarded.push(next);
      return () => state.refuse ? null : {
        createRemoteAgentHandler: () => () => null, attachRunHost: (host: RemoteAgentHost | null) => next.attachRunHost(host),
        onAccessChanged() { seen.push(`access ${link}`); },
        dispose() { state.dispose(link); seen.push(`dispose ${link}`); },
      } as unknown as HostDeviceLinkGuestInboundBinding;
    },
  });
  return { adapter, state, seen, guarded, connect: () => adapter.seam(PORTS)! };
}

test('a rebuilt link retires the old one first, and nothing the old one does late reaches the new one', async () => {
  const f = fixture(), first = f.connect();
  first.attachRunHost(runHost('first'));
  const second = f.connect();
  second.attachRunHost(runHost('second'));
  assert.deepEqual(f.seen, ['attach first', 'dispose 1', 'detach', 'attach second']);
  f.seen.length = 0;
  first.dispose!();
  first.attachRunHost(null);
  first.onAccessChanged!();
  f.guarded[0]!.attachRunHost(null);
  await f.guarded[0]!.syncAccess!();
  await f.guarded[0]!.syncGeneration!();
  assert.throws(() => first.attachRunHost(runHost('late')), stale);
  assert.throws(() => first.createRemoteAgentHandler(runHost('late')), stale);
  assert.throws(() => f.guarded[0]!.attachRunHost(runHost('late')), stale);
  assert.deepEqual([f.seen, f.state.attached, f.adapter.state()], [[], runHost('second'), { closed: false, generation: 2, bound: true, attached: true }]);
  second.onAccessChanged!();
  await f.guarded[1]!.syncAccess!();
  await f.guarded[1]!.syncGeneration!();
  assert.deepEqual(f.seen, ['access 2', 'sync access', 'sync generation']);
});

test('a link that could not be cleaned up is cleaned up again before the next one starts, and on close', () => {
  const f = fixture(), failing = () => { throw new Error('busy'); };
  f.connect().attachRunHost(runHost('first'));
  f.state.dispose = failing;
  assert.throws(() => f.connect(), /busy/);
  assert.throws(() => f.connect(), /busy/);
  assert.deepEqual([f.guarded.length, f.adapter.state().attached], [1, true]);
  f.state.dispose = () => {};
  const next = f.connect();
  assert.deepEqual([f.seen, f.adapter.state().attached], [['attach first', 'dispose 1', 'detach'], false]);
  next.attachRunHost(runHost('second'));
  f.state.dispose = failing;
  assert.throws(() => f.adapter.close(), /busy/);
  f.state.dispose = () => {};
  f.adapter.close();
  assert.deepEqual([f.seen.slice(3), f.state.attached], [['attach second', 'dispose 2', 'detach'], null]);
  assert.deepEqual(f.adapter.state(), { closed: true, generation: 2, bound: false, attached: false });
});

test('after closing, or while sharing is off, no link gets a guest entry', () => {
  const f = fixture();
  f.state.refuse = true;
  assert.equal(f.adapter.seam(PORTS), null);
  assert.equal(f.adapter.state().bound, false);
  f.state.refuse = false;
  const open = f.connect();
  f.adapter.close();
  assert.equal(f.adapter.seam(PORTS), null);
  assert.throws(() => open.attachRunHost(runHost('late')), stale);
  assert.equal(f.state.attached, null);
});

test('an attachment the owner refuses does not count as attached, and can be tried again', () => {
  const f = fixture(), link = f.connect();
  f.state.attachFails = true;
  assert.throws(() => link.attachRunHost(runHost('first')), /attach failed/);
  assert.equal(f.adapter.state().attached, false);
  f.state.attachFails = false;
  link.attachRunHost(runHost('first'));
  assert.equal(f.adapter.state().attached, true);
});

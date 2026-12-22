import { setImmediate as turn, setTimeout as delay } from 'node:timers/promises';
import { afterEach, expect, it, vi } from 'vitest';
import { DeviceLinkClient } from '../client.js';
import { createDirectRtcRuntime } from '../directRtcRuntime.js';
import { createDirectRuntimeBridge, createDirectRuntimeHost, type DirectRuntimeCommand, type DirectRuntimeEvent } from '../directRuntimeBridge.js';

afterEach(() => vi.unstubAllGlobals());

function fixture(physicalClose = true, observed = false) {
  const pcs: Peer[] = [];
  class Peer {
    signalingState = 'stable';
    iceGatheringState = 'complete';
    localDescription?: unknown;
    constructor() { pcs.push(this); }
    createDataChannel() {
      return { label: 'device-link-v1', ordered: true, maxRetransmits: null, maxPacketLifeTime: null, close() {} };
    }
    async createOffer() { return { type: 'offer', sdp: 'fixture' }; }
    async setLocalDescription(value: unknown) { this.localDescription = value; }
    close() { if (physicalClose) this.signalingState = 'closed'; }
  }
  vi.stubGlobal('RTCPeerConnection', Peer);
  const commands: DirectRuntimeCommand[] = [];
  const receipts: DirectRuntimeEvent[] = [];
  const bridge = createDirectRuntimeBridge();
  const rtc = createDirectRtcRuntime(observed ? () => () => {} : undefined);
  const host = createDirectRuntimeHost(rtc, event => {
    if (event.type === 'executor-close' && event.confirmed) receipts.push(event);
    else bridge.receive(event);
  });
  bridge.attach(command => {
    if (command.action === 'close') commands.push(command);
    else void host.command(command);
  });
  const client = new DeviceLinkClient({ directRuntime: bridge.runtime, getToken: async () => null,
    getHello: () => ({ deviceName: 'unit', platform: 'test', appVersion: '0', busy: false, remoteControlEnabled: false }),
    getWsUrl: () => 'ws://127.0.0.1', createWebSocket: async () => { throw new Error('unexpected connection'); } });
  const create = () => bridge.runtime.create('original', { open() {}, message() {}, drained() {}, closed() {} });
  return { create, commands, receipts, bridge, host, client, pcs };
}

it('requires both the delivered close command and the original executor receipt', async () => {
  const f = fixture(), session = f.create();
  await session.offer();
  session.close();
  await expect(f.client.stopAndConfirmDisconnected(25)).rejects.toThrow('DISCONNECT_TIMEOUT');
  expect(f.pcs[0].signalingState).toBe('stable');
  await f.host.command(f.commands[0]);
  await turn();
  expect(f.pcs[0].signalingState).toBe('closed');
  expect(f.receipts).toHaveLength(1);
  await expect(f.client.stopAndConfirmDisconnected(25)).rejects.toThrow('DISCONNECT_TIMEOUT');
  f.bridge.receive(f.receipts[0]);
  await f.client.stopAndConfirmDisconnected();
});

it('isolates executor receipts when the connection name is reused', async () => {
  const f = fixture(), first = f.create();
  await first.offer();
  first.close();
  await f.host.command(f.commands[0]);
  const second = f.create();
  await second.offer();
  second.close();
  f.bridge.receive(f.receipts[0]);
  await expect(f.client.stopAndConfirmDisconnected(25)).rejects.toThrow('DISCONNECT_TIMEOUT');
  await f.host.command(f.commands[1]);
  f.bridge.receive({ ...f.receipts[1], connection: 'different' });
  const proof = f.client.stopAndConfirmDisconnected();
  const begin = performance.now();
  expect(await Promise.race([proof.then(() => 'closed'), delay(Number(process.env.CINDY_TEST_DISCONNECT_DELAY_MS) || 1, 'waiting')])).toBe('waiting');
  process.stdout.write('executor receipt delay ms=' + (performance.now() - begin).toFixed(3) + '\n');
  f.bridge.receive(f.receipts[1]);
  await proof;
});

it.each([[false, false], [true, true]])('refuses an unproven peer close (physical=%s observer=%s)', async (physical, observed) => {
  const f = fixture(physical, observed), session = f.create();
  await session.offer();
  session.close();
  await f.host.command(f.commands[0]);
  await turn();
  for (const receipt of f.receipts) f.bridge.receive(receipt);
  await expect(f.client.stopAndConfirmDisconnected()).rejects.toThrow('DISCONNECT_UNVERIFIED');
  expect(f.pcs[0].signalingState).toBe('stable');
});

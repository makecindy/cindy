import type { RelayDropped } from '@cindy/agent-net';
import type { DeviceLinkClient, DeviceLinkDrop } from '@cindy/device-link';
import { describe, expect, it } from 'vitest';
import { selectRelayDrop, trackPrimaryRelay, uplinkDrop } from '../relayDropObservation';

const drop = (agoMs: number, over: Partial<DeviceLinkDrop> = {}): DeviceLinkDrop =>
  ({ cause: 'replaced', closeCode: 4409, onlineForMs: 60_000, encrypted: true, agoMs, ...over });

describe('relay drop observation', () => {
  it('reports the encrypted uplink when the outer session stays online', () => {
    const inner = drop(400);
    expect(selectRelayDrop({ online: true, drop: null }, { online: false, drop: inner }))
      .toEqual({ state: 'dropped', layer: 'uplink', drop: inner });
    expect(selectRelayDrop({ online: true, drop: drop(90_000) }, { online: false, drop: drop(90_000) }))
      .toMatchObject({ state: 'dropped', layer: 'uplink' });
    expect(selectRelayDrop({ online: true, drop: null }, { online: false, drop: null })).toEqual({ state: 'never-online' });
  });

  it('reports the layer that is still offline before a layer that already recovered', () => {
    const outer = drop(30_000, { cause: 'peer-recovery', closeCode: 1006 });
    const inner = drop(1);
    expect(selectRelayDrop({ online: true, drop: outer }, { online: false, drop: inner }))
      .toEqual({ state: 'dropped', layer: 'uplink', drop: inner });
    expect(selectRelayDrop({ online: true, drop: drop(5) }, { online: false, drop: drop(20_000) }))
      .toMatchObject({ layer: 'uplink', drop: { agoMs: 20_000 } });
    expect(selectRelayDrop({ online: true, drop: outer }, { online: false, drop: null }))
      .toEqual({ state: 'dropped', layer: 'session', drop: outer });
    expect(selectRelayDrop({ online: false, drop: drop(600_000) }, null)).toMatchObject({ state: 'dropped', layer: 'session' });
    expect(selectRelayDrop({ online: false, drop: null }, { online: true, drop: drop(1) })).toEqual({ state: 'never-online' });
  });

  it.each([[20_000, 3_000, 'uplink'], [3_000, 20_000, 'session'], [30_001, 30_000, 'uplink'], [30_000, 30_001, 'session']] as const)(
    'reports the later of two recovered drops (session %d ms ago, uplink %d ms ago)', (outerAgo, innerAgo, layer) => {
      expect(selectRelayDrop({ online: true, drop: drop(outerAgo) }, { online: true, drop: drop(innerAgo) }))
        .toMatchObject({ state: 'dropped', layer, drop: { agoMs: Math.min(outerAgo, innerAgo) } });
    });

  it.each([[true, true, { state: 'delegated' }], [true, false, null], [false, true, null], [false, false, { state: 'stopped' }]] as const)(
    'attributes nothing when the background program takes over or hands back mid-request (%s, %s)', (before, after, expected) => {
      const client = { getStatus: () => 'stopped', getLastDrop: () => null } as unknown as DeviceLinkClient;
      client.connectionFor = () => client;
      let delegated: boolean = before;
      const read = trackPrimaryRelay(() => client, 'peer', () => null, () => delegated);
      delegated = after;
      expect(read()).toEqual(expected);
    });

  it('stops blaming recovered layers after thirty seconds', () => {
    expect(selectRelayDrop({ online: true, drop: drop(30_001) }, { online: true, drop: drop(30_001) })).toEqual({ state: 'online' });
    expect(selectRelayDrop({ online: true, drop: null }, null)).toEqual({ state: 'online' });
  });

  it.each<[Omit<RelayDropped, 'onlineForMs' | 'agoMs'>, DeviceLinkDrop['cause']]>([
    [{ closeCode: 4409, localReason: null, serverReason: null }, 'replaced'],
    [{ closeCode: 1012, localReason: null, serverReason: 'network moved' }, 'network-moved'],
    [{ closeCode: 1012, localReason: null, serverReason: 'replica leaving' }, 'service-restart'],
    [{ closeCode: 1012, localReason: null, serverReason: null }, 'closed-by-remote'],
    [{ closeCode: 1001, localReason: null, serverReason: 'heartbeat timeout' }, 'remote-heartbeat-timeout'],
    [{ closeCode: 1006, localReason: null, serverReason: null }, 'closed-without-frame'],
    [{ closeCode: null, localReason: 'heartbeat-lost', serverReason: null }, 'heartbeat-lost'],
    [{ closeCode: null, localReason: 'network-probe', serverReason: null }, 'network-probe'],
    [{ closeCode: null, localReason: 'send-queue-stalled', serverReason: null }, 'send-queue-stalled'],
    [{ closeCode: null, localReason: 'local-restart', serverReason: null }, 'local-restart'],
  ])('classifies an uplink close %j', (event, cause) => {
    expect(uplinkDrop({ ...event, onlineForMs: 60_000, agoMs: 20 }))
      .toEqual({ cause, closeCode: event.closeCode, onlineForMs: 60_000, encrypted: true, agoMs: 20 });
  });
});

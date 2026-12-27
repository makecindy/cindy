import type { DeviceLinkDrop } from '@cindy/device-link';
import { describe, expect, it } from 'vitest';
import { selectRelayDrop, uplinkDrop } from '../relayDropObservation';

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

  it('prefers a session drop and only blames a reconnected layer for thirty seconds', () => {
    const outer = drop(30_000, { cause: 'peer-recovery', closeCode: 1006 });
    expect(selectRelayDrop({ online: true, drop: outer }, { online: false, drop: drop(1) }))
      .toEqual({ state: 'dropped', layer: 'session', drop: outer });
    expect(selectRelayDrop({ online: false, drop: drop(600_000) }, null)).toMatchObject({ state: 'dropped', layer: 'session' });
    expect(selectRelayDrop({ online: true, drop: drop(30_001) }, { online: true, drop: drop(30_001) })).toEqual({ state: 'online' });
    expect(selectRelayDrop({ online: true, drop: null }, null)).toEqual({ state: 'online' });
    expect(selectRelayDrop({ online: false, drop: null }, { online: true, drop: drop(1) })).toEqual({ state: 'never-online' });
  });

  it.each([
    [{ closeCode: 4409, unanswered: false }, 'replaced', 4409],
    [{ closeCode: 1012, unanswered: false }, 'service-restart', 1012],
    [{ closeCode: 1006, unanswered: true }, 'heartbeat-lost', null],
    [{ closeCode: 1006, unanswered: false }, 'closed-without-frame', 1006],
    [{ closeCode: null, unanswered: false }, 'local-restart', null],
  ])('classifies an uplink close %j', (event, cause, closeCode) => {
    expect(uplinkDrop({ ...event, onlineForMs: 60_000 })).toEqual({ cause, closeCode, onlineForMs: 60_000, encrypted: true });
  });
});

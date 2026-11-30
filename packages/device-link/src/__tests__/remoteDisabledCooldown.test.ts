import { describe, expect, it } from 'vitest';
import {
  isDeterministicRemoteRefusalError,
  isRemoteDisabledError,
  REMOTE_DISABLED_COOLDOWN_BASE_MS,
  REMOTE_DISABLED_COOLDOWN_MAX_MS,
  RemoteDisabledPeerCooldown,
} from '../remoteDisabledCooldown.js';
import { sharedTaskHostPeer } from '../sharedTaskPeer.js';

// Regression coverage for deterministic REMOTE_DISABLED polling backoff:
// verifies error classification, 5m->10m->20m->30m exponential cooldown,
// host/scoped peer clearing, clock rollback safety, and bounded map capacity.
describe('isRemoteDisabledError', () => {
  it.each([
    ['structured REMOTE_DISABLED code', Object.assign(new Error('disabled'), { code: 'REMOTE_DISABLED' }), true],
    ['structured DEVICE_LINK_REMOTE_DISABLED code', Object.assign(new Error('disabled'), { code: 'DEVICE_LINK_REMOTE_DISABLED' }), true],
    ['IPC-encoded DEVICE_LINK_REMOTE_DISABLED message', new Error('[DEVICE_LINK_REMOTE_DISABLED] remote control is disabled by the target'), true],
    ['IPC-encoded REMOTE_DISABLED message', new Error('[REMOTE_DISABLED] remote control disabled'), true],
    ['raw string marker', '[DEVICE_LINK_REMOTE_DISABLED] disabled', true],
    ['offline error', new Error('offline'), false],
    ['DEVICE_OFFLINE code', Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }), false],
    ['INVOKE_TIMEOUT code', Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' }), false],
    ['ACCESS_REVOKED message', new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'), false],
    ['null', null, false],
  ])('classifies %s -> %s', (_label, input, expected) => {
    expect(isRemoteDisabledError(input)).toBe(expected);
  });
});

// Unit, A4 5.1: deterministic refusal classifier also covers ACCESS_REVOKED and
// CONTROL_DISABLED so per-device cooldown suppresses repeat probes for all
// non-transient authorization refusals while leaving offline/timeout unaffected.
describe('isDeterministicRemoteRefusalError', () => {
  it.each([
    ['REMOTE_DISABLED code', Object.assign(new Error('disabled'), { code: 'REMOTE_DISABLED' }), true],
    ['DEVICE_LINK_REMOTE_DISABLED message', new Error('[DEVICE_LINK_REMOTE_DISABLED] disabled'), true],
    ['ACCESS_REVOKED code', Object.assign(new Error('revoked'), { code: 'ACCESS_REVOKED' }), true],
    ['DEVICE_LINK_ACCESS_REVOKED message', new Error('[DEVICE_LINK_ACCESS_REVOKED] revoked'), true],
    ['CONTROL_DISABLED code', Object.assign(new Error('disabled'), { code: 'CONTROL_DISABLED' }), true],
    ['DEVICE_LINK_CONTROL_DISABLED message', new Error('[DEVICE_LINK_CONTROL_DISABLED] local control off'), true],
    ['DEVICE_OFFLINE code', Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }), false],
    ['INVOKE_TIMEOUT code', Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' }), false],
    ['null', null, false],
  ])('classifies %s -> %s', (_label, input, expected) => {
    expect(isDeterministicRemoteRefusalError(input)).toBe(expected);
  });
});

describe('RemoteDisabledPeerCooldown', () => {
  it('backs off 5m -> 10m -> 20m -> 30m max and allows one probe after each window', () => {
    let now = 1_000_000;
    const gate = new RemoteDisabledPeerCooldown({ now: () => now });
    expect(gate.shouldSkip('peer-a')).toBe(false);

    const delays: number[] = [];
    for (const expectedMs of [
      REMOTE_DISABLED_COOLDOWN_BASE_MS,
      REMOTE_DISABLED_COOLDOWN_BASE_MS * 2,
      REMOTE_DISABLED_COOLDOWN_BASE_MS * 4,
      REMOTE_DISABLED_COOLDOWN_MAX_MS,
      REMOTE_DISABLED_COOLDOWN_MAX_MS,
    ]) {
      delays.push(gate.recordDisabled('peer-a'));
      expect(gate.shouldSkip('peer-a')).toBe(true);
      expect(gate.shouldSkip('peer-other')).toBe(false);
      now += expectedMs - 1;
      expect(gate.shouldSkip('peer-a')).toBe(true);
      now += 1;
      expect(gate.shouldSkip('peer-a')).toBe(false);
    }
    expect(delays).toEqual([300_000, 600_000, 1_200_000, 1_800_000, 1_800_000]);
  });

  it('arms base cooldown from presence without inflating backoff on repeated heartbeats', () => {
    let now = 10_000;
    const gate = new RemoteDisabledPeerCooldown({ now: () => now });
    gate.notePresenceDisabled('peer-a');
    now += 60_000;
    gate.notePresenceDisabled('peer-a');
    now += REMOTE_DISABLED_COOLDOWN_BASE_MS - 60_000 - 1;
    expect(gate.shouldSkip('peer-a')).toBe(true);
    now += 1;
    expect(gate.shouldSkip('peer-a')).toBe(false);
  });

  it('clears both the physical host and scoped shared-task peers without disturbing other hosts', () => {
    const now = 10_000;
    const gate = new RemoteDisabledPeerCooldown({ now: () => now });
    const hostPeer = sharedTaskHostPeer('share-1', 'host-a');
    const otherPeer = sharedTaskHostPeer('share-2', 'host-b');
    gate.recordDisabled('host-a');
    gate.recordDisabled(hostPeer);
    gate.recordDisabled(otherPeer);

    expect(gate.clearHostDevice('host-a')).toBe(true);
    expect(gate.shouldSkip('host-a')).toBe(false);
    expect(gate.shouldSkip(hostPeer)).toBe(false);
    expect(gate.shouldSkip(otherPeer)).toBe(true);
    expect(gate.clearHostDevice('host-a')).toBe(false);
  });

  it('does not stall when the wall clock jumps backwards and enforces maxPeers bound', () => {
    let now = 10_000_000;
    const gate = new RemoteDisabledPeerCooldown({ now: () => now, maxPeers: 2 });
    gate.recordDisabled('p1');
    gate.recordDisabled('p2');
    gate.recordDisabled('p3');
    expect(gate.size).toBe(2);
    expect(gate.shouldSkip('p1')).toBe(false);
    expect(gate.shouldSkip('p2')).toBe(true);
    expect(gate.shouldSkip('p3')).toBe(true);

    now -= REMOTE_DISABLED_COOLDOWN_MAX_MS + 1;
    expect(gate.shouldSkip('p2')).toBe(false);
  });
});

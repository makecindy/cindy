import { describe, expect, it } from 'vitest';
import {
  isDeterministicRemoteRefusalError,
  isPeerOfflineError,
  isRemoteDisabledError,
  isTransientPeerUnreachableError,
  PEER_UNREACHABLE_BACKOFF_BASE_MS,
  PEER_UNREACHABLE_BACKOFF_MAX_MS,
  REMOTE_DISABLED_COOLDOWN_BASE_MS,
  REMOTE_DISABLED_COOLDOWN_MAX_MS,
  RemoteDisabledPeerCooldown,
} from '../remoteDisabledCooldown.js';
import { sharedTaskHostPeer } from '../sharedTaskPeer.js';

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

describe('isTransientPeerUnreachableError', () => {
  it.each([
    ['NOT_CONNECTED code', Object.assign(new Error('not online within 1500ms'), { code: 'NOT_CONNECTED' }), true],
    ['LINK_NOT_OPEN code', Object.assign(new Error('link closed while waiting to reconnect'), { code: 'LINK_NOT_OPEN' }), true],
    ['IPC-encoded DEVICE_LINK_NOT_CONNECTED message', new Error("Error invoking remote method 'device-link:open-link': Error: [DEVICE_LINK_NOT_CONNECTED] not online within 1500ms"), true],
    ['raw string marker', '[LINK_NOT_OPEN] link closed', true],
    ['REMOTE_DISABLED code', Object.assign(new Error('disabled'), { code: 'REMOTE_DISABLED' }), false],
    ['DEVICE_OFFLINE code', Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }), false],
    ['INVOKE_TIMEOUT code', Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' }), false],
    ['plain offline error', new Error('offline'), false],
    ['null', null, false],
  ])('classifies %s -> %s', (_label, input, expected) => {
    expect(isTransientPeerUnreachableError(input)).toBe(expected);
  });
});

describe('isPeerOfflineError', () => {
  it.each([
    ['DEVICE_OFFLINE code', Object.assign(new Error('offline'), { code: 'DEVICE_OFFLINE' }), true],
    ['DEVICE_LINK_DEVICE_OFFLINE code', Object.assign(new Error('offline'), { code: 'DEVICE_LINK_DEVICE_OFFLINE' }), true],
    ['IPC-encoded message', new Error("Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_DEVICE_OFFLINE] DEVICE_OFFLINE"), true],
    ['NOT_CONNECTED code', Object.assign(new Error('not online'), { code: 'NOT_CONNECTED' }), false],
    ['INVOKE_TIMEOUT code', Object.assign(new Error('timeout'), { code: 'INVOKE_TIMEOUT' }), false],
    ['REMOTE_DISABLED code', Object.assign(new Error('disabled'), { code: 'REMOTE_DISABLED' }), false],
    ['unmarked text', new Error('DEVICE_OFFLINE'), false],
    ['null', null, false],
  ])('classifies %s -> %s', (_label, input, expected) => {
    expect(isPeerOfflineError(input)).toBe(expected);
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

  it('backs off unreachable peers 1m -> 2m -> 4m -> 5m max and allows one probe after each window', () => {
    let now = 1_000_000;
    const gate = new RemoteDisabledPeerCooldown({ now: () => now });
    const delays: number[] = [];
    for (const expectedMs of [
      PEER_UNREACHABLE_BACKOFF_BASE_MS,
      PEER_UNREACHABLE_BACKOFF_BASE_MS * 2,
      PEER_UNREACHABLE_BACKOFF_BASE_MS * 4,
      PEER_UNREACHABLE_BACKOFF_MAX_MS,
      PEER_UNREACHABLE_BACKOFF_MAX_MS,
    ]) {
      delays.push(gate.recordUnreachable('peer-a'));
      expect(gate.shouldSkip('peer-a')).toBe(true);
      expect(gate.shouldSkip('peer-other')).toBe(false);
      now += expectedMs - 1;
      expect(gate.shouldSkip('peer-a')).toBe(true);
      now += 1;
      expect(gate.shouldSkip('peer-a')).toBe(false);
    }
    expect(delays).toEqual([60_000, 120_000, 240_000, 300_000, 300_000]);
  });

  it('restarts the schedule when a peer switches between unreachable and refusal evidence', () => {
    const now = 50_000;
    const gate = new RemoteDisabledPeerCooldown({ now: () => now });
    gate.recordUnreachable('peer-a');
    gate.recordUnreachable('peer-a');
    expect(gate.recordDisabled('peer-a')).toBe(REMOTE_DISABLED_COOLDOWN_BASE_MS);
    expect(gate.recordUnreachable('peer-a')).toBe(PEER_UNREACHABLE_BACKOFF_BASE_MS);
    gate.notePresenceDisabled('peer-a');
    expect(gate.recordDisabled('peer-a')).toBe(REMOTE_DISABLED_COOLDOWN_BASE_MS * 2);
  });

  it('clears unreachable peers through every recovery path and bounds clock jumps by the unreachable cap', () => {
    let now = 10_000_000;
    const gate = new RemoteDisabledPeerCooldown({ now: () => now });
    const hostPeer = sharedTaskHostPeer('share-1', 'host-a');
    const otherPeer = sharedTaskHostPeer('share-2', 'host-b');
    gate.recordUnreachable(hostPeer);
    gate.recordUnreachable(otherPeer);
    gate.recordUnreachable('direct');
    expect(gate.clearHostDevice('host-a')).toBe(true);
    expect(gate.shouldSkip(hostPeer)).toBe(false);
    expect(gate.recordReachable('direct')).toBe(true);
    expect(gate.shouldSkip('direct')).toBe(false);
    expect(gate.shouldSkip(otherPeer)).toBe(true);
    now -= PEER_UNREACHABLE_BACKOFF_MAX_MS;
    expect(gate.shouldSkip(otherPeer)).toBe(false);
    gate.clear();
    expect(gate.size).toBe(0);
  });
});

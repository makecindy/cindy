import { describe, expect, it } from 'vitest';
import {
  assertRevocationCurrent, captureRevocation, closeControlSettingTarget, DeviceLinkRevocationError, deviceLinkRevocationKey,
  normalizeControlSettingTarget, recordAuthenticatedSharePeerClose, DEVICE_LINK_REVOCATION_COUNTS_V1,
  type DeviceLinkCommittedSettings, type DeviceLinkReadTarget,
} from './deviceLinkRevocation.js';

const scope = { ownerId: 'owner-a', profileKey: 'profile-a' };
const ready = (disabledControlDeviceIds: string[]): DeviceLinkCommittedSettings =>
  ({ status: 'ready', ownerId: 'owner-a', profileKey: 'profile-a', disabledControlDeviceIds });
const counted = (counts: unknown, disabledControlDeviceIds: string[] = [], format: unknown = DEVICE_LINK_REVOCATION_COUNTS_V1): DeviceLinkCommittedSettings =>
  ({ ...ready(disabledControlDeviceIds), evidence: { format, counts } } as DeviceLinkCommittedSettings);

describe('Device Link revocation contract', () => {
  it('maps the committed control list to device and share targets and keeps the persisted count monotonic', () => {
    const verify = { device: (id: string) => id === 'desk', share: (id: string) => id === 's1' };
    expect(normalizeControlSettingTarget(' desk ', verify)).toEqual(['device', 'desk']);
    expect(normalizeControlSettingTarget('share:s1', verify)).toEqual(['share', 's1']);
    expect(normalizeControlSettingTarget('share:other', verify)).toBeNull();
    expect(normalizeControlSettingTarget(42, verify)).toBeNull();
    const shareKey = deviceLinkRevocationKey(['share', 's1']);
    expect(closeControlSettingTarget({ disabledControlDeviceIds: ['desk'], revocationCounts: { [shareKey]: 2 } }, ['share', 's1']))
      .toEqual({ control: { disabledControlDeviceIds: ['desk', 'share:s1'] }, count: { key: shareKey, value: 3 } });
    expect(closeControlSettingTarget({ disabledControlDeviceIds: ['desk'], revocationCounts: { '["device","desk"]': -4 } }, ['device', 'desk']))
      .toEqual({ control: { disabledControlDeviceIds: ['desk'] }, count: { key: '["device","desk"]', value: 1 } });
    expect(closeControlSettingTarget({ disabledControlDeviceIds: [] }, ['owner'])).toEqual({ control: null, count: { key: '["owner"]', value: 1 } });
    expect(() => closeControlSettingTarget({ disabledControlDeviceIds: [] }, ['device', ' '])).toThrow(TypeError);
  });

  it('counts an authenticated share peer close except for a transport timeout', () => {
    const peer = { shareId: 's1', hostDeviceId: 'desk' };
    const empty = new Map<string, number>();
    expect(recordAuthenticatedSharePeerClose(empty, peer, 'transport-timeout')).toBe(empty);
    const once = recordAuthenticatedSharePeerClose(empty, peer, 'peer-closed');
    expect([...once]).toEqual([['["share-peer","s1","desk"]', 1]]);
    expect(recordAuthenticatedSharePeerClose(once, peer, 'revoked').get('["share-peer","s1","desk"]')).toBe(2);
    expect(empty.size).toBe(0);
  });

  it('reports closed only from a committed off and never treats on as current', () => {
    expect(captureRevocation(['device', 'desk'], ready(['desk']), scope)).toEqual({ state: 'closed', target: ['device', 'desk'], closedBy: ['device', 'desk'] });
    expect(captureRevocation(['share-peer', 's1', 'desk'], ready(['desk']), scope)).toMatchObject({ state: 'closed', closedBy: ['device', 'desk'] });
    expect(captureRevocation(['share-peer', 's1', 'mini'], ready(['share:s1']), scope)).toMatchObject({ state: 'closed', closedBy: ['share', 's1'] });
    expect(captureRevocation(['device', 'mini'], ready(['desk']), scope)).toMatchObject({ state: 'unknown', reason: 'evidence-unavailable' });
    expect(captureRevocation(['device', 'desk'], { status: 'unavailable' }, scope)).toMatchObject({ state: 'unknown', reason: 'settings-unavailable' });
    expect(captureRevocation(['device', 'desk'], ready(['desk']), { ...scope, ownerId: 'owner-b' })).toMatchObject({ state: 'unknown', reason: 'owner-changed' });
    expect(captureRevocation(['device', 'desk'], ready(['desk']), { ...scope, profileKey: 'profile-b' })).toMatchObject({ state: 'unknown', reason: 'profile-changed' });
    expect(() => captureRevocation(['share-peer', '', 'desk'], ready([]), scope)).toThrow(TypeError);
  });

  it('refuses every capture that is not provably current and prefers a fresh close', () => {
    const on = captureRevocation(['device', 'mini'], ready([]), scope);
    expect(() => assertRevocationCurrent(on, ready([]), scope)).toThrow(DeviceLinkRevocationError);
    const closed = (() => { try { assertRevocationCurrent(on, ready(['mini']), scope); } catch (error) { return error; } })();
    expect(closed).toBeInstanceOf(DeviceLinkRevocationError);
    expect((closed as DeviceLinkRevocationError).message).toBe('DEVICE_LINK_TARGET_CLOSED');
    expect((closed as DeviceLinkRevocationError).capture).toMatchObject({ state: 'closed', closedBy: ['device', 'mini'] });
    const forged = { state: 'current', target: ['device', 'mini'], stamp: 'x' } as const;
    expect(() => assertRevocationCurrent(forged, ready([]), scope)).toThrow('DEVICE_LINK_REVOCATION_UNKNOWN');
  });

  it('binds authoritative counts and the scoped close epoch so each closure invalidates only the reads it covers', () => {
    const shareA: DeviceLinkReadTarget = ['share-peer', 'share-a', 'desk'];
    const shareB: DeviceLinkReadTarget = ['share-peer', 'share-b', 'desk'];
    const device: DeviceLinkReadTarget = ['device', 'desk'];
    const base = counted({});
    const captures = [device, shareA, shareB].map(target => captureRevocation(target, base, scope));
    expect(captures.map(capture => capture.state)).toEqual(['current', 'current', 'current']);
    const stillCurrent = (settings: DeviceLinkCommittedSettings, epochs?: ReadonlyMap<string, number>) => captures.map(capture => {
      try { assertRevocationCurrent(capture, settings, scope, epochs); return true; } catch { return false; }
    });
    expect(stillCurrent(base)).toEqual([true, true, true]);
    expect(stillCurrent(counted({ '["owner"]': 1 }))).toEqual([false, false, false]);
    expect(stillCurrent(counted({ '["device","desk"]': 1 }))).toEqual([false, false, false]);
    expect(stillCurrent(counted({ '["device","mini"]': 4 }))).toEqual([true, true, true]);
    expect(stillCurrent(counted({ '["share","share-a"]': 2 }))).toEqual([true, false, true]);
    const closedA = recordAuthenticatedSharePeerClose(new Map(), { shareId: 'share-a', hostDeviceId: 'desk' }, 'peer-closed');
    expect(stillCurrent(base, closedA)).toEqual([true, false, true]);
    expect(stillCurrent(base, recordAuthenticatedSharePeerClose(new Map(), { shareId: 'share-a', hostDeviceId: 'desk' }, 'transport-timeout')))
      .toEqual([true, true, true]);
    expect(captureRevocation(shareA, base, scope, closedA)).toMatchObject({ state: 'current' });
    expect(captureRevocation(shareA, counted({}, ['share:share-a']), scope)).toMatchObject({ state: 'closed' });
  });

  it('treats a reopen, an old writer and corrupt counts as unknown instead of current', () => {
    const before = captureRevocation(['device', 'desk'], counted({ '["device","desk"]': 3 }), scope);
    expect(before.state).toBe('current');
    expect(() => assertRevocationCurrent(before, counted({ '["device","desk"]': 4 }), scope)).toThrow('DEVICE_LINK_REVOCATION_UNKNOWN');
    expect(() => assertRevocationCurrent(before, ready([]), scope)).toThrow('DEVICE_LINK_REVOCATION_UNKNOWN');
    expect(captureRevocation(['device', 'desk'], ready([]), scope)).toMatchObject({ state: 'unknown', reason: 'evidence-unavailable' });
    expect(captureRevocation(['device', 'desk'], counted({}, [], 'revocation-counts-v2'), scope)).toMatchObject({ reason: 'evidence-unavailable' });
    for (const corrupt of [[], null, 'x', { '["owner"]': -1 }, { '["device","desk"]': 1.5 }, { '["owner"]': '2' }]) {
      expect(captureRevocation(['device', 'desk'], counted(corrupt), scope)).toMatchObject({ state: 'unknown', reason: 'evidence-invalid' });
    }
    expect(captureRevocation(['device', 'desk'], counted({}), { ...scope, ownerId: 'owner-b' })).toMatchObject({ reason: 'owner-changed' });
  });
});

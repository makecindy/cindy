import { providerShareGuestPeer } from '@cindy/device-link';
import { describe, expect, it, vi } from 'vitest';
import { createGroupRelayLimits, GROUP_RELAY_WINDOW_MS, type RelayMeter } from '../host/groupRelayLimits';
import { isRemoteRunLimitError } from '../controller/connectionPool';

const request = { op: 'allocate', agentKind: 'codex', model: 'model', sessionId: 'direct' } as const;
const peer = (device: string, share = 'share-a') => providerShareGuestPeer(share, 'member-a', device);

function fixture() {
  let at = 0;
  const warn = vi.fn();
  const runs = new Map<string, { relayMeter?: RelayMeter; closing: boolean }>();
  const limits = createGroupRelayLimits(() => at, runs, warn);
  const success = (share = 'share-a') => limits.allocated('account', peer('direct', share), request, { leaseDurationMs: 60_000 });
  const open = (device: string, share = 'share-a') =>
    limits.reserve('account', peer(device, share), 'task', 'codex', 'model', true)?.commit();
  return { warn, runs, limits, success, open, advance(ms: number) { at += ms; } };
}

describe('provider group relay sliding window', () => {
  it('shares a sliding window across devices, isolates shares and throttles sanitized diagnostics', () => {
    const { warn, success, open, advance } = fixture();
    success();
    open('first');
    advance(1_000);
    for (let i = 1; i < 12; i++) open('device-' + i);
    expect(() => open('device-12')).toThrow('[REMOTE_AGENT_BUSY] [MEMBER_RELAY_RATE]');
    expect(() => open('device-13')).toThrow('[MEMBER_RELAY_RATE]');
    expect(warn.mock.calls).toEqual([['provider group guest relay open limited',
      { reason: 'frequency', activeCount: 0, openCount: 12, suppressed: 0 }]]);
    success('share-b');
    expect(open('first', 'share-b')).toBeDefined();
    advance(GROUP_RELAY_WINDOW_MS - 1_000);
    success();
    expect(open('device-14')).toBeDefined();
    expect(() => open('device-15')).toThrow('[MEMBER_RELAY_RATE]');
    expect(warn.mock.calls[1][1]).toMatchObject({ suppressed: 1 });
    advance(1_000);
    expect(open('device-16')).toBeDefined();
    expect(isRemoteRunLimitError('[REMOTE_AGENT_BUSY] [MEMBER_RELAY_RATE]')).toBe(false);
  });

  it('keeps a cached direct task eligible for fallback after another member refreshes health', () => {
    const { limits, advance, open } = fixture();
    limits.allocated('account', peer('cached'), request, { leaseDurationMs: 30 * 60_000 });
    advance(24 * 60_000);
    limits.allocated('account', providerShareGuestPeer('share-a', 'member-b', 'other'), request, {});
    for (let i = 0; i < 12; i++) open('device-' + i);
    const fallback = () => limits.reserve('account', peer('cached'), 'direct', 'codex', 'model', true);
    fallback()!.release();
    expect(fallback()!.commit().active).toBe(true);
    expect(fallback).toThrow('[MEMBER_RELAY_RATE]');
    limits.allocated('account', peer('cached'), request, 'fallback');
    expect(fallback()!.commit().active).toBe(true);
    expect(fallback).toThrow('[MEMBER_RELAY_RATE]');
  });

  it('holds an admission through async work and counts only the current executor without charging retries', () => {
    const { runs, success, limits, open } = fixture();
    success();
    const reserve = (id: string, relay: boolean) => limits.reserve('account', peer(id), 'task', 'codex', 'model', relay);
    const switched = reserve('local', false)!.commit();
    runs.set('local', { relayMeter: switched, closing: false });
    const pending = ['a', 'b', 'c', 'd'].map(id => reserve(id, true)!);
    expect(() => open('busy')).toThrow('[MEMBER_RELAY_LIMIT]');
    pending[0].release();
    pending[0].release();
    switched.select(true);
    expect(() => open('busy')).toThrow('[MEMBER_RELAY_LIMIT]');
    switched.select(false);
    expect(open('free')).toBeDefined();
    for (const item of pending) item.release();
    for (let i = 0; i < 12; i++) {
      switched.select(false);
      switched.select(true);
    }
    for (let i = 0; i < 10; i++) expect(open('next-' + i)).toBeDefined();
    expect(() => open('limited')).toThrow('[MEMBER_RELAY_RATE]');
  });

  it('tracks a verified handoff only on the group relay and preserves its unused fallback', () => {
    const { runs, success, limits, open } = fixture();
    success();
    for (const id of ['a', 'b', 'c']) runs.set(id, { relayMeter: open(id), closing: false });
    const handoff = limits.reserve('account', peer('direct'), 'direct', 'codex', 'model', false, 'continuation')!.commit();
    runs.set('handoff', { relayMeter: handoff, closing: false });
    handoff.select(true);
    expect(() => open('busy')).toThrow('[MEMBER_RELAY_LIMIT]');
    handoff.select(false);
    expect(open('free')).toBeDefined();
    handoff.select(true);
    const fallback = () => limits.reserve('account', peer('direct'), 'direct', 'codex', 'model', true)?.commit();
    expect(fallback()?.active).toBe(true);
    expect(fallback).toThrow('[MEMBER_RELAY_LIMIT]');
  });

  it('consumes a fallback on first relay selection without deleting a newer allocation', () => {
    const { limits, runs, success, open } = fixture();
    success();
    for (const id of ['a', 'b', 'c']) runs.set(id, { relayMeter: open(id), closing: false });
    const fallback = (relay: boolean) => limits.reserve('account', peer('direct'), 'direct', 'codex', 'model', relay)!.commit();
    const local = fallback(false);
    runs.set('local', { relayMeter: local, closing: false });
    expect(local.active).toBe(false);
    local.select(true);
    expect(() => fallback(true)).toThrow('[MEMBER_RELAY_LIMIT]');
    success();
    const switched = fallback(false);
    success();
    switched.select(true);
    expect(fallback(true).active).toBe(true);
    expect(() => fallback(true)).toThrow('[MEMBER_RELAY_LIMIT]');
  });

  it('does not turn a pinned renewal into an exemption for a new relay open', () => {
    const { limits, success } = fixture();
    success();
    limits.allocated('account', peer('renewal'), { ...request, preferredExecutorDeviceId: 'mini' }, {});
    expect(limits.reserve('account', peer('renewal'), 'direct', 'codex', 'model', true)?.commit()).toBeDefined();
  });

  it.each(['new', 'continuation'] as const)('tracks %s route switches across health recovery without charging old opens', mode => {
    const { success, limits, runs, advance, open } = fixture();
    success();
    advance(60_000);
    for (const id of ['a', 'b', 'c']) runs.set(id, { relayMeter: open(id), closing: false });
    const pending = limits.reserve('account', peer('local'), 'task', 'codex', 'model', false, mode);
    success();
    const relayMeter = pending!.commit();
    runs.set('local', { relayMeter, closing: false });
    expect(relayMeter.active).toBe(false);
    relayMeter.select(true);
    expect(() => open('full')).toThrow('[MEMBER_RELAY_LIMIT]');
    relayMeter.select(false);
    for (let i = 0; i < 12; i++) expect(open('next-' + i)).toBeDefined();
    expect(() => open('rate')).toThrow('[MEMBER_RELAY_RATE]');
  });

  it('requires recent matching direct evidence and consumes only one matching fallback', () => {
    const { success, limits, advance, open } = fixture();
    success();
    const fallback = () => limits.reserve('account', peer('direct'), 'direct', 'codex', 'model', true)?.commit();
    expect(fallback()?.active).toBe(true);
    expect(fallback()).toBeDefined();
    for (let i = 0; i < 11; i++) open('device-' + i);
    expect(() => open('limited')).toThrow('[MEMBER_RELAY_RATE]');
    expect(limits.reserve('account', peer('other'), 'task', 'codex', 'other', true)?.commit()?.active).toBe(true);
    expect(limits.reserve('other', peer('other'), 'task', 'codex', 'model', true)?.commit()?.active).toBe(true);
    expect(limits.reserve('account', 'local', 'task', 'codex', 'model', true)).toBeUndefined();
    advance(60_000);
    expect(open('after-expiry')?.active).toBe(true);
    limits.allocated('account', peer('direct'), { ...request, preferredExecutorDeviceId: 'mini' }, { leaseDurationMs: 60_000 });
    expect(open('after-pinned')?.active).toBe(true);
  });
});

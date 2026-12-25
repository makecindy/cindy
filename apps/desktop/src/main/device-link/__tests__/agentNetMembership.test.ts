import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { PeerRule } from '@cindy/agent-net';
import { AgentNetMembership, MEMBERSHIP_PERIODIC_MS, MEMBERSHIP_READ_MIN_INTERVAL_MS, MEMBERSHIP_RECHECK_INTERVAL_MS,
  MEMBERSHIP_RETRY_FIRST_MS } from '@cindy/agent-net';

beforeEach(() => { vi.useFakeTimers(); vi.setSystemTime(1_000_000); });
afterEach(() => { vi.useRealTimers(); });

function setup(lists: Array<readonly string[] | null | Error>, connection: { active: boolean } = { active: true }) {
  const applied: PeerRule[] = [];
  const reads = vi.fn(async () => {
    const next = lists.length > 1 ? lists.shift()! : lists[0];
    if (next instanceof Error) throw next;
    return next;
  });
  const membership = new AgentNetMembership({ readDeviceLinkDeviceIds: reads, apply: (rule) => { applied.push(rule); },
    active: () => connection.active, random: () => 0.5 });
  return { membership, reads, applied };
}
const members = (...ids: string[]) => ids.map((deviceId) => ({ deviceId, online: true }));
const accepts = (rule: PeerRule, id: string) => !rule.refused.includes(id) && (rule.allowed === null || rule.allowed.includes(id));

it('refuses a directory member missing from the device list and lets it back once a later list has it', async () => {
  const { membership, reads, applied } = setup([['self', 'kept'], ['self', 'kept', 'back']]);
  expect(membership.rule()).toEqual({ allowed: null, refused: [] });
  membership.noteDirectory(members('self', 'kept', 'back'));
  await vi.waitFor(() => expect(reads).toHaveBeenCalledTimes(1));
  await vi.waitFor(() => expect(membership.hasDeviceList()).toBe(true));
  expect(accepts(applied.at(-1)!, 'back')).toBe(false);
  expect([...membership.excluded()]).toEqual(['back']);
  membership.noteDirectory(members('self', 'kept', 'back'));
  membership.noteDirectory(members('self', 'kept', 'back', 'new'));
  expect(reads).toHaveBeenCalledTimes(1);
  await vi.advanceTimersByTimeAsync(MEMBERSHIP_READ_MIN_INTERVAL_MS);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(accepts(membership.rule(), 'back')).toBe(true);
  expect(accepts(membership.rule(), 'new')).toBe(false);
});

it('refuses a device removed here at once, and only a list read started after the removal can let it back', async () => {
  const { membership } = setup([['self', 'gone']]);
  membership.noteDeviceList(['self', 'gone'], Date.now());
  vi.advanceTimersByTime(5);
  membership.noteRemoved('gone');
  expect(accepts(membership.rule(), 'gone')).toBe(false);
  membership.noteDeviceList(['self', 'gone'], Date.now() - 1);
  expect(accepts(membership.rule(), 'gone')).toBe(false);
  vi.advanceTimersByTime(5);
  membership.noteDeviceList(['self', 'gone'], Date.now());
  expect(accepts(membership.rule(), 'gone')).toBe(true);
});

it('keeps the previous rule when the list cannot be read, and accepts everyone before any list', async () => {
  const { membership } = setup([new Error('offline')]);
  membership.noteDirectory(members('self', 'other'));
  await membership.refresh();
  expect(membership.hasDeviceList()).toBe(false);
  expect(membership.rule().allowed).toBeNull();
  membership.noteDeviceList(['self']);
  await vi.advanceTimersByTimeAsync(MEMBERSHIP_READ_MIN_INTERVAL_MS);
  await membership.refresh();
  expect(membership.rule().allowed).toEqual(['self']);
});

it('rechecks a refused device that keeps coming back online at most once a minute', async () => {
  const { membership, reads } = setup([['self']], { active: false });
  membership.noteDeviceList(['self']);
  membership.noteDirectory(members('self', 'gone'));
  await vi.advanceTimersByTimeAsync(MEMBERSHIP_READ_MIN_INTERVAL_MS);
  const before = reads.mock.calls.length;
  for (let i = 0; i < 20; i++) {
    membership.noteDirectory([{ deviceId: 'self', online: true }, { deviceId: 'gone', online: false }]);
    membership.noteDirectory(members('self', 'gone'));
    await vi.advanceTimersByTimeAsync(3_000);
  }
  expect(reads.mock.calls.length - before).toBeLessThanOrEqual(Math.ceil(60_000 / MEMBERSHIP_RECHECK_INTERVAL_MS) + 1);
  expect(accepts(membership.rule(), 'gone')).toBe(false);
});

it('keeps reading in the background while connected, so a device removed on another computer is refused, and stops when not', async () => {
  const connection = { active: true };
  const { membership, reads } = setup([['self', 'other'], ['self']], connection);
  membership.noteDirectory(members('self', 'other'));
  await vi.waitFor(() => expect(membership.hasDeviceList()).toBe(true));
  expect(accepts(membership.rule(), 'other')).toBe(true);
  await vi.advanceTimersByTimeAsync(MEMBERSHIP_PERIODIC_MS);
  expect(reads).toHaveBeenCalledTimes(2);
  expect(accepts(membership.rule(), 'other')).toBe(false);
  connection.active = false;
  await vi.advanceTimersByTimeAsync(6 * MEMBERSHIP_PERIODIC_MS);
  expect(reads).toHaveBeenCalledTimes(2);
});

it('retries a failed first read with backoff instead of waiting for the periodic interval', async () => {
  const { membership, reads } = setup([new Error('offline'), new Error('offline'), ['self']]);
  await membership.prime();
  expect(membership.hasDeviceList()).toBe(false);
  await vi.advanceTimersByTimeAsync(MEMBERSHIP_RETRY_FIRST_MS);
  expect(reads).toHaveBeenCalledTimes(2);
  await vi.advanceTimersByTimeAsync(2 * MEMBERSHIP_RETRY_FIRST_MS);
  expect(reads).toHaveBeenCalledTimes(3);
  expect(membership.rule().allowed).toEqual(['self']);
  await vi.advanceTimersByTimeAsync(MEMBERSHIP_PERIODIC_MS / 2);
  expect(reads).toHaveBeenCalledTimes(3);
});

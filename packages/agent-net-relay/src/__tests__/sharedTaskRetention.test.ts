import { expect, it } from 'vitest';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { createSharingRepositories, emptySharingState } from '@cindy/device-link-sharing/repositories';
import { createSharedTaskService } from '@cindy/device-link-sharing/shared-tasks';
import { Store } from '../store.js';

const host = { accountId: 'owner', deviceId: 'host' };
const guest = { accountId: 'guest', deviceId: 'visitor' };
const start = 1_700_000_000_000;
const online = async () => ({ online: true as const });
const offline = async () => ({ online: false as const, offlineSince: start });

function fixture() {
  let state = emptySharingState();
  let now = start;
  const repo = createSharingRepositories({
    read: () => structuredClone(state),
    transaction: async work => {
      const draft = structuredClone(state);
      const result = await work(draft);
      state = draft;
      return result;
    },
  }, 'network');
  const restart = () => createSharedTaskService(repo.tasks, () => now, { offlineRetention: true });
  const service = restart();
  async function share(session = 'session', minutes = 10) {
    const { sharedTaskId: id } = await service.create(host, session, session);
    const { invitation } = await service.invite(host, id);
    const { memberId } = await service.join(guest, invitation, 'Visitor');
    if (minutes) await service.setOfflineRetention(host, id, minutes, false);
    return { id, invitation, memberId };
  }
  return { service, restart, share, tasks: repo.tasks, advance: (ms: number) => { now += ms; } };
}

it('persists a suspended membership across disk reloads without extending the deadline', async () => {
  const directory = await mkdtemp(join(tmpdir(), 'cindy-retention-'));
  const open = async (elapsed: number) => {
    const storage = (await Store.open(directory)).sharingStorage();
    const { tasks } = createSharingRepositories(storage, 'network');
    return createSharedTaskService(tasks, () => start + elapsed, { offlineRetention: true });
  };
  try {
    const initial = await open(0);
    const { sharedTaskId: id } = await initial.create(host, 'session', 'Task');
    const { invitation } = await initial.invite(host, id);
    const { memberId } = await initial.join(guest, invitation, 'Visitor');
    await initial.setOfflineRetention(host, id, 10, false);
    await (await open(62_000)).reconcileHostedTasks(host, [id], offline);
    const restarted = await open(381_000);
    expect(await restarted.connectDevice(guest, id, memberId, host.deviceId)).toBeNull();
    expect(await restarted.reconcileHostedTasks(host, [id], online)).toEqual([id]);
    expect(await (await open(382_000)).get(host, id)).toMatchObject({
      offlineRetention: { minutes: 10, permanent: false }, status: 'active', guests: [{ memberId }],
    });
  } finally {
    await rm(directory, { recursive: true, force: true });
  }
});

it('keeps only opted-in memberships through a restart and requires fresh authorization', async () => {
  const { service, restart, share, advance, tasks } = fixture();
  const { id, invitation, memberId } = await share();
  const other = await share('other', 0);
  const before = await service.get(guest, id);
  expect(before).not.toHaveProperty('offlineRetention');
  advance(62_000);
  expect(await service.reconcileHostedTasks(host, [id, other.id], offline)).toEqual([id, other.id]);
  expect(await service.list(guest)).toMatchObject([{ sharedTaskId: id }]);
  expect(await tasks.listActivePage(undefined, 10)).toMatchObject([{ sharedTaskId: id }]);
  expect(await tasks.find(id)).toMatchObject({ status: 'suspended' });
  expect(await service.connectDevice(guest, id, memberId, host.deviceId)).toBeNull();
  await expect(service.invite(host, id)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(service.join(guest, invitation, 'Visitor')).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(service.get(guest, id)).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  await expect(service.create(host, 'session', 'Retry')).rejects.toMatchObject({ code: 'SERVICE_UNAVAILABLE' });
  const restarted = restart();
  advance(6 * 60_000);
  expect(await restarted.reconcileHostedTasks(host, [id, other.id], online)).toEqual([id]);
  const restored = await restarted.get(guest, id);
  expect(restored.guests).toMatchObject([{ memberId, version: before.guests[0].version + 1 }]);
  expect(await restarted.connectDevice(guest, id, memberId, host.deviceId)).toMatchObject({ status: 'active' });
  const newcomer = { ...guest, accountId: 'new-guest' };
  await expect(restarted.join(newcomer, invitation, 'New')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  const fresh = await restarted.invite(host, id);
  expect(await restarted.join(newcomer, fresh.invitation, 'New')).toMatchObject({ created: true });
});

it('measures from the original disconnect and closes at the exact deadline even on reconnect', async () => {
  const { service, share, advance, tasks } = fixture();
  const { id } = await share();
  advance(2 * 60_000);
  await service.reconcileHostedTasks(host, [id], offline);
  advance(7 * 60_000);
  expect(await service.reconcileHostedTasks(host, [id], async () => ({ online: false, offlineSince: start + 60_000 }))).toEqual([]);
  expect((await tasks.find(id))?.suspendedUntil).toBe(start + 600_000);
  advance(60_000);
  expect(await service.list(guest)).toEqual([]);
  expect(await service.reconcileHostedTasks(host, [id], online)).toEqual([id]);
  expect(await service.reconcileHostedTasks(host, [id], online)).toEqual([]);
  expect(await tasks.find(id)).toMatchObject({ status: 'closed' });
});

it('honors departures, removals, explicit stops and forced device closure while suspended', async () => {
  const { service, share } = fixture();
  const { id, memberId } = await share();
  const second = await share('second');
  const stopped = await share('stopped');
  const forced = await share('forced');
  const ids = [id, second.id, stopped.id, forced.id];
  await service.reconcileHostedTasks(host, ids, offline);
  await service.depart(host, id, memberId);
  await service.depart(guest, second.id);
  await service.close(host, stopped.id);
  expect(await service.closeHostedByDevice(host, async () => true, [forced.id])).toEqual([forced.id]);
  await service.reconcileHostedTasks(host, ids, online);
  expect(await service.list(guest)).toEqual([]);
  expect(await service.connectDevice(guest, id, memberId, host.deviceId)).toBeNull();
  expect(await service.connectDevice(guest, second.id, second.memberId, host.deviceId)).toBeNull();
  expect(await service.list(host)).toHaveLength(2);
});

it('limits changes to the original host and the selected tasks and preserves legacy defaults', async () => {
  const { service, share, tasks } = fixture();
  const { id } = await share();
  const untouched = await share('untouched');
  const otherDevice = { ...host, deviceId: 'other' };
  for (const actor of [guest, otherDevice]) {
    await expect(service.setOfflineRetention(actor, id, 20, false)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
    expect(await service.reconcileHostedTasks(actor, [id], offline)).toEqual([]);
  }
  for (const value of [-1, 1.5, NaN, Infinity, 1441]) {
    await expect(service.setOfflineRetention(host, id, value, false)).rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  }
  await expect(service.reconcileHostedTasks(host, [id], async () => ({ online: false, offlineSince: start + 1 })))
    .rejects.toMatchObject({ code: 'INVALID_PARAMS' });
  expect(await service.reconcileHostedTasks(host, [id], online)).toEqual([]);
  const prior = await service.get(host, id);
  expect(await service.setOfflineRetention(host, id, 10, false)).toMatchObject({ revision: prior.revision });
  await service.setOfflineRetention(host, id, 0, false);
  await service.reconcileHostedTasks(host, [id], offline);
  expect(await tasks.find(id)).toMatchObject({ status: 'closed' });
  expect(await tasks.find(untouched.id)).toMatchObject({ status: 'active' });
});

it('never extends a late timeout or retains an invitation without a member', async () => {
  const { service, share, advance, tasks } = fixture();
  const { id } = await share('late', 1);
  const empty = await service.create(host, 'empty', 'Empty');
  await service.setOfflineRetention(host, empty.sharedTaskId, 10, false);
  await service.invite(host, empty.sharedTaskId);
  advance(62_000);
  await service.reconcileHostedTasks(host, [id, empty.sharedTaskId], offline);
  expect(await tasks.listActivePage(undefined, 10)).toEqual([]);
});

it('reserves capacity only while memberships are retained and releases it on expiry', async () => {
  const { service, share, advance } = fixture();
  const ids = [];
  for (let i = 0; i < 5; i++) ids.push((await share('task-' + i)).id);
  await service.reconcileHostedTasks(host, ids, offline);
  await expect(service.create(host, 'extra', 'Extra')).rejects.toMatchObject({ code: 'SHARED_TASK_HOST_LIMIT' });
  const other = { accountId: 'other', deviceId: 'second' };
  const { sharedTaskId } = await service.create(other, 'extra', 'Extra');
  const { invitation } = await service.invite(other, sharedTaskId);
  await expect(service.join(guest, invitation, 'Guest')).rejects.toMatchObject({ code: 'SHARED_TASK_JOIN_LIMIT' });
  advance(600_000);
  await service.reconcileHostedTasks(host, ids, offline);
  expect(await service.join(guest, invitation, 'Guest')).toMatchObject({ created: true });
  expect(await service.create(host, 'extra', 'Extra')).toMatchObject({ status: 'active' });
});

it('retains members indefinitely only for checked tasks and restores the previous time limit when unchecked', async () => {
  const { service, restart, advance, share, tasks } = fixture();
  const { id, memberId } = await share();
  const timed = await share('timed');
  await service.setOfflineRetention(host, id, 10, true);
  await service.reconcileHostedTasks(host, [id, timed.id], offline);
  advance(365 * 24 * 60 * 60_000);
  const next = restart();
  await next.reconcileHostedTasks(host, [id, timed.id], offline);
  expect(await tasks.find(timed.id)).toMatchObject({ status: 'closed' });
  expect(await next.list(guest)).toMatchObject([{ sharedTaskId: id }]);
  expect(await next.connectDevice(guest, id, memberId, host.deviceId)).toBeNull();
  await next.reconcileHostedTasks(host, [id], online);
  expect(await next.get(host, id)).toMatchObject({ offlineRetention: { minutes: 10, permanent: true }, guests: [{ memberId }] });
  await next.setOfflineRetention(host, id, 10, false);
  await next.reconcileHostedTasks(host, [id], async () => ({ online: false, offlineSince: start + 365 * 24 * 60 * 60_000 }));
  advance(600_000);
  await next.reconcileHostedTasks(host, [id], online);
  expect(await next.list(guest)).toEqual([]);
});

it('keeps permanent sharing subject to explicit revocation and refuses unsupported writes', async () => {
  const { service, share, tasks } = fixture();
  const { id } = await share();
  const legacy = createSharedTaskService(tasks);
  expect(await legacy.get(host, id)).not.toHaveProperty('offlineRetention');
  await expect(legacy.setOfflineRetention(host, id, 0, true)).rejects.toMatchObject({ code: 'NOT_FOUND' });
  await expect(service.setOfflineRetention(guest, id, 0, true)).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  await service.setOfflineRetention(host, id, 0, true);
  await service.reconcileHostedTasks(host, [id], offline);
  await service.close(host, id);
  await service.reconcileHostedTasks(host, [id], online);
  expect(await service.list(guest)).toEqual([]);
});

it('keeps a permanent share without guests but invalidates outstanding links', async () => {
  const { service, advance } = fixture();
  const { sharedTaskId: id } = await service.create(host, 'session', 'Task');
  const { invitation } = await service.invite(host, id);
  await service.setOfflineRetention(host, id, 0, true);
  await service.reconcileHostedTasks(host, [id], offline);
  advance(30 * 24 * 60 * 60_000);
  await service.reconcileHostedTasks(host, [id], online);
  expect(await service.get(host, id)).toMatchObject({ status: 'active', offlineRetention: { minutes: 0, permanent: true } });
  await expect(service.join(guest, invitation, 'Visitor')).rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
});

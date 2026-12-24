import { describe, expect, it, vi } from 'vitest';
import { SHARED_TASK_MAX_GUESTS, SHARED_TASK_MAX_SNAPSHOT_GUESTS } from '../sharedTask.js';
import { createSharedTaskApi, SharedTaskScopeChangedError } from '../sharedTaskApi.js';

const snapshot = () => ({
  sharedTaskId: 'sharedTask', sessionId: 'session', ownerAccountId: 'owner', hostDeviceId: 'desktop',
  revision: 2, status: 'active', title: 'Task', guests: [{
    memberId: 'member', accountId: 'guest', deviceIds: ['phone'], version: 1, displayName: 'Guest', joinedAt: 1,
  }],
});
function setup() {
  let generation = 1;
  const request = vi.fn<(path: string, options: unknown) => Promise<unknown>>();
  const api = createSharedTaskApi({ request, captureScope: () => {
    const captured = generation;
    return { isCurrent: () => captured === generation };
  } });
  return { api, request, changeAccountOrRegion: () => { generation++; } };
}

it('reads extended host device IDs in the shared task list', async () => {
  const { api, request } = setup();
  request.mockResolvedValue({ sharedTasks: [{ ...snapshot(), hostDeviceId: ' 主机~1 ' }] });
  await expect(api.list()).resolves.toEqual([expect.objectContaining({ hostDeviceId: ' 主机~1 ' })]);
});
describe('sharedTask management client', () => {
  it('preserves unavailable authority IDs for reconciliation and validates them', async () => {
    const { api, request } = setup();
    request.mockResolvedValue({ sharedTasks: [], unavailableSharedTaskIds: ['private-task'], authorityIncomplete: true });
    const result = await api.list();
    expect(result.unavailableSharedTaskIds).toEqual(['private-task']);
    expect(result.authorityIncomplete).toBe(true);
    expect(JSON.stringify(result)).toBe('[]');
    request.mockResolvedValue({ sharedTasks: [], unavailableSharedTaskIds: ['bad/id'] });
    await expect(api.list()).rejects.toThrow('identifier');
  });
  it('observes a late create ID for host cleanup but never returns stale UI success', async () => {
    const { api, request, changeAccountOrRegion } = setup();
    const observed = vi.fn();
    request.mockImplementation(async () => { changeAccountOrRegion(); return { sharedTaskId: 'sharedTask', revision: 1 }; });
    await expect(api.create('session', 'Task', observed)).rejects.toBeInstanceOf(SharedTaskScopeChangedError);
    expect(observed).toHaveBeenCalledExactlyOnceWith('sharedTask');
  });
  it('bounds long shared titles without changing the local title source', async () => {
    const { api, request } = setup();
    const title = 'x'.repeat(128) + 'overflow';
    request.mockResolvedValue({ sharedTaskId: 'sharedTask', revision: 1 });
    await api.create('session', title);
    expect(request).toHaveBeenCalledWith('/api/device-link/shared-tasks', expect.objectContaining({
      method: 'POST',
      body: { sessionId: 'session', title: 'x'.repeat(128) },
    }));
    request.mockResolvedValue({ ...snapshot(), title: 'x'.repeat(128) });
    await expect(api.get('sharedTask')).resolves.toEqual(expect.objectContaining({ title: 'x'.repeat(128) }));
    request.mockResolvedValue({ sharedTasks: [{ ...snapshot(), title: 'x'.repeat(128) }] });
    await expect(api.list()).resolves.toEqual([expect.objectContaining({ title: 'x'.repeat(128) })]);
  });
  it('does not split a surrogate pair at the shared title boundary', async () => {
    const { api, request } = setup();
    const title = 'x'.repeat(127) + '😀';
    request.mockResolvedValue({ sharedTaskId: 'sharedTask', revision: 1 });
    await api.create('session', title);
    expect(request.mock.calls[0][1]).toEqual(expect.objectContaining({
      body: { sessionId: 'session', title: 'x'.repeat(127) },
    }));
  });
  it.each(['Short title', '中'.repeat(128), 'x'.repeat(126) + '😀'])('preserves titles within the wire limit', async (title) => {
    const { api, request } = setup();
    request.mockResolvedValue({ sharedTaskId: 'sharedTask', revision: 1 });
    await api.create('session', title);
    expect(request.mock.calls[0][1]).toEqual(expect.objectContaining({ body: { sessionId: 'session', title } }));
  });
  it('trims leading whitespace before bounding the shared title', async () => {
    const { api, request } = setup();
    request.mockResolvedValue({ sharedTaskId: 'sharedTask', revision: 1 });
    await api.create('session', ' '.repeat(128) + 'Task');
    expect(request.mock.calls[0][1]).toEqual(expect.objectContaining({ body: { sessionId: 'session', title: 'Task' } }));
  });
  it.each(['', ' '.repeat(129), 'x'.repeat(128) + '\ninvalid'])('rejects invalid titles before truncation', async (title) => {
    const { api, request } = setup();
    await expect(api.create('session', title)).rejects.toThrow('title');
    expect(request).not.toHaveBeenCalled();
  });
  it('does not relax member label or response validation', async () => {
    const { api, request } = setup();
    await expect(api.join('x'.repeat(43), 'x'.repeat(129))).rejects.toThrow('label');
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValue({ ...snapshot(), title: 'x'.repeat(129) });
    await expect(api.get('sharedTask')).rejects.toThrow('label');
  });
  it('does not pass malformed create IDs to cleanup', async () => {
    const { api, request } = setup();
    const observed = vi.fn();
    request.mockResolvedValue({ sharedTaskId: '../bad', revision: 1 });
    await expect(api.create('session', 'Task', observed)).rejects.toThrow('identifier');
    expect(observed).not.toHaveBeenCalled();
  });
  it('projects the server snapshot separately from display labels', async () => {
    const { api, request } = setup();
    const input = snapshot();
    request.mockResolvedValue(input);
    const detail = await api.get('sharedTask');
    expect(detail.guests[0]).not.toHaveProperty('displayName');
    expect(detail.memberLabels).toEqual([{ memberId: 'member', displayName: 'Guest', joinedAt: 1 }]);
    input.guests[0].deviceIds.push('another');
    expect(detail.guests[0].deviceIds).toEqual(['phone']);
    expect(request).toHaveBeenCalledWith('/api/device-link/shared-tasks/sharedTask', expect.objectContaining({ method: 'GET' }));
  });
  it('keeps invitation credentials in POST bodies instead of URL paths', async () => {
    const { api, request } = setup();
    const invitation = 'x'.repeat(43);
    request.mockResolvedValue({ sharedTaskId: 'sharedTask', memberId: 'member', status: 'joined', created: true });
    await api.join(invitation, 'Guest');
    expect(request).toHaveBeenCalledWith('/api/device-link/shared-tasks/join', expect.objectContaining({ method: 'POST', body: { invitation, displayName: 'Guest' } }));
    expect(request.mock.calls[0][0]).not.toContain(invitation);
  });
  it('rejects late authority replies after account or region changes', async () => {
    const { api, request, changeAccountOrRegion } = setup();
    request.mockImplementation(async () => { changeAccountOrRegion(); return snapshot(); });
    await expect(api.get('sharedTask')).rejects.toBeInstanceOf(SharedTaskScopeChangedError);
  });
  it('does not submit operations for an already invalid scope', async () => {
    const request = vi.fn();
    const api = createSharedTaskApi({ request, captureScope: () => ({ isCurrent: () => false }) });
    await expect(api.close('sharedTask')).rejects.toBeInstanceOf(SharedTaskScopeChangedError);
    expect(request).not.toHaveBeenCalled();
  });
  it('rejects responses for another sharedTask or member', async () => {
    const { api, request } = setup();
    request.mockResolvedValue({ ...snapshot(), sharedTaskId: 'other-sharedTask' });
    await expect(api.get('sharedTask')).rejects.toThrow('scope mismatch');
    request.mockResolvedValue({ memberId: 'other-member', status: 'removed' });
    await expect(api.remove('sharedTask', 'member')).rejects.toThrow('scope mismatch');
  });
  it('validates decisions, identifier paths, and malformed snapshots', async () => {
    const { api, request } = setup();
    await expect(api.close('../devices')).rejects.toThrow();
    expect(request).not.toHaveBeenCalled();
    request.mockResolvedValue({ ...snapshot(), guests: [{ ...snapshot().guests[0], accountId: 'owner' }] });
    await expect(api.get('sharedTask')).rejects.toThrow();
  });
  it('preserves server errors instead of silently accepting failed revocations', async () => {
    const { api, request } = setup();
    const error = new Error('Service unavailable');
    request.mockRejectedValue(error);
    await expect(api.remove('sharedTask', 'member')).rejects.toBe(error);
    await expect(api.close('sharedTask')).rejects.toBe(error);
  });
  it('validates list bounds', async () => {
    const { api, request } = setup();
    request.mockResolvedValue({ sharedTasks: [snapshot(), snapshot()] });
    await expect(api.list()).rejects.toThrow('Duplicate');
  });
  it('propagates optional sessionSource and falls back cleanly on older strict relays', async () => {
    const { api, request } = setup();
    request.mockResolvedValueOnce({ sharedTaskId: 'sharedTask', revision: 1 });
    await api.create('session', 'Task', undefined, { sessionSource: 'desktop' });
    expect(request).toHaveBeenLastCalledWith('/api/device-link/shared-tasks', expect.objectContaining({
      method: 'POST',
      body: { sessionId: 'session', title: 'Task', sessionSource: 'desktop' },
    }));

    request
      .mockRejectedValueOnce(Object.assign(new Error('Unexpected fields'), { code: 'INVALID_PARAMS' }))
      .mockResolvedValueOnce({ sharedTaskId: 'sharedTask', revision: 1 });
    await expect(api.create('session', 'Task', undefined, { sessionSource: 'desktop' })).resolves.toEqual({ sharedTaskId: 'sharedTask', revision: 1 });
    expect(request).toHaveBeenLastCalledWith('/api/device-link/shared-tasks', expect.objectContaining({
      method: 'POST',
      body: { sessionId: 'session', title: 'Task' },
    }));

    request.mockResolvedValueOnce({ sharedTasks: [{ ...snapshot(), sessionSource: 'desktop' }, { ...snapshot(), sharedTaskId: 'sharedTask2' }] });
    const listed = await api.list();
    expect(listed[0].sessionSource).toBe('desktop');
    expect('sessionSource' in listed[1]).toBe(false);

    request.mockResolvedValueOnce({ ...snapshot(), sessionSource: null });
    const detail = await api.get('sharedTask');
    expect(detail.sessionSource).toBeNull();
  });
  it('parses detail snapshots with 10 guests and rejects payloads exceeding the anti-DoS cap', async () => {
    const { api, request } = setup();
    const makeGuests = (count: number) => Array.from({ length: count }, (_, index) => ({
      memberId: `member-${index + 1}`,
      accountId: `guest-${index + 1}`,
      deviceIds: [`phone-${index + 1}`],
      version: 1,
      displayName: `Guest ${index + 1}`,
      joinedAt: index + 1,
    }));

    request.mockResolvedValueOnce({ ...snapshot(), guests: makeGuests(SHARED_TASK_MAX_GUESTS) });
    const detail = await api.get('sharedTask');
    expect(detail.guests).toHaveLength(10);
    expect(detail.memberLabels).toHaveLength(10);
    expect(detail.memberLabels[9]).toEqual({ memberId: 'member-10', displayName: 'Guest 10', joinedAt: 10 });

    request.mockResolvedValueOnce({ ...snapshot(), guests: makeGuests(SHARED_TASK_MAX_SNAPSHOT_GUESTS + 1) });
    await expect(api.get('sharedTask')).rejects.toThrow('Invalid sharedTask guests');
  });
});

it('requires explicit, valid retention support and verifies the saved duration and checkbox', async () => {
  const { api, request } = setup();
  const retention = { minutes: 45, permanent: true };
  request.mockResolvedValueOnce(snapshot()).mockResolvedValueOnce({ ...snapshot(), offlineRetention: { minutes: 0, permanent: 'false' } });
  expect((await api.get('sharedTask')).offlineRetention).toBeUndefined();
  expect((await api.get('sharedTask')).offlineRetention).toBeUndefined();
  request.mockResolvedValue({ ...snapshot(), offlineRetention: retention });
  expect((await api.get('sharedTask')).offlineRetention).toEqual(retention);
  expect(await api.setOfflineRetention('sharedTask', retention)).toMatchObject({ offlineRetention: retention });
  expect(request).toHaveBeenLastCalledWith('/api/device-link/shared-tasks/sharedTask/offline-retention',
    expect.objectContaining({ method: 'POST', body: retention }));
  await expect(api.setOfflineRetention('sharedTask', { ...retention, permanent: false })).rejects.toThrow('not saved');
  await expect(api.setOfflineRetention('sharedTask', { ...retention, minutes: -1 })).rejects.toThrow('Invalid');
  expect(request).toHaveBeenCalledTimes(5);
});

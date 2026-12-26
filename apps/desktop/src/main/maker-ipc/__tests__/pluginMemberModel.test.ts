import { expect, it, vi } from 'vitest';
import { parseMemberModel, changeMemberModel } from '../pluginMemberModel.js';

const route = { agentKind: 'codex' as const, model: 'next', effort: 'high', providerId: 'demo', fastMode: true };
const lead = { companionId: 'bot', project: '/game', taskId: 'dev', route };
const worker = { ...lead, workerSessionId: 'staff' };
const profile = { agentKind: 'codex', providerId: 'demo', model: 'old', fastMode: false, effort: null };
function setup() {
  return {
    guard: vi.fn(),
    companion: vi.fn(async () => ({ id: 'main', name: 'CEO' })),
    projects: vi.fn(async () => [{ path: '/game', available: true }]),
    tasks: vi.fn(async () => [{ id: 'dev', title: 'Dev', archived: false }]),
    worker: vi.fn(async (_lead: string, id: string) => id),
    read: vi.fn(async () => ({ generation: 7, profile })),
    confirm: vi.fn(async () => true),
    write: vi.fn(async (_id: string, _generation: number, _patch: unknown, check: () => Promise<void>) => {
      await check();
      return { ok: true as const, status: 'deferred' as const, effectiveProfile: profile };
    }),
  };
}
it('only accepts explicit local model fields and a scoped target', () => {
  expect(parseMemberModel(lead)).toMatchObject(lead);
  for (const input of [
    { companionId: 'bot', route },
    { ...lead, project: undefined },
    { ...worker, workerSessionId: '' },
    { ...lead, route: { ...route, model: 'next\u001fmodel' } },
    { ...lead, route: { ...route, permissionMode: 'auto' } },
    { ...worker, route: { ...route, agentDeviceId: 'another' } },
  ])
    expect(parseMemberModel(input)).toBeNull();
});
it('uses the bound task or the exact worker session and preserves the host boundary', async () => {
  for (const [change, target] of [
    [lead, 'dev'],
    [worker, 'staff'],
    [{ companionId: 'bot', workerSessionId: 'direct', route }, 'direct'],
  ] as const) {
    const d = setup();
    expect(await changeMemberModel(change, d)).toMatchObject({ status: 'deferred', actual: 'codex · old · demo' });
    expect(d.write).toHaveBeenCalledWith(
      target,
      7,
      { harness: 'codex', agentDeviceId: null, model: 'next', providerId: 'demo', fastMode: true, effort: 'high' },
      expect.any(Function),
    );
    if (target !== 'dev') expect(d.worker).toHaveBeenCalledWith(target === 'direct' ? 'main' : 'dev', target);
  }
});
it('resets effort only when the route explicitly requests the default', async () => {
  const d = setup();
  const { agentKind, model, providerId } = route;
  const base = { agentKind, model, providerId };
  await changeMemberModel({ ...lead, route: base }, d);
  await changeMemberModel({ ...lead, route: { ...base, effort: '' } }, d);
  expect(d.write.mock.calls.map((call) => call[2])).toStrictEqual([
    { harness: 'codex', agentDeviceId: null, model, providerId },
    { harness: 'codex', agentDeviceId: null, model, providerId, effort: null },
  ]);
});
it('rejects unrelated workers and rechecks linked projects after confirmation', async () => {
  const d = setup();
  d.worker.mockResolvedValueOnce('other');
  await expect(changeMemberModel(worker, d)).rejects.toThrow('TARGET_UNAVAILABLE');
  d.confirm.mockImplementationOnce(async () => {
    d.projects.mockResolvedValue([]);
    return true;
  });
  await expect(changeMemberModel(worker, d)).rejects.toThrow('TARGET_UNAVAILABLE');
  expect(d.write).not.toHaveBeenCalled();
});
it('does not apply a declined change', async () => {
  const d = setup();
  d.confirm.mockResolvedValue(false);
  expect(await changeMemberModel(lead, d)).toEqual({ status: 'cancelled' });
  expect(d.write).not.toHaveBeenCalled();
});

it('rejects a worker reassigned at the mutation boundary', async () => {
  const d = setup();
  d.worker.mockResolvedValueOnce('staff').mockResolvedValueOnce('staff').mockResolvedValueOnce('other');
  await expect(changeMemberModel(worker, d)).rejects.toThrow('TARGET_UNAVAILABLE');
});

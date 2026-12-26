import { describe, expect, it, vi } from 'vitest';
import type { ModelGroupResolveRequest, ModelGroupResolveResult } from '../../../shared/modelGroups.js';
import { resolveModelGroupWithRemoteRecheck } from '../remoteRecheckCore.js';

const request: ModelGroupResolveRequest = { selection: { type: 'route', id: 'anthropic' } };

function unavailable(agentDeviceId?: string): ModelGroupResolveResult {
  return {
    outcome: 'unavailable',
    groupName: 'Anthropic',
    trace: [{ state: 'skipped', why: 'unavailable', ...(agentDeviceId ? { agentDeviceId } : {}) }],
  } as unknown as ModelGroupResolveResult;
}

const routed = { outcome: 'routed', trace: [] } as unknown as ModelGroupResolveResult;

function runtimeWith(...results: ModelGroupResolveResult[]) {
  const resolve = vi.fn<(request: ModelGroupResolveRequest, limits?: unknown) => Promise<ModelGroupResolveResult>>();
  for (const result of results) resolve.mockResolvedValueOnce(result);
  return { resolver: { resolve }, refreshAutoModelGroupRoutes: vi.fn(async () => undefined) };
}

describe('resolveModelGroupWithRemoteRecheck', () => {
  it('refreshes remote sources once and keeps the resolve limits', async () => {
    const runtime = runtimeWith(unavailable('device-1'), routed);
    const limits = { readOnlyLocal: true };
    await expect(resolveModelGroupWithRemoteRecheck(runtime, request, limits)).resolves.toBe(routed);
    expect(runtime.refreshAutoModelGroupRoutes).toHaveBeenCalledExactlyOnceWith({ waitRemote: true, forceRemote: true });
    expect(runtime.resolver.resolve.mock.calls).toEqual([[request, limits], [request, limits]]);
  });

  it('returns the second failure without trying again', async () => {
    const second = unavailable('device-1');
    const runtime = runtimeWith(unavailable('device-1'), second);
    await expect(resolveModelGroupWithRemoteRecheck(runtime, request)).resolves.toBe(second);
    expect(runtime.resolver.resolve).toHaveBeenCalledTimes(2);
  });

  it('keeps the first result when the refresh fails', async () => {
    const first = unavailable('device-1');
    const runtime = runtimeWith(first);
    runtime.refreshAutoModelGroupRoutes.mockRejectedValueOnce(new Error('offline'));
    await expect(resolveModelGroupWithRemoteRecheck(runtime, request)).resolves.toBe(first);
    expect(runtime.resolver.resolve).toHaveBeenCalledTimes(1);
  });

  it('does not refresh when the request is limited to this computer', async () => {
    const runtime = runtimeWith(unavailable('device-1'));
    await resolveModelGroupWithRemoteRecheck(runtime, { ...request, location: { agentDeviceId: null } });
    expect(runtime.refreshAutoModelGroupRoutes).not.toHaveBeenCalled();
  });

  it('does not refresh for local-only failures or previews', async () => {
    const local = runtimeWith(unavailable());
    await resolveModelGroupWithRemoteRecheck(local, request);
    expect(local.refreshAutoModelGroupRoutes).not.toHaveBeenCalled();
    for (const preview of [{ dryRun: true }, { cachedQuota: true }, { passiveQuota: true }] as const) {
      const runtime = runtimeWith(unavailable('device-1'));
      await resolveModelGroupWithRemoteRecheck(runtime, { ...request, ...preview } as ModelGroupResolveRequest);
      expect(runtime.refreshAutoModelGroupRoutes).not.toHaveBeenCalled();
    }
  });
});

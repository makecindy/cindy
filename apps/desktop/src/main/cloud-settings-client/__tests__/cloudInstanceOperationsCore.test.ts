import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createCloudInstanceOperations } from '../cloudInstanceOperationsCore';
import { CloudClientError } from '../transport';

it('keeps an unacknowledged upgrade uncertain across request IDs and unrelated active operations', async () => {
  const target = {
    instanceId: 'instance-a', deviceId: 'cloud-a', customLabel: 'Cloud A', nameSequence: 1,
    status: {
      instanceId: 'instance-a', deviceId: 'cloud-a', desiredState: 'running', runtimeState: 'running',
      image: 'registry.example.test/cloud:1.1@sha256:' + 'a'.repeat(64), readiness: { ready: true },
      updateAvailable: true, latestReleaseTag: '1.2', upgrade: { state: 'idle' }, observedAtMs: 100,
    },
  };
  const identity = { key: 'account-a', generation: 1, accessToken: 'fixture', baseUrl: 'https://cloud.example.test' };
  const caller = { id: 2, assertCurrent() {} }, posts: unknown[] = [];
  let active = false, statusReads = 0, release = '1.2';
  const operations = createCloudInstanceOperations({ identity: () => identity, http: { async request(_identity, path, method, body) {
    if (path === '/instance-login/api/manage/instances') return { instances: [target] };
    expect(path).toBe('/instances/instance-a/maintenance/upgrade');
    if (method === 'POST') { posts.push(body); throw Error('response lost'); }
    statusReads++;
    return { instanceId: target.instanceId, manualUpgrade: true, updateAvailable: true, latestReleaseTag: release,
      operation: active ? { operationId: 'other-operation', phase: 'requested', active: true, updatedAtMs: 125 } : null };
  } } });
  const original = randomUUID();
  await expect(operations.upgrade(caller, 'cloud-a', original)).rejects.toThrow('SAVE_UNCONFIRMED');
  active = true;
  await expect(operations.upgrade(caller, 'cloud-a', original)).rejects.toThrow('SAVE_UNCONFIRMED');
  active = false;
  await expect(operations.upgrade(caller, 'cloud-a', randomUUID())).rejects.toThrow('SAVE_UNCONFIRMED');
  release = '1.3'; active = true;
  await expect(operations.upgrade(caller, 'cloud-a', original)).rejects.toThrow('SAVE_UNCONFIRMED');
  expect(posts).toEqual([{ requestId: original }]);
  expect(statusReads).toBe(4);
});

function upgradeHarness() {
  const target = {
    instanceId: 'instance-a', deviceId: 'cloud-a', customLabel: 'Cloud A', nameSequence: 1,
    status: {
      instanceId: 'instance-a', deviceId: 'cloud-a', desiredState: 'running', runtimeState: 'running',
      image: 'registry.example.test/cloud:1.1@sha256:' + 'a'.repeat(64), readiness: { ready: true },
      updateAvailable: true, latestReleaseTag: '1.2', upgrade: { state: 'idle' }, observedAtMs: 100,
    },
  };
  const state = {
    identity: { key: 'account-a', generation: 1, accessToken: 'fixture', baseUrl: 'https://cloud.example.test' } as
      { key: string; generation: number; accessToken: string; baseUrl: string } | null,
    release: '1.2',
    active: false,
    posts: [] as unknown[],
    reject: [] as (() => never)[],
  };
  const operation = { operationId: 'own-operation', phase: 'requested', active: true, updatedAtMs: 130 };
  const operations = createCloudInstanceOperations({ identity: () => state.identity, http: { async request(_identity, path, method, body) {
    if (path === '/instance-login/api/manage/instances') return { instances: [target] };
    if (method === 'POST') {
      state.posts.push(body);
      const next = state.reject.shift();
      if (next) next();
      return { operation };
    }
    return { instanceId: target.instanceId, manualUpgrade: true, updateAvailable: true, latestReleaseTag: state.release,
      operation: state.active ? { operationId: 'other-operation', phase: 'requested', active: true, updatedAtMs: 125 } : null };
  } } });
  return { operations, state, operation, caller: { id: 2, assertCurrent() {} } };
}

it.each([
  ['rate limit', 'CLOUD_SETTINGS_BUSY'],
  ['in-scope authorization rejection', 'CLOUD_SETTINGS_SCOPE_CHANGED'],
  ['unsent request', 'CLOUD_SETTINGS_NOT_READY'],
])('lets the same upgrade retry after a definite %s', async (_kind, code) => {
  const h = upgradeHarness(), requestId = randomUUID();
  h.state.reject.push(() => { throw new CloudClientError(code as 'CLOUD_SETTINGS_BUSY', code === 'CLOUD_SETTINGS_BUSY' ? 30_000 : undefined); });
  const failure = await h.operations.upgrade(h.caller, 'cloud-a', requestId).catch((error: unknown) => error);
  expect(failure).toMatchObject({ code, ...(code === 'CLOUD_SETTINGS_BUSY' ? { retryAfterMs: 30_000 } : {}) });
  expect(await h.operations.upgrade(h.caller, 'cloud-a', requestId)).toEqual(h.operation);
  expect(h.state.posts).toEqual([{ requestId }, { requestId }]);
});

it('keeps the upgrade uncertain when the scope changes while its POST is in flight', async () => {
  const h = upgradeHarness(), requestId = randomUUID(), identity = h.state.identity;
  h.state.reject.push(() => { h.state.identity = null; throw new CloudClientError('CLOUD_SETTINGS_SCOPE_CHANGED'); });
  await expect(h.operations.upgrade(h.caller, 'cloud-a', requestId)).rejects.toThrow('SCOPE_CHANGED');
  h.state.identity = identity;
  await expect(h.operations.upgrade(h.caller, 'cloud-a', requestId)).rejects.toThrow('SAVE_UNCONFIRMED');
  expect(h.state.posts).toEqual([{ requestId }]);
});

it('does not adopt an active upgrade for a newer release while an earlier one is uncertain', async () => {
  const h = upgradeHarness(), original = randomUUID();
  h.state.reject.push(() => { throw Error('response lost'); });
  await expect(h.operations.upgrade(h.caller, 'cloud-a', original)).rejects.toThrow('SAVE_UNCONFIRMED');
  h.state.release = '1.3';
  h.state.active = true;
  await expect(h.operations.upgrade(h.caller, 'cloud-a', randomUUID())).rejects.toThrow('SAVE_UNCONFIRMED');
  h.state.active = false;
  const next = randomUUID();
  expect(await h.operations.upgrade(h.caller, 'cloud-a', next)).toEqual(h.operation);
  h.state.active = true;
  expect(await h.operations.upgrade(h.caller, 'cloud-a', randomUUID())).toMatchObject({ operationId: 'other-operation', active: true });
  await expect(h.operations.upgrade(h.caller, 'cloud-a', original)).rejects.toThrow('SAVE_UNCONFIRMED');
  h.state.active = false;
  await expect(h.operations.upgrade(h.caller, 'cloud-a', original)).rejects.toThrow('SAVE_UNCONFIRMED');
  expect(h.state.posts).toEqual([{ requestId: original }, { requestId: next }]);
});

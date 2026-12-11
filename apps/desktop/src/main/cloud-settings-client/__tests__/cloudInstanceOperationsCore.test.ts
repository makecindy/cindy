import { randomUUID } from 'node:crypto';
import { expect, it } from 'vitest';
import { createCloudInstanceOperations } from '../cloudInstanceOperationsCore';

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

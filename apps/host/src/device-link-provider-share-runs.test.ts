import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { configureUserDataDir } from '../../desktop/src/main/userDataPath.ts';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { createHostDeviceLink } from './device-link.ts';

function hostLink(t: TestContext, engines: boolean) {
  const profile = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-share-runs-')));
  configureUserDataDir(profile);
  commitVolatileAppSession('cloud', 'owner-runs', true);
  const link = createHostDeviceLink({
    profileDir: profile, worktree: createHostWorktreeLifecycle(profile), version: 'test', sessionInTurn: () => false,
    getWsUrl: () => 'ws://127.0.0.1:9', getToken: async () => 'synthetic-host', canRegister: () => true,
    invoke: async (route: string) => ({ status: 404, body: { message: `unexpected ${route}` } }),
    subscribe: () => () => {},
    createRuntimeSession: async () => { throw new Error('Not part of this test'); },
    closeRuntimeSession: async () => { throw new Error('Not part of this test'); },
    disableShareAvailability: async () => { throw new Error('This fixture owns no standby grants'); },
    ...(engines ? { remoteAgentPluginEngines: { getMaker: () => null, isOffered: () => false, supportsHostToolsOnly: () => false, checkHostedReserve: async () => 'ok' as const } } : {}),
  } as unknown as Parameters<typeof createHostDeviceLink>[0]);
  t.after(async () => {
    await link.stop();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(profile, { recursive: true, force: true });
  });
  return link;
}

test('the share run counts and the reshare stop come from the live remote task host and go dark once the account changes', async t => {
  const link = hostLink(t, true);
  const { providerShareRuns: runs } = link;
  assert.deepEqual(runs.limitUsage(), { total: 0, devices: 0, largestDevice: 0 });
  assert.deepEqual(runs.activeControllers(), []);
  await runs.revalidateModelAccess();
  const matched: string[] = [];
  await link.abortProviderShareReshare(controller => { matched.push(controller); return true; }, 'relay-key-0000000001');
  assert.deepEqual(matched, []);

  commitVolatileAppSession('cloud', 'owner-other', true);
  assert.equal(runs.limitUsage(), null);
  assert.deepEqual(runs.activeControllers(), []);
  await runs.revalidateModelAccess();
  await assert.rejects(link.abortProviderShareReshare(() => true, 'relay-key-0000000001'), /\[NOT_FOUND\] Host account changed/);
});

test('without a remote task host the run counts read as missing, and the reshare stop still refuses another account', async t => {
  const link = hostLink(t, false);
  assert.equal(link.providerShareRuns.limitUsage(), null);
  await link.abortProviderShareReshare(() => true, 'relay-key-0000000001');
  commitVolatileAppSession('cloud', 'owner-other', true);
  await assert.rejects(link.abortProviderShareReshare(() => true, 'relay-key-0000000001'), /\[NOT_FOUND\] Host account changed/);
});

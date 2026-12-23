import assert from 'node:assert/strict';
import { mkdtempSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.ts';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.ts';
import { sessions } from '../../../desktop/src/main/localDb/schema.ts';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { configureHostOwner } from './claude-auth.mjs';
import { createHostGroupToolAuthority } from './group-execution-local.ts';
import { bindHostGroupExecutionRuntime } from './group-execution-runtime.ts';
import { createHostWorktreeLifecycle } from './worktree-lifecycle.ts';

test('Host readGroupTaskStatus keeps SSH/remote-agent sessions, ignores foreign deviceId, and maps archived and provisioning states', async t => {
  const root = mkdtempSync(path.join(os.tmpdir(), 'cindy-host-task-status-'));
  const ownerId = 'host-task-status-owner';
  const previousClient = getCurrentDbClientSnapshot();
  configureHostOwner({ userDataDir: root, ownerId });
  configureAppDataDir(path.join(root, 'app-data'));
  const layout = hostRuntimeLayout();
  const db = await openOwnerDatabase({
    userDataDir: root,
    ownerId,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
  });
  const client = createDbClientForHandle({ db: db.db, drizzle: db.drizzle, dispose: async () => { db.db.close(); } });
  setCurrentDbClient(client, ownerId);
  t.after(async () => {
    if (previousClient) setCurrentDbClient(previousClient.client, previousClient.userId);
    else clearCurrentDbClient();
    configureHostOwner({ userDataDir: root, ownerId: null });
    await client.dispose();
    rmSync(root, { recursive: true, force: true });
  });

  const now = Date.now();
  await client.drizzle.insert(sessions).values([
    {
      id: 'ssh-session',
      title: 'SSH Build',
      agentKind: 'codex',
      model: 'gpt-5',
      status: 'active',
      remoteHostId: 'ssh-box-1',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'agent-session',
      title: 'Remote Agent Work',
      agentKind: 'codex',
      model: 'gpt-5',
      status: 'active',
      agentDeviceId: 'peer-device-1',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'archived-session',
      title: 'Finished Archive',
      agentKind: 'codex',
      model: 'gpt-5',
      status: 'archived',
      createdAt: now,
      updatedAt: now,
    },
    {
      id: 'deleted-session',
      title: 'Deleted Work',
      agentKind: 'codex',
      model: 'gpt-5',
      status: 'deleted',
      createdAt: now,
      updatedAt: now,
    },
  ]);

  const phases = new Map<string, 'running' | 'provisioning' | 'idle' | 'needs-interaction'>([
    ['ssh-session', 'running'],
    ['agent-session', 'provisioning'],
    ['archived-session', 'idle'],
  ]);
  const unexpected = () => { throw new Error('unexpected'); };
  const bindings = bindHostGroupExecutionRuntime({
    owner: { client } as never,
    deviceId: 'host-device-1',
    endpoint: 'https://chat.test',
    actorId: 'host-actor',
    request: unexpected,
    current: () => true,
  }, {
    input: { dispatchGroup: unexpected, isGroupInputLive: unexpected, stopGroupInput: unexpected, closeRuntime: unexpected },
    maker: () => null,
    companionCanClaim: () => false,
    readPrimaryRoute: unexpected,
    openDefaults: unexpected,
    sessionCreated: () => {},
    sessionPatched: () => {},
    pendingInteraction: () => false,
    readLocalActivity: async id => ({
      phase: phases.get(id) ?? 'idle',
      updatedAt: now,
    } as never),
    worktree: createHostWorktreeLifecycle(root),
    authority: createHostGroupToolAuthority(key => key),
    translate: key => key,
    decidePlan: unexpected,
    log: { warn: () => {} },
  });

  const foreign = await bindings.runtime.readGroupTaskStatus!('ssh-session', { deviceId: 'other-mac' });
  assert.equal(foreign, undefined);

  const ssh = await bindings.runtime.readGroupTaskStatus!('ssh-session', { deviceId: 'host-device-1' });
  assert.deepEqual(ssh, { title: 'SSH Build', state: 'running', activeOrQueued: true });

  const agent = await bindings.runtime.readGroupTaskStatus!('agent-session');
  assert.deepEqual(agent, { title: 'Remote Agent Work', state: 'running', activeOrQueued: true });

  const archived = await bindings.runtime.readGroupTaskStatus!('archived-session');
  assert.deepEqual(archived, { title: 'Finished Archive', state: 'idle', archived: true });

  const deleted = await bindings.runtime.readGroupTaskStatus!('deleted-session');
  assert.equal(deleted, null);

  const missing = await bindings.runtime.readGroupTaskStatus!('missing-session');
  assert.equal(missing, null);
});

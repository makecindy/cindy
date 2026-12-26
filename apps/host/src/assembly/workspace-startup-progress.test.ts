import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import type { AddressInfo } from 'node:net';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';
import {
  HOST_MIGRATION_PROGRESS as dbRoute,
  HOST_WORKSPACE_MIGRATION_PROGRESS as route,
} from '@cindy/maker-shared/host-channel-contract';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { delegatedHostAuth, readDelegatedWorkspaceMigrationScope } from '../../../desktop/src/main/delegatedHostAuth.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import {
  observeHostWorkspaceMigration,
  readHostWorkspaceMigration,
  type WorkspaceMigrationFrame,
} from '../../../desktop/src/main/workspace-migration/hostStartupProgressCore.js';
import {
  beginWorkspaceMigrationStartupProgress,
  getWorkspaceMigrationStartupProgress,
  subscribeWorkspaceMigrationStartupProgress,
} from '../../../desktop/src/main/workspace-migration/startupState.js';
import type { WorkspaceMigrationStartupProgress } from '../../../desktop/src/shared/workspaceMigration.js';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { createHostServer } from '../server.mjs';
import { lifoCleanup } from '../test-support/cleanup.mjs';
import { createMigrationProgress } from './migration-progress.js';

const OWNER = 'workspace-progress-owner';
const BOT = 'bot-workspace-move';

async function schedulePendingMove(profile: string, ownerRoot: string, target: string) {
  const source = path.join(ownerRoot, 'bots', BOT, 'workspace');
  fs.mkdirSync(source, { recursive: true });
  fs.writeFileSync(path.join(source, 'keep.txt'), 'workspace-migration-payload\n');
  fs.mkdirSync(path.dirname(target), { recursive: true });
  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--input-type=module',
      '-e',
      'const m = await import(process.argv[1]); await m.requestWorkspaceMove(process.argv[2], process.argv[3], process.argv[4], () => {});',
      new URL('../../../desktop/src/main/workspace-migration/service.ts', import.meta.url).href,
      ownerRoot,
      BOT,
      target,
    ],
    {
      cwd: fileURLToPath(new URL('../..', import.meta.url)),
      detached: true,
      timeout: 60_000,
      killSignal: 'SIGKILL',
      stdio: ['ignore', 'ignore', 'pipe'],
    },
  );
  let stderr = '';
  child.stderr!.on('data', chunk => {
    stderr += chunk;
  });
  const code = await new Promise(resolve => child.on('exit', resolve));
  assert.equal(code, 0, stderr);
  return { source, profile };
}

test('pre-ready workspace migration endpoint streams live startup progress during real openOwnerDatabase recovery while Host IPC stays gated 409', async context => {
  const t = lifoCleanup(context);
  const root = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'ws-startup-progress-')));
  t.after(() => fs.rmSync(root, { recursive: true, force: true }));
  const profile = path.join(root, 'profile');
  const ownerRoot = ownerScopedPath(profile, OWNER);
  const target = path.join(root, 'moved', 'workspace');
  const { source } = await schedulePendingMove(profile, ownerRoot, target);

  const projection = createMigrationProgress();
  let settled = false;
  const server = createHostServer({
    service: {},
    token: 'startup-token',
    instanceId: 'host-ws-1',
    migrationProgress: projection,
    isStartupSettled: () => settled,
    isOwnerReady: () => false,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    projection.finish();
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const frames: WorkspaceMigrationFrame[] = [];
  const sawFirstProgress = Promise.withResolvers<void>();
  const captured: { snapshot: WorkspaceMigrationStartupProgress | null } = { snapshot: null };
  let ipcReplyStatus = 0;

  const observerAbort = new AbortController();
  t.after(() => observerAbort.abort());
  const observer = observeHostWorkspaceMigration(
    { baseUrl, token: 'startup-token', instanceId: 'host-ws-1' },
    observerAbort.signal,
    (scope, instanceId) => scope.owner === OWNER && scope.realm === 'global' && scope.generation === 1 && instanceId === 'host-ws-1',
    frame => {
      frames.push(frame);
      if (frame.progress) sawFirstProgress.resolve();
    },
  );

  let holdDone!: () => void;
  const holdMove = new Promise<void>(resolve => { holdDone = resolve; });
  let pausedOnce = false;
  t.after(subscribeWorkspaceMigrationStartupProgress(progress => {
    if (!progress || pausedOnce) return;
    pausedOnce = true;
    void (async () => {
      try {
        captured.snapshot = await readHostWorkspaceMigration(
          { baseUrl, token: 'startup-token', instanceId: 'host-ws-1' },
          AbortSignal.timeout(10_000),
          (scope, instanceId) => scope.owner === OWNER && scope.realm === 'global' && scope.generation === 1 && instanceId === 'host-ws-1',
        );
        const ipcResponse = await fetch(
          `${baseUrl}/api/ipc/${encodeURIComponent('local-db:bots:workspace-migration:startup-progress')}`,
          {
            method: 'POST',
            headers: {
              authorization: 'Bearer startup-token',
              'x-cindy-host-instance': 'host-ws-1',
              'content-type': 'application/json',
            },
            body: JSON.stringify({ args: [] }),
          },
        );
        ipcReplyStatus = ipcResponse.status;
        await sawFirstProgress.promise;
      } finally {
        holdDone();
      }
    })();
  }));

  const originalOpen = fs.promises.open;
  t.mock.method(fs.promises, 'open', async (...args: Parameters<typeof originalOpen>) => {
    if (getWorkspaceMigrationStartupProgress(ownerRoot)) await holdMove;
    return originalOpen(...args);
  });

  const layout = hostRuntimeLayout();
  const opened = await projection.open(
    { owner: OWNER, realm: 'global', generation: 1, ownerRoot },
    () => true,
    () => openOwnerDatabase({
      userDataDir: profile,
      ownerId: OWNER,
      isPackaged: false,
      drizzleDir: layout.drizzleDir,
      sqliteVecExtPath: process.env.CINDY_HOST_SQLITE_VEC_PATH?.trim() || layout.sqliteVecPath,
    }),
  );
  opened.db.close();
  t.mock.restoreAll();
  settled = true;
  projection.finish();
  await observer;

  assert.ok(captured.snapshot !== null);
  assert.equal(captured.snapshot.currentIndex, 1);
  assert.equal(captured.snapshot.totalCount, 1);
  assert.ok(frames.some(frame => frame.progress !== null && frame.progress.requestId === captured.snapshot!.requestId));
  assert.equal(frames.at(-1)?.done, true);
  assert.equal(ipcReplyStatus, 409);
  assert.equal(projection.workspaceBindingCount, 0);
  assert.equal(fs.readFileSync(path.join(source, 'keep.txt'), 'utf8'), 'workspace-migration-payload\n');
  assert.equal(fs.realpathSync(source), fs.realpathSync(target));

  const lateSnapshot = await readHostWorkspaceMigration(
    { baseUrl, token: 'startup-token', instanceId: 'host-ws-1' },
    AbortSignal.timeout(5_000),
    () => true,
  );
  assert.equal(lateSnapshot, null);
});

test('local-mode workspace migration progress isolates unrelated jobs, rejects bad proofs, and keeps DB migration settled', async context => {
  const t = lifoCleanup(context);
  const projection = createMigrationProgress();
  const server = createHostServer({
    service: {},
    token: 'local-token',
    instanceId: 'host-local',
    migrationProgress: projection,
    isStartupSettled: () => false,
    isOwnerReady: () => false,
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => {
    projection.finish();
    server.closeAllConnections();
    server.close();
  });
  const baseUrl = `http://127.0.0.1:${(server.address() as AddressInfo).port}`;

  const stopped = Promise.withResolvers<void>();
  let job!: ReturnType<typeof beginWorkspaceMigrationStartupProgress>;
  const ownerRoot = path.join(os.tmpdir(), 'ws-local-owner-root');
  const opening = projection.open(
    { owner: 'local', realm: null, generation: 2, ownerRoot },
    () => true,
    () => {
      job = beginWorkspaceMigrationStartupProgress('req-local-1', 1, Date.now, ownerRoot);
      job.update({ phase: 'copying', progress: 45, copiedBytes: 450, totalBytes: 1000 });
      return stopped.promise;
    },
  );
  t.after(() => {
    job?.finish();
    stopped.resolve();
  });

  const challenge = randomUUID();
  const headers = {
    authorization: 'Bearer local-token',
    'x-cindy-host-instance': 'host-local',
    [route.challenge]: challenge,
  };
  const dbBind = await fetch(baseUrl + dbRoute.bind, {
    method: 'POST',
    headers: {
      authorization: 'Bearer local-token',
      'x-cindy-host-instance': 'host-local',
      [dbRoute.challenge]: randomUUID(),
    },
  });
  assert.equal(dbBind.status, 204);

  const bound = await fetch(baseUrl + route.bind, { method: 'POST', headers });
  assert.equal(bound.status, 200);
  const binding = await bound.json() as { handle: string; owner: string; realm: string | null; generation: number };
  assert.equal(binding.owner, 'local');
  assert.equal(binding.realm, null);
  assert.equal(binding.generation, 2);

  const wrongChallenge = await fetch(baseUrl + route.path, {
    method: 'POST',
    headers: {
      authorization: 'Bearer local-token',
      'x-cindy-host-instance': 'host-local',
      [route.challenge]: randomUUID(),
      [route.header]: binding.handle,
    },
  });
  assert.equal(wrongChallenge.status, 403);

  const validRead = await fetch(baseUrl + route.path, {
    method: 'POST',
    headers: { ...headers, [route.header]: binding.handle },
  });
  assert.equal(validRead.status, 200);
  const validBody = await validRead.json() as { progress: WorkspaceMigrationStartupProgress | null };
  assert.equal(validBody.progress?.requestId, 'req-local-1');
  assert.equal(validBody.progress?.progress, 45);

  const unrelated = beginWorkspaceMigrationStartupProgress('req-unrelated', 1, Date.now, path.join(os.tmpdir(), 'other-owner'));
  try {
    const isolated = await fetch(baseUrl + route.path, {
      method: 'POST',
      headers: { ...headers, [route.header]: binding.handle },
    });
    const isolatedBody = await isolated.json() as { progress: WorkspaceMigrationStartupProgress | null };
    assert.equal(isolatedBody.progress, null);
  } finally {
    unrelated.finish();
  }

  const prevAuth = delegatedHostAuth.state;
  t.after(() => { delegatedHostAuth.state = prevAuth; });
  delegatedHostAuth.state = {
    authenticated: false,
    isAuthenticated: false,
    user: null,
    realm: null,
    owner: 'local',
    dataOwnerId: 'local',
    mode: 'local',
    canEnterApp: true,
    ownerGeneration: 2,
    isCanary: false,
    deviceId: 'dev-1',
    hasAccountDeletionReceipt: false,
    accountDeletionRestored: false,
    credentialStoreUnavailable: false,
  } as never;
  assert.equal(readDelegatedWorkspaceMigrationScope({ owner: 'local', realm: null, generation: 2 }, 'host-local'), true);
  assert.equal(readDelegatedWorkspaceMigrationScope({ owner: 'other', realm: null, generation: 2 }, 'host-local'), false);
  assert.equal(readDelegatedWorkspaceMigrationScope({ owner: 'local', realm: 'global', generation: 2 }, 'host-local'), false);

  job.finish();
  stopped.resolve();
  await opening;
  assert.equal(projection.workspaceBindingCount, 0);
});

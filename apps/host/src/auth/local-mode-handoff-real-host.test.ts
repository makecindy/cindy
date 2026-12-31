import assert from 'node:assert/strict';
import { spawn, type ChildProcess } from 'node:child_process';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath, pathToFileURL } from 'node:url';
import { ownerScopedPath } from '../../../desktop/src/main/dataOwnerPath.js';
import { createBetterSqliteDatabase } from '../../../desktop/src/main/localDb/betterSqliteFactory.js';
import { openOwnerDatabase } from '../../../desktop/src/main/localDb/startupCore.js';
import {
  LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX,
  localProfileDatabasePath,
} from '../../../desktop/src/main/localProfileDataMigration.js';
import { LOCAL_PROFILE_DATA_OWNER_ID } from '../../../desktop/src/main/profile/profileRegistryModel.js';
import {
  findHostIpcEntry,
  HOST_IPC_CONTRACT_HEADER,
  hostIpcFingerprint,
  hostIpcPath,
} from '@cindy/maker-shared/host-ipc-registry';
import { hostRuntimeLayout } from '../runtime-layout.mjs';
import { readHostEndpoint, readHostProcessStatus, requestHostStop } from '../control.mjs';

const hostDir = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '../..');
const handoffLoader = path.resolve(hostDir, 'src/test-support/real-host-local-handoff-loader.ts');
const layout = hostRuntimeLayout();

interface SpawnedRealHost {
  child: ChildProcess;
  exited: Promise<unknown[]>;
  baseUrl: string;
  instanceId: string;
  token: string;
  stop: () => Promise<void>;
  getLogs: () => string;
}

async function seedDesktopLocalProfile(profileDir: string): Promise<void> {
  const localOwnerDir = ownerScopedPath(profileDir, LOCAL_PROFILE_DATA_OWNER_ID);
  fs.mkdirSync(path.join(localOwnerDir, 'user-memory'), { recursive: true, mode: 0o700 });
  fs.mkdirSync(path.join(localOwnerDir, 'bots', 'bot-local-1'), { recursive: true, mode: 0o700 });

  const opened = await openOwnerDatabase({
    userDataDir: profileDir,
    ownerId: LOCAL_PROFILE_DATA_OWNER_ID,
    isPackaged: false,
    drizzleDir: layout.drizzleDir,
    sqliteVecExtPath: layout.sqliteVecPath,
  });
  try {
    const now = Date.now();
    opened.db
      .prepare(
        `INSERT OR REPLACE INTO sessions (id, title, user_send_at, created_at, updated_at) VALUES (?, ?, ?, ?, ?)`,
      )
      .run('sess-local-handoff-1', 'Local Mode Task Before Cloud Login', now, now, now);
    opened.db
      .prepare(`INSERT OR REPLACE INTO recent_workdirs (path, last_used_at) VALUES (?, ?)`)
      .run('/tmp/local-handoff-project', now);
    opened.db
      .prepare(
        `INSERT OR REPLACE INTO bot_profiles (id, display_name, created_at, updated_at) VALUES (?, ?, ?, ?)`,
      )
      .run('bot-local-1', 'LocalBuddy', now, now);
  } finally {
    opened.db.close();
  }

  fs.writeFileSync(
    path.join(localOwnerDir, 'memory-settings.json'),
    JSON.stringify({ maker: true, claudeCode: false, codex: true }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(localOwnerDir, 'user-memory', 'note.md'),
    '# Local Note\nCarry over to cloud\n',
    'utf8',
  );
  fs.writeFileSync(
    path.join(localOwnerDir, 'sidebar-settings.json'),
    JSON.stringify({ collapsed: true }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(localOwnerDir, 'bots', 'bot-local-1', 'config.json'),
    JSON.stringify({ id: 'bot-local-1', name: 'LocalBuddy' }),
    'utf8',
  );
  fs.writeFileSync(
    path.join(profileDir, 'app-session.json'),
    JSON.stringify({ activeMode: 'local' }),
    { mode: 0o600 },
  );
}

async function launchRealHost(
  profileDir: string,
  cloudOwnerId: string,
  deviceId: string,
): Promise<SpawnedRealHost> {
  const homeDir = path.join(profileDir, 'home');
  const appDataDir = path.dirname(path.dirname(profileDir));
  const importSource = path.join(appDataDir, 'legacy-import');
  const endpointsDir = path.join(profileDir, 'endpoints');
  fs.mkdirSync(homeDir, { recursive: true, mode: 0o700 });
  fs.mkdirSync(importSource, { recursive: true, mode: 0o700 });
  fs.mkdirSync(endpointsDir, { recursive: true, mode: 0o700 });
  fs.writeFileSync(
    path.join(endpointsDir, 'endpoint.global.json'),
    JSON.stringify({
      authApiBaseUrl: 'https://fixture.invalid',
      modelAccessApiBaseUrl: 'https://fixture.invalid',
      deviceLinkApiBaseUrl: 'https://fixture.invalid',
    }),
    { mode: 0o600 },
  );

  const env: NodeJS.ProcessEnv = {
    ...process.env,
    HOME: homeDir,
    USERPROFILE: homeDir,
    LOCALAPPDATA: path.join(homeDir, 'AppData', 'Local'),
    APPDATA: path.join(homeDir, 'AppData', 'Roaming'),
    XDG_CONFIG_HOME: path.join(homeDir, 'config'),
    XDG_CACHE_HOME: path.join(homeDir, 'cache'),
    XDG_DATA_HOME: path.join(homeDir, 'data'),
    CINDY_HOST_DATA_DIR: profileDir,
    CINDY_HOST_APP_DATA_DIR: appDataDir,
    CINDY_HOST_ENDPOINT_DIR: endpointsDir,
    CINDY_TEST_MAINT_IMPORT_SOURCE: importSource,
    CINDY_HOST_KEYRING_APPLICATION: `cindy-local-handoff-${randomUUID()}`,
    CINDY_HOST_PORT: '0',
    CINDY_HOST_REGION: 'global',
    CINDY_TEST_CLOUD_OWNER_ID: cloudOwnerId,
    XDT_DEVICE_ID_OVERRIDE: deviceId,
    XDT_DISABLE_MODELS_FETCH: '1',
    GIT_NO_LAZY_FETCH: '1',
  };
  for (const key of ['CINDY_HOST_OWNER', 'CINDY_HOST_OWNER_KEY', 'NODE_OPTIONS', 'NODE_PATH']) {
    delete env[key];
  }

  const child = spawn(
    process.execPath,
    [
      '--import',
      'tsx',
      '--import',
      './src/loaders/register-raw.mjs',
      '--import',
      pathToFileURL(handoffLoader).href,
      'src/main.ts',
      'serve',
    ],
    { cwd: hostDir, env, stdio: ['ignore', 'pipe', 'pipe'] },
  );
  let logs = '';
  child.stdout?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-12000);
  });
  child.stderr?.on('data', (chunk: Buffer) => {
    logs = (logs + chunk.toString('utf8')).slice(-12000);
  });

  const exited = once(child, 'exit');
  exited.catch(() => undefined);

  const stop = async () => {
    if (child.exitCode !== null || child.signalCode !== null) return;
    // real-wait: bounded SIGKILL fallback if real Host child ignores graceful stop
    const forceKillTimer = setTimeout(() => {
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
    }, 4_000);
    forceKillTimer.unref?.();
    try {
      await Promise.race([
        requestHostStop(profileDir).catch(() => {
          if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
        }),
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bounded grace period for HTTP stop before sending SIGTERM
          const tmr = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
            resolve();
          }, 2_000);
          tmr.unref?.();
        }),
      ]);
      if (child.exitCode === null && child.signalCode === null) child.kill('SIGTERM');
      await Promise.race([
        exited,
        new Promise<void>((resolve) => {
          // real-wait: bounded wait for child exit after SIGTERM/SIGKILL
          const tmr = setTimeout(() => {
            if (child.exitCode === null && child.signalCode === null) child.kill('SIGKILL');
            resolve();
          }, 5_000);
          tmr.unref?.();
        }),
      ]);
    } finally {
      clearTimeout(forceKillTimer);
      child.stdout?.destroy();
      child.stderr?.destroy();
      child.unref();
    }
  };

  try {
    await new Promise<void>((resolve, reject) => {
      // real-wait: bounded startup timeout waiting for real Host process stdout listening event
      const timer = setTimeout(() => {
        reject(new Error(`Host did not listen within timeout:\n${logs}`));
      }, 180_000);
      timer.unref?.();
      const onData = () => {
        if (logs.includes('cindy-host listening on ')) {
          clearTimeout(timer);
          child.stdout?.off('data', onData);
          resolve();
        }
      };
      child.stdout?.on('data', onData);
      child.once('exit', (code, signal) => {
        clearTimeout(timer);
        reject(new Error(`Host exited before listening (code=${code} signal=${signal}):\n${logs}`));
      });
    });
  } catch (error) {
    await stop();
    throw error;
  }

  const endpoint = readHostEndpoint(profileDir);
  assert.ok(endpoint?.baseUrl && endpoint.instanceId, `Host endpoint missing:\n${logs}`);
  const token = fs.readFileSync(path.join(profileDir, 'host-api-token'), 'utf8').trim();
  return { child, exited, baseUrl: endpoint.baseUrl, instanceId: endpoint.instanceId, token, stop, getLogs: () => logs };
}

async function waitForReadyOwner(
  profileDir: string,
  instanceId: string,
  expectedOwner: string,
  getLogs: () => string,
): Promise<void> {
  const deadline = Date.now() + 60_000;
  let lastStatus: unknown = null;
  while (Date.now() < deadline) {
    const status = await readHostProcessStatus(profileDir);
    lastStatus = status;
    if (
      status.running === true &&
      'instanceId' in status &&
      status.instanceId === instanceId &&
      status.runtime?.state === 'ready' &&
      status.runtime?.owner === expectedOwner
    ) {
      return;
    }
    if (status.running === true && 'runtime' in status && status.runtime?.state === 'error') {
      assert.fail(`Host entered error state (${status.runtime.detail}):\n${getLogs()}`);
    }
    await new Promise<void>((resolve) => setTimeout(resolve, 5));
  }
  assert.fail(
    `Timed out waiting for Host ready owner=${expectedOwner} (lastStatus=${JSON.stringify(lastStatus)}):\n${getLogs()}`,
  );
}

async function postJson(
  host: SpawnedRealHost,
  pathname: string,
  body: unknown,
  extraHeaders: Record<string, string> = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  const res = await fetch(`${host.baseUrl}${pathname}`, {
    method: 'POST',
    headers: {
      authorization: `Bearer ${host.token}`,
      'x-cindy-host-instance': host.instanceId,
      'content-type': 'application/json',
      ...extraHeaders,
    },
    body: JSON.stringify(body),
  });
  return { status: res.status, body: (await res.json()) as Record<string, unknown> };
}

test('real Host boots local mode, adopts local DB + owner files on cloud login, persists cloud mode across restart', {
  timeout: 480_000,
}, async (t) => {
  const root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-real-host-local-handoff-'));
  const profileDir = path.join(root, 'appData', 'CindyHost', 'global');
  fs.mkdirSync(profileDir, { recursive: true, mode: 0o700 });
  const cloudOwnerId = 'cloud-user-real-1';
  const deviceId = `local-handoff-dev-${randomUUID()}`;
  let firstHost: SpawnedRealHost | undefined;
  let restartedHost: SpawnedRealHost | undefined;
  t.after(async () => {
    await restartedHost?.stop();
    await firstHost?.stop();
    fs.rmSync(root, { recursive: true, force: true });
  });

  await seedDesktopLocalProfile(profileDir);

  firstHost = await launchRealHost(profileDir, cloudOwnerId, deviceId);
  await waitForReadyOwner(profileDir, firstHost.instanceId, LOCAL_PROFILE_DATA_OWNER_ID, firstHost.getLogs);

  const localRefresh = await postJson(firstHost, '/api/auth/refresh', {});
  assert.equal(localRefresh.status, 200);
  assert.equal(localRefresh.body.mode, 'local');
  assert.equal(localRefresh.body.dataOwnerId, LOCAL_PROFILE_DATA_OWNER_ID);
  assert.equal(localRefresh.body.canEnterApp, true);
  assert.equal(localRefresh.body.isAuthenticated, false);

  const getManyEntry = findHostIpcEntry('local-db:sessions:get-many');
  assert.ok(getManyEntry, 'expected local-db:sessions:get-many in host IPC registry');
  const getManyFingerprint = hostIpcFingerprint(getManyEntry);

  const localSessions = await postJson(
    firstHost,
    hostIpcPath('local-db:sessions:get-many'),
    {
      args: [['sess-local-handoff-1']],
      owner: {
        dataOwnerId: LOCAL_PROFILE_DATA_OWNER_ID,
        ownerGeneration: localRefresh.body.ownerGeneration,
      },
    },
    { [HOST_IPC_CONTRACT_HEADER]: getManyFingerprint },
  );
  assert.equal(localSessions.status, 200, JSON.stringify(localSessions.body));
  const localResult = localSessions.body.result as Array<{ id: string; title?: string }>;
  assert.equal(
    localResult.find((s) => s.id === 'sess-local-handoff-1')?.title,
    'Local Mode Task Before Cloud Login',
  );

  const begin = await postJson(firstHost, '/api/auth/accounts/add/begin', {});
  assert.equal(begin.status, 200, JSON.stringify(begin.body));

  const reqCode = await postJson(firstHost, '/api/auth/accounts/add/action', {
    action: { type: 'request-code', kind: 'email', identifier: 'local-handoff@example.test' },
  });
  assert.equal(reqCode.status, 200, JSON.stringify(reqCode.body));

  const verified = await postJson(firstHost, '/api/auth/accounts/add/action', {
    action: { type: 'verify-code', kind: 'email', identifier: 'local-handoff@example.test', code: '123456' },
  });
  assert.equal(verified.status, 200, JSON.stringify(verified.body));

  const offer = await postJson(firstHost, '/api/local-db/ensure-ready', { userId: cloudOwnerId });
  assert.equal(offer.status, 200, JSON.stringify(offer.body));
  assert.equal(offer.body.ready, false, JSON.stringify(offer.body));
  const counts = (offer.body.guestAdoption as { counts?: Record<string, number> } | undefined)?.counts;
  assert.ok(counts && counts.tasks >= 1 && counts.memory >= 1 && counts.partners >= 1, JSON.stringify(offer.body));
  assert.equal(
    fs.existsSync(path.join(profileDir, `cindy-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`)),
    false,
  );

  const accepted = await postJson(firstHost, '/api/local-db/ensure-ready', {
    userId: cloudOwnerId,
    guestAdoption: {
      accept: true,
      selection: {
        tasks: true,
        projects: true,
        schedules: true,
        memory: true,
        partners: true,
        customProviders: true,
        nativeSubscriptions: true,
      },
    },
  });
  assert.equal(accepted.status, 200, JSON.stringify(accepted.body));
  assert.deepEqual(accepted.body, { ready: true });

  await waitForReadyOwner(profileDir, firstHost.instanceId, cloudOwnerId, firstHost.getLogs);

  const cloudRefresh = await postJson(firstHost, '/api/auth/refresh', {});
  assert.equal(cloudRefresh.status, 200);
  assert.equal(cloudRefresh.body.mode, 'cloud');
  assert.equal(cloudRefresh.body.dataOwnerId, cloudOwnerId);
  assert.equal(cloudRefresh.body.isAuthenticated, true);

  const adoptedSessions = await postJson(
    firstHost,
    hostIpcPath('local-db:sessions:get-many'),
    {
      args: [['sess-local-handoff-1']],
      owner: {
        dataOwnerId: cloudOwnerId,
        ownerGeneration: cloudRefresh.body.ownerGeneration,
      },
    },
    { [HOST_IPC_CONTRACT_HEADER]: getManyFingerprint },
  );
  assert.equal(adoptedSessions.status, 200, JSON.stringify(adoptedSessions.body));
  const adoptedResult = adoptedSessions.body.result as Array<{ id: string; title?: string }>;
  assert.equal(
    adoptedResult.find((s) => s.id === 'sess-local-handoff-1')?.title,
    'Local Mode Task Before Cloud Login',
  );

  assert.equal(
    fs.readFileSync(ownerScopedPath(profileDir, cloudOwnerId, 'user-memory', 'note.md'), 'utf8'),
    '# Local Note\nCarry over to cloud\n',
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, cloudOwnerId, 'memory-settings.json'), 'utf8')),
    { maker: true, claudeCode: false, codex: true },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, cloudOwnerId, 'sidebar-settings.json'), 'utf8')),
    { collapsed: true },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(ownerScopedPath(profileDir, cloudOwnerId, 'bots', 'bot-local-1', 'config.json'), 'utf8')),
    { id: 'bot-local-1', name: 'LocalBuddy' },
  );
  assert.deepEqual(
    JSON.parse(fs.readFileSync(path.join(profileDir, 'app-session.json'), 'utf8')),
    { activeMode: 'cloud' },
  );
  assert.equal(
    JSON.parse(
      fs.readFileSync(
        path.join(profileDir, `cindy-${LOCAL_PROFILE_DATA_OWNER_ID}${LOCAL_PROFILE_MIGRATION_MARKER_SUFFIX}`),
        'utf8',
      ),
    ).ownerId,
    cloudOwnerId,
  );

  await firstHost.stop();

  restartedHost = await launchRealHost(profileDir, cloudOwnerId, deviceId);
  await waitForReadyOwner(profileDir, restartedHost.instanceId, cloudOwnerId, restartedHost.getLogs);

  const afterRestartRefresh = await postJson(restartedHost, '/api/auth/refresh', {});
  assert.equal(afterRestartRefresh.body.mode, 'cloud');
  assert.equal(afterRestartRefresh.body.dataOwnerId, cloudOwnerId);
  assert.equal(afterRestartRefresh.body.isAuthenticated, true);

  const afterRestartSessions = await postJson(
    restartedHost,
    hostIpcPath('local-db:sessions:get-many'),
    {
      args: [['sess-local-handoff-1']],
      owner: {
        dataOwnerId: cloudOwnerId,
        ownerGeneration: afterRestartRefresh.body.ownerGeneration,
      },
    },
    { [HOST_IPC_CONTRACT_HEADER]: getManyFingerprint },
  );
  assert.equal(afterRestartSessions.status, 200, JSON.stringify(afterRestartSessions.body));
  const afterRestartResult = afterRestartSessions.body.result as Array<{ id: string; title?: string }>;
  assert.equal(
    afterRestartResult.find((s) => s.id === 'sess-local-handoff-1')?.title,
    'Local Mode Task Before Cloud Login',
  );

  await restartedHost.stop();

  const cloudDbPath = localProfileDatabasePath({ userDataDir: profileDir, dbFilePrefix: 'cindy' }, cloudOwnerId);
  const verifyDb = createBetterSqliteDatabase(cloudDbPath, { readonly: true, fileMustExist: true });
  try {
    const count = verifyDb.prepare(`SELECT COUNT(*) AS cnt FROM sessions WHERE id = 'sess-local-handoff-1'`).get() as {
      cnt: number;
    };
    assert.equal(count.cnt, 1);
  } finally {
    verifyDb.close();
  }
});

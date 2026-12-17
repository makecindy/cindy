import test from 'node:test';
import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { getTableColumns, getTableName } from 'drizzle-orm';
import WebSocket from 'ws';
import {
  DeviceLinkClient,
  DL_SUBSCRIBE_CHANNEL,
  GIT_REVIEW_REMOTE_OP_CHANNEL,
  PROTOCOL_VERSION,
  sharedTaskGuestPeer,
} from '@cindy/device-link';
import { createHostDeviceLink } from './device-link.ts';
import {
  createHostNodeGitWatchSubscribe,
  registerHostDeviceLinkGitOps,
} from './device-link-git-ops.ts';
import { createInvokeRegistry } from '../../desktop/src/main/device-link/invokeRegistryCore.ts';
import { runDeviceLinkInvokeContext } from '../../desktop/src/main/device-link/invoke-context.ts';
import { createHostWorktreeLifecycle } from './agent/worktree-lifecycle.ts';
import { releaseFailure } from './agent/profile-hold.ts';
import { configureHostOwner } from './agent/claude-auth.mjs';
import { createEventHub } from './events.mjs';
import { startClassicDeviceLinkRelay } from './test-support/classic-device-link-relay.mjs';
import { configureAppDataDir } from '../../desktop/src/main/userDataPath.ts';
import { commitVolatileAppSession } from '../../desktop/src/main/appSessionState.ts';
import { createDbClientForHandle } from '../../desktop/src/main/localDb/client/createDbClientForHandle.ts';
import { clearCurrentDbClient, setCurrentDbClient } from '../../desktop/src/main/localDb/client/current.ts';
import { botProfiles, botSessionLinks, messages, sessions } from '../../desktop/src/main/localDb/schema.ts';

const waitFor = async (condition, label = 'condition') => {
  const deadline = Date.now() + 5_000;
  while (!condition()) {
    if (Date.now() > deadline) throw new Error(`Timed out waiting for ${label}`);
    // real-wait: poll loopback WebSocket relay frames and OS fs.watch delivery
    await new Promise((resolve) => setTimeout(resolve, 15));
  }
};

function runGit(cwd, args, gitGlobalConfig) {
  return execFileSync('git', args, {
    cwd,
    encoding: 'utf8',
    env: {
      ...process.env,
      GIT_CONFIG_GLOBAL: gitGlobalConfig,
      GIT_CONFIG_NOSYSTEM: '1',
      GIT_AUTHOR_NAME: 'Host Test',
      GIT_AUTHOR_EMAIL: 'host@example.invalid',
      GIT_COMMITTER_NAME: 'Host Test',
      GIT_COMMITTER_EMAIL: 'host@example.invalid',
    },
  });
}

function createTempGitFixture(rootDir) {
  const gitGlobalConfig = path.join(rootDir, 'git-global-config');
  fs.writeFileSync(gitGlobalConfig, '');
  const repoDir = path.join(rootDir, 'repo');
  fs.mkdirSync(repoDir, { recursive: true });
  runGit(repoDir, ['init', '-b', 'main'], gitGlobalConfig);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line 1\n');
  runGit(repoDir, ['add', 'hello.txt'], gitGlobalConfig);
  runGit(repoDir, ['commit', '-m', 'initial commit'], gitGlobalConfig);
  fs.writeFileSync(path.join(repoDir, 'hello.txt'), 'line 1\nline 2\n');
  return {
    repoDir: fs.realpathSync(repoDir),
    nonGitDir: fs.realpathSync(fs.mkdtempSync(path.join(rootDir, 'plain-'))),
    gitGlobalConfig,
  };
}

function createInMemoryDb(rows) {
  const sqlite = new Database(':memory:');
  sqlite.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  for (const table of [sessions, messages, botSessionLinks, botProfiles]) {
    const columns = Object.values(getTableColumns(table)).map(
      (column) => `"${column.name}" ${column.getSQLType()}`,
    );
    sqlite.exec(`CREATE TABLE "${getTableName(table)}" (${columns.join(',')})`);
  }
  const insertSession = sqlite.prepare(
    'INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,worktree_path,remote_host_id,workspace_kind,hidden_at,created_at,updated_at) VALUES (?,?,?,?,?,?,?,?,?,?,?,1,1)',
  );
  for (const row of rows) {
    insertSession.run(
      row.id,
      row.title ?? row.id,
      row.source ?? 'desktop',
      row.status ?? 'active',
      'pi',
      'fixture-model',
      row.workingDir ?? null,
      row.worktreePath ?? null,
      row.remoteHostId ?? null,
      'project',
      row.hiddenAt ?? null,
    );
  }
  const db = createDbClientForHandle({ db: sqlite, drizzle: drizzle(sqlite) });
  return { sqlite, db };
}

test('Node Host wires read-only git-review:remote-op and git-context watch/push/cleanup with profileHold enforcement', async (t) => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-ops-')));
  const profileDir = path.join(tempRoot, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.writeFileSync(
    path.join(profileDir, 'device-link-settings.json'),
    JSON.stringify({ remoteControlEnabled: true, revokedControllers: [] }),
  );
  const { repoDir, nonGitDir, gitGlobalConfig } = createTempGitFixture(tempRoot);
  const outsideRepo = path.join(tempRoot, 'outside-repo');
  fs.mkdirSync(outsideRepo);
  runGit(outsideRepo, ['init', '-b', 'secret-work'], gitGlobalConfig);
  fs.writeFileSync(path.join(outsideRepo, 'secret.txt'), 'secret\n');
  runGit(outsideRepo, ['add', '.'], gitGlobalConfig);
  runGit(outsideRepo, ['commit', '-m', 'secret'], gitGlobalConfig);
  fs.symlinkSync(outsideRepo, path.join(nonGitDir, 'escape'));
  const disguisedDir = path.join(tempRoot, 'disguised');
  fs.mkdirSync(disguisedDir);
  fs.writeFileSync(path.join(disguisedDir, '.git'), `gitdir: ${path.join(outsideRepo, '.git')}\n`);

  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'host-git-ops-owner' });
  commitVolatileAppSession('cloud', 'host-git-ops-owner', true);
  const { sqlite, db } = createInMemoryDb([
    { id: 'sess-local', workingDir: repoDir },
    { id: 'sess-plain', workingDir: nonGitDir },
    { id: 'sess-disguised', workingDir: disguisedDir },
    { id: 'sess-ssh', workingDir: '/srv/remote-repo', remoteHostId: 'ssh-host-1' },
  ]);
  setCurrentDbClient(db, 'host-git-ops-owner');

  const activeWatchers = new Map();
  let subscribeCalls = 0;
  let unsubscribeCalls = 0;
  const fakeWatchSubscribe = async (dir, _ignore, onEvents) => {
    subscribeCalls += 1;
    const key = path.resolve(dir);
    let closed = false;
    const entry = {
      dir: key,
      emit(filePath) {
        if (!closed) onEvents([{ path: filePath, type: 'update' }]);
      },
      isClosed: () => closed,
    };
    activeWatchers.set(key, entry);
    return {
      async unsubscribe() {
        if (closed) return;
        closed = true;
        unsubscribeCalls += 1;
        if (activeWatchers.get(key) === entry) activeWatchers.delete(key);
      },
    };
  };

  let held = null;
  const hub = createEventHub();
  const relay = await startClassicDeviceLinkRelay({
    devices: ['host', 'ctrl-a', 'ctrl-b'],
  });
  const clients = [];
  let host;

  t.after(async () => {
    clients.forEach((c) => c.stop());
    await host?.stop();
    await relay.close();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  const worktree = createHostWorktreeLifecycle(profileDir);
  host = createHostDeviceLink({
    profileDir,
    worktree,
    version: 'test',
    gitContextWatchSubscribe: fakeWatchSubscribe,
    gitContextUnwatchGraceMs: 0,
    profileHold: () => held,
    getWsUrl: () => relay.url,
    getToken: async () => 'synthetic-host',
    canRegister: () => true,
    invoke: async () => ({ status: 200, body: {} }),
    isBusyForProjectArchive: () => false,
    sessionInTurn: () => false,
    onProjectTaskStatus: () => {},
    preparePiSkillRuntime: async () => {},
    createRuntimeSession: async () => ({}),
    closeRuntimeSession: async () => {},
    send: async () => ({}),
    assertRemoteInputControlBoundary: async () => ({
      expectedClearBoundaryMs: null,
      expectedInputGeneration: 0,
    }),
    setExtraDirs: async () => [],
    isSessionClaimed: async () => false,
    subscribe: (listener) => hub.subscribe(listener),
    disableShareAvailability: async () => {},
    createWebSocket: (wsUrl, headers) => new WebSocket(wsUrl, { headers }),
  });

  const openController = async (deviceId) => {
    const pushes = [];
    const client = new DeviceLinkClient({
      getWsUrl: () => relay.url,
      getToken: async () => `synthetic-${deviceId}`,
      getHello: () => ({
        platform: 'darwin',
        deviceName: deviceId,
        appVersion: 'test',
        remoteControlEnabled: false,
      }),
      createWebSocket: (wsUrl, headers) => new WebSocket(wsUrl, { headers }),
    });
    client.onFrame((env) => {
      if (env.kind === 'push' && env.src === 'host') {
        pushes.push({ channel: env.payload.channel, payload: env.payload.payload });
      }
    });
    clients.push(client);
    client.start();
    await waitFor(() => client.getStatus() === 'online', `${deviceId} online`);
    const accept = await client.openLink('host', {
      controllerName: deviceId,
      protocolVersion: PROTOCOL_VERSION,
      appVersion: 'test',
    });
    assert.equal(accept.appVersion, 'test', JSON.stringify(accept));
    const sub = await client.invoke('host', {
      channel: DL_SUBSCRIBE_CHANNEL,
      args: [{ topics: ['sessions'] }],
    });
    assert.equal(sub.ok, true, JSON.stringify(sub));
    return { client, pushes };
  };

  await waitFor(() => host.state().status === 'online', 'host online');
  const ctrlA = await openController('ctrl-a');
  const ctrlB = await openController('ctrl-b');

  const summaryRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'summary', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(summaryRes.ok, true, JSON.stringify(summaryRes));
  assert.equal(summaryRes.result.ok, true, JSON.stringify(summaryRes.result));
  assert.equal(summaryRes.result.result.dirty, true);
  assert.equal(summaryRes.result.result.unstagedFiles, 1);

  const dataRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'get', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(dataRes.ok, true, JSON.stringify(dataRes));
  assert.equal(dataRes.result.ok, true, JSON.stringify(dataRes.result));
  assert.equal(dataRes.result.result.scope.branch, 'main');
  assert.equal(dataRes.result.result.diffs.unstaged[0].path, 'hello.txt');

  const fileDiffRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'file-diff', payload: { sessionId: 'sess-local', source: 'unstaged', path: 'hello.txt' } }],
  });
  assert.equal(fileDiffRes.ok, true, JSON.stringify(fileDiffRes));
  assert.equal(fileDiffRes.result.ok, true, JSON.stringify(fileDiffRes.result));
  assert.equal(fileDiffRes.result.result.diff.path, 'hello.txt');

  for (const writeOp of ['commit', 'stage-file', 'unstage-file', 'discard-file', 'push']) {
    const writeOpRes = await ctrlA.client.invoke('host', {
      channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
      args: [{ op: writeOp, payload: { sessionId: 'sess-local', message: 'nope' } }],
    });
    assert.equal(writeOpRes.ok, true);
    assert.deepEqual(writeOpRes.result, { ok: false, message: 'Unsupported Git review operation' });
  }

  const badPathRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'file-diff', payload: { sessionId: 'sess-local', source: 'unstaged', path: '../escape' } }],
  });
  assert.equal(badPathRes.ok, false);
  assert.match(badPathRes.error.message, /\[INVALID_PARAMS\]/);

  const sshReviewRes = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'summary', payload: { sessionId: 'sess-ssh' } }],
  });
  assert.equal(sshReviewRes.ok, true);
  assert.deepEqual(sshReviewRes.result, {
    ok: false,
    message: 'SSH workspace review is unavailable on the controlled device',
  });

  sqlite.prepare(
    "INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,workspace_kind,hidden_at,created_at,updated_at) VALUES ('sess-hidden','Hidden','desktop','active','pi','fixture-model',?,'project',123,1,1)",
  ).run(repoDir);
  sqlite.prepare(
    "INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,workspace_kind,created_at,updated_at) VALUES ('sess-bot','Bot','bot','active','pi','fixture-model',?,'project',1,1)",
  ).run(repoDir);
  sqlite.prepare("INSERT INTO bot_profiles(id,status,hidden_at) VALUES ('bot-1','archived',NULL)").run();
  sqlite.prepare("INSERT INTO bot_session_links(session_id,bot_id) VALUES ('sess-bot','bot-1')").run();
  for (const sessionId of ['sess-hidden', 'sess-bot']) {
    const res = await ctrlA.client.invoke('host', {
      channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
      args: [{ op: 'summary', payload: { sessionId } }],
    });
    assert.equal(res.ok, false, sessionId);
    assert.match(res.error.message, /\[NOT_FOUND\]/, sessionId);
  }

  const turnSetDir = path.join(profileDir, 'turn-change-sets', 'sess-local');
  fs.mkdirSync(turnSetDir, { recursive: true });
  sqlite.prepare("INSERT INTO messages(session_id,role,client_id,rewind_at) VALUES ('sess-local','user','anchor-1',NULL)").run();
  const turnEntries = [];
  for (const owner of ['host-git-ops-owner', 'foreign-account']) {
    const id = `turn-${owner}`;
    const files = [{ id: 'hello', path: 'hello.txt', oldPath: null, status: 'modified', additions: 1, deletions: 1 }];
    const record = {
      id,
      sessionId: 'sess-local',
      anchorClientId: 'anchor-1',
      provider: 'codex',
      providerTurnId: id,
      cwd: repoDir,
      state: 'complete',
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files,
    };
    turnEntries.push({
      ...record,
      workspaceState: 'applied',
      isReversible: false,
      fileCount: 1,
      additions: 1,
      deletions: 1,
    });
    const unifiedDiff = 'diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-line 1\n+' + owner + '\n';
    fs.writeFileSync(
      path.join(turnSetDir, `${id}.json`),
      JSON.stringify({ ...record, version: 1, dataOwnerId: owner, unifiedDiff }),
    );
  }
  fs.writeFileSync(path.join(turnSetDir, 'index.json'), JSON.stringify({ version: 3, entries: turnEntries }));
  const turnList = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'turn-list', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(turnList.ok, true, JSON.stringify(turnList));
  assert.equal(turnList.result.ok, true, JSON.stringify(turnList.result));
  assert.deepEqual(turnList.result.result.map((entry) => entry.id), ['turn-host-git-ops-owner']);
  const turnGet = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'turn-get', payload: { sessionId: 'sess-local', ids: ['turn-host-git-ops-owner', 'turn-foreign-account'] } }],
  });
  assert.equal(turnGet.ok, true, JSON.stringify(turnGet));
  assert.equal(turnGet.result.ok, true, JSON.stringify(turnGet.result));
  assert.deepEqual(turnGet.result.result.map((entry) => entry.id), ['turn-host-git-ops-owner']);

  const ctxGet = await ctrlA.client.invoke('host', {
    channel: 'git-context:get',
    args: [repoDir],
  });
  assert.equal(ctxGet.ok, true, JSON.stringify(ctxGet));
  assert.deepEqual(ctxGet.result, {
    workdir: path.resolve(repoDir),
    head: { kind: 'branch', branch: 'main', shortSha: null },
  });

  const ctxNonGit = await ctrlA.client.invoke('host', {
    channel: 'git-context:get',
    args: [nonGitDir],
  });
  assert.equal(ctxNonGit.ok, true);
  assert.deepEqual(ctxNonGit.result, { workdir: path.resolve(nonGitDir), head: null });

  const ctxSession = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'sess-local', workingDir: nonGitDir }],
  });
  assert.equal(ctxSession.ok, true, JSON.stringify(ctxSession));
  assert.deepEqual(ctxSession.result, {
    workdir: path.resolve(repoDir),
    head: { kind: 'branch', branch: 'main', shortSha: null },
    source: 'workingDir',
  });

  const ctxMissing = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'does-not-exist' }],
  });
  assert.equal(ctxMissing.ok, true);
  assert.deepEqual(ctxMissing.result, { workdir: null, head: null, source: null });

  const ctxSsh = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'sess-ssh' }],
  });
  assert.equal(ctxSsh.ok, true);
  assert.deepEqual(ctxSsh.result, { workdir: null, head: null, source: null });

  const ctxDisguised = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'sess-disguised' }],
  });
  assert.equal(ctxDisguised.ok, true, JSON.stringify(ctxDisguised));
  assert.equal(ctxDisguised.result.head, null);
  assert.notEqual(ctxDisguised.result.head?.branch, 'secret-work');

  for (const [label, target] of [
    ['outside', outsideRepo],
    ['symlink', path.join(nonGitDir, 'escape')],
    ['disguised', disguisedDir],
  ]) {
    const res = await ctrlA.client.invoke('host', {
      channel: 'git-context:get',
      args: [target],
    });
    assert.equal(res.ok, false, `git-context:get ${label}`);
    assert.match(res.error.message, /\[PERMISSION_DENIED\]/, `git-context:get ${label}`);
  }
  const relativeGet = await ctrlA.client.invoke('host', {
    channel: 'git-context:get',
    args: ['repo'],
  });
  assert.equal(relativeGet.ok, false);
  assert.match(relativeGet.error.message, /\[INVALID_PARAMS\]/);

  for (const [label, args] of [
    ['outside', [outsideRepo]],
    ['symlink', [path.join(nonGitDir, 'escape')]],
    ['disguised', [disguisedDir]],
  ]) {
    const res = await ctrlA.client.invoke('host', {
      channel: 'git-context:watch',
      args,
    });
    assert.equal(res.ok, false, `git-context:watch ${label}`);
    assert.match(res.error.message, /\[PERMISSION_DENIED\]/, `git-context:watch ${label}`);
  }
  const relativeWatch = await ctrlA.client.invoke('host', {
    channel: 'git-context:watch',
    args: ['repo'],
  });
  assert.equal(relativeWatch.ok, false);
  assert.match(relativeWatch.error.message, /\[INVALID_PARAMS\]/);

  assert.equal(
    (await ctrlA.client.invoke('host', { channel: 'git-context:watch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(
    (await ctrlB.client.invoke('host', { channel: 'git-context:watch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(subscribeCalls, 1);

  const gitDir = path.join(repoDir, '.git');
  const headPath = path.join(gitDir, 'HEAD');
  runGit(repoDir, ['checkout', '-b', 'feature/host-git'], gitGlobalConfig);
  activeWatchers.get(path.resolve(gitDir)).emit(headPath);

  await waitFor(
    () =>
      ctrlA.pushes.some(
        (p) =>
          p.channel === 'git-context:changed' &&
          p.payload?.workdir === path.resolve(repoDir) &&
          p.payload?.head?.branch === 'feature/host-git',
      ),
    'git-context:changed push to ctrl-a',
  );

  assert.equal(
    (await ctrlB.client.invoke('host', { channel: 'git-context:unwatch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(
    (await ctrlB.client.invoke('host', { channel: 'git-context:unwatch', args: [repoDir] })).ok,
    true,
  );
  assert.equal(unsubscribeCalls, 0);

  runGit(repoDir, ['checkout', 'main'], gitGlobalConfig);
  activeWatchers.get(path.resolve(gitDir)).emit(headPath);
  await waitFor(
    () =>
      ctrlA.pushes.some(
        (p) =>
          p.channel === 'git-context:changed' &&
          p.payload?.workdir === path.resolve(repoDir) &&
          p.payload?.head?.branch === 'main',
      ),
    'git-context:changed push back to main',
  );

  held = releaseFailure();

  const heldGitCtx = await ctrlA.client.invoke('host', {
    channel: 'git-context:get',
    args: [repoDir],
  });
  assert.equal(heldGitCtx.ok, true);
  assert.equal(heldGitCtx.result.head.branch, 'main');

  const heldGitCtxSession = await ctrlA.client.invoke('host', {
    channel: 'git-context:get-for-session',
    args: [{ sessionId: 'sess-local', workingDir: repoDir }],
  });
  assert.equal(heldGitCtxSession.ok, false);
  assert.match(heldGitCtxSession.error.message, /\[PRECONDITION_FAILED\]/);

  const heldReviewRefused = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'summary', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(heldReviewRefused.ok, false);
  assert.match(heldReviewRefused.error.message, /\[PRECONDITION_FAILED\]/);

  held = null;

  const summaryAfterRelease = await ctrlA.client.invoke('host', {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    args: [{ op: 'summary', payload: { sessionId: 'sess-local' } }],
  });
  assert.equal(summaryAfterRelease.ok, true);
  assert.equal(summaryAfterRelease.result.ok, true);
  assert.equal(summaryAfterRelease.result.result.dirty, true);

  assert.equal(unsubscribeCalls, 0);
  ctrlA.client.closeLink('host', 'transport-timeout');
  // real-wait: let the loopback WebSocket relay deliver transport-timeout and confirm no unsubscribe runs
  await new Promise((resolve) => setTimeout(resolve, 40));
  assert.equal(unsubscribeCalls, 0);

  ctrlA.client.closeLink('host', 'user');
  await waitFor(() => unsubscribeCalls === 1, 'permanent link-close unsubscribes git watcher');
  assert.equal(activeWatchers.size, 0);

  await host.stop();
  host = null;
});

test('createHostNodeGitWatchSubscribe observes HEAD updates and closes cleanly on unsubscribe', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-watch-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const headFile = path.join(dir, 'HEAD');
  fs.writeFileSync(headFile, 'ref: refs/heads/main\n');

  const subscribe = createHostNodeGitWatchSubscribe();
  const seen = [];
  const sub = await subscribe(
    dir,
    [],
    (events) => seen.push(...events.map((e) => path.resolve(e.path))),
    () => {},
  );
  t.after(() => sub.unsubscribe());

  // real-wait: allow the OS fs.watch backend (especially macOS FSEvents) to attach before mutating HEAD
  await new Promise((resolve) => setTimeout(resolve, 30));

  const headLock = path.join(dir, 'HEAD.lock');
  fs.writeFileSync(headLock, 'ref: refs/heads/feat/watch\n');
  fs.renameSync(headLock, headFile);
  await waitFor(() => seen.includes(path.resolve(headFile)), 'fs.watch HEAD event');
  await sub.unsubscribe();
  await sub.unsubscribe();
});

test('git-context watcher refcounts isolate consumers and release on controller disconnect and in-flight watch race', async (t) => {
  const dir = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-cleanup-')));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  const dotGit = path.join(dir, '.git');
  fs.mkdirSync(dotGit, { recursive: true });
  fs.writeFileSync(path.join(dotGit, 'HEAD'), 'ref: refs/heads/main\n');
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-refcount-')));
  const profileDir = path.join(tempRoot, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'host-git-refcount-owner' });
  commitVolatileAppSession('cloud', 'host-git-refcount-owner', true);
  const { sqlite, db } = createInMemoryDb([{ id: 'sess-refcount', workingDir: dir }]);
  setCurrentDbClient(db, 'host-git-refcount-owner');
  t.after(() => {
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  let releasePendingSubscribe;
  let notifySubscribeStarted;
  let blockNextSubscribe = false;
  let subscribes = 0;
  let unsubscribes = 0;
  const fakeSubscribe = async () => {
    subscribes += 1;
    if (blockNextSubscribe) {
      blockNextSubscribe = false;
      notifySubscribeStarted?.();
      await new Promise((resolve) => {
        releasePendingSubscribe = resolve;
      });
    }
    let closed = false;
    return {
      async unsubscribe() {
        if (closed) return;
        closed = true;
        unsubscribes += 1;
      },
    };
  };

  t.mock.timers.enable({ apis: ['setTimeout'] });
  let holdGeneration = 0;
  let holdGenerationSequence = null;
  const registry = createInvokeRegistry();
  const gitOps = registerHostDeviceLinkGitOps({
    registry,
    worktrees: { getForSession: async () => null },
    profileHoldGeneration: () => holdGenerationSequence
      ? (holdGenerationSequence.shift() ?? holdGeneration)
      : holdGeneration,
    dispatch: {
      captureInboundController: () => () => true,
      remoteInvokeEpoch: () => '1',
    },
    access: {
      isControllerAccessAllowed: () => true,
      deviceAccessGeneration: () => 0,
      remoteControlAccessGeneration: () => 0,
    },
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true }),
    controllerAllowed: () => true,
    assertCurrent: () => {},
    refuseWhileHeld: () => {},
    emitScoped: () => {},
    subscribeFn: fakeSubscribe,
  });
  t.after(() => gitOps.dispose());

  const asController = (controllerDeviceId, fn) =>
    runDeviceLinkInvokeContext(
      { controllerDeviceId, channel: 'git-context:watch', sharedTask: false },
      fn,
    );

  await assert.rejects(
    registry.dispatch('git-context:watch', [dir]),
    { code: 'PERMISSION_DENIED' },
  );
  await assert.rejects(
    registry.dispatch('git-context:unwatch', [dir]),
    { code: 'PERMISSION_DENIED' },
  );
  await assert.rejects(
    registry.dispatch(GIT_REVIEW_REMOTE_OP_CHANNEL, [{ op: 'summary', payload: { sessionId: 'sess-refcount' } }]),
    { code: 'PERMISSION_DENIED' },
  );

  await asController('ctrl-a', () => registry.dispatch('git-context:watch', [dir, 'tab-1']));
  await asController('ctrl-a', () => registry.dispatch('git-context:watch', [dir, 'tab-1']));
  await asController('ctrl-b', () => registry.dispatch('git-context:watch', [dir, 'tab-1']));
  assert.equal(subscribes, 1);

  await asController('ctrl-a', () => registry.dispatch('git-context:unwatch', [dir, 'tab-1']));
  await asController('ctrl-a', () => registry.dispatch('git-context:unwatch', [dir, 'tab-1']));
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(unsubscribes, 0);

  gitOps.releaseAllControllers((id) => id === 'ctrl-other');
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(unsubscribes, 1);

  blockNextSubscribe = true;
  const subscribeStarted = new Promise((resolve) => {
    notifySubscribeStarted = resolve;
  });
  const inflightWatchC = asController('ctrl-c', () => registry.dispatch('git-context:watch', [dir]));
  await subscribeStarted;
  const inflightWatchD = asController('ctrl-d', () => registry.dispatch('git-context:watch', [dir]));
  await Promise.resolve();
  gitOps.releaseController('ctrl-c');
  releasePendingSubscribe();
  await Promise.all([inflightWatchC, inflightWatchD]);
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(subscribes, 2);
  assert.equal(unsubscribes, 1, 'disconnecting ctrl-c mid-flight must not steal ctrl-d watch refcount');

  gitOps.releaseController('ctrl-d');
  t.mock.timers.tick(2_000);
  await Promise.resolve();
  assert.equal(unsubscribes, 2);

  for (let i = 0; i < 64; i += 1) {
    await asController('ctrl-limit', () => registry.dispatch('git-context:watch', [dir, `tab-${i}`]));
  }
  await assert.rejects(
    asController('ctrl-limit', () => registry.dispatch('git-context:watch', [dir, 'tab-64'])),
    { code: 'PRECONDITION_FAILED' },
  );

  holdGenerationSequence = [0, 1];
  await assert.rejects(
    asController('ctrl-hold', () => registry.dispatch('git-context:get-for-session', [{ sessionId: 'sess-refcount' }])),
    { code: 'PRECONDITION_FAILED' },
  );
  holdGenerationSequence = null;
  const sessionAfterHold = await asController('ctrl-hold', () =>
    registry.dispatch('git-context:get-for-session', [{ sessionId: 'sess-refcount' }]));
  assert.equal(sessionAfterHold.workdir, path.resolve(dir));
});


test('device-link git review enforces shared-task, owner and visibility gates through assembleDeviceGitReviewReads', async (t) => {
  const tempRoot = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-host-git-review-')));
  const profileDir = path.join(tempRoot, 'profile');
  fs.mkdirSync(profileDir, { recursive: true });
  const { repoDir } = createTempGitFixture(tempRoot);
  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId: 'review-owner' });
  commitVolatileAppSession('cloud', 'review-owner', true);
  const { sqlite, db } = createInMemoryDb([{ id: 'task', workingDir: repoDir }]);
  setCurrentDbClient(db, 'review-owner');
  let gitOps;
  t.after(async () => {
    await gitOps?.dispose();
    clearCurrentDbClient(db);
    sqlite.close();
    commitVolatileAppSession('signed-out', null, true);
    fs.rmSync(tempRoot, { recursive: true, force: true });
  });

  sqlite.prepare("INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,workspace_kind,hidden_at,created_at,updated_at) VALUES ('hidden-task','Hidden','desktop','active','pi','fixture-model',?,'project',123,1,1)").run(repoDir);
  sqlite.prepare("INSERT INTO sessions(id,title,source,status,agent_kind,model,working_dir,workspace_kind,created_at,updated_at) VALUES ('bot-task','Bot','bot','active','pi','fixture-model',?,'project',1,1)").run(repoDir);
  sqlite.prepare("INSERT INTO bot_profiles(id,status,hidden_at) VALUES ('bot-1','archived',NULL)").run();
  sqlite.prepare("INSERT INTO bot_session_links(session_id,bot_id) VALUES ('bot-task','bot-1')").run();
  sqlite.prepare("INSERT INTO messages(session_id,role,client_id,rewind_at) VALUES ('task','user','anchor-1',NULL)").run();

  const turnSetDir = path.join(profileDir, 'turn-change-sets', 'task');
  fs.mkdirSync(turnSetDir, { recursive: true });
  const turnEntries = [];
  for (const owner of ['review-owner', 'foreign-account']) {
    const id = `turn-${owner}`;
    const files = [{ id: 'hello', path: 'hello.txt', oldPath: null, status: 'modified', additions: 1, deletions: 1 }];
    const record = {
      id,
      sessionId: 'task',
      anchorClientId: 'anchor-1',
      provider: 'codex',
      providerTurnId: id,
      cwd: repoDir,
      state: 'complete',
      incompleteReasons: [],
      createdAt: 1,
      completedAt: 2,
      files,
    };
    turnEntries.push({
      ...record,
      workspaceState: 'applied',
      isReversible: false,
      fileCount: 1,
      additions: 1,
      deletions: 1,
    });
    const unifiedDiff = 'diff --git a/hello.txt b/hello.txt\n--- a/hello.txt\n+++ b/hello.txt\n@@ -1 +1 @@\n-line 1\n+' + owner + '\n';
    fs.writeFileSync(
      path.join(turnSetDir, `${id}.json`),
      JSON.stringify({ ...record, version: 1, dataOwnerId: owner, unifiedDiff }),
    );
  }
  fs.writeFileSync(path.join(turnSetDir, 'index.json'), JSON.stringify({ version: 3, entries: turnEntries }));

  const ownerPeer = 'owner-device';
  const guestPeer = sharedTaskGuestPeer('share', 'member', 'guest-device');
  const state = {
    allowed: true,
    enabled: true,
    deviceGeneration: 0,
    remoteGeneration: 0,
    shareCurrent: true,
    fileRead: true,
    connection: {},
    holdGeneration: 0,
    holdSequence: null,
  };
  const worktrees = { getForSession: async () => null };
  const registry = createInvokeRegistry();
  gitOps = registerHostDeviceLinkGitOps({
    registry,
    worktrees,
    getSshPool: () => null,
    dispatch: {
      captureInboundController: () => {
        const connection = state.connection;
        return () => state.connection === connection;
      },
      remoteInvokeEpoch: () => '1',
    },
    access: {
      isControllerAccessAllowed: () => state.allowed,
      deviceAccessGeneration: () => state.deviceGeneration,
      remoteControlAccessGeneration: () => state.remoteGeneration,
    },
    readDeviceLinkSettings: () => ({ remoteControlEnabled: state.enabled }),
    profileHoldGeneration: () => state.holdSequence
      ? (state.holdSequence.shift() ?? state.holdGeneration)
      : state.holdGeneration,
    controllerAllowed: (peer) => peer === ownerPeer && state.allowed,
    assertCurrent: () => {},
    refuseWhileHeld: () => {},
    emitScoped: () => {},
    subscribeFn: async () => ({ async unsubscribe() {} }),
  });

  const ownerOrigin = { controllerDeviceId: ownerPeer, channel: GIT_REVIEW_REMOTE_OP_CHANNEL };
  const sharedTask = {
    author: { sharedTaskId: 'share', sessionId: 'task', memberId: 'member', accountId: 'guest-account', displayName: 'Guest' },
    isCurrent: () => state.shareCurrent,
    authorize: (operation) => operation === 'file.read' && state.fileRead,
  };
  const guestOrigin = { ...ownerOrigin, controllerDeviceId: guestPeer, sharedTask };
  const invoke = (op, payload, origin = ownerOrigin) =>
    runDeviceLinkInvokeContext(
      origin,
      () => registry.dispatch(GIT_REVIEW_REMOTE_OP_CHANNEL, [{ op, payload }]),
    );

  const summary = await invoke('summary', { sessionId: 'task' });
  assert.equal(summary.ok, true, JSON.stringify(summary));
  assert.equal(summary.result.dirty, true);

  await assert.rejects(invoke('summary', { sessionId: 'hidden-task' }), { code: 'NOT_FOUND' });
  await assert.rejects(invoke('summary', { sessionId: 'bot-task' }), { code: 'NOT_FOUND' });

  const turnList = await invoke('turn-list', { sessionId: 'task' });
  assert.equal(turnList.ok, true, JSON.stringify(turnList));
  assert.deepEqual(turnList.result.map((entry) => entry.id), ['turn-review-owner']);
  const turnGet = await invoke('turn-get', { sessionId: 'task', ids: ['turn-review-owner', 'turn-foreign-account'] });
  assert.equal(turnGet.ok, true, JSON.stringify(turnGet));
  assert.deepEqual(turnGet.result.map((entry) => entry.id), ['turn-review-owner']);

  const guestDiff = await invoke('file-diff', { sessionId: 'task', source: 'unstaged', path: 'hello.txt' }, guestOrigin);
  assert.equal(guestDiff.ok, true, JSON.stringify(guestDiff));
  assert.equal(guestDiff.result.diff.path, 'hello.txt');
  await assert.rejects(invoke('summary', { sessionId: 'task' }, guestOrigin), { code: 'PERMISSION_DENIED' });
  await assert.rejects(
    invoke('file-diff', { sessionId: 'task', source: 'staged', path: 'hello.txt' }, { ...guestOrigin, sharedTask: undefined }),
    { code: 'PERMISSION_DENIED' },
  );

  state.fileRead = false;
  await assert.rejects(
    invoke('file-diff', { sessionId: 'task', source: 'unstaged', path: 'hello.txt' }, guestOrigin),
    { code: 'PERMISSION_DENIED' },
  );
  state.fileRead = true;
  state.shareCurrent = false;
  await assert.rejects(
    invoke('file-diff', { sessionId: 'task', source: 'unstaged', path: 'hello.txt' }, guestOrigin),
    { code: 'PERMISSION_DENIED' },
  );
  state.shareCurrent = true;
  state.enabled = false;
  await assert.rejects(invoke('summary', { sessionId: 'task' }), { code: 'PERMISSION_DENIED' });
  state.enabled = true;
  state.allowed = false;
  await assert.rejects(invoke('summary', { sessionId: 'task' }), { code: 'PERMISSION_DENIED' });
  state.allowed = true;

  state.holdSequence = [0, 1];
  await assert.rejects(invoke('summary', { sessionId: 'task' }), { code: 'PRECONDITION_FAILED' });
  state.holdSequence = null;

  worktrees.getForSession = async () => {
    state.deviceGeneration += 1;
    return null;
  };
  await assert.rejects(invoke('summary', { sessionId: 'task' }), { code: 'PERMISSION_DENIED' });
  worktrees.getForSession = async () => null;

  await assert.rejects(
    registry.dispatch(GIT_REVIEW_REMOTE_OP_CHANNEL, [{ op: 'summary', payload: { sessionId: 'task' } }]),
    { code: 'PERMISSION_DENIED' },
  );
});

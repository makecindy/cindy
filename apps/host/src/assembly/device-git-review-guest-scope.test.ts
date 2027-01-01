import assert from 'node:assert/strict';
import { execFileSync } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import { syncBuiltinESMExports } from 'node:module';
import os from 'node:os';
import path from 'node:path';
import { after, test, type TestContext } from 'node:test';
import { gunzipSync } from 'node:zlib';
import Database from 'better-sqlite3';
import { getTableColumns } from 'drizzle-orm';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { GIT_REVIEW_REMOTE_OP_CHANNEL, sharedTaskGuestPeer, type Envelope } from '@cindy/device-link';
import type { PeerLinks } from '@cindy/agent-net';
import {
  commitVolatileAppSession,
  dataOwnerStorageKey,
  ownerScopedUserDataPath,
} from '../../../desktop/src/main/appSessionState.js';
import {
  runDeviceLinkInvokeContext,
  type DeviceLinkInvokeContext,
} from '../../../desktop/src/main/device-link/invoke-context.js';
import { createInvokeRegistry } from '../../../desktop/src/main/device-link/invokeRegistryCore.js';
import { setSharedTaskDispatchHost } from '../../../desktop/src/main/device-link/sharedTaskDispatch.js';
import type { GitReviewRemoteOpResult } from '../../../desktop/src/main/git-review/reviewWriteCommandsCore.js';
import { createDbClientForHandle } from '../../../desktop/src/main/localDb/client/createDbClientForHandle.js';
import { clearCurrentDbClient, getCurrentDbClientSnapshot, setCurrentDbClient } from '../../../desktop/src/main/localDb/client/current.js';
import { sessions } from '../../../desktop/src/main/localDb/schema.js';
import { flushMainLogSync, getCurrentMainLogPath, initLogger } from '../../../desktop/src/main/logger.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import { CAPPED_DIFF_FILE_COUNT_THRESHOLD } from '../../../desktop/src/shared/gitReviewCapped.js';
import type { ReviewData, ReviewFileDiffData, ReviewScope, ReviewStatus } from '../../../desktop/src/shared/gitReviewWire.js';
import { configureHostOwner } from '../agent/claude-auth.mjs';
import {
  filterGuestReviewDiffs,
  guestReviewReply,
  openGuestReviewVisibility,
} from '../agent/deviceGitReviewCore.js';
import { admitHostProfile } from '../agent/handover-admission.js';
import { createInputQueue } from '../agent/input-queue.mjs';
import { createHostWorktreeLifecycle } from '../agent/worktree-lifecycle.js';
import { createEventHub } from '../events.mjs';
import { resolveHostRegion } from '../profile-path.mjs';
import { registerDeviceGitReview } from './device-git-review.js';
import { assembleDeviceGitReviewReads } from './git-review-commands-stage5.js';
import { wireWorktrees } from './wiring/worktrees.js';

const suiteBase = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'host-guest-review-suite-')));
const suiteHome = path.join(suiteBase, 'home');
fs.mkdirSync(suiteHome, { recursive: true });
process.env.HOME = suiteHome;
process.env.USERPROFILE = suiteHome;
process.once('exit', () => fs.rmSync(suiteBase, { recursive: true, force: true }));

const logDir = fs.mkdtempSync(path.join(os.tmpdir(), 'host-guest-review-logs-'));
initLogger({ logDir, level: 'warn', isPackaged: true, version: 'host-guest-review-test' });
after(() => fs.rmSync(logDir, { recursive: true, force: true }));

function resetSuiteHome() {
  for (const entry of fs.readdirSync(suiteHome)) {
    fs.rmSync(path.join(suiteHome, entry), { recursive: true, force: true });
  }
}

function git(cwd: string, ...args: string[]) {
  return execFileSync('git', ['--no-optional-locks', ...args], {
    cwd,
    encoding: 'utf8',
    stdio: ['ignore', 'pipe', 'pipe'],
  }).trim();
}

function initRepo(dir: string) {
  fs.mkdirSync(dir, { recursive: true });
  git(dir, 'init', '-q', '-b', 'main');
  git(dir, 'config', 'core.autocrlf', 'false');
  git(dir, 'config', 'user.email', 'fixture@example.invalid');
  git(dir, 'config', 'user.name', 'fixture');
  git(dir, 'config', 'commit.gpgsign', 'false');
}

function writeFile(filePath: string, content: string) {
  fs.mkdirSync(path.dirname(filePath), { recursive: true });
  fs.writeFileSync(filePath, content, 'utf8');
}

function decodeWire<T>(wire: GitReviewRemoteOpResult): T {
  assert.equal(wire.ok, true, wire.ok ? undefined : `unexpected remote-op error: ${'message' in wire ? wire.message : wire.code}`);
  if ('result' in wire) return wire.result as T;
  return JSON.parse(gunzipSync(Buffer.from(wire.resultGz, 'base64')).toString('utf8')) as T;
}

function setupHarness(
  t: TestContext,
  repoBuilder: (dirs: { caseDir: string; home: string; appData: string; profileDir: string }) => {
    workingDir: string;
    projectDir: string;
  },
  ownerId = 'owner-a',
) {
  resetSuiteHome();
  const caseDir = fs.mkdtempSync(path.join(suiteBase, 'case-'));
  const appData = path.join(suiteHome, 'AppDataRoot');
  const profileDir = path.join(appData, 'CindyHost', resolveHostRegion());
  fs.mkdirSync(profileDir, { recursive: true });

  const prevAppData = process.env.APPDATA;
  const prevHostAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  const prevXdg = process.env.XDG_CONFIG_HOME;
  process.env.APPDATA = appData;
  process.env.CINDY_HOST_APP_DATA_DIR = appData;
  process.env.XDG_CONFIG_HOME = appData;

  configureAppDataDir(profileDir);
  configureHostOwner({ userDataDir: profileDir, ownerId });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });

  const sql = new Database(path.join(ownerDir, 'session.sqlite'));
  sql.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sql.exec(
    'CREATE TABLE sessions ('
      + Object.values(getTableColumns(sessions))
        .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : ''))
        .join(',')
      + ')',
  );
  sql.exec('CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, hidden_at INTEGER)');
  sql.exec('CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT)');
  sql.exec('CREATE TABLE messages (session_id TEXT, role TEXT, rewind_at INTEGER, client_id TEXT)');
  sql.exec("INSERT INTO messages VALUES ('task', 'user', NULL, 'anchor')");

  const { workingDir, projectDir } = repoBuilder({ caseDir, home: suiteHome, appData, profileDir });
  sql
    .prepare('INSERT INTO sessions(id,status,workspace_kind,working_dir,project_dir,remote_host_id,source) VALUES(?,?,?,?,?,?,?)')
    .run('task', 'idle', 'project', workingDir, projectDir, null, 'desktop');

  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, ownerId);

  const peer = 'owner-device';
  const guest = sharedTaskGuestPeer('share-1', 'member-1', 'guest-device');
  let worktreeFailure = '';
  const read = assembleDeviceGitReviewReads(
    {
      profileDir,
      getWorktree: () => ({ getForSession: async () => {
        if (worktreeFailure) throw new Error(worktreeFailure);
        return null;
      } }),
      isOwnerBoundaryPending: () => false,
      isOwnerCurrent: stamp => stamp.dataOwnerId === ownerId && stamp.ownerGeneration === 1,
    },
    {
      dispatch: {
        captureInboundController: id => () => id === peer || id === guest,
        remoteInvokeEpoch: () => 'epoch-1',
      },
      access: {
        isControllerAccessAllowed: () => true,
        deviceAccessGeneration: () => 1,
        remoteControlAccessGeneration: () => 1,
      },
      controllerAllowed: id => id === peer,
      readDeviceLinkSettings: () => ({ remoteControlEnabled: true }),
    },
  );

  const sharedTask = {
    author: {
      sharedTaskId: 'share-1',
      sessionId: 'task',
      memberId: 'member-1',
      accountId: 'guest-account',
      displayName: 'Guest',
    },
    isCurrent: () => true,
    authorize: (operation: string) => operation === 'file.read',
  };
  const ownerOrigin: DeviceLinkInvokeContext = { channel: GIT_REVIEW_REMOTE_OP_CHANNEL, controllerDeviceId: peer };
  const guestOrigin: DeviceLinkInvokeContext = {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    controllerDeviceId: guest,
    sharedTask,
  };

  function reply(op: string, payload: object, caller: DeviceLinkInvokeContext): Promise<GitReviewRemoteOpResult> {
    return runDeviceLinkInvokeContext(caller, () =>
      read(
        { op, payload },
        {
          owner: { dataOwnerId: ownerId, ownerGeneration: 1 },
          controllerDeviceId: caller.controllerDeviceId,
          caller: 'local',
          signal: new AbortController().signal,
          registerReplyCheck: () => {},
        },
      ),
    );
  }

  async function invoke<T>(op: string, payload: object, caller: DeviceLinkInvokeContext): Promise<T> {
    return decodeWire<T>(await reply(op, payload, caller));
  }

  t.after(() => {
    setSharedTaskDispatchHost(null);
    clearCurrentDbClient(db);
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    if (prevAppData === undefined) delete process.env.APPDATA;
    else process.env.APPDATA = prevAppData;
    if (prevHostAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevHostAppData;
    if (prevXdg === undefined) delete process.env.XDG_CONFIG_HOME;
    else process.env.XDG_CONFIG_HOME = prevXdg;
    resetSuiteHome();
    fs.rmSync(caseDir, { recursive: true, force: true });
  });

  return { caseDir, home: suiteHome, appData, profileDir, ownerOrigin, guestOrigin, invoke, reply,
    failWorktreeLookup: (message: string) => { worktreeFailure = message; },
    setWorkingDir: (dir: string) => { sql.prepare('UPDATE sessions SET working_dir = ?, project_dir = ? WHERE id = ?').run(dir, dir, 'task'); },
    setWorktreePath: (dir: string) => { sql.prepare('UPDATE sessions SET worktree_path = ? WHERE id = ?').run(dir, 'task'); } };
}

test('guest review hides protected paths, renames from protected paths, and symlinks while keeping counts consistent and owner unchanged', async (t) => {
  const SECRET_SSH = 'SECRET_SSH_MARKER_01';
  const SECRET_NEW_SSH = 'SECRET_NEW_SSH_MARKER_02';
  const SECRET_CLIENT = 'SECRET_CINDY_CLIENT_MARKER_03';
  const SECRET_RENAMED = 'SECRET_RENAMED_SSH_MARKER_04';
  const SECRET_PROFILE = 'SECRET_PROFILE_MARKER_05';
  const VISIBLE_WORK = 'VISIBLE_WORK_MARKER_OK';
  const VISIBLE_STAGED = 'VISIBLE_STAGED_MARKER_OK';
  const VISIBLE_TODO = 'VISIBLE_TODO_MARKER_OK';

  const f = setupHarness(t, ({ home }) => {
    initRepo(home);
    writeFile(path.join(home, 'notes', 'work.md'), 'line-1\n');
    writeFile(path.join(home, '.ssh', 'config'), 'Host seed\n');
    writeFile(path.join(home, '.ssh', 'moved-src.txt'), `${SECRET_RENAMED}\nline-a\nline-b\n`);
    writeFile(path.join(home, 'AppDataRoot', 'CindyClient', 'state.json'), '{"seed":true}\n');
    writeFile(path.join(home, 'AppDataRoot', 'CindyHost', resolveHostRegion(), 'vault.txt'), 'seed-vault\n');
    git(home, 'add', '.');
    git(home, 'commit', '-qm', 'seed');

    writeFile(path.join(home, 'notes', 'work.md'), `line-1\n${VISIBLE_WORK}\n`);
    writeFile(path.join(home, 'notes', 'staged.md'), `${VISIBLE_STAGED}\n`);
    git(home, 'add', 'notes/staged.md');
    writeFile(path.join(home, 'notes', 'todo.txt'), `${VISIBLE_TODO}\n`);

    writeFile(path.join(home, '.ssh', 'config'), `Host seed\n${SECRET_SSH}\n`);
    writeFile(path.join(home, '.ssh', 'new-key'), `${SECRET_NEW_SSH}\n`);
    writeFile(path.join(home, 'AppDataRoot', 'CindyClient', 'state.json'), `{"secret":"${SECRET_CLIENT}"}\n`);
    git(home, 'add', 'AppDataRoot/CindyClient/state.json');
    writeFile(path.join(home, 'AppDataRoot', 'CindyHost', resolveHostRegion(), 'vault.txt'), `${SECRET_PROFILE}\n`);
    git(home, 'mv', '.ssh/moved-src.txt', 'notes/moved-dst.txt');
    fs.symlinkSync(path.join(home, '.ssh', 'config'), path.join(home, 'notes', 'link-to-ssh.txt'));

    return { workingDir: home, projectDir: home };
  });

  const guestData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.ok(guestData.status);
  assert.deepEqual(
    guestData.status.files.map(file => file.path).sort(),
    ['notes/staged.md', 'notes/todo.txt', 'notes/work.md'],
  );
  assert.equal(guestData.status.stagedCount, 1);
  assert.equal(guestData.status.unstagedCount, 2);
  assert.equal(guestData.status.untrackedCount, 1);
  assert.equal(guestData.status.unmergedCount, 0);
  assert.equal(guestData.status.dirty, true);
  assert.equal(guestData.summary.totalFiles, 3);
  assert.equal(guestData.summary.stagedFiles, 1);
  assert.equal(guestData.summary.unstagedFiles, 2);
  assert.equal(guestData.summary.untrackedFiles, 1);
  assert.equal(guestData.summary.unmergedFiles, 0);
  assert.equal(guestData.summary.dirty, true);
  assert.deepEqual(guestData.diffs.staged.map(diff => diff.path), ['notes/staged.md']);
  assert.deepEqual(guestData.diffs.unstaged.map(diff => diff.path).sort(), ['notes/todo.txt', 'notes/work.md']);

  const serializedGuest = JSON.stringify(guestData);
  for (const secret of [SECRET_SSH, SECRET_NEW_SSH, SECRET_CLIENT, SECRET_RENAMED, SECRET_PROFILE]) {
    assert.equal(serializedGuest.includes(secret), false);
  }
  assert.equal(serializedGuest.includes(VISIBLE_WORK), true);
  assert.equal(serializedGuest.includes(VISIBLE_STAGED), true);
  assert.equal(serializedGuest.includes(VISIBLE_TODO), true);

  const visibleDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: 'notes/work.md' },
    f.guestOrigin,
  );
  assert.ok(visibleDiff.diff);
  assert.equal(visibleDiff.diff.rawPatch.includes(VISIBLE_WORK), true);

  const visibleStagedDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'staged', path: 'notes/staged.md' },
    f.guestOrigin,
  );
  assert.ok(visibleStagedDiff.diff);
  assert.equal(visibleStagedDiff.diff.rawPatch.includes(VISIBLE_STAGED), true);

  for (const request of [
    { source: 'unstaged', path: '.ssh/config' },
    { source: 'unstaged', path: '.ssh/new-key' },
    { source: 'staged', path: 'AppDataRoot/CindyClient/state.json' },
    { source: 'unstaged', path: `AppDataRoot/CindyHost/${resolveHostRegion()}/vault.txt` },
    { source: 'staged', path: 'notes/moved-dst.txt', oldPath: '.ssh/moved-src.txt' },
    { source: 'staged', path: 'notes/moved-dst.txt' },
    { source: 'unstaged', path: 'notes/link-to-ssh.txt' },
  ]) {
    const blocked = await f.invoke<ReviewFileDiffData>(
      'file-diff',
      { sessionId: 'task', ...request },
      f.guestOrigin,
    );
    assert.equal(blocked.diff, null, `expected diff to be null for ${JSON.stringify(request)}`);
  }

  await assert.rejects(
    () => f.invoke<ReviewFileDiffData>(
      'file-diff',
      { sessionId: 'task', source: 'unstaged', path: '../outside.txt' },
      f.guestOrigin,
    ),
    /INVALID_PARAMS/,
  );

  const ownerData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.ownerOrigin);
  assert.ok(ownerData.status);
  const ownerPaths = ownerData.status.files.map(file => file.path);
  assert.ok(ownerPaths.includes('.ssh/config'));
  assert.ok(ownerPaths.includes('AppDataRoot/CindyClient/state.json'));
  assert.ok(ownerPaths.includes('notes/moved-dst.txt'));
  assert.ok(ownerPaths.includes('notes/work.md'));

  const ownerSshDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: '.ssh/config' },
    f.ownerOrigin,
  );
  assert.ok(ownerSshDiff.diff);
  assert.equal(ownerSshDiff.diff.rawPatch.includes(SECRET_SSH), true);
});

test('guest review reports clean zero counts when every dirty file is protected', async (t) => {
  const f = setupHarness(t, ({ home }) => {
    initRepo(home);
    writeFile(path.join(home, '.ssh', 'config'), 'Host a\n');
    git(home, 'add', '.');
    git(home, 'commit', '-qm', 'seed');
    writeFile(path.join(home, '.ssh', 'config'), 'Host a\nIdentityFile secret\n');
    return { workingDir: home, projectDir: home };
  });

  const guestData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.ok(guestData.status);
  assert.equal(guestData.status.files.length, 0);
  assert.equal(guestData.status.stagedCount, 0);
  assert.equal(guestData.status.unstagedCount, 0);
  assert.equal(guestData.status.untrackedCount, 0);
  assert.equal(guestData.status.unmergedCount, 0);
  assert.equal(guestData.status.dirty, false);
  assert.equal(guestData.summary.totalFiles, 0);
  assert.equal(guestData.summary.dirty, false);
  assert.equal(guestData.diffs.staged.length, 0);
  assert.equal(guestData.diffs.unstaged.length, 0);
});

test('guest review in a managed profile workspace exposes only that workspace and hides sibling profile data', async (t) => {
  const ownerKey = dataOwnerStorageKey('owner-a');
  const otherKey = dataOwnerStorageKey('owner-b');
  const ALLOWED_MARKER = 'GROUP_FILES_ALLOWED_MARKER';
  const SIBLING_STATE_MARKER = 'GROUP_STATE_PRIVATE_MARKER';
  const OTHER_TASK_MARKER = 'OTHER_TASK_PRIVATE_MARKER';
  const OTHER_OWNER_MARKER = 'OTHER_OWNER_PRIVATE_MARKER';
  const PROFILE_ROOT_MARKER = 'PROFILE_ROOT_PRIVATE_MARKER';

  const f = setupHarness(t, ({ profileDir }) => {
    const workspace = path.join(profileDir, 'owners', ownerKey, 'bot-groups', 'grp-1', 'files');
    initRepo(profileDir);
    writeFile(path.join(workspace, 'readme.md'), 'initial\n');
    writeFile(path.join(profileDir, 'owners', ownerKey, 'bot-groups', 'grp-1', 'state', 'meta.json'), '{}\n');
    writeFile(path.join(profileDir, 'owners', ownerKey, 'dialogues', '2026-12-27', 'other-task', 'secret.txt'), 's0\n');
    writeFile(path.join(profileDir, 'owners', otherKey, 'bot-groups', 'grp-1', 'files', 'secret.txt'), 'o0\n');
    writeFile(path.join(profileDir, 'profile-root.json'), '{}\n');
    git(profileDir, 'add', '.');
    git(profileDir, 'commit', '-qm', 'seed');

    writeFile(path.join(workspace, 'readme.md'), `initial\n${ALLOWED_MARKER}\n`);
    writeFile(path.join(profileDir, 'owners', ownerKey, 'bot-groups', 'grp-1', 'state', 'meta.json'), `{"v":"${SIBLING_STATE_MARKER}"}\n`);
    writeFile(path.join(profileDir, 'owners', ownerKey, 'dialogues', '2026-12-27', 'other-task', 'secret.txt'), `${OTHER_TASK_MARKER}\n`);
    writeFile(path.join(profileDir, 'owners', otherKey, 'bot-groups', 'grp-1', 'files', 'secret.txt'), `${OTHER_OWNER_MARKER}\n`);
    writeFile(path.join(profileDir, 'profile-root.json'), `{"v":"${PROFILE_ROOT_MARKER}"}\n`);

    return { workingDir: workspace, projectDir: profileDir };
  });

  const allowedRel = `owners/${ownerKey}/bot-groups/grp-1/files/readme.md`;
  const siblingStateRel = `owners/${ownerKey}/bot-groups/grp-1/state/meta.json`;
  const otherTaskRel = `owners/${ownerKey}/dialogues/2026-12-27/other-task/secret.txt`;
  const otherOwnerRel = `owners/${otherKey}/bot-groups/grp-1/files/secret.txt`;

  const guestData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.ok(guestData.status);
  assert.deepEqual(guestData.status.files.map(file => file.path), [allowedRel]);
  assert.equal(guestData.status.unstagedCount, 1);
  assert.equal(guestData.summary.totalFiles, 1);
  assert.equal(guestData.summary.dirty, true);
  assert.deepEqual(guestData.diffs.unstaged.map(diff => diff.path), [allowedRel]);

  const serialized = JSON.stringify(guestData);
  assert.equal(serialized.includes(ALLOWED_MARKER), true);
  for (const hidden of [SIBLING_STATE_MARKER, OTHER_TASK_MARKER, OTHER_OWNER_MARKER, PROFILE_ROOT_MARKER]) {
    assert.equal(serialized.includes(hidden), false);
  }

  const allowedDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: allowedRel },
    f.guestOrigin,
  );
  assert.ok(allowedDiff.diff);
  assert.equal(allowedDiff.diff.rawPatch.includes(ALLOWED_MARKER), true);

  for (const hiddenPath of [siblingStateRel, otherTaskRel, otherOwnerRel, 'profile-root.json']) {
    const blocked = await f.invoke<ReviewFileDiffData>(
      'file-diff',
      { sessionId: 'task', source: 'unstaged', path: hiddenPath },
      f.guestOrigin,
    );
    assert.equal(blocked.diff, null);
  }
});

test('guest review allows received task-copies/project-* workspace while hiding sibling profile files', async (t) => {
  const ownerKey = dataOwnerStorageKey('owner-a');
  const ALLOWED_COPY = 'TASK_COPY_ALLOWED_MARKER';
  const SIBLING_COPY = 'OTHER_COPY_PRIVATE_MARKER';

  const f = setupHarness(t, ({ profileDir }) => {
    const workspace = path.join(profileDir, 'owners', ownerKey, 'task-copies', 'project-101');
    const sibling = path.join(profileDir, 'owners', ownerKey, 'task-copies', 'project-202');
    initRepo(profileDir);
    writeFile(path.join(workspace, 'main.ts'), 'export const a = 1;\n');
    writeFile(path.join(sibling, 'secret.ts'), 'export const b = 1;\n');
    git(profileDir, 'add', '.');
    git(profileDir, 'commit', '-qm', 'seed');

    writeFile(path.join(workspace, 'main.ts'), `export const a = '${ALLOWED_COPY}';\n`);
    writeFile(path.join(sibling, 'secret.ts'), `export const b = '${SIBLING_COPY}';\n`);

    return { workingDir: workspace, projectDir: profileDir };
  });

  const allowedRel = `owners/${ownerKey}/task-copies/project-101/main.ts`;
  const siblingRel = `owners/${ownerKey}/task-copies/project-202/secret.ts`;

  const guestData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.ok(guestData.status);
  assert.deepEqual(guestData.status.files.map(file => file.path), [allowedRel]);
  assert.equal(guestData.summary.totalFiles, 1);
  assert.equal(JSON.stringify(guestData).includes(ALLOWED_COPY), true);
  assert.equal(JSON.stringify(guestData).includes(SIBLING_COPY), false);

  const allowedDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: allowedRel },
    f.guestOrigin,
  );
  assert.ok(allowedDiff.diff);
  assert.equal(allowedDiff.diff.rawPatch.includes(ALLOWED_COPY), true);

  const blockedDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: siblingRel },
    f.guestOrigin,
  );
  assert.equal(blockedDiff.diff, null);
});

test('filterGuestReviewDiffs scrubs capped entries and reconciles status counts when diffs reveal hidden oldPath', async (t) => {
  resetSuiteHome();
  fs.mkdirSync(path.join(suiteHome, '.ssh'), { recursive: true });
  fs.mkdirSync(path.join(suiteHome, 'notes'), { recursive: true });
  writeFile(path.join(suiteHome, 'notes', 'ok.ts'), 'export const ok = 1;\n');
  writeFile(path.join(suiteHome, 'notes', 'renamed.ts'), 'export const moved = 1;\n');
  t.after(() => {
    resetSuiteHome();
  });

  const scope: ReviewScope = {
    vcs: 'git',
    sessionId: 'task',
    workdir: suiteHome,
    worktreePath: null,
    workingDir: suiteHome,
    repoRoot: suiteHome,
    branch: 'main',
    headOid: 'abc',
    isDetached: false,
    isUnborn: false,
    source: 'workingDir',
    aheadBehind: { ahead: 0, behind: 0, upstream: null, stale: false },
    disabledReason: null,
    disabledMessage: null,
    resolutionChain: [],
  };
  const visibility = await openGuestReviewVisibility(scope, { ownerId: 'owner-a' });
  assert.equal(await visibility.allowsPath('../outside.txt'), false);
  assert.equal(await visibility.allowsPath('.'), false);
  assert.equal(await visibility.allowsPath(''), false);
  const status: ReviewStatus = {
    scope,
    files: [
      {
        path: 'notes/ok.ts',
        oldPath: null,
        rawXY: 'M.',
        indexStatus: 'modified',
        worktreeStatus: null,
        isUntracked: false,
        isUnmerged: false,
        isSubmodule: false,
        sources: ['staged'],
      },
      {
        path: 'notes/renamed.ts',
        oldPath: null,
        rawXY: 'A.',
        indexStatus: 'added',
        worktreeStatus: null,
        isUntracked: false,
        isUnmerged: false,
        isSubmodule: false,
        sources: ['staged'],
      },
    ],
    stagedCount: 2,
    unstagedCount: 0,
    untrackedCount: 0,
    unmergedCount: 0,
    inProgress: [],
    writeDisabledReasons: [],
    dirty: true,
  };
  const diffs: ReviewData['diffs'] = {
    staged: [
      {
        id: 'staged:notes/ok.ts',
        source: 'staged',
        path: 'notes/ok.ts',
        oldPath: null,
        status: 'modified',
        kind: 'text',
        size: 10,
        additions: 1,
        deletions: 0,
        isBinary: false,
        isSubmodule: false,
        isTooLarge: false,
        mode: { old: null, new: null },
        index: { oldOid: null, newOid: null },
        rawHeader: '',
        rawPatch: '+ok',
        hunks: [],
        error: null,
      },
      {
        id: 'staged:notes/renamed.ts',
        source: 'staged',
        path: 'notes/renamed.ts',
        oldPath: '.ssh/secret.ts',
        status: 'renamed',
        kind: 'text',
        size: 20,
        additions: 1,
        deletions: 0,
        isBinary: false,
        isSubmodule: false,
        isTooLarge: false,
        mode: { old: null, new: null },
        index: { oldOid: null, newOid: null },
        rawHeader: '',
        rawPatch: '+secret',
        hunks: [],
        error: null,
      },
    ],
    unstaged: [],
    capped: {
      staged: {
        reason: 'file-count',
        stats: { fileCount: 2, totalChangedLines: 15, totalChangedBytes: 300 },
        files: [
          {
            id: 'staged:notes/ok.ts',
            source: 'staged',
            path: 'notes/ok.ts',
            oldPath: null,
            status: 'modified',
            additions: 5,
            deletions: 0,
            changedLines: 5,
            changedBytes: 100,
            isBinary: false,
            isSubmodule: false,
          },
          {
            id: 'staged:.ssh/hidden.ts',
            source: 'staged',
            path: '.ssh/hidden.ts',
            oldPath: null,
            status: 'modified',
            additions: 10,
            deletions: 0,
            changedLines: 10,
            changedBytes: 200,
            isBinary: false,
            isSubmodule: false,
          },
        ],
      },
      unstaged: {
        reason: 'file-count',
        stats: { fileCount: 1, totalChangedLines: 4, totalChangedBytes: 40 },
        files: [
          {
            id: 'unstaged:.ssh/only-hidden.ts',
            source: 'unstaged',
            path: '.ssh/only-hidden.ts',
            oldPath: null,
            status: 'modified',
            additions: 4,
            deletions: 0,
            changedLines: 4,
            changedBytes: 40,
            isBinary: false,
            isSubmodule: false,
          },
        ],
      },
    },
  };

  const filtered = await filterGuestReviewDiffs(status, diffs, visibility);
  assert.deepEqual(filtered.staged.map(diff => diff.path), ['notes/ok.ts']);
  assert.deepEqual(status.files.map(file => file.path), ['notes/ok.ts']);
  assert.equal(status.stagedCount, 1);
  assert.equal(status.dirty, true);
  assert.ok(filtered.capped?.staged);
  assert.deepEqual(filtered.capped.staged.files.map(file => file.path), ['notes/ok.ts']);
  assert.deepEqual(filtered.capped.staged.stats, {
    fileCount: 1,
    totalChangedLines: 5,
    totalChangedBytes: 100,
  });
  assert.equal(filtered.capped.unstaged, null);
});

test('registerDeviceGitReview forwards profileDir so guest protection blocks profile files end-to-end', async (t) => {
  const caseDir = fs.mkdtempSync(path.join(suiteBase, 'wire-'));
  const repo = path.join(caseDir, 'workspace');
  const profileDir = path.join(repo, 'CindyHost', resolveHostRegion());
  const importSource = path.join(caseDir, 'retired');
  fs.mkdirSync(profileDir, { recursive: true });
  fs.mkdirSync(importSource, { recursive: true });

  const prevHostAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.CINDY_HOST_APP_DATA_DIR = repo;

  configureAppDataDir(path.join(caseDir, 'other-appdata'));
  configureHostOwner({ userDataDir: profileDir, ownerId: 'owner-a' });
  const ownerDir = ownerScopedUserDataPath();
  fs.mkdirSync(ownerDir, { recursive: true });

  initRepo(repo);
  writeFile(path.join(repo, 'public.md'), 'seed\n');
  writeFile(path.join(profileDir, 'private.txt'), 'seed-private\n');
  git(repo, 'add', 'public.md', `CindyHost/${resolveHostRegion()}/private.txt`);
  git(repo, 'commit', '-qm', 'seed');
  writeFile(path.join(repo, 'public.md'), 'seed\nPUBLIC_WIRE_OK\n');
  writeFile(path.join(profileDir, 'private.txt'), 'seed-private\nPRIVATE_WIRE_BLOCKED\n');

  const sql = new Database(path.join(ownerDir, 'session.sqlite'));
  sql.exec('CREATE TABLE migration_meta (key TEXT PRIMARY KEY, value TEXT NOT NULL)');
  sql.exec(
    'CREATE TABLE sessions ('
      + Object.values(getTableColumns(sessions))
        .map(column => column.name + ' ' + column.getSQLType() + (column.primary ? ' PRIMARY KEY' : ''))
        .join(',')
      + ')',
  );
  sql.exec('CREATE TABLE bot_profiles (id TEXT PRIMARY KEY, status TEXT, hidden_at INTEGER)');
  sql.exec('CREATE TABLE bot_session_links (session_id TEXT, bot_id TEXT)');
  sql.exec('CREATE TABLE messages (session_id TEXT, role TEXT, rewind_at INTEGER, client_id TEXT)');
  sql.exec("INSERT INTO messages VALUES ('task', 'user', NULL, 'anchor')");
  sql
    .prepare('INSERT INTO sessions(id,status,workspace_kind,working_dir,project_dir,remote_host_id,source) VALUES(?,?,?,?,?,?,?)')
    .run('task', 'idle', 'project', repo, repo, null, 'desktop');

  const db = createDbClientForHandle({ db: sql, drizzle: drizzle(sql) as never });
  setCurrentDbClient(db, 'owner-a');

  const hub = createEventHub();
  const input = createInputQueue({ getMaker: () => undefined, getOwner: getCurrentDbClientSnapshot, hub } as never);
  const occupancy = await admitHostProfile(
    profileDir,
    path.join(profileDir, 'migrations'),
    {
      target: profileDir,
      importSource,
      assertCurrent() {},
      verifyRetirement: async (profile: string) => ({
        profile,
        inventory: 'complete',
        writerPids: [],
        telegram: 'closed',
        discord: 'unused',
        feishu: 'closed',
      }),
    } as never,
    () => input.isHeldForDesktop(),
  );
  const worktree = createHostWorktreeLifecycle(profileDir);
  const writeHold = () => input.profileHoldReason();
  const service = {
    admission: occupancy.admission!,
    worktree,
    profileDir,
    hostSsh: null as unknown,
    hostWriteRefusal: writeHold,
    getWorktreeLifecycle: () => worktree,
    hostLog: { warn() {} },
    ownerBoundary: {},
    profileHolds: {},
    taskWriteAdmission: {},
    account: {},
  };
  wireWorktrees(service as never);

  const guest = sharedTaskGuestPeer('share-wire', 'member-wire', 'guest-wire');
  const sharedTask = {
    author: {
      sharedTaskId: 'share-wire',
      sessionId: 'task',
      memberId: 'member-wire',
      accountId: 'guest-acct',
      displayName: 'Guest',
    },
    isCurrent: () => true,
    authorize: (operation: string) => operation === 'file.read',
  };
  setSharedTaskDispatchHost({
    capturePeer: (peer: string) => (peer === guest ? sharedTask : null),
  } as never);

  let registeredHandler: ((args: unknown[]) => Promise<unknown>) | undefined;
  let receiveFrame: ((env: Envelope) => void) | undefined;
  const registry = createInvokeRegistry();
  const wrappedRegistry = {
    register(ch: string, fn: (args: unknown[]) => Promise<unknown>) {
      registeredHandler = fn;
      registry.register(ch, fn);
    },
  };
  const transport = {
    onFrame(cb: (env: Envelope) => void) {
      receiveFrame = cb;
      return () => {
        receiveFrame = undefined;
      };
    },
    onInboundPeerReleased() {
      return () => {};
    },
    sendInvokeResult() {},
  } as unknown as PeerLinks;

  const wrappedTransport = registerDeviceGitReview({
    deps: {
      businessWriteHold: writeHold,
      profileHoldGeneration: input.profileHoldGeneration,
      profileDir,
      worktree,
      canRegister: () => true,
    },
    current: () => true,
    registry: wrappedRegistry,
    transport,
    dispatch: {
      captureInboundController: (id: string) => () => id === guest,
      remoteInvokeEpoch: () => 'epoch-wire',
    },
    access: {
      isControllerAccessAllowed: () => true,
      deviceAccessGeneration: () => 1,
      remoteControlAccessGeneration: () => 1,
      onRemoteControlAccessChanged: () => () => {},
    },
    controllerAllowed: () => false,
    readDeviceLinkSettings: () => ({ remoteControlEnabled: true }),
  } as never);

  t.after(() => {
    setSharedTaskDispatchHost(null);
    occupancy.release();
    clearCurrentDbClient(db);
    sql.close();
    commitVolatileAppSession('signed-out', null, true);
    if (prevHostAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevHostAppData;
    fs.rmSync(caseDir, { recursive: true, force: true });
  });

  assert.ok(registeredHandler);
  const origin: DeviceLinkInvokeContext = {
    channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
    controllerDeviceId: guest,
    sharedTask,
  };
  const wireArg = { op: 'get', payload: { sessionId: 'task' } };
  let wirePromise: Promise<unknown> | undefined;
  const offReceive = wrappedTransport.onFrame(() => {
    wirePromise = runDeviceLinkInvokeContext(origin, () => registeredHandler!([wireArg]));
  });
  assert.ok(receiveFrame);
  try {
    receiveFrame!({
      v: 1,
      kind: 'invoke',
      id: 'inv-1',
      src: guest,
      dst: 'host',
      sharedTask: true,
      payload: {
        channel: GIT_REVIEW_REMOTE_OP_CHANNEL,
        args: [wireArg],
      },
    } as unknown as Envelope);
    assert.ok(wirePromise);
    const wireResult = decodeWire<ReviewData>(await wirePromise as GitReviewRemoteOpResult);
    assert.ok(wireResult.status);
    assert.deepEqual(wireResult.status.files.map(file => file.path), ['public.md']);
    const serialized = JSON.stringify(wireResult);
    assert.equal(serialized.includes('PUBLIC_WIRE_OK'), true);
    assert.equal(serialized.includes('PRIVATE_WIRE_BLOCKED'), false);
  } finally {
    offReceive();
  }
});

test('guest review blocks untracked symlinks to outside directories/files from leaking external content while keeping tracked symlink target diffs visible', async (t) => {
  const OUTSIDE_NULL_SECRET = 'OUTSIDE_DIR_NULL_CONTENT_SECRET_99';
  const OUTSIDE_FILE_SECRET = 'OUTSIDE_FILE_CONTENT_SECRET_88';
  const VISIBLE_REPO_CHANGE = 'IN_REPO_NORMAL_CHANGE_OK';

  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'symlink-repo');
    const outside = path.join(caseDir, 'outside-plain');
    fs.mkdirSync(outside, { recursive: true });
    writeFile(path.join(outside, 'null'), `${OUTSIDE_NULL_SECRET}\n`);
    writeFile(path.join(outside, 'secret.txt'), `${OUTSIDE_FILE_SECRET}\n`);
    writeFile(path.join(outside, 'target-a.txt'), 'target-a-body\n');
    writeFile(path.join(outside, 'target-b.txt'), 'target-b-body\n');

    initRepo(repo);
    writeFile(path.join(repo, 'app.ts'), 'export const v = 1;\n');
    fs.symlinkSync(path.join(outside, 'target-a.txt'), path.join(repo, 'tracked-link'));
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed');

    writeFile(path.join(repo, 'app.ts'), `export const v = '${VISIBLE_REPO_CHANGE}';\n`);
    fs.unlinkSync(path.join(repo, 'tracked-link'));
    fs.symlinkSync(path.join(outside, 'target-b.txt'), path.join(repo, 'tracked-link'));
    fs.symlinkSync(outside, path.join(repo, 'untracked-dir-link'), 'junction');
    fs.symlinkSync(path.join(outside, 'secret.txt'), path.join(repo, 'untracked-file-link'));

    return { workingDir: repo, projectDir: repo };
  });

  const guestData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.ok(guestData.status);
  const serializedGet = JSON.stringify(guestData);
  assert.equal(serializedGet.includes(OUTSIDE_NULL_SECRET), false, 'get leaked external outside/null content');
  assert.equal(serializedGet.includes(OUTSIDE_FILE_SECRET), false, 'get leaked external file content');
  assert.equal(serializedGet.includes('target-b-body'), false, 'get leaked tracked symlink target file content');
  assert.equal(serializedGet.includes(VISIBLE_REPO_CHANGE), true);
  if (process.platform === 'win32') {
    assert.deepEqual(guestData.status.files.map(file => file.path), ['app.ts']);
    assert.equal(guestData.status.unstagedCount, 1);
    assert.equal(guestData.status.untrackedCount, 0);
    assert.equal(guestData.summary.totalFiles, 1);
  } else {
    assert.deepEqual(
      guestData.status.files.map(file => file.path).sort(),
      ['app.ts', 'tracked-link', 'untracked-file-link'],
    );
    assert.equal(guestData.status.unstagedCount, 3);
    assert.equal(guestData.status.untrackedCount, 1);
    assert.equal(guestData.summary.totalFiles, 3);
    const trackedDiff = guestData.diffs.unstaged.find(diff => diff.path === 'tracked-link');
    assert.ok(trackedDiff);
    assert.equal(trackedDiff.rawPatch.includes('target-b.txt'), true);
    assert.equal(trackedDiff.rawPatch.includes('target-b-body'), false);
    const fileLinkDiffInGet = guestData.diffs.unstaged.find(diff => diff.path === 'untracked-file-link');
    assert.ok(fileLinkDiffInGet);
    assert.equal(fileLinkDiffInGet.rawPatch.includes('secret.txt'), true);
    assert.equal(fileLinkDiffInGet.rawPatch.includes(OUTSIDE_FILE_SECRET), false);
  }

  for (const blockedPath of ['untracked-dir-link', 'untracked-dir-link/null', 'untracked-dir-link/secret.txt']) {
    const blocked = await f.invoke<ReviewFileDiffData>(
      'file-diff',
      { sessionId: 'task', source: 'unstaged', path: blockedPath },
      f.guestOrigin,
    );
    assert.equal(JSON.stringify(blocked).includes(OUTSIDE_NULL_SECRET), false, `file-diff leaked outside/null via ${blockedPath}`);
    assert.equal(JSON.stringify(blocked).includes(OUTSIDE_FILE_SECRET), false, `file-diff leaked external file via ${blockedPath}`);
    assert.equal(blocked.diff, null, `expected diff to be null for ${blockedPath}`);
  }

  const trackedFileDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: 'tracked-link' },
    f.guestOrigin,
  );
  const fileLinkDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: 'untracked-file-link' },
    f.guestOrigin,
  );
  if (process.platform === 'win32') {
    assert.equal(trackedFileDiff.diff, null);
    assert.equal(fileLinkDiff.diff, null);
  } else {
    assert.ok(trackedFileDiff.diff);
    assert.equal(trackedFileDiff.diff.rawPatch.includes('target-b.txt'), true);
    assert.equal(trackedFileDiff.diff.rawPatch.includes('target-b-body'), false);
    assert.ok(fileLinkDiff.diff);
    assert.equal(fileLinkDiff.diff.rawPatch.includes('secret.txt'), true);
    assert.equal(fileLinkDiff.diff.rawPatch.includes(OUTSIDE_FILE_SECRET), false);
  }
});

test('review diffs stay readable for owner and guest when the index copy cannot take the original times', async (t) => {
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'times-repo');
    initRepo(repo);
    writeFile(path.join(repo, 'app.ts'), 'before\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed');
    writeFile(path.join(repo, 'app.ts'), 'after the edit\n');
    return { workingDir: repo, projectDir: repo };
  });
  const { stat, utimes } = fsp;
  let fail: { step: 'read' | 'set'; code: string } | null = null;
  let failures = 0;
  const reject = (syscall: string, target: fs.PathLike) => {
    failures++;
    throw Object.assign(new Error(`${fail!.code}: injected failure, ${syscall} '${target}'`), { code: fail!.code, syscall, path: String(target) });
  };
  t.mock.method(fsp, 'stat', async (target: fs.PathLike, options?: fs.StatOptions) =>
    fail?.step === 'read' && options?.bigint && path.basename(String(target)) === 'index' ? reject('stat', target) : stat(target, options));
  t.mock.method(fsp, 'utimes', async (target: fs.PathLike, atime: number, mtime: number) =>
    fail?.step === 'set' && String(target).endsWith('.index') ? reject('utime', target) : utimes(target, atime, mtime));
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });

  for (const step of ['set', 'read'] as const) {
    for (const code of ['EPERM', 'ENOTSUP']) {
      fail = { step, code };
      for (const origin of [f.ownerOrigin, f.guestOrigin]) {
        failures = 0;
        const data = await f.invoke<ReviewData>('get', { sessionId: 'task' }, origin);
        assert.ok(failures > 0);
        failures = 0;
        const single = await f.invoke<ReviewFileDiffData>('file-diff', { sessionId: 'task', source: 'unstaged', path: 'app.ts' }, origin);
        assert.ok(failures > 0);
        for (const diff of [data.diffs.unstaged.find(item => item.path === 'app.ts'), single.diff]) {
          assert.ok(diff);
          assert.equal(diff.kind, 'text');
          assert.equal(diff.error, null);
          assert.match(diff.rawPatch, /\n-before\n\+after the edit\n/);
        }
        const replies = JSON.stringify([data, single]);
        assert.equal(replies.includes('cindy-review-index-'), false);
        assert.equal(replies.includes('injected failure'), false);
      }
    }
  }

  flushMainLogSync({ enterSyncMode: true });
  const logged = fs.readFileSync(getCurrentMainLogPath(), 'utf8');
  for (const step of ['set', 'read']) {
    for (const code of ['EPERM', 'ENOTSUP']) {
      assert.equal(logged.split(`{ step: '${step}', code: '${code}' }`).length - 1, 1, `${step} ${code}`);
    }
  }
  assert.equal(logged.includes('cindy-review-index-'), false);
  assert.equal(logged.includes('injected failure'), false);
  assert.equal(logged.includes(f.caseDir), false);
});

test('guest review keeps sibling directory changes visible in the same repository when task folder is a subdirectory', async (t) => {
  const SUBDIR_CHANGE = 'SUBDIR_TASK_CHANGE_OK';
  const SIBLING_CHANGE = 'SIBLING_REPO_CHANGE_OK';

  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'shared-mono');
    const webDir = path.join(repo, 'apps', 'web');
    initRepo(repo);
    writeFile(path.join(webDir, 'page.ts'), 'export const p = 1;\n');
    writeFile(path.join(repo, 'apps', 'api', 'server.ts'), 'export const s = 1;\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed');

    writeFile(path.join(webDir, 'page.ts'), `export const p = '${SUBDIR_CHANGE}';\n`);
    writeFile(path.join(repo, 'apps', 'api', 'server.ts'), `export const s = '${SIBLING_CHANGE}';\n`);

    return { workingDir: webDir, projectDir: repo };
  });

  const guestData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.ok(guestData.status);
  assert.deepEqual(
    guestData.status.files.map(file => file.path).sort(),
    ['apps/api/server.ts', 'apps/web/page.ts'],
  );
  assert.equal(guestData.summary.totalFiles, 2);
  const serialized = JSON.stringify(guestData);
  assert.equal(serialized.includes(SUBDIR_CHANGE), true);
  assert.equal(serialized.includes(SIBLING_CHANGE), true);

  const siblingDiff = await f.invoke<ReviewFileDiffData>(
    'file-diff',
    { sessionId: 'task', source: 'unstaged', path: 'apps/api/server.ts' },
    f.guestOrigin,
  );
  assert.ok(siblingDiff.diff);
  assert.equal(siblingDiff.diff.rawPatch.includes(SIBLING_CHANGE), true);
});

test('guest review on the Host judges deleted and staged files below a linked folder by where the folder leads', async (t) => {
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'linked-repo');
    const outside = path.join(caseDir, 'outside-linked');
    fs.mkdirSync(outside, { recursive: true });
    initRepo(repo);
    writeFile(path.join(repo, 'app.ts'), 'one\n');
    writeFile(path.join(repo, 'moved', 'old.txt'), 'one\n');
    writeFile(path.join(repo, 'moved', 'staged.txt'), 'one\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed');
    writeFile(path.join(repo, 'app.ts'), 'two\n');
    writeFile(path.join(repo, 'moved', 'staged.txt'), 'two\n');
    git(repo, 'add', 'moved/staged.txt');
    fs.rmSync(path.join(repo, 'moved'), { recursive: true });
    fs.symlinkSync(outside, path.join(repo, 'moved'), 'junction');
    return { workingDir: repo, projectDir: repo };
  });
  const guest = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.deepEqual(guest.status?.files.map(file => file.path), ['app.ts']);
  assert.deepEqual([guest.status?.stagedCount, guest.status?.unstagedCount, guest.summary.totalFiles], [0, 1, 1]);
  for (const [source, name] of [['unstaged', 'moved/old.txt'], ['staged', 'moved/staged.txt']] as const) {
    const answered = await f.invoke<ReviewFileDiffData>('file-diff', { sessionId: 'task', source, path: name }, f.guestOrigin);
    assert.equal(answered.diff, null, name);
  }
  const owner = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.ownerOrigin);
  const visibility = await openGuestReviewVisibility(owner.scope, { ownerId: 'owner-a' });
  assert.deepEqual(await Promise.all(['app.ts', 'moved/old.txt', 'moved/staged.txt'].map(name => visibility.allowsPath(name, true))), [true, false, false]);
});

function brokenBlobRepo(caseDir: string, extraFiles = 0) {
  const repo = path.join(caseDir, 'broken-repo');
  initRepo(repo);
  writeFile(path.join(repo, 'app.ts'), 'before\n');
  writeFile(path.join(repo, 'fine.ts'), 'before\n// fine\n');
  git(repo, 'add', '.');
  git(repo, 'commit', '-qm', 'seed');
  const oid = git(repo, 'rev-parse', 'HEAD:app.ts');
  writeFile(path.join(repo, 'app.ts'), 'after the edit\n');
  writeFile(path.join(repo, 'fine.ts'), 'after the edit\n// fine\n');
  for (let index = 0; index < extraFiles; index += 1) writeFile(path.join(repo, `extra-${index}.txt`), 'extra\n');
  const blob = path.join(repo, '.git', 'objects', oid.slice(0, 2), oid.slice(2));
  fs.chmodSync(blob, 0o600);
  fs.rmSync(blob);
  return { workingDir: repo, projectDir: repo, oid };
}

test('guest get and file-diff drop git errors while the owner keeps the original', async (t) => {
  let oid = '';
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = brokenBlobRepo(caseDir);
    oid = repo.oid;
    return repo;
  });
  for (const origin of [f.ownerOrigin, f.guestOrigin]) {
    const data = await f.invoke<ReviewData>('get', { sessionId: 'task' }, origin);
    const single = await f.invoke<ReviewFileDiffData>('file-diff', { sessionId: 'task', source: 'unstaged', path: 'app.ts' }, origin);
    for (const diff of [data.diffs.unstaged.find(item => item.path === 'app.ts'), single.diff]) {
      assert.ok(diff);
      assert.equal(diff.kind, 'unrenderable');
      if (origin === f.guestOrigin) assert.equal(diff.error, null);
      else assert.ok(diff.error?.includes(oid), diff.error ?? 'no error');
    }
    const fine = data.diffs.unstaged.find(item => item.path === 'fine.ts');
    assert.equal(fine?.error, null);
    assert.match(fine.rawPatch, /\n-before\n\+after the edit\n/);
    if (origin === f.guestOrigin) assert.equal(JSON.stringify([data, single]).includes(oid), false);
  }
});

test('a file opened from a capped guest list drops git errors', async (t) => {
  let oid = '';
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = brokenBlobRepo(caseDir, CAPPED_DIFF_FILE_COUNT_THRESHOLD);
    oid = repo.oid;
    return repo;
  });
  for (const origin of [f.ownerOrigin, f.guestOrigin]) {
    const data = await f.invoke<ReviewData>('get', { sessionId: 'task' }, origin);
    const listed = data.diffs.capped?.unstaged?.files.find(file => file.path === 'app.ts');
    assert.ok(listed);
    const { diff } = await f.invoke<ReviewFileDiffData>('file-diff', { sessionId: 'task', source: 'unstaged', path: listed.path }, origin);
    assert.equal(diff?.kind, 'unrenderable');
    if (origin === f.guestOrigin) {
      assert.equal(diff.error, null);
      assert.equal(JSON.stringify([data, diff]).includes(oid), false);
    } else {
      assert.ok(diff.error?.includes(oid), diff.error ?? 'no error');
    }
  }
});

test('guest get and file-diff drop system errors while the owner keeps the original', async (t) => {
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'system-error-repo');
    initRepo(repo);
    writeFile(path.join(repo, 'app.ts'), 'before\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed');
    writeFile(path.join(repo, 'app.ts'), 'after the edit\n');
    return { workingDir: repo, projectDir: repo };
  });
  const copyFile = fsp.copyFile;
  t.mock.method(fsp, 'copyFile', async (source: fs.PathLike, target: fs.PathLike, mode?: number) => {
    if (!String(target).endsWith('.index')) return copyFile(source, target, mode);
    throw Object.assign(new Error(`EACCES: injected failure, copyfile '${source}' -> '${target}'`), { code: 'EACCES' });
  });
  syncBuiltinESMExports();
  t.after(() => { t.mock.restoreAll(); syncBuiltinESMExports(); });
  for (const origin of [f.ownerOrigin, f.guestOrigin]) {
    const data = await f.invoke<ReviewData>('get', { sessionId: 'task' }, origin);
    const single = await f.invoke<ReviewFileDiffData>('file-diff', { sessionId: 'task', source: 'unstaged', path: 'app.ts' }, origin);
    for (const diff of [data.diffs.unstaged[0], single.diff]) {
      assert.equal(diff?.kind, 'unrenderable');
      if (origin === f.guestOrigin) assert.equal(diff.error, null);
      else assert.match(diff.error ?? '', /^EACCES: injected failure/);
    }
    if (origin === f.guestOrigin) assert.equal(JSON.stringify([data, single]).includes('injected failure'), false);
  }
});

test('a guest read that fails as a whole gets fixed text while the owner keeps the original', async (t) => {
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'broken-index-repo');
    initRepo(repo);
    writeFile(path.join(repo, 'app.ts'), 'before\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed');
    fs.writeFileSync(path.join(repo, '.git', 'index'), 'not an index');
    return { workingDir: repo, projectDir: repo };
  });
  for (const [op, more] of [['get', {}], ['file-diff', { source: 'unstaged', path: 'app.ts' }]] as const) {
    const payload = { sessionId: 'task', ...more };
    const owner = await f.reply(op, payload, f.ownerOrigin);
    assert.ok(!owner.ok && 'message' in owner);
    assert.match(owner.message, /^\[INTERNAL\] git .* failed with exit code/);
    assert.deepEqual(await f.reply(op, payload, f.guestOrigin), { ok: false, message: '[INTERNAL] Git review could not be read' });
  }
});

test('coded guest errors keep their code and lose any path, while fixed refusals stay as written', async (t) => {
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'coded-repo');
    initRepo(repo);
    return { workingDir: repo, projectDir: repo };
  });
  const outcome = (op: string, more: object, origin: DeviceLinkInvokeContext) =>
    f.reply(op, { sessionId: 'task', ...more }, origin).then(
      result => !result.ok && 'message' in result ? result.message : 'no error',
      (error: Error & { code?: string }) => {
        assert.ok(error.message.startsWith(`[${error.code}] `));
        return error.message;
      });
  const reads = [['get', {}], ['file-diff', { source: 'unstaged', path: 'app.ts' }]] as const;
  for (const code of ['PRECONDITION_FAILED', 'INVALID_PARAMS', 'PERMISSION_DENIED', 'STALE_DIFF']) {
    const raw = `[${code}] cannot open ${path.join(f.caseDir, 'private', 'note.txt')}`;
    f.failWorktreeLookup(raw);
    for (const [op, more] of reads) {
      assert.equal(await outcome(op, more, f.ownerOrigin), raw);
      assert.equal(await outcome(op, more, f.guestOrigin), `[${code}] Git review could not be read`);
    }
  }
  for (const fixed of ['[PERMISSION_DENIED] Shared review workspace unavailable', '[OWNER_CHANGED] Git request belongs to an inactive account']) {
    f.failWorktreeLookup(fixed);
    for (const [op, more] of reads) assert.equal(await outcome(op, more, f.guestOrigin), fixed);
  }
  f.failWorktreeLookup('');
  for (const more of [{ ignoreWhitespace: 1 }, { path: '' }, { path: '../out' }, { oldPath: 1 }, { oldPath: '../out' }]) {
    const payload = { source: 'unstaged', path: 'app.ts', ...more };
    const owner = await outcome('file-diff', payload, f.ownerOrigin);
    assert.match(owner, /^\[INVALID_PARAMS\] (ignoreWhitespace|path|oldPath) /);
    assert.equal(await outcome('file-diff', payload, f.guestOrigin), owner);
  }
});

test('guest replies keep fixed messages, the size limit and results as they are', () => {
  for (const reply of [
    { ok: true, result: { scope: null } },
    { ok: true, resultGz: 'gz' },
    { ok: false, code: 'OVERSIZE' },
    { ok: false, message: '[NOT_FOUND] Session does not exist' },
    { ok: false, message: 'SSH workspace review is unavailable on the controlled device' },
    { ok: false, message: '[SSH_AUTH_FAILED] SSH workspace review could not connect to the remote host' },
    { ok: false, message: '[SSH_NOT_CONNECTED] The SSH connection changed' },
    { ok: false, message: '[INTERNAL] Cannot isolate shared Git review' },
    { ok: false, message: '[SSH_UNAVAILABLE] SSH workspace review is unavailable on the controlled device' },
    { ok: false, message: '[INTERNAL] Remote Git returned an invalid binary response' },
    { ok: false, message: '[INTERNAL] [INTERNAL] Git review read exceeded its time budget' },
  ] satisfies GitReviewRemoteOpResult[]) {
    assert.deepEqual(guestReviewReply(reply), reply);
  }
  for (const message of ['', 'fatal: raw text', '[INTERNAL] raw text', ' [NOT_FOUND] raw text', '[NOT_A_CODE] raw text',
    '[NOT_A_CODE] Session does not exist', '[INTERNAL] [NOT_A_CODE] Session does not exist']) {
    assert.deepEqual(guestReviewReply({ ok: false, message }), { ok: false, message: '[INTERNAL] Git review could not be read' });
  }
  assert.deepEqual(guestReviewReply({ ok: false, message: '[NOT_FOUND] Session does not exist at /private/dir' }),
    { ok: false, message: '[NOT_FOUND] Git review could not be read' });
});

test('guest review hides a sensitive directory moved into the shared repo and replaced by a symlink while Host is running', async (t) => {
  const MOVED_SSH_SECRET = 'MOVED_SSH_RUNTIME_SECRET_77';
  const MOVED_SSH_STAGED = 'MOVED_SSH_STAGED_SECRET_78';
  const VISIBLE_APP_CHANGE = 'VISIBLE_NORMAL_REPO_CHANGE_OK';
  const VISIBLE_SIBLING_CHANGE = 'VISIBLE_SIBLING_README_OK';

  let repoDir = '';
  const f = setupHarness(t, ({ caseDir, home }) => {
    const repo = path.join(caseDir, 'moved-sensitive-repo');
    repoDir = repo;
    initRepo(repo);
    writeFile(path.join(repo, 'app.ts'), 'export const v = 1;\n');
    writeFile(path.join(repo, 'notes', 'ssh-readme.md'), 'seed\n');
    git(repo, 'add', '.');
    git(repo, 'commit', '-qm', 'seed');
    writeFile(path.join(repo, 'app.ts'), `export const v = '${VISIBLE_APP_CHANGE}';\n`);
    writeFile(path.join(repo, 'notes', 'ssh-readme.md'), `seed\n${VISIBLE_SIBLING_CHANGE}\n`);

    writeFile(path.join(home, '.ssh', 'config'), `Host prod\n# ${MOVED_SSH_SECRET}\n`);
    writeFile(path.join(home, '.ssh', 'id_ed25519'), `${MOVED_SSH_STAGED}\n`);
    return { workingDir: repo, projectDir: repo };
  });

  const initialGuest = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.deepEqual(initialGuest.status?.files.map(file => file.path).sort(), ['app.ts', 'notes/ssh-readme.md']);

  const sshPath = path.join(f.home, '.ssh');
  const movedSsh = path.join(repoDir, 'moved-ssh');
  fs.renameSync(sshPath, movedSsh);
  fs.symlinkSync(movedSsh, sshPath, 'junction');
  t.after(() => {
    fs.rmSync(sshPath, { recursive: true, force: true });
    if (fs.existsSync(movedSsh)) fs.renameSync(movedSsh, sshPath);
  });
  git(repoDir, 'add', 'moved-ssh/id_ed25519');

  const ownerData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.ownerOrigin);
  assert.ok(ownerData.status);
  const ownerPaths = ownerData.status.files.map(file => file.path);
  assert.ok(ownerPaths.includes('app.ts'));
  assert.ok(ownerPaths.includes('notes/ssh-readme.md'));
  assert.ok(ownerPaths.includes('moved-ssh/config'));
  assert.ok(ownerPaths.includes('moved-ssh/id_ed25519'));

  const guestData = await f.invoke<ReviewData>('get', { sessionId: 'task' }, f.guestOrigin);
  assert.ok(guestData.status);
  assert.deepEqual(guestData.status.files.map(file => file.path).sort(), ['app.ts', 'notes/ssh-readme.md']);
  assert.equal(guestData.status.stagedCount, 0);
  assert.equal(guestData.status.unstagedCount, 2);
  assert.equal(guestData.status.untrackedCount, 0);
  assert.equal(guestData.summary.totalFiles, 2);
  const serialized = JSON.stringify(guestData);
  assert.equal(serialized.includes(MOVED_SSH_SECRET), false, 'get leaked moved .ssh/config secret');
  assert.equal(serialized.includes(MOVED_SSH_STAGED), false, 'get leaked moved .ssh/id_ed25519 secret');
  assert.equal(serialized.includes(VISIBLE_APP_CHANGE), true);
  assert.equal(serialized.includes(VISIBLE_SIBLING_CHANGE), true);

  for (const request of [
    { source: 'unstaged', path: 'moved-ssh/config' },
    { source: 'staged', path: 'moved-ssh/id_ed25519' },
  ] as const) {
    const blocked = await f.invoke<ReviewFileDiffData>(
      'file-diff',
      { sessionId: 'task', ...request },
      f.guestOrigin,
    );
    assert.equal(blocked.diff, null, `expected diff to be null for ${JSON.stringify(request)}`);
    assert.equal(JSON.stringify(blocked).includes(MOVED_SSH_SECRET), false);
    assert.equal(JSON.stringify(blocked).includes(MOVED_SSH_STAGED), false);
  }

  for (const [relPath, marker] of [
    ['app.ts', VISIBLE_APP_CHANGE],
    ['notes/ssh-readme.md', VISIBLE_SIBLING_CHANGE],
  ] as const) {
    const visibleDiff = await f.invoke<ReviewFileDiffData>(
      'file-diff',
      { sessionId: 'task', source: 'unstaged', path: relPath },
      f.guestOrigin,
    );
    assert.ok(visibleDiff.diff);
    assert.equal(visibleDiff.diff.rawPatch.includes(marker), true);
  }
});

function fieldsContaining(value: unknown, needle: string, at = ''): string[] {
  if (typeof value === 'string') return value.includes(needle) ? [at] : [];
  if (Array.isArray(value)) return [...new Set(value.flatMap(item => fieldsContaining(item, needle, `${at}[]`)))];
  if (!value || typeof value !== 'object') return [];
  return Object.entries(value).flatMap(([key, item]) => fieldsContaining(item, needle, at ? `${at}.${key}` : key));
}

const LOCAL_SCOPE_FIELDS = ['workdir', 'worktreePath', 'workingDir', 'repoRoot', 'resolutionChain[].path'];

test('a guest who picks another repository of the folder is refused with the same general message', async (t) => {
  let beta = '';
  const f = setupHarness(t, ({ caseDir, home }) => {
    const folder = path.join(caseDir, 'two-repositories');
    beta = path.join(folder, 'beta');
    for (const repo of [path.join(folder, 'alpha'), beta]) {
      initRepo(repo);
      writeFile(path.join(repo, 'readme.md'), 'one\n');
    }
    writeFile(path.join(beta, 'keys', 'config'), 'Host synthetic\n');
    fs.symlinkSync(path.join(beta, 'keys'), path.join(home, '.ssh'), 'junction');
    return { workingDir: folder, projectDir: folder };
  });
  const reads = [['get', {}], ['file-diff', { source: 'unstaged', path: 'keys/config' }], ['file-diff', { source: 'unstaged', path: 'readme.md' }]] as const;
  for (const [op, more] of reads) {
    const payload = { sessionId: 'task', ...more, repoPath: 'beta' };
    await assert.rejects(f.reply(op, payload, f.guestOrigin), { message: '[PRECONDITION_FAILED] Git review could not be read' });
    await assert.rejects(f.reply(op, payload, f.ownerOrigin),
      { message: '[PRECONDITION_FAILED] Repository selection is unavailable for remote or shared task review' });
  }

  f.setWorkingDir(beta);
  const listed = async (origin: DeviceLinkInvokeContext) =>
    (await f.invoke<ReviewData>('get', { sessionId: 'task' }, origin)).status?.files.map(file => file.path).sort();
  assert.deepEqual(await listed(f.ownerOrigin), ['keys/config', 'readme.md']);
  assert.deepEqual(await listed(f.guestOrigin), ['readme.md']);
});

test('guest review results keep only the scope fields the guest page needs while owner results are unchanged', async (t) => {
  const f = setupHarness(t, ({ caseDir }) => {
    const repo = path.join(caseDir, 'fields-repo');
    initRepo(repo);
    writeFile(path.join(repo, 'app.ts'), 'base\n');
    writeFile(path.join(repo, 'old.ts'), 'one\ntwo\nthree\n');
    git(repo, 'add', '-A');
    git(repo, 'commit', '-qm', 'seed');
    git(repo, 'checkout', '-qb', 'side');
    writeFile(path.join(repo, 'app.ts'), 'side\n');
    git(repo, 'commit', '-qam', 'side');
    git(repo, 'checkout', '-q', '-');
    writeFile(path.join(repo, 'app.ts'), 'main\n');
    git(repo, 'commit', '-qam', 'main');
    assert.throws(() => git(repo, 'merge', '-q', 'side'));
    writeFile(path.join(repo, 'app.ts'), 'resolved\n');
    git(repo, 'add', 'app.ts');
    git(repo, 'mv', 'old.ts', 'new.ts');
    writeFile(path.join(repo, 'new.ts'), 'one\ntwo\nedited\n');
    writeFile(path.join(repo, 'untracked.ts'), 'fresh\n');
    return { workingDir: repo, projectDir: repo };
  });
  f.setWorktreePath(path.join(f.caseDir, 'fields-repo'));
  const needle = path.basename(f.caseDir);
  const read = async <T,>(op: string, more: object) => {
    const payload = { sessionId: 'task', ...more };
    return { owner: await f.invoke<T>(op, payload, f.ownerOrigin), guest: await f.invoke<T>(op, payload, f.guestOrigin) };
  };

  const get = await read<ReviewData>('get', {});
  const scopeFields = LOCAL_SCOPE_FIELDS.map(field => `scope.${field}`);
  assert.deepEqual(fieldsContaining(get.owner, needle).sort(),
    [...scopeFields, ...scopeFields.map(field => `status.${field}`), 'status.inProgress[].path'].sort());
  assert.deepEqual(fieldsContaining(get.guest, needle), []);
  assert.ok(get.guest.status);
  assert.deepEqual(get.guest.diffs, get.owner.diffs);
  assert.deepEqual(get.guest.summary, get.owner.summary);
  assert.deepEqual(get.guest.status.files, get.owner.status?.files);
  assert.deepEqual(get.guest.status.inProgress, get.owner.status?.inProgress.map(state => ({ ...state, path: '' })));
  for (const scope of [get.guest.scope, get.guest.status.scope]) {
    assert.deepEqual(scope, { ...get.owner.scope, workdir: null, worktreePath: null, workingDir: null, repoRoot: null, resolutionChain: [] });
  }

  for (const [source, file] of [['staged', 'app.ts'], ['staged', 'new.ts'], ['unstaged', 'new.ts'], ['unstaged', 'untracked.ts'], ['unstaged', 'absent.ts']] as const) {
    const single = await read<ReviewFileDiffData>('file-diff', { source, path: file });
    assert.deepEqual(fieldsContaining(single.owner, needle).sort(), [...scopeFields].sort(), `${source} ${file}`);
    assert.deepEqual(fieldsContaining(single.guest, needle), [], `${source} ${file}`);
    assert.deepEqual(single.guest.diff, single.owner.diff);
    assert.equal(single.guest.diff?.path, file === 'absent.ts' ? undefined : file);
  }
});

test('a folder without a repository gives the guest the same trimmed scope and reason', async (t) => {
  const f = setupHarness(t, ({ caseDir }) => {
    const plain = path.join(caseDir, 'plain-folder');
    fs.mkdirSync(plain, { recursive: true });
    return { workingDir: plain, projectDir: plain };
  });
  const needle = path.basename(f.caseDir);
  for (const [op, more] of [['get', {}], ['file-diff', { source: 'unstaged', path: 'app.ts' }]] as const) {
    const payload = { sessionId: 'task', ...more };
    const owner = await f.invoke<ReviewFileDiffData>(op, payload, f.ownerOrigin);
    const guest = await f.invoke<ReviewFileDiffData>(op, payload, f.guestOrigin);
    assert.ok(fieldsContaining(owner, needle).length > 0);
    assert.deepEqual(fieldsContaining(guest, needle), []);
    assert.equal(guest.scope.disabledReason, 'non-git');
    assert.equal(guest.scope.disabledMessage, owner.scope.disabledMessage);
  }
});

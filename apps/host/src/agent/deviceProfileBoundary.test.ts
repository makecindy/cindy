import assert from 'node:assert/strict';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { dataOwnerStorageKey } from '../../../desktop/src/main/appSessionState.js';
import { configureAppDataDir } from '../../../desktop/src/main/userDataPath.js';
import {
  foldProfilePathForPlatform,
  isInsideProfilePath,
  isProfileWorkspaceDir,
  listKnownProfileDirs,
  matchInsidePaths,
  resolveKnownProfileDirs,
  resolveRealTarget,
} from './deviceProfileBoundary.js';

test('foldProfilePathForPlatform applies macOS, Windows, and Linux path semantics', () => {
  assert.equal(
    foldProfilePathForPlatform('/Users/Alice/Caf\u0065\u0301/\u200bCindy/\u00df', 'darwin'),
    foldProfilePathForPlatform('/users/alice/caf\u00e9/cindy/SS', 'darwin'),
  );
  assert.equal(
    foldProfilePathForPlatform('C:\\Users\\Alice\\Cindy. \\secret.txt:Zone.Identifier', 'win32'),
    'c:\\users\\alice\\cindy\\secret.txt',
  );
  assert.equal(
    foldProfilePathForPlatform('C:\\Users\\Alice\\Dir...\\File. .', 'win32'),
    'c:\\users\\alice\\dir\\file',
  );
  assert.notEqual(
    foldProfilePathForPlatform('/home/Alice/Cindy', 'linux'),
    foldProfilePathForPlatform('/home/alice/cindy', 'linux'),
  );
  assert.equal(
    foldProfilePathForPlatform('/home/alice/file:stream.', 'linux'),
    '/home/alice/file:stream.',
  );
});

test('matchInsidePaths and isInsideProfilePath respect platform folding and segment boundaries', () => {
  const macInside = matchInsidePaths(['/Users/Alice/CindyHost/global'], 'darwin');
  assert.equal(macInside('/users/alice/cindyhost/global'), true);
  assert.equal(macInside('/Users/Alice/CINDYHOST/global/owners/a/session.sqlite'), true);
  assert.equal(macInside('/Users/Alice/CindyHost\u200b/global/sub'), true);
  assert.equal(macInside('/Users/Alice/CindyHost/global-backup/file.txt'), false);
  assert.equal(macInside(''), false);

  assert.equal(
    isInsideProfilePath(
      'C:\\Users\\Alice\\AppData\\Roaming\\CindyClient',
      '\\\\?\\C:\\Users\\Alice\\AppData\\Roaming\\CINDYCLIENT. \\state.json:ads',
      'win32',
    ),
    true,
  );
  assert.equal(
    isInsideProfilePath(
      'C:\\Users\\Alice\\AppData\\Roaming\\Cindy',
      'C:\\Users\\Alice\\AppData\\Roaming\\CindyOther\\file.txt',
      'win32',
    ),
    false,
  );
  assert.equal(isInsideProfilePath('/home/alice/Cindy', '/home/alice/cindy/db', 'linux'), false);
  assert.equal(isInsideProfilePath('/home/alice/Cindy', '/home/alice/Cindy/db', 'linux'), true);
  assert.equal(isInsideProfilePath('', '/home/alice/Cindy', 'linux'), false);
});

test('isProfileWorkspaceDir admits only valid workspace layouts including bot-groups files', () => {
  const profile = '/Users/Alice/CindyHost/global';
  const ownerKey = dataOwnerStorageKey('owner-a');
  const otherKey = dataOwnerStorageKey('owner-b');

  assert.equal(isProfileWorkspaceDir(profile, `${profile}/dialogues/2026-12-27/task-1`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/dialogues/2026-12-27`, 'owner-a', 'darwin'), false);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/bots/bot-1/workspace`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/bots/bot-1/workspace/nested`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/bots/bot-1/secrets`, 'owner-a', 'darwin'), false);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/bot-groups/grp-1/files`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/bot-groups/grp-1/files/sub`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/bot-groups/grp-1/state`, 'owner-a', 'darwin'), false);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/bot-groups/grp-1`, 'owner-a', 'darwin'), false);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/im-working-dir/chat-1`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/im-working-dir`, 'owner-a', 'darwin'), false);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/chat-workspaces/room-1`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/chat-workspaces`, 'owner-a', 'darwin'), false);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/task-copies/project-42`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/task-copies/project-42/nested`, 'owner-a', 'darwin'), true);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/task-copies/other-42`, 'owner-a', 'darwin'), false);
  assert.equal(isProfileWorkspaceDir(profile, `${profile}/task-copies`, 'owner-a', 'darwin'), false);
  assert.equal(
    isProfileWorkspaceDir(profile, `${profile}/owners/${ownerKey}/task-copies/project-99`, 'owner-a', 'darwin'),
    true,
  );
  assert.equal(
    isProfileWorkspaceDir(profile, `${profile}/owners/${otherKey}/task-copies/project-99`, 'owner-a', 'darwin'),
    false,
  );

  assert.equal(
    isProfileWorkspaceDir(profile, `${profile}/owners/${ownerKey}/bot-groups/grp-1/files`, 'owner-a', 'darwin'),
    true,
  );
  assert.equal(
    isProfileWorkspaceDir(profile, `${profile}/owners/${otherKey}/bot-groups/grp-1/files`, 'owner-a', 'darwin'),
    false,
  );
  assert.equal(
    isProfileWorkspaceDir(profile, `${profile}/owners/${ownerKey}/bot-groups/grp-1/files`, null, 'darwin'),
    false,
  );
  assert.equal(
    isProfileWorkspaceDir(profile, `${profile}/owners/${ownerKey}/session.sqlite`, 'owner-a', 'darwin'),
    false,
  );
  assert.equal(
    isProfileWorkspaceDir(
      'C:\\Users\\Alice\\CindyHost\\global',
      'C:\\Users\\Alice\\CindyHost\\global\\BOT-GROUPS\\grp-1\\FILES. ',
      'owner-a',
      'win32',
    ),
    true,
  );
});

test('listKnownProfileDirs includes attached client profiles and resolveRealTarget handles ENOENT and ENOTDIR', async (t) => {
  const base = fs.realpathSync.native(fs.mkdtempSync(path.join(os.tmpdir(), 'profile-boundary-')));
  const home = path.join(base, 'home');
  const appData = path.join(base, 'appdata');
  const customProfile = path.join(base, 'custom-profile');
  fs.mkdirSync(home, { recursive: true });
  fs.mkdirSync(appData, { recursive: true });
  fs.mkdirSync(customProfile, { recursive: true });
  const prevHome = process.env.HOME;
  const prevUserProfile = process.env.USERPROFILE;
  const prevHostAppData = process.env.CINDY_HOST_APP_DATA_DIR;
  process.env.HOME = home;
  process.env.USERPROFILE = home;
  process.env.CINDY_HOST_APP_DATA_DIR = appData;
  configureAppDataDir(customProfile);
  t.after(() => {
    if (prevHome === undefined) delete process.env.HOME;
    else process.env.HOME = prevHome;
    if (prevUserProfile === undefined) delete process.env.USERPROFILE;
    else process.env.USERPROFILE = prevUserProfile;
    if (prevHostAppData === undefined) delete process.env.CINDY_HOST_APP_DATA_DIR;
    else process.env.CINDY_HOST_APP_DATA_DIR = prevHostAppData;
    fs.rmSync(base, { recursive: true, force: true });
  });

  const known = listKnownProfileDirs(customProfile);
  assert.ok(known.includes(customProfile));
  assert.ok(known.includes(path.join(appData, 'CindyClient')));
  assert.ok(known.includes(path.join(appData, 'CindyHost', 'cn')));
  assert.ok(known.includes(path.join(appData, 'CindyHost', 'global')));
  assert.ok(known.includes(path.join(home, '.cindy-host-unattended', 'cn', 'profile')));
  assert.ok(known.includes(path.join(home, '.cindy-host-unattended', 'global', 'profile')));

  const resolvedKnown = await resolveKnownProfileDirs(customProfile);
  assert.ok(resolvedKnown.includes(customProfile));
  assert.ok(resolvedKnown.includes(path.join(appData, 'CindyClient')));

  const realDir = path.join(base, 'real-dir');
  fs.mkdirSync(realDir, { recursive: true });
  const linkDir = path.join(base, 'link-dir');
  fs.symlinkSync(realDir, linkDir, 'junction');
  assert.equal(await resolveRealTarget(path.join(linkDir, 'missing', 'child.txt')), path.join(realDir, 'missing', 'child.txt'));

  const regularFile = path.join(realDir, 'plain.txt');
  fs.writeFileSync(regularFile, 'data');
  assert.equal(await resolveRealTarget(path.join(linkDir, 'plain.txt', 'under-file')), path.join(realDir, 'plain.txt', 'under-file'));

  const loopA = path.join(base, 'loop-a');
  const loopB = path.join(base, 'loop-b');
  fs.symlinkSync(loopB, loopA);
  fs.symlinkSync(loopA, loopB);
  await assert.rejects(() => resolveKnownProfileDirs(loopA), (error: NodeJS.ErrnoException) => error.code === 'ELOOP');
});

import test from 'node:test';
import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { readTestProfile, restoreTestProfile } from './suite-test-profile.mjs';

test('only exact approved benchmark preferences can move to a fresh profile', async (t) => {
  const tmp = await mkdtemp(path.join(os.tmpdir(), 'suite-local-'));
  t.after(() => rm(tmp, { recursive: true, force: true }));
  const dir = path.join(tmp, 'package-reply'),
    target = path.join(tmp, 'new'),
    profile = path.join(dir, 'profile');
  const ui = path.join(dir, 'ui');
  await mkdir(profile, { recursive: true });
  await mkdir(ui);
  await mkdir(target);
  const sha = (b) => createHash('sha256').update(b).digest('hex');
  const put = (file, data) => writeFile(file, JSON.stringify(data));
  const build = {
    exeSha256: 'a'.repeat(64),
    asarSha256: 'b'.repeat(64),
    buildSourceDigest: 'c'.repeat(64),
    sourceRevision: 'd'.repeat(40),
  };
  const runId = 'f34630c1-caa8-4ce2-913b-f8908683d60d',
    marker = 'suite-' + runId,
    created = '2026-11-25T07:00:00.000Z';
  const launchFile = path.join(dir, 'launch.json');
  await put(launchFile, {
    ...build,
    schema: 'cindy-packaged-launch-v1',
    sceneId: 'package-reply',
    runId,
    marker,
    profileDir: profile,
    mainPid: 93,
    mainCreatedUtc: created,
  });
  const ownerFile = path.join(ui, 'ownership.json');
  await put(ownerFile, {
    ...build,
    runId,
    mainCreatedUtc: created,
    auth: {
      allowed: true,
      before: { mode: 'signed-out', authenticated: false },
      after: { mode: 'local', authenticated: false, canEnter: true },
      consentAction: 'clicked-visible-test-profile-agree',
    },
  });
  await put(path.join(ui, 'receipt.json'), {
    schema: 'cindy-packaged-ui-v1',
    sceneId: 'package-reply',
    passed: true,
    runId,
    marker,
    profileDir: profile,
    mainPid: 93,
    sources: [{ file: 'ownership.json', sha256: sha(await readFile(ownerFile)) }],
  });
  await put(path.join(dir, 'cleanup.json'), {
    mainPid: 93,
    mainExited: true,
    observedCreation: created,
  });
  await put(path.join(profile, 'app-session.json'), { activeMode: 'local' });
  await put(path.join(profile, 'analytics-settings.json'), {
    privacyConsentAccepted: true,
    legacyConsentMigrationClosed: true,
  });
  await put(path.join(profile, 'unrelated.json'), { x: 1 });
  const result = await restoreTestProfile(launchFile, build, target);
  assert.deepEqual(Object.keys(result.files).sort(), [
    'analytics-settings.json',
    'app-session.json',
  ]);
  await assert.rejects(readFile(path.join(target, 'unrelated.json')), { code: 'ENOENT' });
  await assert.rejects(restoreTestProfile(launchFile, build, target), { code: 'EEXIST' });
  await assert.rejects(readTestProfile(launchFile, { ...build, exeSha256: '0'.repeat(64) }));
  await put(path.join(profile, 'app-session.json'), { activeMode: 'cloud' });
  await assert.rejects(readTestProfile(launchFile, build));
});

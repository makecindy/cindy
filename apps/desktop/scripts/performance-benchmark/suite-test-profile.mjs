import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { lstat, readFile, realpath, writeFile } from 'node:fs/promises';
import path from 'node:path';

const hash = (bytes) => createHash('sha256').update(bytes).digest('hex');
const same = (a, b) => path.relative(a, b) === '';
async function regular(file) {
  assert(
    same(await realpath(file), path.resolve(file)),
    'Test profile path resolves outside the supplied directory',
  );
  const stat = await lstat(file);
  assert(
    stat.isFile() && stat.nlink === 1 && stat.size < 2 * 1024 * 1024,
    'Unexpected test profile receipt',
  );
  const bytes = await readFile(file);
  return { value: JSON.parse(bytes), bytes, sha256: hash(bytes) };
}

// Restore only intact, non-secret preferences from a previously accepted benchmark profile.
export async function readTestProfile(launchFile, build) {
  const dir = path.dirname(launchFile);
  assert(
    path.basename(launchFile) === 'launch.json' && path.basename(dir) === 'package-reply',
    'Expected benchmark package-reply/launch.json',
  );
  const [launchRaw, receiptRaw, ownerRaw, cleanupRaw] = await Promise.all([
    regular(launchFile),
    regular(path.join(dir, 'ui', 'receipt.json')),
    regular(path.join(dir, 'ui', 'ownership.json')),
    regular(path.join(dir, 'cleanup.json')),
  ]);
  const launch = launchRaw.value,
    ui = receiptRaw.value,
    owner = ownerRaw.value,
    cleanup = cleanupRaw.value;
  assert(
    launch.schema === 'cindy-packaged-launch-v1' &&
      ui.schema === 'cindy-packaged-ui-v1' &&
      ui.passed === true,
  );
  assert(launch.sceneId === 'package-reply' && ui.sceneId === launch.sceneId);
  assert(
    launch.marker === 'suite-' + launch.runId &&
      ui.marker === launch.marker &&
      launch.runId === owner.runId &&
      ui.runId === owner.runId,
  );
  assert(
    same(launch.profileDir, path.join(dir, 'profile')) && same(ui.profileDir, launch.profileDir),
  );
  assert(
    ui.mainPid === launch.mainPid &&
      cleanup.mainPid === launch.mainPid &&
      cleanup.mainExited === true &&
      cleanup.observedCreation === launch.mainCreatedUtc &&
      owner.mainCreatedUtc === launch.mainCreatedUtc,
  );
  for (const k of ['exeSha256', 'asarSha256'])
    assert(launch[k] === build[k] && owner[k] === build[k], 'Test profile candidate hash mismatch');
  for (const k of ['sourceRevision', 'buildSourceDigest'])
    assert(launch[k] === build[k], 'Test profile source mismatch');
  assert(
    ui.sources.filter((s) => s.file === 'ownership.json' && s.sha256 === ownerRaw.sha256).length ===
      1,
  );
  assert(
    owner.auth?.allowed === true &&
      owner.auth.before?.mode === 'signed-out' &&
      owner.auth.before.authenticated === false &&
      owner.auth.after?.mode === 'local' &&
      owner.auth.after.authenticated === false &&
      owner.auth.after.canEnter === true &&
      owner.auth.consentAction === 'clicked-visible-test-profile-agree',
    'Missing accepted local-mode transition',
  );
  const files = {};
  for (const name of ['app-session.json', 'analytics-settings.json'])
    files[name] = await regular(path.join(launch.profileDir, name));
  assert.deepEqual(
    files['app-session.json'].value,
    { activeMode: 'local' },
    'Profile is not anonymous local mode',
  );
  const settings = files['analytics-settings.json'].value;
  assert(
    settings.privacyConsentAccepted === true &&
      Object.entries(settings).every(
        ([key, value]) =>
          ['legacyConsentMigrationClosed', 'privacyConsentAccepted'].includes(key) &&
          typeof value === 'boolean',
      ),
    'Unexpected analytics settings',
  );
  const provenance = {
    sourceRunId: launch.runId,
    launchSha256: launchRaw.sha256,
    receiptSha256: receiptRaw.sha256,
    ownershipSha256: ownerRaw.sha256,
    cleanupSha256: cleanupRaw.sha256,
    files: Object.fromEntries(Object.entries(files).map(([name, f]) => [name, f.sha256])),
  };
  return { files, provenance };
}
export async function restoreTestProfile(launchFile, build, dest, expected) {
  const { files, provenance } = await readTestProfile(launchFile, build);
  if (expected) assert.deepEqual(provenance, expected, 'Test profile changed since preflight');
  for (const [name, source] of Object.entries(files)) {
    const file = path.join(dest, name);
    await writeFile(file, source.bytes, { flag: 'wx' });
    assert.equal((await regular(file)).sha256, source.sha256);
  }
  return provenance;
}

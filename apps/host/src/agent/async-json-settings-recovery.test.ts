import assert from 'node:assert/strict';
import nativeFs from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import { fileURLToPath } from 'node:url';
import util from 'node:util';

import { configureAppDataDir, configureUserDataDir } from '../../../desktop/src/main/userDataPath.ts';
import { ownerScopedPath } from '../../../desktop/src/main/ownerContext.ts';
import { configureWindowsDirectoryPin } from '../../../desktop/src/main/utils/pinnedDirectory.ts';
import { configureHostOwner } from './claude-auth.mjs';
import { createAsyncJsonSettings } from './async-json-settings.ts';

const SUITE_PROFILE = nativeFs.mkdtempSync(path.join(os.tmpdir(), 'cindy-async-json-923-suite-'));
configureUserDataDir(SUITE_PROFILE);
configureAppDataDir(SUITE_PROFILE);
configureHostOwner({ userDataDir: SUITE_PROFILE, ownerId: 'owner-923' });

const {
  applyHostModelFavorite,
  getHostModelFavorites,
  resetHostModelFavoritesForTest,
} = await import('./model-favorites.ts');
const {
  applyNewMakerWorktreeBranchPreference,
  getNewMakerWorktreeBranchPreference,
} = await import('./worktree-branch-preferences.ts');
const {
  applyHostNewMakerDraftPref,
  applyHostNewMakerWorktreePref,
  getHostNewMakerDefaults,
  resetHostDraftPreferencesForTest,
  resetHostDraftPreferencesReadCacheForTest,
  syncHostProviderModelMemory,
} = await import('./remote-draft-preferences.ts');

test.after(() => {
  nativeFs.rmSync(SUITE_PROFILE, { recursive: true, force: true });
});

async function makeTempDir(t: TestContext, prefix = 'cindy-923-') {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), prefix));
  t.after(() => fs.rm(dir, { recursive: true, force: true }));
  return dir;
}

function listBackups(dir: string, baseName: string): string[] {
  return nativeFs.readdirSync(dir).filter(name => name.startsWith(`${baseName}.corrupt-`));
}

function listTemps(dir: string, baseName: string): string[] {
  return nativeFs.readdirSync(dir).filter(name => name.startsWith(`${baseName}.`) && name.endsWith('.tmp'));
}

function createStore(file: string, normalize?: (raw: unknown) => { count: number; nested?: Record<string, unknown> }) {
  const warnings: Array<{ message: string; meta?: unknown }> = [];
  const store = createAsyncJsonSettings<{ count: number; nested?: Record<string, unknown> }>({
    filePath: () => file,
    defaults: () => ({ count: 0 }),
    normalize: normalize ?? (raw => {
      if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return { count: 0 };
      const obj = raw as { count?: unknown; nested?: unknown };
      return {
        count: typeof obj.count === 'number' && Number.isInteger(obj.count) ? obj.count : 0,
        ...(obj.nested && typeof obj.nested === 'object' && !Array.isArray(obj.nested)
          ? { nested: obj.nested as Record<string, unknown> }
          : {}),
      };
    }),
    log: {
      warn(message, meta) {
        warnings.push({ message, meta });
      },
    },
    label: 'Test settings',
  });
  return { store, warnings };
}

test('backs up syntax-corrupt JSON to an independent inode with exact bytes and recovers across all three host stores', async t => {
  await resetHostModelFavoritesForTest();
  await resetHostDraftPreferencesForTest();
  t.after(async () => {
    await resetHostModelFavoritesForTest();
    await resetHostDraftPreferencesForTest();
  });

  const favFile = ownerScopedPath('host-model-favorites.json');
  await fs.mkdir(path.dirname(favFile), { recursive: true });
  const favCorrupt = Buffer.from('{corrupt-favorites\x00\n', 'utf8');
  await fs.writeFile(favFile, favCorrupt);
  const favOrigStat = nativeFs.lstatSync(favFile, { bigint: true });

  const favs = await applyHostModelFavorite({
    kind: 'add',
    item: { providerId: 'openai', modelId: 'gpt-5', agent: 'codex' },
  });
  assert.equal(favs.length, 1);
  const favBackups = listBackups(path.dirname(favFile), path.basename(favFile));
  assert.equal(favBackups.length, 1);
  const favBackupPath = path.join(path.dirname(favFile), favBackups[0]!);
  const favBackupStat = nativeFs.lstatSync(favBackupPath, { bigint: true });
  const favSavedStat = nativeFs.lstatSync(favFile, { bigint: true });
  assert.equal(favBackupStat.isFile(), true);
  assert.equal(favBackupStat.nlink, 1n);
  assert.notEqual(favBackupStat.ino, favOrigStat.ino);
  assert.notEqual(favBackupStat.ino, favSavedStat.ino);
  assert.deepEqual(await fs.readFile(favBackupPath), favCorrupt);
  assert.deepEqual(listTemps(path.dirname(favFile), path.basename(favFile)), []);

  const branchFile = path.join(SUITE_PROFILE, 'new-maker-worktree-branch-preferences.json');
  const branchCorrupt = Buffer.from('{"preferences": [unterminated', 'utf8');
  await fs.writeFile(branchFile, branchCorrupt);
  const branchOrigStat = nativeFs.lstatSync(branchFile, { bigint: true });
  const repo = path.join(SUITE_PROFILE, 'repo-a');
  const branchSnap = await applyNewMakerWorktreeBranchPreference({ baseRepo: repo, sourceBranch: 'main' }, () => {});
  assert.equal(branchSnap.sourceBranch, 'main');
  assert.equal((await getNewMakerWorktreeBranchPreference(repo))?.sourceBranch, 'main');
  const branchBackups = listBackups(path.dirname(branchFile), path.basename(branchFile));
  assert.equal(branchBackups.length, 1);
  const branchBackupPath = path.join(path.dirname(branchFile), branchBackups[0]!);
  const branchBackupStat = nativeFs.lstatSync(branchBackupPath, { bigint: true });
  assert.equal(branchBackupStat.nlink, 1n);
  assert.notEqual(branchBackupStat.ino, branchOrigStat.ino);
  assert.deepEqual(await fs.readFile(branchBackupPath), branchCorrupt);

  const draftFile = ownerScopedPath('host-new-maker-defaults.json');
  await fs.mkdir(path.dirname(draftFile), { recursive: true });
  await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3', active: true, markModelChoice: true, effort: 'high',
  });
  await syncHostProviderModelMemory(
    { 'pi:*': { effortByModel: { 'kimi-k3': 'max' }, fastByModel: { 'kimi-k3': true } } },
    () => {},
    () => {},
    () => {},
  );
  const draftCorrupt = Buffer.from('{corrupt-draft-after-cache', 'utf8');
  await fs.writeFile(draftFile, draftCorrupt);
  const draftOrigStat = nativeFs.lstatSync(draftFile, { bigint: true });

  await applyHostNewMakerWorktreePref({ worktreeEnabled: false });
  const draftAfter = await getHostNewMakerDefaults('pi');
  assert.equal(draftAfter.worktreeEnabled, false);
  assert.equal(draftAfter.providerModelMemory?.['pi:*']?.effortByModel['kimi-k3'], 'max');
  assert.equal(draftAfter.providerModelMemory?.['pi:*']?.fastByModel['kimi-k3'], true);
  const draftBackups = listBackups(path.dirname(draftFile), path.basename(draftFile));
  assert.equal(draftBackups.length, 1);
  const draftBackupPath = path.join(path.dirname(draftFile), draftBackups[0]!);
  const draftBackupStat = nativeFs.lstatSync(draftBackupPath, { bigint: true });
  assert.equal(draftBackupStat.nlink, 1n);
  assert.notEqual(draftBackupStat.ino, draftOrigStat.ino);
  assert.deepEqual(await fs.readFile(draftBackupPath), draftCorrupt);

  const emptyDir = await makeTempDir(t);
  const emptyFile = path.join(emptyDir, 'empty.json');
  await fs.writeFile(emptyFile, Buffer.alloc(0));
  const { store: emptyStore } = createStore(emptyFile);
  await emptyStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined }));
  assert.equal(JSON.parse(await fs.readFile(emptyFile, 'utf8')).count, 1);
  const emptyBackups = listBackups(emptyDir, 'empty.json');
  assert.equal(emptyBackups.length, 1);
  assert.deepEqual(await fs.readFile(path.join(emptyDir, emptyBackups[0]!)), Buffer.alloc(0));
});

test('rejects any top-level version or schemaVersion before normalize and change while allowing nested keys', async t => {
  const dir = await makeTempDir(t);
  const unsupportedPayloads = [
    JSON.stringify({ version: 99, future: 1 }),
    JSON.stringify({ version: 0, count: 1 }),
    JSON.stringify({ version: null, count: 1 }),
    JSON.stringify({ version: '1', count: 1 }),
    JSON.stringify({ schemaVersion: 0, count: 1 }),
    JSON.stringify({ schemaVersion: null, count: 1 }),
    JSON.stringify({ schemaVersion: 'v2', count: 1 }),
  ];

  for (const [index, payload] of unsupportedPayloads.entries()) {
    const file = path.join(dir, `versioned-${index}.json`);
    await fs.writeFile(file, payload, 'utf8');
    const beforeStat = nativeFs.lstatSync(file, { bigint: true });
    let normalizeCalls = 0;
    let changeCalls = 0;
    const { store } = createStore(file, raw => {
      normalizeCalls += 1;
      return { count: typeof (raw as { count?: unknown })?.count === 'number' ? (raw as { count: number }).count : 0 };
    });

    await assert.rejects(
      () => store.update(cur => {
        changeCalls += 1;
        return { next: { count: cur.count + 1 }, result: undefined };
      }),
      { code: 'UNSUPPORTED_SETTINGS_VERSION' },
    );

    assert.equal(normalizeCalls, 0);
    assert.equal(changeCalls, 0);
    assert.equal(await fs.readFile(file, 'utf8'), payload);
    assert.equal(nativeFs.lstatSync(file, { bigint: true }).ino, beforeStat.ino);
    assert.deepEqual(listBackups(dir, path.basename(file)), []);
    assert.deepEqual(listTemps(dir, path.basename(file)), []);
  }

  const nestedFile = path.join(dir, 'nested.json');
  await fs.writeFile(nestedFile, JSON.stringify({ count: 3, nested: { version: 2, schemaVersion: 'v2' } }), 'utf8');
  const { store: nestedStore } = createStore(nestedFile);
  await nestedStore.update(cur => ({ next: { count: cur.count + 1, nested: cur.nested }, result: undefined }));
  assert.deepEqual(JSON.parse(await fs.readFile(nestedFile, 'utf8')), {
    count: 4,
    nested: { version: 2, schemaVersion: 'v2' },
  });
});

test('cached draft snapshot never bypasses disk top-level version check', async t => {
  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());

  await applyHostNewMakerDraftPref({
    agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3', active: true, markModelChoice: true, effort: 'high',
  });
  await syncHostProviderModelMemory(
    { 'pi:*': { effortByModel: { 'kimi-k3': 'max' }, fastByModel: {} } },
    () => {},
    () => {},
    () => {},
  );

  const draftFile = ownerScopedPath('host-new-maker-defaults.json');
  const futurePayload = JSON.stringify({ version: 99, futureFeature: true });
  await fs.writeFile(draftFile, futurePayload, 'utf8');
  const beforeStat = nativeFs.lstatSync(draftFile, { bigint: true });
  const backupsBefore = listBackups(path.dirname(draftFile), path.basename(draftFile));

  await assert.rejects(
    () => applyHostNewMakerWorktreePref({ worktreeEnabled: false }),
    { code: 'UNSUPPORTED_SETTINGS_VERSION' },
  );
  assert.equal(await fs.readFile(draftFile, 'utf8'), futurePayload);
  assert.equal(nativeFs.lstatSync(draftFile, { bigint: true }).ino, beforeStat.ino);
  assert.deepEqual(listBackups(path.dirname(draftFile), path.basename(draftFile)), backupsBefore);

  const schemaPayload = JSON.stringify({ schemaVersion: null, futureFeature: true });
  await fs.writeFile(draftFile, schemaPayload, 'utf8');
  await assert.rejects(
    () => applyHostNewMakerDraftPref({ agent: 'pi', providerId: 'inferx', modelId: 'kimi-k3', active: false, effort: 'low' }),
    { code: 'UNSUPPORTED_SETTINGS_VERSION' },
  );
  assert.equal(await fs.readFile(draftFile, 'utf8'), schemaPayload);

  const favFile = ownerScopedPath('host-model-favorites.json');
  await fs.mkdir(path.dirname(favFile), { recursive: true });
  await fs.writeFile(favFile, futurePayload, 'utf8');
  await assert.rejects(
    () => applyHostModelFavorite({
      kind: 'add',
      item: { providerId: 'openai', modelId: 'gpt-5', agent: 'codex' },
    }),
    { code: 'UNSUPPORTED_SETTINGS_VERSION' },
  );
  assert.equal(await fs.readFile(favFile, 'utf8'), futurePayload);

  const branchFile = path.join(SUITE_PROFILE, 'new-maker-worktree-branch-preferences.json');
  const branchFuture = JSON.stringify({ schemaVersion: 0, preferences: {} });
  await fs.writeFile(branchFile, branchFuture, 'utf8');
  await assert.rejects(
    () => applyNewMakerWorktreeBranchPreference({ baseRepo: path.join(SUITE_PROFILE, 'repo-v'), sourceBranch: 'main' }, () => {}),
    { code: 'UNSUPPORTED_SETTINGS_VERSION' },
  );
  assert.equal(await fs.readFile(branchFile, 'utf8'), branchFuture);

  resetHostDraftPreferencesReadCacheForTest();
});

test('propagates normalize and change errors without backup or touching original file, and read has no write side effects', async t => {
  const dir = await makeTempDir(t);

  const normFile = path.join(dir, 'normalize-throws.json');
  const normBody = JSON.stringify({ count: 7 });
  await fs.writeFile(normFile, normBody, 'utf8');
  const normErr = Object.assign(new Error('normalize boom'), { code: 'NORMALIZE_BOOM' });
  let changeCalled = false;
  const { store: normStore } = createStore(normFile, () => {
    throw normErr;
  });
  await assert.rejects(
    () => normStore.update(cur => {
      changeCalled = true;
      return { next: cur, result: undefined };
    }),
    err => err === normErr,
  );
  assert.equal(changeCalled, false);
  assert.equal(await fs.readFile(normFile, 'utf8'), normBody);
  assert.deepEqual(listBackups(dir, 'normalize-throws.json'), []);

  await resetHostModelFavoritesForTest();
  t.after(() => resetHostModelFavoritesForTest());
  const favFile = ownerScopedPath('host-model-favorites.json');
  await fs.mkdir(path.dirname(favFile), { recursive: true });
  const corruptFav = '{broken-before-remove';
  await fs.writeFile(favFile, corruptFav, 'utf8');
  const favBeforeStat = nativeFs.lstatSync(favFile, { bigint: true });
  const backupsBeforeRemove = listBackups(path.dirname(favFile), path.basename(favFile));

  assert.deepEqual(await getHostModelFavorites(), []);
  assert.equal(await fs.readFile(favFile, 'utf8'), corruptFav);
  assert.deepEqual(listBackups(path.dirname(favFile), path.basename(favFile)), backupsBeforeRemove);

  await assert.rejects(
    () => applyHostModelFavorite({
      kind: 'remove',
      expected: { uid: 'fav-1', providerId: 'openai', modelId: 'gpt-5', agent: 'codex' },
    }),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(await fs.readFile(favFile, 'utf8'), corruptFav);
  assert.equal(nativeFs.lstatSync(favFile, { bigint: true }).ino, favBeforeStat.ino);
  assert.deepEqual(listBackups(path.dirname(favFile), path.basename(favFile)), backupsBeforeRemove);

  const readOnlyFile = path.join(dir, 'readonly-corrupt.json');
  await fs.writeFile(readOnlyFile, '{not-json', 'utf8');
  const { store: readStore } = createStore(readOnlyFile);
  assert.deepEqual(await readStore.read(), { count: 0 });
  assert.equal(await fs.readFile(readOnlyFile, 'utf8'), '{not-json');
  assert.deepEqual(listBackups(dir, 'readonly-corrupt.json'), []);
  assert.deepEqual(listTemps(dir, 'readonly-corrupt.json'), []);
});

test('removes incomplete backup on failure without touching foreign swapped backup or original', async t => {
  const dir = await makeTempDir(t);

  const failFile = path.join(dir, 'backup-write-fail.json');
  await fs.writeFile(failFile, '{bad-json', 'utf8');
  const { store: failStore } = createStore(failFile);

  const origOpen = fs.open;
  const origWriteFile = fs.writeFile;
  const backupHandles = new WeakSet<fs.FileHandle>();
  const openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await origOpen(...args);
    if (String(args[0]).includes('.corrupt-')) backupHandles.add(handle);
    return handle;
  });
  const writeMock = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    if (backupHandles.has(args[0] as fs.FileHandle)) {
      await origWriteFile(args[0], Buffer.from('{par'));
      throw Object.assign(new Error('disk full'), { code: 'ENOSPC' });
    }
    return origWriteFile(...args);
  });

  try {
    await assert.rejects(
      () => failStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'ENOSPC' },
    );
  } finally {
    openMock.mock.restore();
    writeMock.mock.restore();
  }
  assert.equal(await fs.readFile(failFile, 'utf8'), '{bad-json');
  assert.deepEqual(listBackups(dir, 'backup-write-fail.json'), []);
  assert.deepEqual(listTemps(dir, 'backup-write-fail.json'), []);

  const swappedFile = path.join(dir, 'backup-swapped-during-verify.json');
  await fs.writeFile(swappedFile, '{bad-json-2', 'utf8');
  const { store: swappedStore } = createStore(swappedFile);
  let capturedBackupPath = '';
  const openMock2 = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const target = String(args[0]);
    if (target.includes('.corrupt-') && capturedBackupPath && target === capturedBackupPath) {
      const foreignTmp = path.join(dir, 'foreign-owner.txt');
      nativeFs.writeFileSync(foreignTmp, 'FOREIGN-DATA', 'utf8');
      nativeFs.renameSync(foreignTmp, capturedBackupPath);
    }
    const handle = await origOpen(...args);
    if (target.includes('.corrupt-') && !capturedBackupPath) capturedBackupPath = target;
    return handle;
  });

  try {
    await assert.rejects(
      () => swappedStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
  } finally {
    openMock2.mock.restore();
  }
  assert.equal(await fs.readFile(swappedFile, 'utf8'), '{bad-json-2');
  assert.equal(await fs.readFile(capturedBackupPath, 'utf8'), 'FOREIGN-DATA');
  assert.deepEqual(listTemps(dir, 'backup-swapped-during-verify.json'), []);
});

test('refuses write after backup when scope or hold invalidates or temp write fails, preserving original and verified backup', async t => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'hold-after-backup.json');
  await fs.writeFile(file, '{corrupt-before-hold', 'utf8');
  const origStat = nativeFs.lstatSync(file, { bigint: true });
  const { store } = createStore(file);

  let holdTriggered = false;
  let callsAfterBackup = 0;
  const origOpen = fs.open;
  const openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const target = String(args[0]);
    if (target.endsWith('.tmp')) holdTriggered = true;
    return origOpen(...args);
  });

  try {
    await assert.rejects(
      () => store.update(
        cur => ({ next: { count: cur.count + 1 }, result: undefined }),
        () => {
          if (holdTriggered) {
            callsAfterBackup += 1;
            throw Object.assign(new Error('Profile held after backup'), { code: 'PROFILE_HELD' });
          }
        },
      ),
      { code: 'PROFILE_HELD' },
    );
  } finally {
    openMock.mock.restore();
  }
  assert.ok(callsAfterBackup >= 1);
  assert.equal(await fs.readFile(file, 'utf8'), '{corrupt-before-hold');
  assert.equal(nativeFs.lstatSync(file, { bigint: true }).ino, origStat.ino);
  const backups = listBackups(dir, 'hold-after-backup.json');
  assert.equal(backups.length, 1);
  assert.equal(await fs.readFile(path.join(dir, backups[0]!), 'utf8'), '{corrupt-before-hold');
  assert.deepEqual(listTemps(dir, 'hold-after-backup.json'), []);

  const file2 = path.join(dir, 'tmp-write-fail.json');
  await fs.writeFile(file2, '{corrupt-tmp-fail', 'utf8');
  const { store: store2 } = createStore(file2);
  const tmpHandles = new WeakSet<fs.FileHandle>();
  const origWriteFile = fs.writeFile;
  const openMock2 = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await origOpen(...args);
    if (String(args[0]).endsWith('.tmp')) tmpHandles.add(handle);
    return handle;
  });
  const writeMock2 = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    if (tmpHandles.has(args[0] as fs.FileHandle)) {
      throw Object.assign(new Error('temp write failed'), { code: 'EIO' });
    }
    return origWriteFile(...args);
  });

  try {
    await assert.rejects(
      () => store2.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'EIO' },
    );
  } finally {
    openMock2.mock.restore();
    writeMock2.mock.restore();
  }
  assert.equal(await fs.readFile(file2, 'utf8'), '{corrupt-tmp-fail');
  assert.equal(listBackups(dir, 'tmp-write-fail.json').length, 1);
  assert.deepEqual(listTemps(dir, 'tmp-write-fail.json'), []);
});

test('aborts without overwriting when missing file is concurrently created, original is swapped or edited in place, or backup is swapped before replace', async t => {
  const dir = await makeTempDir(t);
  const origWriteFile = fs.writeFile;
  const origOpen = fs.open;

  const missingFile = path.join(dir, 'race-missing.json');
  const { store: missingStore } = createStore(missingFile);
  const missingTmp = new WeakSet<fs.FileHandle>();
  let openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await origOpen(...args);
    if (String(args[0]).endsWith('.tmp')) missingTmp.add(handle);
    return handle;
  });
  let writeMock = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    await origWriteFile(...args);
    if (missingTmp.has(args[0] as fs.FileHandle)) {
      nativeFs.writeFileSync(missingFile, '{"count":999}\n', 'utf8');
    }
  });
  try {
    await assert.rejects(
      () => missingStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
  } finally {
    openMock.mock.restore();
    writeMock.mock.restore();
  }
  assert.equal(await fs.readFile(missingFile, 'utf8'), '{"count":999}\n');
  assert.deepEqual(listTemps(dir, 'race-missing.json'), []);

  const swapFile = path.join(dir, 'race-swap.json');
  await fs.writeFile(swapFile, '{"count":1}\n', 'utf8');
  const { store: swapStore } = createStore(swapFile);
  const swapTmp = new WeakSet<fs.FileHandle>();
  openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await origOpen(...args);
    if (String(args[0]).endsWith('.tmp')) swapTmp.add(handle);
    return handle;
  });
  writeMock = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    await origWriteFile(...args);
    if (swapTmp.has(args[0] as fs.FileHandle)) {
      const replacement = path.join(dir, 'replacement.json');
      nativeFs.writeFileSync(replacement, '{"count":777}\n', 'utf8');
      nativeFs.renameSync(replacement, swapFile);
    }
  });
  try {
    await assert.rejects(
      () => swapStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
  } finally {
    openMock.mock.restore();
    writeMock.mock.restore();
  }
  assert.equal(await fs.readFile(swapFile, 'utf8'), '{"count":777}\n');
  assert.deepEqual(listTemps(dir, 'race-swap.json'), []);

  const inPlaceFile = path.join(dir, 'race-inplace.json');
  await fs.writeFile(inPlaceFile, '{"count":1}\n', 'utf8');
  const { store: inPlaceStore } = createStore(inPlaceFile);
  const inPlaceTmp = new WeakSet<fs.FileHandle>();
  openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await origOpen(...args);
    if (String(args[0]).endsWith('.tmp')) inPlaceTmp.add(handle);
    return handle;
  });
  writeMock = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    await origWriteFile(...args);
    if (inPlaceTmp.has(args[0] as fs.FileHandle)) {
      const fd = nativeFs.openSync(inPlaceFile, 'r+');
      try {
        nativeFs.writeSync(fd, '{"count":8}\n', 0, 'utf8');
      } finally {
        nativeFs.closeSync(fd);
      }
    }
  });
  try {
    await assert.rejects(
      () => inPlaceStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
  } finally {
    openMock.mock.restore();
    writeMock.mock.restore();
  }
  assert.equal(await fs.readFile(inPlaceFile, 'utf8'), '{"count":8}\n');
  assert.deepEqual(listTemps(dir, 'race-inplace.json'), []);

  const backupSwapFile = path.join(dir, 'race-backup-swap.json');
  await fs.writeFile(backupSwapFile, '{corrupt-orig', 'utf8');
  const { store: backupSwapStore } = createStore(backupSwapFile);
  const backupSwapTmp = new WeakSet<fs.FileHandle>();
  openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const handle = await origOpen(...args);
    if (String(args[0]).endsWith('.tmp')) backupSwapTmp.add(handle);
    return handle;
  });
  writeMock = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
    await origWriteFile(...args);
    if (backupSwapTmp.has(args[0] as fs.FileHandle)) {
      const backups = listBackups(dir, 'race-backup-swap.json');
      assert.equal(backups.length, 1);
      const fakeBackup = path.join(dir, 'fake-backup.bak');
      nativeFs.writeFileSync(fakeBackup, '{corrupt-orig', 'utf8');
      nativeFs.renameSync(fakeBackup, path.join(dir, backups[0]!));
    }
  });
  try {
    await assert.rejects(
      () => backupSwapStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
  } finally {
    openMock.mock.restore();
    writeMock.mock.restore();
  }
  assert.equal(await fs.readFile(backupSwapFile, 'utf8'), '{corrupt-orig');
  assert.deepEqual(listTemps(dir, 'race-backup-swap.json'), []);
});

test('never follows symlinks or hard links at initial read or before replace and rechecks scope after async verification', async t => {
  const dir = await makeTempDir(t);
  const outsideDir = await makeTempDir(t, 'cindy-923-outside-');
  const outsideTarget = path.join(outsideDir, 'target.json');
  await fs.writeFile(outsideTarget, '{"count":42}\n', 'utf8');

  const symlinkFile = path.join(dir, 'symlink-settings.json');
  let symlinkCreated = false;
  try {
    nativeFs.symlinkSync(outsideTarget, symlinkFile, 'file');
    symlinkCreated = true;
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || (code !== 'EPERM' && code !== 'EACCES')) throw error;
  }
  if (symlinkCreated) {
    const { store: symStore } = createStore(symlinkFile);
    await assert.rejects(
      () => symStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
    assert.equal(await fs.readFile(outsideTarget, 'utf8'), '{"count":42}\n');
    assert.equal(nativeFs.lstatSync(symlinkFile).isSymbolicLink(), true);

    const swapToLink = path.join(dir, 'swap-to-symlink.json');
    await fs.writeFile(swapToLink, '{"count":1}\n', 'utf8');
    const { store: swapLinkStore } = createStore(swapToLink);
    const origOpen = fs.open;
    const origWriteFile = fs.writeFile;
    const tmpHandles = new WeakSet<fs.FileHandle>();
    const openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      const handle = await origOpen(...args);
      if (String(args[0]).endsWith('.tmp')) tmpHandles.add(handle);
      return handle;
    });
    const writeMock = t.mock.method(fs, 'writeFile', async (...args: Parameters<typeof fs.writeFile>) => {
      await origWriteFile(...args);
      if (tmpHandles.has(args[0] as fs.FileHandle)) {
        nativeFs.unlinkSync(swapToLink);
        nativeFs.symlinkSync(outsideTarget, swapToLink, 'file');
      }
    });
    try {
      await assert.rejects(
        () => swapLinkStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
        { code: 'PRECONDITION_FAILED' },
      );
    } finally {
      openMock.mock.restore();
      writeMock.mock.restore();
    }
    assert.equal(await fs.readFile(outsideTarget, 'utf8'), '{"count":42}\n');
    assert.equal(nativeFs.lstatSync(swapToLink).isSymbolicLink(), true);
  }

  if (process.platform === 'win32') {
    const junctionDir = path.join(dir, 'junction-dir');
    nativeFs.symlinkSync(outsideDir, junctionDir, 'junction');
    const junctionFile = path.join(junctionDir, 'target.json');
    const { store: junctionStore } = createStore(junctionFile);
    await assert.rejects(
      () => junctionStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
    assert.equal(await fs.readFile(outsideTarget, 'utf8'), '{"count":42}\n');
  }

  const hardLinkTarget = path.join(dir, 'hardlink-peer.json');
  const hardLinkFile = path.join(dir, 'hardlink-settings.json');
  await fs.writeFile(hardLinkTarget, '{"count":5}\n', 'utf8');
  nativeFs.linkSync(hardLinkTarget, hardLinkFile);
  const { store: hardLinkStore } = createStore(hardLinkFile);
  await assert.rejects(
    () => hardLinkStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
    { code: 'PRECONDITION_FAILED' },
  );
  assert.equal(await fs.readFile(hardLinkTarget, 'utf8'), '{"count":5}\n');

  const scopeFile = path.join(dir, 'scope-after-async-verify.json');
  await fs.writeFile(scopeFile, '{"count":1}\n', 'utf8');
  const { store: scopeStore } = createStore(scopeFile);
  let invalidateAfterSecondRead = false;
  let readOpenCount = 0;
  const origOpen = fs.open;
  const openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
    const target = String(args[0]);
    const handle = await origOpen(...args);
    if (path.basename(target) === 'scope-after-async-verify.json') {
      readOpenCount += 1;
      if (readOpenCount === 2) invalidateAfterSecondRead = true;
    }
    return handle;
  });
  try {
    await assert.rejects(
      () => scopeStore.update(
        cur => ({ next: { count: cur.count + 1 }, result: undefined }),
        () => {
          if (invalidateAfterSecondRead) {
            throw Object.assign(new Error('Scope changed after verify'), { code: 'OWNER_CHANGED' });
          }
        },
      ),
      { code: 'OWNER_CHANGED' },
    );
  } finally {
    openMock.mock.restore();
  }
  assert.equal(await fs.readFile(scopeFile, 'utf8'), '{"count":1}\n');
});

test('re-verifies original file during retry wait after transient EBUSY and aborts when original changes', async t => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'retry-modify.json');
  await fs.writeFile(file, '{"count":1}\n', 'utf8');
  const { store } = createStore(file);

  if (process.platform === 'win32') {
    const realBinary = path.resolve(
      path.dirname(fileURLToPath(import.meta.url)),
      '../../../desktop/resources/tools/windows-directory-pin/directory_pin.node',
    );
    const wrapperPath = path.join(dir, 'pin-retry-wrapper.cjs');
    const markerFile = path.join(dir, 'retry-attempts.txt');
    nativeFs.writeFileSync(
      wrapperPath,
      [
        `const fs = require('node:fs');`,
        `const real = require(${JSON.stringify(realBinary)});`,
        `let calls = 0;`,
        `module.exports = {`,
        `  profileWindow: (...a) => real.profileWindow(...a),`,
        `  open: (...a) => real.open(...a),`,
        `  verify: (...a) => real.verify(...a),`,
        `  close: (...a) => real.close(...a),`,
        `  replaceSibling(...args) {`,
        `    calls += 1;`,
        `    fs.writeFileSync(${JSON.stringify(markerFile)}, String(calls), 'utf8');`,
        `    if (calls === 1) {`,
        `      fs.writeFileSync(${JSON.stringify(file)}, '{"count":555}\\n', 'utf8');`,
        `      throw Object.assign(new Error('busy'), { code: 'EBUSY' });`,
        `    }`,
        `    return real.replaceSibling(...args);`,
        `  },`,
        `};`,
      ].join('\n'),
      'utf8',
    );
    configureWindowsDirectoryPin(wrapperPath);
    t.after(() => configureWindowsDirectoryPin(realBinary));
    await assert.rejects(
      () => store.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
    assert.equal(await fs.readFile(markerFile, 'utf8'), '1');
    assert.equal(await fs.readFile(file, 'utf8'), '{"count":555}\n');
    assert.deepEqual(listTemps(dir, 'retry-modify.json'), []);

    const corruptRetryFile = path.join(dir, 'retry-backup-swap.json');
    await fs.writeFile(corruptRetryFile, '{corrupt-win-retry', 'utf8');
    const { store: corruptRetryStore } = createStore(corruptRetryFile);
    const wrapper2Path = path.join(dir, 'pin-retry-backup-wrapper.cjs');
    const marker2File = path.join(dir, 'retry-backup-attempts.txt');
    nativeFs.writeFileSync(
      wrapper2Path,
      [
        `const fs = require('node:fs');`,
        `const path = require('node:path');`,
        `const real = require(${JSON.stringify(realBinary)});`,
        `let calls = 0;`,
        `module.exports = {`,
        `  profileWindow: (...a) => real.profileWindow(...a),`,
        `  open: (...a) => real.open(...a),`,
        `  verify: (...a) => real.verify(...a),`,
        `  close: (...a) => real.close(...a),`,
        `  replaceSibling(...args) {`,
        `    calls += 1;`,
        `    fs.writeFileSync(${JSON.stringify(marker2File)}, String(calls), 'utf8');`,
        `    if (calls === 1) {`,
        `      const dirPath = ${JSON.stringify(dir)};`,
        `      const bk = fs.readdirSync(dirPath).find(n => n.startsWith('retry-backup-swap.json.corrupt-'));`,
        `      if (bk) fs.writeFileSync(path.join(dirPath, bk), '{tampered-backup', 'utf8');`,
        `      throw Object.assign(new Error('busy'), { code: 'EBUSY' });`,
        `    }`,
        `    return real.replaceSibling(...args);`,
        `  },`,
        `};`,
      ].join('\n'),
      'utf8',
    );
    configureWindowsDirectoryPin(wrapper2Path);
    await assert.rejects(
      () => corruptRetryStore.update(cur => ({ next: { count: cur.count + 1 }, result: undefined })),
      { code: 'PRECONDITION_FAILED' },
    );
    assert.equal(await fs.readFile(marker2File, 'utf8'), '1');
    assert.equal(await fs.readFile(corruptRetryFile, 'utf8'), '{corrupt-win-retry');
    assert.deepEqual(listTemps(dir, 'retry-backup-swap.json'), []);

    const cleanWinFile = path.join(dir, 'retry-clean-win.json');
    await fs.writeFile(cleanWinFile, '{corrupt-win-ok', 'utf8');
    const { store: cleanWinStore } = createStore(cleanWinFile);
    const wrapper3Path = path.join(dir, 'pin-retry-clean-wrapper.cjs');
    const marker3File = path.join(dir, 'retry-clean-attempts.txt');
    nativeFs.writeFileSync(
      wrapper3Path,
      [
        `const fs = require('node:fs');`,
        `const real = require(${JSON.stringify(realBinary)});`,
        `let calls = 0;`,
        `module.exports = {`,
        `  profileWindow: (...a) => real.profileWindow(...a),`,
        `  open: (...a) => real.open(...a),`,
        `  verify: (...a) => real.verify(...a),`,
        `  close: (...a) => real.close(...a),`,
        `  replaceSibling(...args) {`,
        `    calls += 1;`,
        `    fs.writeFileSync(${JSON.stringify(marker3File)}, String(calls), 'utf8');`,
        `    if (calls === 1) throw Object.assign(new Error('busy'), { code: 'EBUSY' });`,
        `    return real.replaceSibling(...args);`,
        `  },`,
        `};`,
      ].join('\n'),
      'utf8',
    );
    configureWindowsDirectoryPin(wrapper3Path);
    await cleanWinStore.update(cur => ({ next: { count: cur.count + 3 }, result: undefined }));
    assert.equal(await fs.readFile(marker3File, 'utf8'), '2');
    assert.deepEqual(JSON.parse(await fs.readFile(cleanWinFile, 'utf8')), { count: 3 });
    assert.equal(listBackups(dir, 'retry-clean-win.json').length, 1);
    assert.deepEqual(listTemps(dir, 'retry-clean-win.json'), []);
    return;
  }

  const origRename = fs.rename;
  const origPlatform = Object.getOwnPropertyDescriptor(process, 'platform')!;
  let renameAttempts = 0;
  let flippedPlatform = false;
  const restorePlatform = () => {
    if (flippedPlatform) {
      Object.defineProperty(process, 'platform', origPlatform);
      flippedPlatform = false;
    }
  };
  const renameMock = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    renameAttempts += 1;
    if (renameAttempts === 1) {
      nativeFs.writeFileSync(file, '{"count":555}\n', 'utf8');
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      flippedPlatform = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return origRename(...args);
  });
  try {
    await assert.rejects(
      () => store.update(cur => ({ next: { count: cur.count + 1 }, result: undefined }), restorePlatform),
      { code: 'PRECONDITION_FAILED' },
    );
  } finally {
    restorePlatform();
    renameMock.mock.restore();
  }
  assert.equal(renameAttempts, 1);
  assert.equal(await fs.readFile(file, 'utf8'), '{"count":555}\n');
  assert.deepEqual(listTemps(dir, 'retry-modify.json'), []);

  const cleanFile = path.join(dir, 'retry-clean.json');
  await fs.writeFile(cleanFile, '{corrupt-retry-ok', 'utf8');
  const { store: cleanStore } = createStore(cleanFile);
  let cleanAttempts = 0;
  let cleanFlipped = false;
  const restoreCleanPlatform = () => {
    if (cleanFlipped) {
      Object.defineProperty(process, 'platform', origPlatform);
      cleanFlipped = false;
    }
  };
  const renameMock2 = t.mock.method(fs, 'rename', async (...args: Parameters<typeof fs.rename>) => {
    cleanAttempts += 1;
    if (cleanAttempts === 1) {
      Object.defineProperty(process, 'platform', { value: 'win32', configurable: true });
      cleanFlipped = true;
      throw Object.assign(new Error('busy'), { code: 'EBUSY' });
    }
    return origRename(...args);
  });
  try {
    await cleanStore.update(cur => ({ next: { count: cur.count + 2 }, result: undefined }), restoreCleanPlatform);
  } finally {
    restoreCleanPlatform();
    renameMock2.mock.restore();
  }
  assert.equal(cleanAttempts, 2);
  assert.deepEqual(JSON.parse(await fs.readFile(cleanFile, 'utf8')), { count: 2 });
  assert.equal(listBackups(dir, 'retry-clean.json').length, 1);
  assert.deepEqual(listTemps(dir, 'retry-clean.json'), []);
});

test('preserves reset and createIfMissing semantics and falls back to defaults when draft cache is empty', async t => {
  const dir = await makeTempDir(t);
  const file = path.join(dir, 'lifecycle.json');
  const { store } = createStore(file);

  assert.equal(await store.createIfMissing({ count: 5 }, () => {}), true);
  assert.equal(await store.createIfMissing({ count: 9 }, () => {}), false);
  assert.deepEqual(await store.read(), { count: 5 });

  let validatedCount = -1;
  await store.reset(() => {}, value => {
    validatedCount = value.count;
  });
  assert.equal(validatedCount, 5);
  assert.equal(nativeFs.existsSync(file), false);

  await resetHostDraftPreferencesForTest();
  t.after(() => resetHostDraftPreferencesForTest());
  const draftFile = ownerScopedPath('host-new-maker-defaults.json');
  await fs.mkdir(path.dirname(draftFile), { recursive: true });
  await fs.writeFile(draftFile, '{corrupt-uncached-draft', 'utf8');
  resetHostDraftPreferencesReadCacheForTest();
  await applyHostNewMakerWorktreePref({ worktreeEnabled: false });
  const after = await getHostNewMakerDefaults('pi');
  assert.equal(after.worktreeEnabled, false);
  assert.equal(after.model, undefined);
});

test('aborts and cleans temp files when main or backup changes late during second backup verification', async t => {
  const corrupt = 'NOTJSON_923_LATE';
  const fresh = '{"schemaVersion":7,"choice":"fresh"}';
  for (const mode of ['inPlace', 'lateReplace', 'lostBackup'] as const) {
    const dir = nativeFs.realpathSync(await makeTempDir(t, `cindy-923-${mode}-`));
    const file = path.join(dir, 'late-demo.json');
    await fs.writeFile(file, corrupt, 'utf8');
    const { store } = createStore(file);

    const origOpen = fs.open;
    let bakOpens = 0;
    let injected = false;
    const openMock = t.mock.method(fs, 'open', async (...args: Parameters<typeof fs.open>) => {
      const target = String(args[0]);
      const flags = typeof args[1] === 'number' ? args[1] : 0;
      const isBakRead = target.endsWith('.bak') && (flags & nativeFs.constants.O_WRONLY) === 0;
      if (isBakRead) bakOpens += 1;
      const handle = await origOpen(...args);
      if (isBakRead && bakOpens === 2) {
        if (mode === 'lostBackup') {
          const origClose = handle.close.bind(handle);
          handle.close = async () => {
            await origClose();
            nativeFs.writeFileSync(target, 'tampered-after-close', 'utf8');
            injected = true;
          };
        } else {
          const origRead = handle.read.bind(handle);
          handle.read = (async (...readArgs: Parameters<typeof origRead>) => {
            if (!injected) {
              injected = true;
              if (mode === 'inPlace') {
                nativeFs.writeFileSync(file, fresh, 'utf8');
              } else {
                const other = path.join(dir, 'concurrent.json');
                nativeFs.writeFileSync(other, fresh, 'utf8');
                nativeFs.renameSync(other, file);
              }
            }
            return origRead(...readArgs);
          }) as typeof handle.read;
        }
      }
      return handle;
    });
    try {
      await assert.rejects(
        () => store.update(cur => ({ next: { count: cur.count + 99 }, result: undefined })),
        { code: 'PRECONDITION_FAILED' },
      );
    } finally {
      openMock.mock.restore();
    }
    assert.equal(injected, true, mode);
    assert.equal(bakOpens, 2, mode);
    assert.deepEqual(listTemps(dir, 'late-demo.json'), [], mode);
    const actualMain = await fs.readFile(file, 'utf8');
    assert.equal(actualMain, mode === 'lostBackup' ? corrupt : fresh, mode);
  }
});

test('sanitizes all warn arguments on read fallback and corrupt backup without leaking paths or content', async t => {
  const dir = nativeFs.realpathSync(await makeTempDir(t, 'cindy-923-warn-'));
  const file = path.join(dir, 'warn-demo.json');
  const marker = 'SECRET_CORRUPT_MARKER_923';
  await fs.writeFile(file, marker, 'utf8');
  const allWarnArgs: unknown[][] = [];
  const store = createAsyncJsonSettings<{ count: number }>({
    filePath: () => file,
    defaults: () => ({ count: 0 }),
    normalize: raw => ({ count: typeof (raw as { count?: unknown })?.count === 'number' ? (raw as { count: number }).count : 0 }),
    label: 'WarnTest',
    log: {
      warn(...args: unknown[]) {
        allWarnArgs.push(args);
      },
    },
  });

  assert.deepEqual(await store.read(), { count: 0 });
  await store.update(cur => ({ next: { count: cur.count + 1 }, result: undefined }));

  const backups = listBackups(dir, 'warn-demo.json');
  assert.equal(backups.length, 1);
  assert.equal(allWarnArgs.length, 2);

  const readFormatted = util.format(...allWarnArgs[0]!) + JSON.stringify(allWarnArgs[0]);
  const saveFormatted = util.format(...allWarnArgs[1]!) + JSON.stringify(allWarnArgs[1]);
  for (const formatted of [readFormatted, saveFormatted]) {
    assert.equal(formatted.includes(dir), false);
    assert.equal(formatted.includes(file), false);
    assert.equal(formatted.includes('/.vol/'), false);
    assert.equal(formatted.includes(backups[0]!), false);
    assert.equal(formatted.includes(marker), false);
  }
  assert.deepEqual(allWarnArgs[0], ['WarnTest is unreadable; using defaults', { event: 'read_fallback', code: 'INVALID_JSON' }]);
  assert.deepEqual(allWarnArgs[1], ['WarnTest has invalid JSON; backed up before saving', { event: 'corrupt_backup', code: 'INVALID_JSON' }]);

  const badNormFile = path.join(dir, 'warn-norm.json');
  await fs.writeFile(badNormFile, '{"count":1}', 'utf8');
  const normWarns: unknown[][] = [];
  const badNormStore = createAsyncJsonSettings<{ count: number }>({
    filePath: () => badNormFile,
    defaults: () => ({ count: 0 }),
    normalize: () => {
      throw Object.assign(new Error(`sensitive ${dir}`), { code: 'secret/unsafe-code' });
    },
    label: 'NormTest',
    log: {
      warn(...args: unknown[]) {
        normWarns.push(args);
      },
    },
  });
  assert.deepEqual(await badNormStore.read(), { count: 0 });
  assert.deepEqual(normWarns, [['NormTest is unreadable; using defaults', { event: 'read_fallback', code: 'UNREADABLE' }]]);
});

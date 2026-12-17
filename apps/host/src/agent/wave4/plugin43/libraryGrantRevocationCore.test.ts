import assert from 'node:assert/strict';
import { existsSync, linkSync, mkdirSync, mkdtempSync, realpathSync, renameSync, rmSync, symlinkSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import {
  filterPendingRevokedLibrarySlotsForOwner,
  isLibrarySlotRevoked,
  isPendingLibraryGrantRevocationEffective,
  libraryGrantRevocationsPath,
  parseLibraryGrantRevocations,
  readEffectiveRevokedLibrarySlots,
  readPhysicalDirectoryId,
  readVerifiedRevokedLibrarySlotsSync,
} from '../../../../../desktop/src/main/cindy-brain/libraryGrantRevocationCore.js';
import { libraryExtraDirSlot } from '../../../../../desktop/src/main/maker-ipc/extraDirsValidator.js';
import { libraryPaths } from '../../../plugins/presweep/libraryRecovery.js';
import {
  completePendingLibraryGrantRevocations,
  loadPendingLibraryGrantRevocations,
  recordPendingLibraryGrantRevocation,
} from './libraryGrantRevocationCore.js';

const ghostA = '_ns__local__alpha';
const ghostB = '_ns__local__beta';

function tempRoot(t: import('node:test').TestContext): string {
  const dir = realpathSync.native(mkdtempSync(path.join(tmpdir(), 'lib-revocation-core-')));
  t.after(() => rmSync(dir, { recursive: true, force: true }));
  return dir;
}

test('commit-conditioned predicate distinguishes uncommitted intents from published changes across all 5 write shapes', t => {
  const root = tempRoot(t);
  const vaultA = path.join(root, 'vault-a');
  mkdirSync(vaultA, { recursive: true });
  const physA = readPhysicalDirectoryId(vaultA);
  assert.ok(physA && physA !== 'non-directory');

  const unbindEntry = {
    id: 'e-unbind',
    ghostId: ghostA,
    ownerId: 'owner-a',
    root: vaultA,
    recordedAt: 1,
    expectedBefore: { bindingGeneration: 1, bindingRealPath: root, rootPhysicalId: physA },
  };
  assert.equal(
    isPendingLibraryGrantRevocationEffective(unbindEntry, { [ghostA]: { generation: 1, realPathAtGrant: root } }),
    false,
  );
  assert.equal(isPendingLibraryGrantRevocationEffective(unbindEntry, {}), true);
  assert.equal(
    isPendingLibraryGrantRevocationEffective(unbindEntry, { [ghostA]: { generation: 2, realPathAtGrant: root } }),
    true,
  );

  const deleteDefaultEntry = {
    id: 'e-delete',
    ghostId: ghostA,
    ownerId: 'owner-a',
    root: vaultA,
    recordedAt: 2,
    expectedBefore: { bindingGeneration: null, bindingRealPath: null, rootPhysicalId: physA },
  };
  assert.equal(isPendingLibraryGrantRevocationEffective(deleteDefaultEntry, {}), false);
  renameSync(vaultA, `${vaultA}-trashed`);
  assert.equal(isPendingLibraryGrantRevocationEffective(deleteDefaultEntry, {}), true);
  mkdirSync(vaultA, { recursive: true });
  assert.equal(isPendingLibraryGrantRevocationEffective(deleteDefaultEntry, {}), true);
});

test('revocation ledger records, filters per owner/plugin, preserves user dirs, and unlinks cleanly when drained', async t => {
  const root = tempRoot(t);
  const profile = path.join(root, 'profile');
  const userDir = path.join(root, 'user-folder');
  const customA = path.join(root, 'ext', ghostA);
  const customB = path.join(root, 'ext', ghostB);
  for (const dir of [profile, userDir, customA, customB]) mkdirSync(dir, { recursive: true });

  const pathsA = libraryPaths(profile, 'owner-a');
  const pathsB = libraryPaths(profile, 'owner-b');
  mkdirSync(pathsA.base, { recursive: true });
  mkdirSync(pathsB.base, { recursive: true });

  const physA = readPhysicalDirectoryId(customA);
  writeFileSync(
    pathsA.bindingFile,
    JSON.stringify({ version: 1, bindings: { [ghostA]: { root: path.dirname(customA), realPathAtGrant: path.dirname(customA), generation: 1 } } }),
  );
  const entryId = await recordPendingLibraryGrantRevocation({
    paths: pathsA,
    ownerId: 'owner-a',
    ghostId: ghostA,
    root: customA,
    expectedBefore: { bindingGeneration: 1, bindingRealPath: path.dirname(customA), rootPhysicalId: physA },
    check: () => {},
  });

  const dirs = [userDir, libraryExtraDirSlot(customA), libraryExtraDirSlot(customB)];
  assert.deepEqual(
    await filterPendingRevokedLibrarySlotsForOwner(dirs, pathsA.base, 'owner-a'),
    dirs,
    'uncommitted intent before binding change must not suppress active grant',
  );

  writeFileSync(pathsA.bindingFile, JSON.stringify({ version: 1, bindings: {} }));
  assert.deepEqual(
    await filterPendingRevokedLibrarySlotsForOwner(dirs, pathsA.base, 'owner-a'),
    [userDir, libraryExtraDirSlot(customB)],
    'published revocation must suppress only target plugin slot and keep user dir + other plugin slot',
  );
  assert.deepEqual(
    await filterPendingRevokedLibrarySlotsForOwner(dirs, pathsB.base, 'owner-b'),
    dirs,
    'other owner scope must remain unaffected',
  );

  const loaded = await loadPendingLibraryGrantRevocations({ paths: pathsA, ownerId: 'owner-a', ghostId: ghostA });
  assert.equal(loaded.exists, true);
  assert.equal(loaded.corrupt, false);
  assert.equal(loaded.effective.length, 1);
  assert.equal(loaded.effective[0]?.id, entryId);

  await completePendingLibraryGrantRevocations({
    paths: pathsA,
    ownerId: 'owner-a',
    removeIds: new Set([entryId]),
    check: () => {},
  });
  assert.equal(existsSync(pathsA.revocationsFile), false);
  assert.deepEqual(await filterPendingRevokedLibrarySlotsForOwner(dirs, pathsA.base, 'owner-a'), dirs);
});

test('corrupt or mismatched-owner revocation ledger fails closed for library slots while preserving user dirs', async t => {
  const root = tempRoot(t);
  const ownerBase = path.join(root, 'owner-a');
  mkdirSync(ownerBase, { recursive: true });
  const userDir = path.join(root, 'user');
  const libDir = path.join(root, 'lib');
  const dirs = [userDir, libraryExtraDirSlot(libDir)];

  writeFileSync(libraryGrantRevocationsPath(ownerBase), '{corrupt');
  assert.deepEqual(await readEffectiveRevokedLibrarySlots(ownerBase, 'owner-a'), { kind: 'fail-closed' });
  assert.deepEqual(await filterPendingRevokedLibrarySlotsForOwner(dirs, ownerBase, 'owner-a'), [userDir]);

  writeFileSync(
    libraryGrantRevocationsPath(ownerBase),
    JSON.stringify({
      version: 1,
      entries: [{
        id: 'wrong-owner',
        ghostId: ghostA,
        ownerId: 'owner-other',
        root: libDir,
        recordedAt: 1,
        expectedBefore: { bindingGeneration: 1, bindingRealPath: root, rootPhysicalId: null },
      }],
    }),
  );
  assert.deepEqual(await readEffectiveRevokedLibrarySlots(ownerBase, 'owner-a'), { kind: 'fail-closed' });
  assert.deepEqual(await filterPendingRevokedLibrarySlotsForOwner(dirs, ownerBase, 'owner-a'), [userDir]);
  assert.equal(parseLibraryGrantRevocations({ version: 2, entries: [] }), null);
});

test('synchronous verified revocation reader fails closed on corrupt bindings, hardlinks, and symlinked owner bases', t => {
  const root = tempRoot(t);
  const profile = path.join(root, 'profile');
  const outside = path.join(root, 'outside');
  const vault = path.join(root, 'vault');
  for (const dir of [profile, outside, vault]) mkdirSync(dir, { recursive: true });

  const paths = libraryPaths(profile, 'owner-a');
  assert.deepEqual(readVerifiedRevokedLibrarySlotsSync(paths.base, 'owner-a', profile), { kind: 'none' });

  mkdirSync(paths.base, { recursive: true });
  const phys = readPhysicalDirectoryId(vault);
  writeFileSync(
    paths.bindingFile,
    JSON.stringify({ version: 1, bindings: { [ghostA]: { generation: 1, realPathAtGrant: root } } }),
  );
  writeFileSync(
    paths.revocationsFile,
    JSON.stringify({
      version: 1,
      entries: [{
        id: 'rev-1',
        ghostId: ghostA,
        ownerId: 'owner-a',
        root: vault,
        recordedAt: 1,
        expectedBefore: { bindingGeneration: 1, bindingRealPath: root, rootPhysicalId: phys },
      }],
    }),
  );
  assert.deepEqual(readVerifiedRevokedLibrarySlotsSync(paths.base, 'owner-a', profile), { kind: 'none' });

  writeFileSync(paths.bindingFile, '{broken-bindings');
  assert.deepEqual(readVerifiedRevokedLibrarySlotsSync(paths.base, 'owner-a', profile), { kind: 'unverified' });

  writeFileSync(paths.bindingFile, JSON.stringify({ version: 1, bindings: {} }));
  const effective = readVerifiedRevokedLibrarySlotsSync(paths.base, 'owner-a', profile);
  assert.equal(effective.kind, 'slots');
  assert.equal(isLibrarySlotRevoked(libraryExtraDirSlot(vault), effective.slots), true);
  assert.equal(isLibrarySlotRevoked(libraryExtraDirSlot(path.join(root, 'other')), effective.slots), false);

  const hardlinkPath = path.join(paths.base, 'revocations-extra-link.json');
  linkSync(paths.revocationsFile, hardlinkPath);
  assert.deepEqual(readVerifiedRevokedLibrarySlotsSync(paths.base, 'owner-a', profile), { kind: 'unverified' });
  rmSync(hardlinkPath);

  const pathsEscaped = libraryPaths(profile, 'owner-escaped');
  mkdirSync(path.dirname(pathsEscaped.base), { recursive: true });
  symlinkSync(outside, pathsEscaped.base, 'dir');
  assert.deepEqual(readVerifiedRevokedLibrarySlotsSync(pathsEscaped.base, 'owner-escaped', profile), { kind: 'unverified' });
});

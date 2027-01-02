import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { ownerScopedPath } from '../dataOwnerPath.js';
import { getUserDataDir } from '../userDataPath.js';
import { renameSyncWithRetry } from '../utils/atomicWriteFile.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { installIdentity, samePersistedInstallIdentity } from './installStage.js';

const LEGACY_SKILL_ROOTS = ['.claude', '.codex'] as const;
type LegacyRoot = typeof LEGACY_SKILL_ROOTS[number];
export type LearnLegacyInstall = Partial<Record<LegacyRoot, string>> & { projection?: string };

function locations(name: string, home: string, root: LegacyRoot, token: string, owner: string) {
  const directory = path.join(home, root, 'skills', name);
  return {
    directory,
    adjacent: path.join(path.dirname(directory), '.xdt-replacing-' + token),
    archive: ownerScopedPath(fs.realpathSync.native(getUserDataDir()), owner, 'learn', 'backups', name + root + '-' + token),
  };
}

export function learnLegacyBackupLocations(legacy: LearnLegacyInstall, target: string, name: string, token: string, owner: string) {
  const root = LEGACY_SKILL_ROOTS.find(candidate => legacy[candidate]);
  return root ? locations(name, baseOf(target, name), root, token, owner) : undefined;
}

function baseOf(target: string, name: string): string {
  const home = fs.realpathSync.native(os.homedir());
  if (target !== path.join(home, '.agents', 'skills', name)) throw new Error('Unexpected Learn installation path');
  return home;
}

export function learnProjectionIdentity(file: string, target: string, name: string): string | null {
  const before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (!before?.isSymbolicLink()) return installIdentity(file, true);
  const expected = path.join(baseOf(target, name), '.claude', 'skills', name);
  const destination = path.toNamespacedPath(path.resolve(path.dirname(file), fs.readlinkSync(file)));
  const after = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
  if (destination !== path.toNamespacedPath(expected) || !before.ino || before.nlink !== 1n || !after?.isSymbolicLink()
    || after.dev !== before.dev || after.ino !== before.ino || after.birthtimeNs !== before.birthtimeNs
    || after.ctimeNs !== before.ctimeNs || after.nlink !== 1n) {
    throwIpcError('PRECONDITION_FAILED', 'Learn Skill projection could not be verified');
  }
  return [before.dev, before.ino, before.birthtimeNs].join(':');
}

export function inspectLearnTargetIdentity(target: string, name: string): string | null {
  const identity = learnProjectionIdentity(target, target, name);
  if (fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) {
    const expected = path.join(baseOf(target, name), '.claude', 'skills', name);
    if (!installIdentity(expected, true) || fs.realpathSync.native(target) !== expected
      || learnProjectionIdentity(target, target, name) !== identity) {
      throwIpcError('PRECONDITION_FAILED', 'Learn Skill projection target could not be verified');
    }
  }
  return identity;
}

export function validLearnLegacyInstall(value: unknown, target: string, name: string): value is LearnLegacyInstall {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  baseOf(target, name);
  return Object.entries(value).every(([root, identity]) =>
    (root === 'projection' && typeof (value as LearnLegacyInstall)['.claude'] === 'string'
      || LEGACY_SKILL_ROOTS.some(candidate => candidate === root)) && typeof identity === 'string' && /^[\d:-]+$/.test(identity));
}

export function inspectLearnLegacyInstall(target: string, name: string): LearnLegacyInstall {
  const home = baseOf(target, name);
  const legacy: LearnLegacyInstall = {};
  for (const root of LEGACY_SKILL_ROOTS) {
    const directory = path.join(home, root, 'skills', name);
    const stat = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    if (stat && !stat.isSymbolicLink()) {
      const identity = installIdentity(directory, true);
      if (identity) legacy[root] = identity;
    }
  }
  if (fs.lstatSync(target, { bigint: true, throwIfNoEntry: false })?.isSymbolicLink()) {
    const identity = inspectLearnTargetIdentity(target, name);
    if (!identity || !legacy['.claude']) throw new Error('Legacy Learn projection is missing its target');
    legacy.projection = identity;
  }
  return legacy;
}

export function stageLearnLegacyInstall(
  legacy: LearnLegacyInstall, target: string, name: string, token: string, owner: string, check: () => void,
) {
  const home = baseOf(target, name);
  const current = inspectLearnLegacyInstall(target, name);
  for (const root of LEGACY_SKILL_ROOTS) {
    if (current[root] !== legacy[root]) throw new Error('Legacy Learn destination changed before commit');
  }
  for (const root of LEGACY_SKILL_ROOTS) {
    if (!legacy[root]) continue;
    const { directory, adjacent } = locations(name, home, root, token, owner);
    check();
    if (installIdentity(directory, true) !== legacy[root] || installIdentity(adjacent, true)) {
      throw new Error('Legacy Learn destination changed before commit');
    }
    renameSyncWithRetry(directory, adjacent, true);
  }
}

export function settleLearnLegacyInstall(
  legacy: LearnLegacyInstall, target: string, name: string, token: string, owner: string,
  committed: boolean, check: () => void, recovering = false,
): string | undefined {
  const home = baseOf(target, name);
  const matches = (live: string | null, expected: string) =>
    recovering ? samePersistedInstallIdentity(live, expected) : live === expected;
  let firstBackup: string | undefined;
  for (const root of LEGACY_SKILL_ROOTS) {
    const identity = legacy[root];
    if (!identity) continue;
    const { directory, adjacent, archive } = locations(name, home, root, token, owner);
    const entry = fs.lstatSync(directory, { bigint: true, throwIfNoEntry: false });
    const adjacentId = installIdentity(adjacent, true);
    const archiveId = installIdentity(archive, true);
    if ((adjacentId && !matches(adjacentId, identity)) || (archiveId && !matches(archiveId, identity)) || (adjacentId && archiveId)) {
      throw new Error('Legacy Learn backup changed during settlement');
    }
    if (!committed) {
      if (!adjacentId && entry && !entry.isSymbolicLink() && matches(installIdentity(directory, true), identity)) continue;
      if (!adjacentId || entry) throw new Error('Legacy Learn rollback could not verify its original directory');
      check();
      if (installIdentity(adjacent, true) !== adjacentId) {
        throw new Error('Legacy Learn backup changed during settlement');
      }
      renameSyncWithRetry(adjacent, directory, true);
      continue;
    }
    if (!adjacentId && !archiveId) throw new Error('Committed Learn backup is missing');
    if (!entry) {
      check();
      fs.symlinkSync(target, directory, process.platform === 'win32' ? 'junction' : 'dir');
    } else if (!entry.isSymbolicLink() || fs.realpathSync.native(directory) !== target) {
      throw new Error('Legacy Learn discovery entry changed during settlement');
    }
    let backup = archiveId ? archive : adjacent;
    if (adjacentId) {
      try {
        const profile = fs.realpathSync.native(getUserDataDir());
        const ancestors = path.relative(profile, path.dirname(archive)).split(path.sep);
        let parent = profile;
        for (const segment of ancestors) {
          parent = path.join(parent, segment);
          installIdentity(parent, true);
        }
        check();
        fs.mkdirSync(path.dirname(archive), { recursive: true, mode: 0o700 });
        check();
        if (installIdentity(adjacent, true) !== adjacentId || installIdentity(archive, true)) {
          throw new Error('Legacy Learn backup changed during settlement');
        }
        renameSyncWithRetry(adjacent, archive, true);
        backup = archive;
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code !== 'EXDEV') throw error;
      }
    }
    firstBackup ??= backup;
  }
  return firstBackup;
}

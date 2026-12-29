import fs from 'node:fs';
import path from 'node:path';
import Database from 'better-sqlite3';
import { isSqliteLockContention } from '@cindy/maker-core/runtime-owner-lock';

import { isValidPluginStoragePart, pluginInstallStoragePart } from '../../shared/pluginIdentity.js';
import { resolveBetterSqliteNativeBinding } from '../localDb/betterSqliteFactory.js';
import { isValidGhostSourceStateArchiveId } from './ghostInstallReceipt.js';
import type { PluginInstanceRecord } from './pluginInstanceRegistry.js';

export interface PluginStorageWriter {
  readonly contentRoot: string;
  readonly ownerId: string;
  readonly generation: number;
}

type InstallationRecord = Pick<PluginInstanceRecord, 'instanceKey' | 'contentRelId'>;

export interface PluginStorageResources {
  readonly installRelIds?: readonly string[];
  readonly bindings?: {
    readonly storageParts: readonly string[];
    readonly records: readonly InstallationRecord[];
  };
  readonly archiveIds?: readonly string[];
}

function resourceKeys(resources: PluginStorageResources): string[] {
  const keys = new Set<string>();
  const addDataSlot = (part: string) => {
    if (isValidGhostSourceStateArchiveId(part)) keys.add('slot-' + part);
  };
  const addInstallation = (relId: string) => {
    const part = pluginInstallStoragePart(relId);
    keys.add('install-' + part);
    addDataSlot(part);
  };
  for (const relId of resources.installRelIds ?? []) addInstallation(relId);
  if (resources.bindings) {
    const { storageParts, records } = resources.bindings;
    for (const part of storageParts) {
      if (!isValidPluginStoragePart(part)) throw new Error('Invalid plugin storage key');
      const matches = new Set(records.filter(record => record.instanceKey === part).map(record => record.contentRelId));
      if (matches.size !== 1) throw new Error('Plugin storage key has no unique physical installation');
      addDataSlot(part);
      for (const relId of matches) addInstallation(relId);
    }
  }
  for (const id of resources.archiveIds ?? []) {
    if (!isValidGhostSourceStateArchiveId(id)) throw new Error('Invalid plugin archive key');
    keys.add('archive-' + id);
    addDataSlot(id);
  }
  if (!keys.size) throw new Error('No plugin storage resources requested');
  return [...keys].sort();
}

function sameWriter(expected: PluginStorageWriter, current: PluginStorageWriter | null): boolean {
  return current !== null && current.ownerId === expected.ownerId &&
    current.generation === expected.generation && current.contentRoot === expected.contentRoot;
}

type Identity = { readonly file: string; readonly stats: fs.BigIntStats };

function verifyIdentity({ file, stats }: Identity): void {
  const current = fs.lstatSync(file, { bigint: true });
  if (!stats.ino || current.ino !== stats.ino || current.dev !== stats.dev ||
      current.birthtimeNs !== stats.birthtimeNs || current.isSymbolicLink() ||
      (stats.isDirectory() ? !current.isDirectory() : !current.isFile() || current.nlink !== 1n)) {
    throw new Error('Plugin storage lock identity changed');
  }
}

function directoryIdentity(file: string): Identity {
  const stats = fs.lstatSync(file, { bigint: true });
  if (!stats.isDirectory() || !stats.ino) throw new Error('Invalid plugin storage lock directory');
  return { file, stats };
}

function checkLockFile(stats: fs.BigIntStats, parent: Identity): void {
  if (!stats.isFile() || !stats.ino || stats.dev !== parent.stats.dev || stats.nlink !== 1n) {
    throw new Error('Invalid plugin storage lock file');
  }
}

export interface PluginStorageLock extends Disposable {
  assertCovers(writer: PluginStorageWriter, resources: PluginStorageResources): void;
  release(): void;
}

export function tryAcquirePluginStorageLock(
  writer: PluginStorageWriter,
  readWriter: () => PluginStorageWriter | null,
  resources: PluginStorageResources,
): PluginStorageLock | null {
  const expected = { ...writer };
  const keys = resourceKeys(resources);
  if (!expected.ownerId || !Number.isSafeInteger(expected.generation) || expected.generation < 0 ||
      !path.isAbsolute(expected.contentRoot) || path.resolve(expected.contentRoot) !== expected.contentRoot) {
    throw new Error('Invalid plugin storage writer');
  }
  const locks: Database.Database[] = [];
  const identities: Identity[] = [];
  let active = true;
  const assertCurrent = () => {
    try {
      if (!active || !sameWriter(expected, readWriter())) throw new Error('Plugin storage writer is no longer current');
      for (const identity of identities) verifyIdentity(identity);
    } catch (error) {
      active = false;
      throw error;
    }
  };
  const release = () => {
    active = false;
    while (locks.length) locks.pop()!.close();
  };

  assertCurrent();
  const root = directoryIdentity(expected.contentRoot);
  identities.push(root);
  const dir = path.join(root.file, '.cindy-install-locks');
  try {
    fs.mkdirSync(dir, { mode: 0o700 });
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
  }
  const directory = directoryIdentity(dir);
  if (directory.stats.dev !== root.stats.dev) throw new Error('Plugin storage lock directory changed volume');
  identities.push(directory);

  try {
    for (const key of keys) {
      assertCurrent();
      const file = path.join(dir, key + '.db');
      let before = fs.lstatSync(file, { bigint: true, throwIfNoEntry: false });
      if (!before) {
        let fd: number | undefined;
        try {
          fd = fs.openSync(file, 'wx', 0o600);
          before = fs.fstatSync(fd, { bigint: true });
        } catch (error) {
          if ((error as NodeJS.ErrnoException).code !== 'EEXIST') throw error;
          before = fs.lstatSync(file, { bigint: true });
        } finally {
          if (fd !== undefined) fs.closeSync(fd);
        }
      }
      checkLockFile(before, directory);
      identities.push({ file, stats: before });
      assertCurrent();
      for (const suffix of ['-journal', '-wal', '-shm']) {
        const sidecar = fs.lstatSync(file + suffix, { bigint: true, throwIfNoEntry: false });
        if (sidecar) checkLockFile(sidecar, directory);
      }
      const db = new Database(file, { timeout: 0, fileMustExist: true, nativeBinding: resolveBetterSqliteNativeBinding() });
      locks.push(db);
      assertCurrent();
      try {
        db.exec('BEGIN IMMEDIATE');
      } catch (error) {
        if (!isSqliteLockContention(error)) throw error;
        release();
        return null;
      }
      assertCurrent();
    }
    return {
      assertCovers(current, required) {
        assertCurrent();
        if (!sameWriter(expected, current) || !resourceKeys(required).every(key => keys.includes(key))) {
          throw new Error('Plugin storage lock does not cover this operation');
        }
      },
      release,
      [Symbol.dispose]: release,
    };
  } catch (error) {
    release();
    throw error;
  }
}

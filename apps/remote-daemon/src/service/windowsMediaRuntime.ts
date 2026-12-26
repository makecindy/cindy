import { createHash, randomUUID } from 'node:crypto';
import { constants, createReadStream } from 'node:fs';
import fs from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { versionDirectoryFor } from '../paths.js';
import type { VersionedDaemonStore } from '../upgrade/versionedStore.js';

const MEDIA = 'cindy-remote-media.exe';

async function digest(file: string): Promise<string> {
  const hash = createHash('sha256');
  for await (const chunk of createReadStream(file)) hash.update(chunk);
  return hash.digest('hex');
}

async function inspect(file: string) {
  const stat = await fs.lstat(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (stat && (!stat.isFile() || stat.nlink !== 1)) {
    throw new Error('REMOTE_DAEMON_MEDIA_FILE_INVALID');
  }
  return stat;
}

export async function prepareWindowsMediaRuntime(
  store: VersionedDaemonStore,
  version: string,
  entry: string,
  options: { synthetic?: boolean } = {},
): Promise<string> {
  const { paths } = store;
  const release = versionDirectoryFor(paths, version);
  const source = path.join(release, 'native', MEDIA);
  const runtime = path.join(paths.stateDir, MEDIA);
  const root = await fs.realpath(paths.root);
  const expectedRelease = path.join(root, 'versions', version);
  const actualEntry = await fs.realpath(entry).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  const checkActive = async () => {
    if (await store.readActiveVersion() !== version) throw new Error('REMOTE_DAEMON_MEDIA_STALE_VERSION');
  };
  if (
    !actualEntry || path.relative(path.join(expectedRelease, 'daemon.mjs'), actualEntry) ||
    path.relative(path.join(root, 'state'), await fs.realpath(paths.stateDir))
  ) {
    throw new Error('REMOTE_DAEMON_MEDIA_PATH_INVALID');
  }
  await checkActive();
  const input = await inspect(source);
  if (!input) {
    if (options.synthetic) return '';
    throw new Error('NATIVE_MEDIA_BINARY_MISSING');
  }
  if (!input.size) throw new Error('REMOTE_DAEMON_MEDIA_FILE_INVALID');
  if (path.relative(path.join(expectedRelease, 'native'), await fs.realpath(path.dirname(source)))) {
    throw new Error('REMOTE_DAEMON_MEDIA_PATH_INVALID');
  }
  const installed = await inspect(runtime);
  const expected = await digest(source);
  if (installed && installed.size === input.size && await digest(runtime) === expected) {
    await checkActive();
    return runtime;
  }

  const temporary = path.join(paths.stateDir, MEDIA + '.' + randomUUID() + '.tmp');
  await fs.copyFile(source, temporary, constants.COPYFILE_EXCL);
  try {
    const copy = await inspect(temporary);
    if (!copy || copy.size !== input.size || await digest(temporary) !== expected) {
      throw new Error('REMOTE_DAEMON_MEDIA_DIGEST_MISMATCH');
    }
    for (let attempt = 0; ; attempt++) {
      await checkActive();
      try {
        await fs.rename(temporary, runtime);
        break;
      } catch (error) {
        if (attempt >= 5 || !['EBUSY', 'EPERM', 'EACCES'].includes((error as NodeJS.ErrnoException).code ?? '')) {
          throw error;
        }
        await delay(100);
      }
    }
  } finally {
    await fs.rm(temporary, { force: true });
  }
  await checkActive();
  return runtime;
}

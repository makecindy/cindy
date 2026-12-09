import fs from 'node:fs/promises';
import fsSync from 'node:fs';
import { randomUUID } from 'node:crypto';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import { stageExclusiveFileSync } from '../utils/atomicWriteFile.js';
import path from 'node:path';
import os from 'node:os';
import { app } from 'electron';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { outboxMediaUrls } from '../maker-host/remoteOutboxStoreCore.js';
import { getBlobsRoot, hasContainedBlobSync, parseBlobUrl } from './blobStore.desktop.js';

const filename = 'desktop-remote-outbox.json';
const batchSize = 8;

let pending: Promise<void> = Promise.resolve();
function withRootLock<T>(work: () => Promise<T>): Promise<T> {
  const result = pending.then(() => withCrossProcessLock(path.join(app.getPath('userData'), '.outbox-media.lock'),
    { label: 'outbox-media', waitMs: 12000 }, async status => {
      if (!status.held) throw new Error('Outbox media is busy');
      return work();
    }));
  pending = result.then(() => {}, () => {});
  return result;
}

function revisionPath(): string {
  return path.join(app.getPath('userData'), '.outbox-media-revision');
}

// A fresh on-disk revision also invalidates scans in other processes. Advance it
// under the root lock before each rename, including normalization on a read.
export function withOutboxMediaLock<T>(work: (beforePublish: () => void) => Promise<T>): Promise<T> {
  return withRootLock(() => work(() => {
    const file = revisionPath();
    const temporary = stageExclusiveFileSync(file, randomUUID(), 0o600);
    try { fsSync.renameSync(temporary, file); }
    finally { fsSync.rmSync(temporary, { force: true }); }
  }));
}

async function readRevision(): Promise<string | undefined> {
  try {
    const bytes = await readBoundedFileNoFollow(revisionPath(), 36, { nonBlocking: true, rejectHardLinks: true });
    if (bytes?.length !== 36) throw new Error('Unreadable outbox media revision');
    return bytes.toString('ascii');
  }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

export function assertOutboxMediaAvailable(url: string): void {
  const blob = parseBlobUrl(url);
  if (blob && !hasContainedBlobSync(blob.hash, blob.ext)) throw new Error('Outbox attachment is unavailable');
}

async function stat(file: string) {
  try { return await fs.lstat(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function sources(): Promise<Map<string, string>> {
  const profile = app.getPath('userData');
  const files = [path.join(profile, filename)];
  for (const root of [path.join(profile, 'owners'), path.join(os.tmpdir(), 'cindy-no-session')]) {
    const info = await stat(root);
    if (!info) continue;
    if (!info.isDirectory()) throw new Error('Unknown outbox directory');
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (!entry.isDirectory()) throw new Error('Unknown outbox source');
      files.push(path.join(root, entry.name, filename));
    }
  }
  const result = new Map<string, string>();
  for (const file of files) {
    const info = await stat(file);
    if (!info) continue;
    if (!info.isFile()) throw new Error('Unreadable outbox source');
    result.set(file, [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].join('/'));
  }
  return result;
}

function sameSources(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([file, stamp]) => b.get(file) === stamp);
}

// Only the owner of an exclusively provisioned physical root can supply this
// proof. It must exclude late legacy writers for the entire delete operation.
// Current Desktop profiles (including custom/isolated profiles) have no such owner.
export async function filterOutboxCandidates(
  hashes: string[], consume: (hash: string) => Promise<void>, assertEnrolledRoot?: (blobRoot: string) => void,
): Promise<number> {
  if (!assertEnrolledRoot) return hashes.length;
  if (process.env.XDT_OFFICIAL_SHARED_PROFILE === '1' || process.env.XDT_SCHEDULER_PASSIVE === '1') return hashes.length;
  const cache = new Map<string, { stamp: string; hashes: Set<string> }>();
  let previous: Map<string, string> | undefined;
  let protectedHashes = new Set<string>();
  let skipped = 0;
  for (let i = 0; i < hashes.length; i += batchSize) {
    const batch = hashes.slice(i, i + batchSize);
    let completed = false;
    for (let attempt = 0; attempt < 2 && !completed; attempt++) {
      try {
        assertEnrolledRoot(getBlobsRoot());
        const revision = await withRootLock(readRevision);
        const before = await sources();
        if (!previous || !sameSources(previous, before)) {
          protectedHashes = new Set();
          for (const [file, stamp] of before) {
            let entry = cache.get(file);
            if (entry?.stamp !== stamp) {
              const urls = outboxMediaUrls(JSON.parse(await fs.readFile(file, 'utf8')));
              const referenced = new Set<string>();
              for (const url of urls) {
                const blob = parseBlobUrl(url);
                if (blob) referenced.add(blob.hash);
              }
              entry = { stamp, hashes: referenced };
              cache.set(file, entry);
            }
            for (const hash of entry.hashes) protectedHashes.add(hash);
          }
          previous = before;
        }
        if (!sameSources(before, await sources())) continue;
        completed = await withRootLock(async () => {
          if (revision !== await readRevision()) return false;
          assertEnrolledRoot(getBlobsRoot());
          for (const hash of batch) {
            if (protectedHashes.has(hash)) skipped++;
            else await consume(hash);
          }
          return true;
        });
      } catch {
        return skipped + hashes.length - i;
      }
    }
    if (!completed) skipped += batch.length;
  }
  return skipped;
}

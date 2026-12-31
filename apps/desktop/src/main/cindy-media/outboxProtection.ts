import fs from 'node:fs/promises';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';
import path from 'node:path';
import os from 'node:os';
import { app } from 'electron';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import { createMediaPublicationLock } from './mediaPublicationLock.js';
import { composerDraftMediaUrls } from '../maker-host/composerDraftsCore.js';
import { outboxMediaUrls } from '../maker-host/remoteOutboxStoreCore.js';
import { getBlobsRoot, hasContainedBlobSync, parseBlobUrl } from './blobStore.desktop.js';
import {
  assertNoConcurrentOutboxWriters,
  captureOutboxWriterFence,
  enrollOutboxBlobRoot,
  getEnrolledOutboxRootAssertion,
} from './outboxEnrollmentCore.js';
export { enrollOutboxBlobRoot, getEnrolledOutboxRootAssertion };

const filename = 'desktop-remote-outbox.json';
const batchSize = 8;

const publication = createMediaPublicationLock(() => resolveBusinessUserDataDir(app.getPath('userData')));
const { withRootLock, revisionPath } = publication;
export const withOutboxMediaLock = publication.withMediaLock;

let activeWriterFenceCheck: (() => void) | undefined;

export function assertActiveOutboxWriterFence(): void {
  activeWriterFenceCheck?.();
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

async function lstatBigintIfPresent(file: string) {
  try { return await fs.lstat(file, { bigint: true }); }
  catch (error) { if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error; }
}

async function sources(): Promise<Map<string, string>> {
  const profile = resolveBusinessUserDataDir(app.getPath('userData'));
  const roots = [profile];
  for (const root of [path.join(profile, 'owners'), path.join(os.tmpdir(), 'cindy-no-session')]) {
    const info = await lstatBigintIfPresent(root);
    if (!info) continue;
    if (!info.isDirectory()) throw new Error('Unknown outbox directory');
    for (const entry of await fs.readdir(root, { withFileTypes: true })) {
      if (entry.isFile()) continue;
      if (!entry.isDirectory()) throw new Error('Unknown outbox source');
      roots.push(path.join(root, entry.name));
    }
  }
  const result = new Map<string, string>();
  for (const file of roots.flatMap(root => [path.join(root, filename), path.join(root, 'composer-drafts.json')])) {
    const info = await lstatBigintIfPresent(file);
    if (!info) continue;
    if (!info.isFile()) throw new Error('Unreadable outbox source');
    result.set(file, [info.dev, info.ino, info.ctimeNs, info.mtimeNs, info.size].join('/'));
  }
  return result;
}

function sameSources(a: Map<string, string>, b: Map<string, string>): boolean {
  return a.size === b.size && [...a].every(([file, stamp]) => b.get(file) === stamp);
}

export async function filterOutboxCandidates(
  hashes: string[], consume: (hash: string) => Promise<void>, assertEnrolledRoot?: (blobRoot: string) => void,
): Promise<number> {
  if (!assertEnrolledRoot) return hashes.length;
  if (process.env.XDT_OFFICIAL_SHARED_PROFILE === '1' || process.env.XDT_SCHEDULER_PASSIVE === '1') return hashes.length;
  const cache = new Map<string, { stamp: string; hashes: Set<string> }>();
  let previous: Map<string, string> | undefined;
  let verifiedWriterFence: string | undefined;
  let protectedHashes = new Set<string>();
  let skipped = 0;
  for (let i = 0; i < hashes.length; i += batchSize) {
    const batch = hashes.slice(i, i + batchSize);
    let completed = false;
    for (let attempt = 0; attempt < 2 && !completed; attempt++) {
      try {
        const profile = resolveBusinessUserDataDir(app.getPath('userData'));
        assertEnrolledRoot(getBlobsRoot());
        const writerFence = captureOutboxWriterFence(profile);
        if (verifiedWriterFence !== writerFence) {
          await assertNoConcurrentOutboxWriters(profile);
          if (captureOutboxWriterFence(profile) !== writerFence) continue;
          verifiedWriterFence = writerFence;
        }
        const revision = await withRootLock(readRevision);
        const before = await sources();
        if (!previous || !sameSources(previous, before)) {
          protectedHashes = new Set();
          for (const [file, stamp] of before) {
            let entry = cache.get(file);
            if (entry?.stamp !== stamp) {
              const extract = path.basename(file) === filename ? outboxMediaUrls : composerDraftMediaUrls;
              const urls = extract(JSON.parse(await fs.readFile(file, 'utf8')));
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
        let abortedByFence = false;
        completed = await withRootLock(async () => {
          if (revision !== await readRevision()) return false;
          assertEnrolledRoot(getBlobsRoot());
          if (captureOutboxWriterFence(profile) !== writerFence) return false;
          let fenceChanged = false;
          const assertWriterFence = () => {
            if (fenceChanged) throw new Error('Outbox writer fence changed');
            let currentFence: string;
            try {
              currentFence = captureOutboxWriterFence(profile);
            } catch (error) {
              fenceChanged = true;
              throw error;
            }
            if (currentFence !== writerFence) {
              fenceChanged = true;
              throw new Error('Outbox writer fence changed');
            }
          };
          activeWriterFenceCheck = assertWriterFence;
          try {
            for (let j = 0; j < batch.length; j++) {
              const hash = batch[j];
              if (protectedHashes.has(hash)) {
                skipped++;
                continue;
              }
              if (fenceChanged || captureOutboxWriterFence(profile) !== writerFence) {
                skipped += hashes.length - i - j;
                abortedByFence = true;
                return true;
              }
              await consume(hash);
              if (fenceChanged) {
                skipped += hashes.length - i - j - 1;
                abortedByFence = true;
                return true;
              }
            }
          } finally {
            activeWriterFenceCheck = undefined;
          }
          return true;
        });
        if (abortedByFence) return skipped;
      } catch {
        return skipped + hashes.length - i;
      }
    }
    if (!completed) skipped += batch.length;
  }
  return skipped;
}

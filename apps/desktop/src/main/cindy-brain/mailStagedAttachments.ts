import { lstatSync, realpathSync, rmSync } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { activeDataOwnerStorageKey, activeProfileStorageKey } from '../appSessionState.js';
import type { MailDraftRecord } from './mailRecordStore.js';

const UUID_PATTERN = '[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}';
const STAGED_ROOT_PATTERN = new RegExp(`^v1-\\d+-${UUID_PATTERN}$`, 'i');
const STAGED_FILE_PATTERN = new RegExp(`^${UUID_PATTERN}(?:\\.[a-z0-9]{1,12})?$`, 'i');

export function stagedAttachmentRoot(tempDir?: () => string): {
  base: string; uidBucket: string; ownerBucket: string; bucket: string; uid: number | null;
} {
  const base = path.resolve(tempDir ? tempDir() : os.tmpdir());
  const uid = typeof process.getuid === 'function' ? process.getuid() : null;
  const bucketName = uid === null ? 'cindy-card-mail-attachments' : `cindy-card-mail-attachments-${uid}`;
  const uidBucket = path.join(base, bucketName);
  const ownerBucket = path.join(uidBucket, activeDataOwnerStorageKey());
  return { base, uidBucket, ownerBucket, bucket: path.join(ownerBucket, activeProfileStorageKey()), uid };
}

export function stagedAttachmentIdentity(file: string): string {
  return path.normalize(file).toLowerCase();
}

export function stagedAttachmentParts(file: string, tempDir?: () => string): string[] | null {
  if (!file || file.length > 4096 || file.includes('\0')) return null;
  if (path.sep === '/' ? file.includes('\\') : file.includes('/')) return null;
  if (!path.isAbsolute(file)) return null;
  const parts = file.split(path.sep).filter(Boolean);
  if (parts.some(part => part === '.' || part === '..')) return null;
  const { bucket } = stagedAttachmentRoot(tempDir);
  const relative = path.relative(bucket, file);
  if (!relative || relative.startsWith('..') || path.isAbsolute(relative)) return null;
  const segments = relative.split(path.sep);
  if (segments.length !== 3) return null;
  if (!STAGED_ROOT_PATTERN.test(segments[0] ?? '')) return null;
  if (!segments[1] || /[\x00-\x1f]/.test(segments[1]!)) return null;
  if (!STAGED_FILE_PATTERN.test(segments[2] ?? '')) return null;
  if (path.join(bucket, segments[0]!, segments[1]!, segments[2]!) !== file) return null;
  return segments;
}

export function stagedAttachmentPath(value: unknown, tempDir?: () => string): string | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const file = (value as { path?: unknown }).path;
  if (typeof file !== 'string') return null;
  return stagedAttachmentParts(file, tempDir) ? file : null;
}

export function removeStagedAttachment(file: string, tempDir?: () => string): void {
  let segments: string[] | null;
  try {
    segments = stagedAttachmentParts(file, tempDir);
  } catch {
    return;
  }
  if (!segments) return;
  const { base, uidBucket, ownerBucket, bucket, uid } = stagedAttachmentRoot(tempDir);
  const [root, session, filename] = segments;
  const rootDir = path.join(bucket, root!);
  const sessionDir = path.join(rootDir, session!);
  try {
    const realBase = realpathSync(base);
    for (const dir of [uidBucket, ownerBucket, bucket, rootDir, sessionDir]) {
      const stat = lstatSync(dir);
      if (stat.isSymbolicLink() || !stat.isDirectory()) return;
      if (uid !== null && stat.uid !== uid) return;
    }
    const expectedBucket = path.join(realBase, path.relative(base, bucket));
    if (realpathSync(bucket) !== expectedBucket) return;
    if (realpathSync(sessionDir) !== path.join(expectedBucket, root!, session!)) return;
    const realFile = path.join(sessionDir, filename!);
    if (file !== realFile) return;
    const fileStat = lstatSync(file);
    if (fileStat.isSymbolicLink() || !fileStat.isFile()) return;
    rmSync(file, { force: true });
  } catch {
    return;
  }
}

export function pendingAttachmentPaths(records: Record<string, MailDraftRecord>, tempDir?: () => string): Set<string> {
  const paths = new Set<string>();
  for (const record of Object.values(records)) {
    if (!Array.isArray(record.pendingAttachments)) continue;
    for (const attachment of record.pendingAttachments) {
      const file = stagedAttachmentPath(attachment, tempDir);
      if (file) paths.add(file);
    }
  }
  return paths;
}

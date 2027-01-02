import { createHash, randomUUID } from 'node:crypto';
import * as fs from 'node:fs';
import * as path from 'node:path';

import { parseFilename } from './storage.js';
import type { MemoryRecord } from './types.js';

const SHARED_APPROVALS_FILENAME = 'shared-approvals.json';
const MAX_APPROVALS_BYTES = 256 * 1024;

export function isShareableUserMemory(record: Pick<MemoryRecord, 'frontmatter'>): boolean {
  return record.frontmatter.type === 'feedback';
}

export function sharedMemoryFingerprint(record: Pick<MemoryRecord, 'frontmatter' | 'body'>): string {
  const { type, title, description } = record.frontmatter;
  return createHash('sha256').update(JSON.stringify([type, title, description, record.body])).digest('hex');
}

export function readSharedApprovals(userDir: string): Map<string, string> {
  const approvals = new Map<string, string>();
  try {
    const file = path.join(userDir, SHARED_APPROVALS_FILENAME);
    const stat = fs.lstatSync(file);
    if (!stat.isFile() || stat.size > MAX_APPROVALS_BYTES) return approvals;
    const parsed = JSON.parse(fs.readFileSync(file, 'utf8')) as { approved?: unknown } | null;
    const approved = parsed?.approved;
    if (!approved || typeof approved !== 'object' || Array.isArray(approved)) return approvals;
    for (const [filename, fingerprint] of Object.entries(approved)) {
      if (parseFilename(filename) && typeof fingerprint === 'string') approvals.set(filename, fingerprint);
    }
  } catch {
    approvals.clear();
  }
  return approvals;
}

export function writeSharedApprovals(userDir: string, approvals: ReadonlyMap<string, string>): void {
  const file = path.join(userDir, SHARED_APPROVALS_FILENAME);
  const staged = `${file}.${randomUUID()}.tmp`;
  try {
    fs.writeFileSync(staged, `${JSON.stringify({ version: 1, approved: Object.fromEntries(approvals) }, null, 2)}\n`, {
      flag: 'wx', mode: 0o600,
    });
    fs.renameSync(staged, file);
  } finally {
    fs.rmSync(staged, { force: true });
  }
}

export function approvedUserMemories(
  records: readonly MemoryRecord[],
  approvals: ReadonlyMap<string, string>,
): MemoryRecord[] {
  return records.filter((record) =>
    isShareableUserMemory(record) && approvals.get(record.filename) === sharedMemoryFingerprint(record));
}

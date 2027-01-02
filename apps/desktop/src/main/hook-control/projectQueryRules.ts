import fs from 'node:fs/promises';
import path from 'node:path';
import { BoundedFileReadChangedError, readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

const MAX_PROJECT_QUERY_RULE_BYTES = 32 * 1024;
const RULE_READ_WARN_INTERVAL_MS = 60_000;
const EXPECTED_SKIP_CODES = new Set(['ENOENT', 'ENOTDIR', 'ELOOP']);
const SAFE_READ_ERROR_CODES = new Set(['EACCES', 'EPERM', 'EIO', 'EMFILE', 'ENFILE', 'EBUSY']);
const lastWarningAt = new Map<string, number>();

export async function readProjectQueryRules(root: string, log: { warn(message: string): void }): Promise<string | undefined> {
  let stage: 'resolve-root' | 'read-file' | 'decode-text' = 'resolve-root';
  try {
    const realRoot = await fs.realpath(root);
    stage = 'read-file';
    const bytes = await readBoundedFileNoFollow(path.join(root, 'AGENTS.md'), MAX_PROJECT_QUERY_RULE_BYTES, {
      containWithin: realRoot,
      nonBlocking: true,
      rejectHardLinks: true,
      verifyContentStability: true,
    });
    if (bytes && !bytes.includes(0)) {
      stage = 'decode-text';
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim() || undefined;
    }
  } catch (error) {
    const errno = error instanceof Error ? (error as NodeJS.ErrnoException).code : undefined;
    if (error instanceof BoundedFileReadChangedError || (errno && EXPECTED_SKIP_CODES.has(errno))) return;
    const code = stage === 'decode-text' ? 'INVALID_UTF8'
      : errno && SAFE_READ_ERROR_CODES.has(errno) ? errno : 'UNKNOWN';
    const warning = `hook project query rules unavailable stage=${stage} code=${code}`;
    const now = performance.now();
    if (now - (lastWarningAt.get(warning) ?? -Infinity) >= RULE_READ_WARN_INTERVAL_MS) {
      lastWarningAt.set(warning, now);
      log.warn(warning);
    }
  }
}

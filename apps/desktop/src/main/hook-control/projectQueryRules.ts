import fs from 'node:fs/promises';
import path from 'node:path';
import { readBoundedFileNoFollow } from '../utils/readBoundedFile.js';

const MAX_PROJECT_QUERY_RULE_BYTES = 32 * 1024;

export async function readProjectQueryRules(root: string): Promise<string | undefined> {
  try {
    const realRoot = await fs.realpath(root);
    const bytes = await readBoundedFileNoFollow(path.join(root, 'AGENTS.md'), MAX_PROJECT_QUERY_RULE_BYTES, {
      containWithin: realRoot,
      nonBlocking: true,
      rejectHardLinks: true,
      verifyContentStability: true,
    });
    if (bytes && !bytes.includes(0)) {
      return new TextDecoder('utf-8', { fatal: true }).decode(bytes).trim() || undefined;
    }
  } catch {
    return undefined;
  }
}

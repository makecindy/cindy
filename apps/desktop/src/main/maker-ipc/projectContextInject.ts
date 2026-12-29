import { promises as fs } from 'node:fs';
import * as path from 'node:path';

import { createLogger } from '../logger.js';
import { migrateLegacyXdmakerDir } from '../utils/legacyXdmakerMigration.js';

const log = createLogger('project-context-inject');

const TOC_REL_PATH = path.join('.cindy', 'project-knowledge', 'TOC.md');
const TOC_PROMPT_PATH = '.cindy/project-knowledge/TOC.md';

const CACHE_TTL_MS = 5_000;
const MAX_CACHE_ENTRIES = 256;
const cache = new Map<string, { result: InjectResult; ts: number }>();
const inflight = new Map<string, Promise<InjectResult>>();

export interface InjectResult {
  injected: boolean;
  content?: string;
  reason?: string;
}

export async function tryInjectProjectContext(workingDir: string): Promise<InjectResult> {
  if (!workingDir) {
    return { injected: false, reason: 'no-working-dir' };
  }

  const now = Date.now();
  const cached = cache.get(workingDir);
  if (cached && now - cached.ts < CACHE_TTL_MS) {
    log.debug('project-context inject cache hit', { workingDir });
    return cached.result;
  }

  let pending = inflight.get(workingDir);
  if (!pending) {
    pending = readToc(workingDir);
    inflight.set(workingDir, pending);
    pending.finally(() => inflight.delete(workingDir));
  }
  const result = await pending;
  const writtenAt = Date.now();
  cache.delete(workingDir);
  cache.set(workingDir, { result, ts: writtenAt });
  if (cache.size > MAX_CACHE_ENTRIES) {
    for (const [key, entry] of cache) {
      if (writtenAt - entry.ts >= CACHE_TTL_MS || cache.size > MAX_CACHE_ENTRIES) {
        cache.delete(key);
      }
      if (cache.size <= MAX_CACHE_ENTRIES) break;
    }
  }
  return result;
}

async function readToc(workingDir: string): Promise<InjectResult> {
  const migration = await migrateLegacyXdmakerDir(workingDir);
  if (!migration.complete) return { injected: false, reason: 'migration-incomplete' };
  const tocPath = path.join(workingDir, TOC_REL_PATH);
  let raw: string;
  try {
    raw = await fs.readFile(tocPath, 'utf8');
  } catch {
    return { injected: false, reason: 'no-toc-file' };
  }
  if (!raw.trim()) {
    return { injected: false, reason: 'empty-toc-file' };
  }

  const content = [
    '<project-context-toc>',
    `Project Knowledge is available at ${TOC_PROMPT_PATH}.`,
    'When project or module knowledge is relevant, read that file and follow its links on demand.',
    '</project-context-toc>',
  ].join('\n');
  log.debug('project-context inject pointer to TOC.md', { bytes: content.length });
  return { injected: true, content };
}

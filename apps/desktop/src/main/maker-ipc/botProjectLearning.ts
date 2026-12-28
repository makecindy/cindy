import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import path from 'node:path';
import { parseFrontmatterDocument } from '@cindy/frontmatter';
import { findCoreHeading, parseFilename } from '@cindy/maker-core';
import type { BotLearningReceipt } from '@cindy/maker-shared/bot-learning';
import { readTeammateMemories, teammateProjectMemoryDir } from './botProjectMemory.js';

function titleForMemoryFile(filename: string, raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (filename === 'MEMORY.md') return 'Core Memory';
  let body = trimmed;
  if (/^---\r?\n/.test(trimmed)) {
    try {
      const parsed = parseFrontmatterDocument(trimmed);
      if (typeof parsed.data?.title === 'string' && parsed.data.title.trim()) {
        return parsed.data.title.trim().slice(0, 100);
      }
      body = parsed.content.trim();
    } catch {
      body = trimmed;
    }
  }
  const heading = findCoreHeading(body)?.title;
  if (heading) return heading.slice(0, 100);
  return filename.replace(/\.md$/i, '').replace(/[_-]+/g, ' ').trim().slice(0, 100) || filename;
}

export async function createProjectMemoryReceipts(workspace: string) {
  async function snapshot() {
    const directory = teammateProjectMemoryDir(workspace);
    for (const dir of [path.dirname(directory), directory]) {
      const stat = await fs.lstat(dir).catch((error: NodeJS.ErrnoException) => {
        if (error.code !== 'ENOENT') throw error;
        return null;
      });
      if (stat?.isSymbolicLink()) throw new Error('Linked memory directory');
    }
    const records = await readTeammateMemories([directory]);
    const result = new Map<string, { hash: string; title: string }>();
    for (const record of records) {
      const parsed = parseFilename(record.filename);
      if (parsed?.type === 'digest') continue;
      const title = titleForMemoryFile(record.filename, record.content);
      if (!title) continue;
      result.set(record.filename, {
        hash: createHash('sha256').update(record.content).digest('hex'),
        title,
      });
    }
    return result;
  }
  const resolvedPath = (file: string) => {
    const resolved = path.resolve(workspace, file);
    return process.platform === 'win32' ? resolved.toLowerCase() : resolved;
  };
  let previous = await snapshot().catch(() => null);
  let pending = Promise.resolve<BotLearningReceipt[]>([]);
  return (writtenPaths: readonly string[]) => {
    const confirmed = new Set(writtenPaths.map(resolvedPath));
    pending = pending.then(async () => {
      const next = await snapshot().catch(() => null);
      const receipts: BotLearningReceipt[] = [];
      if (previous && next) for (const [filename, record] of next) {
        if (!confirmed.has(resolvedPath(path.join(teammateProjectMemoryDir(workspace), filename)))
          || previous.get(filename)?.hash === record.hash) continue;
        receipts.push({ kind: 'memory', key: filename, title: record.title,
          action: previous.has(filename) ? 'updated' : 'created' });
      }
      previous = next;
      return receipts;
    });
    return pending;
  };
}

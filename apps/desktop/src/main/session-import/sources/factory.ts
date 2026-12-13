import { withDecodedProjectPaths } from '../directoryProbe.js';
import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import { anthropicBlocks, isRecord, makeTitle, str, toMs, walkFiles } from './common.js';

interface FactoryLocator { file: string }


function lineMessages(obj: Record<string, unknown>, lineNo: number): NormalizedMessage[] {
  const type = str(obj.type);
  const message = isRecord(obj.message) ? obj.message : type === 'user' || type === 'assistant' ? obj : null;
  if (!message) return [];
  const role = str(message.role) || type;
  if (role !== 'user' && role !== 'assistant') return [];
  return anthropicBlocks(role, message.content, `${lineNo}`, toMs(obj.timestamp ?? message.timestamp));
}

async function head(file: string): Promise<{ id: string; title: string; cwd: string; firstAt: number; firstUser: string }> {
  let id = '';
  let title = '';
  let cwd = '';
  let firstAt = 0;
  let firstUser = '';
  let lineNo = 0;
  for await (const line of readLines(file, { maxBytes: 256 * 1024 })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    if (str(obj.type) === 'session_start') {
      id = str(obj.id) || id;
      title = str(obj.title) || title;
      cwd = str(obj.cwd) || cwd;
      continue;
    }
    firstAt = firstAt || toMs(obj.timestamp);
    if (!firstUser) {
      const user = lineMessages(obj, lineNo).find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
      if (user) firstUser = makeTitle(user.content as string, '');
    }
    if (firstUser && id) break;
  }
  return { id, title, cwd, firstAt, firstUser };
}

async function list(ctx: ScanContext, decode: (name: string) => Promise<string | null>): Promise<SourceListResult> {
  const sessions: SourceSession[] = [];
  const seen = new Set<string>();
  let unreadableCount = 0;
  for (const sub of ['sessions', 'projects']) {
    const root = path.join(ctx.homeDir, '.factory', sub);
    const files = await walkFiles(root, (name) => name.endsWith('.jsonl'), { maxDepth: 2 });
    for (const f of files) {
      if (f.size === 0) continue;
      try {
        const h = await head(f.file);
        const id = h.id || path.basename(f.file, '.jsonl');
        if (seen.has(id)) continue;
        const title = makeTitle(h.title, '') || h.firstUser;
        if (!title) continue;
        seen.add(id);
        const projectDir = path.basename(path.dirname(f.file));
        sessions.push({
          source: 'factory',
          sourceSessionId: id,
          title,
          cwd: h.cwd || (projectDir === sub ? null : await decode(projectDir)),
          createdAt: h.firstAt || Math.floor(f.mtimeMs),
          updatedAt: Math.floor(f.mtimeMs),
          archived: false,
          sizeBytes: f.size,
          locator: JSON.stringify({ file: f.file } satisfies FactoryLocator),
        });
      } catch {
        unreadableCount += 1;
      }
    }
  }
  return { sessions, internalCount: 0, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as FactoryLocator;
  let lineNo = 0;
  for await (const line of readLines(file, { signal: ctx.signal, onBytes: ctx.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (obj) yield* lineMessages(obj, lineNo);
  }
}

export const factoryAdapter: SourceAdapter = { id: 'factory', label: 'Factory', list: withDecodedProjectPaths(list), read };

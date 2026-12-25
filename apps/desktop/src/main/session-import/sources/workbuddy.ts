import { withDecodedProjectPaths } from '../directoryProbe.js';
import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  anthropicBlocks,
  firstNonEmpty,
  isRecord,
  isTimestampTitle,
  makeTitle,
  parseMaybeJson,
  str,
  stringifyOutput,
  toMs,
  walkFiles,
} from './common.js';

interface WorkBuddyLocator { file: string }

const ROOTS = ['.workbuddy', '.workbuddy-ai', '.codebuddy'];

function lineMessages(obj: Record<string, unknown>, lineNo: number): NormalizedMessage[] {
  const type = str(obj.type);
  const createdAt = toMs(obj.timestamp);
  const key = `${lineNo}`;
  if (type === 'message') {
    if (isRecord(obj.providerData) && obj.providerData.skipRun === true) return [];
    const role = str(obj.role);
    if (role !== 'user' && role !== 'assistant') return [];
    return anthropicBlocks(role, obj.content, key, createdAt);
  }
  if (type === 'function_call') {
    const toolUseId = firstNonEmpty(obj.callId, obj.call_id, obj.id) || key;
    return [{
      key,
      role: 'tool_use',
      content: { toolUseId, toolName: str(obj.name) || 'tool', input: parseMaybeJson(obj.arguments) },
      toolUseId,
      createdAt,
    }];
  }
  if (type === 'function_call_result' || type === 'function_call_output') {
    const toolUseId = firstNonEmpty(obj.callId, obj.call_id, obj.id);
    return toolUseId ? [{ key, role: 'tool_result', content: stringifyOutput(obj.output), toolUseId, createdAt }] : [];
  }
  if ((type === 'user' || type === 'assistant') && isRecord(obj.message)) {
    return anthropicBlocks(type, obj.message.content, key, createdAt);
  }
  return [];
}

async function head(file: string): Promise<{ title: string; cwd: string; firstAt: number; id: string }> {
  let customTitle = '';
  let topic = '';
  let aiTitle = '';
  let cwd = '';
  let firstAt = 0;
  let firstUser = '';
  let id = '';
  let lineNo = 0;
  for await (const line of readLines(file, { maxBytes: 256 * 1024 })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    const type = str(obj.type);
    if (type === 'custom-title') customTitle = firstNonEmpty(obj.customTitle, obj.title) || customTitle;
    if (type === 'topic' && str(obj.topic).trim() && !isTimestampTitle(str(obj.topic))) topic = str(obj.topic);
    if (type === 'ai-title') aiTitle = firstNonEmpty(obj.aiTitle, obj.title) || aiTitle;
    cwd = cwd || str(obj.cwd);
    id = id || str(obj.sessionId);
    firstAt = firstAt || toMs(obj.timestamp);
    if (!firstUser) {
      const user = lineMessages(obj, lineNo).find((m) => m.role === 'user' && typeof m.content === 'string' && m.content.trim());
      if (user) firstUser = makeTitle(user.content as string, '');
    }
  }
  return { title: makeTitle(customTitle, '') || makeTitle(topic, '') || makeTitle(aiTitle, '') || firstUser, cwd, firstAt, id };
}

async function list(ctx: ScanContext, decode: (name: string) => Promise<string | null>): Promise<SourceListResult> {
  const sessions: SourceSession[] = [];
  const seen = new Set<string>();
  let internalCount = 0;
  let unreadableCount = 0;
  for (const root of ROOTS) {
    const projects = path.join(ctx.homeDir, root, 'projects');
    const files = await walkFiles(projects, (name) => name.endsWith('.jsonl'), { maxDepth: 3 });
    for (const f of files) {
      if (f.file.includes(`${path.sep}subagents${path.sep}`)) {
        internalCount += 1;
        continue;
      }
      if (path.dirname(path.dirname(f.file)) !== projects || f.size === 0) continue;
      try {
        const h = await head(f.file);
        const id = h.id || path.basename(f.file, '.jsonl');
        if (seen.has(id)) continue;
        const title = h.title;
        if (!title) continue;
        seen.add(id);
        sessions.push({
          source: 'workbuddy',
          sourceSessionId: id,
          title,
          cwd: h.cwd || await decode(path.basename(path.dirname(f.file))),
          createdAt: h.firstAt || Math.floor(f.mtimeMs),
          updatedAt: Math.floor(f.mtimeMs),
          archived: false,
          sizeBytes: f.size,
          locator: JSON.stringify({ file: f.file } satisfies WorkBuddyLocator),
        });
      } catch {
        unreadableCount += 1;
      }
    }
  }
  return { sessions, internalCount, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as WorkBuddyLocator;
  let lineNo = 0;
  for await (const line of readLines(file, { signal: ctx.signal, onBytes: ctx.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (obj) yield* lineMessages(obj, lineNo);
  }
}

export const workbuddyAdapter: SourceAdapter = { id: 'workbuddy', label: 'WorkBuddy', list: withDecodedProjectPaths(list), read };

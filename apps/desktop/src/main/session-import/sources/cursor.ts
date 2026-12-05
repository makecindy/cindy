/**
 * Cursor 来源适配器（换引擎续做）：同时覆盖 Cursor CLI 与 Cursor IDE Composer。
 *
 * - CLI：`~/.cursor/projects/<目录转码>/agent-transcripts/<编号>/<编号>.jsonl`；
 * - IDE：`<Cursor>/User/globalStorage/state.vscdb`（`cursorDiskKV` 表里的 `composerData:<id>` 与
 *   `bubbleId:<id>:<bubbleId>`），通过 `withSqliteSnapshot` 只读快照打开，不与运行中的 Cursor 抢锁；
 * - 同一 `composerId` 两边都有时合并：优先使用 IDE 侧的人类标题与带工具结果的完整对话，保留 CLI 解析出的精确目录。
 */

import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  cleanUserText,
  decodeDashedPath,
  dirExistsSync,
  editorGlobalStorageDirs,
  fileExists,
  fileUriToPath,
  firstNonEmpty,
  isRecord,
  makeTitle,
  parseMaybeJson,
  str,
  stringifyOutput,
  toMs,
  walkFiles,
  withSqliteSnapshot,
} from './common.js';

type CursorLocator =
  | { kind?: 'jsonl'; file: string; mtimeMs: number }
  | { kind: 'vscdb'; dbPath: string; composerId: string };

function cursorRoot(homeDir: string): string {
  return path.join(homeDir, '.cursor', 'projects');
}

function cursorStateDbPaths(homeDir: string): string[] {
  return editorGlobalStorageDirs(homeDir, ['Cursor']).map((d) => path.join(d, 'state.vscdb'));
}

/** `<timestamp>…</timestamp>\n<user_query>…</user_query>` → { text, at } */
export function unwrapCursorUserText(raw: string): { text: string; at: number } {
  const at = toMs(raw.match(/<timestamp>([\s\S]*?)<\/timestamp>/)?.[1]?.trim() ?? '');
  const query = raw.match(/<user_query>([\s\S]*?)<\/user_query>/)?.[1];
  const text = (query ?? raw.replace(/<timestamp>[\s\S]*?<\/timestamp>/, '')).trim();
  return { text, at };
}

function projectOf(file: string): string {
  const parts = file.split(path.sep);
  const i = parts.lastIndexOf('agent-transcripts');
  return i > 0 ? parts[i - 1]! : '';
}

function composerWorkspaceCwd(doc: Record<string, unknown>): string | null {
  const listFields = [doc.workspaceUris, doc.attachedFoldersNew, doc.contextFolders];
  for (const field of listFields) {
    if (!Array.isArray(field)) continue;
    for (const item of field) {
      const uri = typeof item === 'string' ? item : isRecord(item) ? firstNonEmpty(item.uri, item.path, item.fsPath) : '';
      const resolved = uri ? fileUriToPath(uri) : null;
      if (resolved) return resolved;
    }
  }
  const direct = firstNonEmpty(doc.workspacePath, doc.cwd);
  return direct ? (fileUriToPath(direct) ?? direct) : null;
}

function extractBubbleMessages(bubble: Record<string, unknown>, key: string, fallbackAt: number): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  const createdAt = toMs(bubble.createdAt ?? bubble.timestamp) || fallbackAt;
  const typeNum = Number(bubble.type ?? 0);
  const role: 'user' | 'assistant' | null = typeNum === 1 ? 'user' : typeNum === 2 ? 'assistant' : null;
  if (!role) return out;
  let part = 0;

  if (role === 'assistant') {
    const thinkingObj = isRecord(bubble.thinking) ? bubble.thinking : null;
    const thinkingText = firstNonEmpty(thinkingObj?.text, typeof bubble.thinking === 'string' ? bubble.thinking : '');
    if (thinkingText) {
      out.push({ key: `${key}-${part++}`, role: 'thinking', content: { text: thinkingText, durationMs: 0, isRedacted: false }, createdAt });
    }
  }

  const rawText = firstNonEmpty(bubble.text, bubble.rawText);
  if (rawText) {
    const text = role === 'user' ? cleanUserText(unwrapCursorUserText(rawText).text).trim() : rawText.trim();
    if (text) out.push({ key: `${key}-${part++}`, role, content: text, createdAt });
  }

  if (role === 'assistant' && isRecord(bubble.toolFormerData)) {
    const tf = bubble.toolFormerData;
    const toolName = firstNonEmpty(tf.name, tf.toolName);
    if (toolName) {
      const toolUseId = firstNonEmpty(tf.toolCallId, tf.id) || `${key}-tool`;
      out.push({
        key: `${key}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName, input: parseMaybeJson(tf.params ?? tf.rawArgs ?? tf.input) },
        toolUseId,
        createdAt,
      });
      const resultText = stringifyOutput(tf.result ?? tf.output);
      if (resultText) {
        out.push({ key: `${key}-${part++}`, role: 'tool_result', content: resultText, toolUseId, createdAt });
      }
    }
  }
  return out;
}

async function list(ctx: ScanContext): Promise<SourceListResult> {
  const byId = new Map<string, SourceSession>();
  const files = await walkFiles(cursorRoot(ctx.homeDir), (name, full) => name.endsWith('.jsonl') && full.includes(`${path.sep}agent-transcripts${path.sep}`), { maxDepth: 5 });
  const cwdCache = new Map<string, string | null>();
  let internalCount = 0;
  let unreadableCount = 0;

  // 1. Cursor CLI JSONL transcripts
  for (const f of files) {
    // 子 Agent 的记录挂在父任务目录的 subagents/ 下，属于父任务内部过程。
    if (f.file.includes(`${path.sep}subagents${path.sep}`)) {
      internalCount += 1;
      continue;
    }
    if (f.size === 0) continue;
    const id = path.basename(f.file, '.jsonl');
    const project = projectOf(f.file);
    if (!cwdCache.has(project)) cwdCache.set(project, project === 'empty-window' ? null : decodeDashedPath(project, dirExistsSync));
    let title = '';
    let firstAt = 0;
    for await (const line of readLines(f.file, { maxBytes: 256 * 1024 })) {
      const obj = parseJsonLine(line);
      if (obj?.role !== 'user' || !isRecord(obj.message) || !Array.isArray(obj.message.content)) continue;
      const raw = obj.message.content.map((b) => (isRecord(b) ? str(b.text) : '')).join('\n');
      const { text, at } = unwrapCursorUserText(raw);
      title = makeTitle(text, '');
      if (title) {
        firstAt = at;
        break;
      }
    }
    // 只有状态行、没有一句提问（例如一开始就撞上额度）：不是可续做的任务。
    if (!title) continue;
    byId.set(id, {
      source: 'cursor',
      sourceSessionId: id,
      title,
      cwd: cwdCache.get(project) ?? null,
      createdAt: firstAt || Math.floor(f.mtimeMs),
      updatedAt: Math.floor(f.mtimeMs),
      archived: false,
      sizeBytes: f.size,
      locator: JSON.stringify({ kind: 'jsonl', file: f.file, mtimeMs: f.mtimeMs } satisfies CursorLocator),
      dialogue: project === 'empty-window',
    });
  }

  // 2. Cursor IDE globalStorage/state.vscdb (Composer)
  for (const dbPath of cursorStateDbPaths(ctx.homeDir)) {
    if (!(await fileExists(dbPath))) continue;
    try {
      await withSqliteSnapshot(dbPath, (db) => {
        const hasKv = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cursorDiskKV'").get();
        if (!hasKv) return;
        const rows = db.prepare("SELECT key, value FROM cursorDiskKV WHERE key LIKE 'composerData:%'").all() as Array<{ key: string; value: string | Buffer | null }>;
        const bubbleStmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
        for (const row of rows) {
          const composerId = row.key.slice('composerData:'.length).trim();
          if (!composerId || !row.value) continue;
          const rawStr = typeof row.value === 'string' ? row.value : row.value.toString('utf8');
          let doc: unknown;
          try { doc = JSON.parse(rawStr); } catch { continue; }
          if (!isRecord(doc)) continue;

          const headers = Array.isArray(doc.fullConversationHeadersOnly) ? doc.fullConversationHeadersOnly : [];
          const inlineConv = Array.isArray(doc.conversation) ? doc.conversation : [];
          if (headers.length === 0 && inlineConv.length === 0) continue;

          let title = makeTitle(firstNonEmpty(doc.name, doc.title), '');
          if (!title && headers.length > 0) {
            for (const h of headers.slice(0, 6)) {
              if (!isRecord(h) || Number(h.type) !== 1 || !str(h.bubbleId)) continue;
              const bRow = bubbleStmt.get(`bubbleId:${composerId}:${str(h.bubbleId)}`) as { value?: string | Buffer } | undefined;
              if (!bRow?.value) continue;
              try {
                const b = JSON.parse(typeof bRow.value === 'string' ? bRow.value : bRow.value.toString('utf8')) as unknown;
                if (isRecord(b)) {
                  title = makeTitle(unwrapCursorUserText(firstNonEmpty(b.text, b.rawText)).text, '');
                  if (title) break;
                }
              } catch { /* ignore */ }
            }
          }
          if (!title && inlineConv.length > 0) {
            const firstUser = inlineConv.find((b) => isRecord(b) && Number(b.type) === 1);
            if (isRecord(firstUser)) title = makeTitle(unwrapCursorUserText(firstNonEmpty(firstUser.text, firstUser.rawText)).text, '');
          }
          if (!title) continue;

          const cliPrev = byId.get(composerId);
          const cwd = composerWorkspaceCwd(doc) ?? cliPrev?.cwd ?? null;
          const createdAt = toMs(doc.createdAt) || cliPrev?.createdAt || Date.now();
          const updatedAt = Math.max(toMs(doc.lastUpdatedAt ?? doc.updatedAt), cliPrev?.updatedAt ?? 0, createdAt);
          const estimatedSize = Math.max(rawStr.length, headers.length * 1024, cliPrev?.sizeBytes ?? 0);

          byId.set(composerId, {
            source: 'cursor',
            sourceSessionId: composerId,
            title,
            cwd,
            createdAt,
            updatedAt,
            archived: doc.isArchived === true,
            sizeBytes: estimatedSize,
            locator: JSON.stringify({ kind: 'vscdb', dbPath, composerId } satisfies CursorLocator),
            dialogue: !cwd && (cliPrev ? cliPrev.dialogue === true : true),
          });
        }
      });
    } catch {
      unreadableCount += 1;
    }
  }

  return { sessions: [...byId.values()], internalCount, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as CursorLocator;
  if (loc.kind === 'vscdb') {
    const bubbles = await withSqliteSnapshot(loc.dbPath, (db) => {
      const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get(`composerData:${loc.composerId}`) as { value?: string | Buffer } | undefined;
      if (!row?.value) return [];
      const doc = JSON.parse(typeof row.value === 'string' ? row.value : row.value.toString('utf8')) as unknown;
      if (!isRecord(doc)) return [];
      const out: Array<{ id: string; raw: string; bubble: Record<string, unknown> }> = [];
      const headers = Array.isArray(doc.fullConversationHeadersOnly) ? doc.fullConversationHeadersOnly : [];
      if (headers.length > 0) {
        const stmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
        for (const h of headers) {
          if (!isRecord(h) || !str(h.bubbleId)) continue;
          const bId = str(h.bubbleId);
          const bRow = stmt.get(`bubbleId:${loc.composerId}:${bId}`) as { value?: string | Buffer } | undefined;
          if (!bRow?.value) continue;
          const raw = typeof bRow.value === 'string' ? bRow.value : bRow.value.toString('utf8');
          try {
            const parsed = JSON.parse(raw) as unknown;
            if (isRecord(parsed)) out.push({ id: bId, raw, bubble: parsed });
          } catch { /* ignore */ }
        }
      } else if (Array.isArray(doc.conversation)) {
        doc.conversation.forEach((entry, idx) => {
          if (isRecord(entry)) out.push({ id: str(entry.bubbleId) || String(idx), raw: JSON.stringify(entry), bubble: entry });
        });
      }
      return out;
    });
    if (!bubbles) return;
    let bytes = 0;
    let clock = session.createdAt;
    for (const item of bubbles) {
      if (ctx.signal?.aborted) return;
      bytes += item.raw.length;
      ctx.onBytes?.(bytes);
      for (const m of extractBubbleMessages(item.bubble, item.id, clock)) {
        clock = Math.max(clock, m.createdAt);
        yield m;
      }
    }
    return;
  }

  // CLI JSONL
  let clock = session.createdAt;
  let lineNo = 0;
  let toolSeq = 0;
  for await (const line of readLines(loc.file, { signal: ctx.signal, onBytes: ctx.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj || !isRecord(obj.message) || !Array.isArray(obj.message.content)) continue;
    const role = obj.role === 'user' ? 'user' : obj.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    let part = 0;
    for (const block of obj.message.content) {
      if (!isRecord(block)) continue;
      if (block.type === 'text' && typeof block.text === 'string') {
        if (role === 'user') {
          const { text, at } = unwrapCursorUserText(block.text);
          if (at) clock = Math.max(clock, at);
          if (text) yield { key: `${lineNo}-${part++}`, role: 'user', content: text, createdAt: clock };
        } else if (block.text.trim()) {
          yield { key: `${lineNo}-${part++}`, role: 'assistant', content: block.text, createdAt: clock };
        }
      } else if (block.type === 'tool_use' && role === 'assistant') {
        const toolUseId = str(block.id) || `cursor-${lineNo}-${toolSeq++}`;
        yield {
          key: `${lineNo}-${part++}`,
          role: 'tool_use',
          content: { toolUseId, toolName: str(block.name) || 'tool', input: block.input ?? null },
          toolUseId,
          createdAt: clock,
        };
      }
    }
  }
}

export const cursorAdapter: SourceAdapter = { id: 'cursor', label: 'Cursor', list, read };

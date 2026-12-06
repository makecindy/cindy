/**
 * Goose（Block）来源适配器（换引擎续做）。
 *
 * - 新版 SQLite：`~/.local/share/goose/sessions/sessions.db`（via snapshotSqlite，不抢锁），
 *   同时兼容 macOS `~/Library/Application Support/Block/goose/data/sessions` 与 Windows `%APPDATA%/Block/goose/data/sessions`；
 * - 旧版 JSONL：同目录 `*.jsonl`（首行为会话头，后续每行为 `{ role, created, content: [...] }`）。
 */

import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  cleanUserText,
  dirExists,
  envDir,
  fileExists,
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

type GooseLocator =
  | { kind: 'db'; dbPath: string; id: string }
  | { kind: 'jsonl'; file: string };

function gooseSessionDirs(homeDir: string): string[] {
  const dirs = new Set<string>();
  const env = envDir('GOOSE_SESSION_DIR', homeDir);
  if (env) dirs.add(env);
  const xdg = envDir('XDG_DATA_HOME', homeDir) ?? path.join(homeDir, '.local', 'share');
  dirs.add(path.join(xdg, 'goose', 'sessions'));
  if (process.platform === 'darwin') {
    dirs.add(path.join(homeDir, 'Library', 'Application Support', 'Block', 'goose', 'data', 'sessions'));
  } else if (process.platform === 'win32') {
    const appData = envDir('APPDATA', homeDir) ?? path.join(homeDir, 'AppData', 'Roaming');
    dirs.add(path.join(appData, 'Block', 'goose', 'data', 'sessions'));
  }
  return [...dirs];
}

function parseGooseBlocks(role: 'user' | 'assistant', rawContent: unknown, key: string, createdAt: number): NormalizedMessage[] {
  const items = Array.isArray(rawContent) ? rawContent : typeof rawContent === 'string' ? [{ type: 'text', text: rawContent }] : [];
  const out: NormalizedMessage[] = [];
  let part = 0;
  for (const item of items) {
    if (!isRecord(item)) continue;
    const type = str(item.type);
    if (type === 'text' && typeof item.text === 'string') {
      const text = role === 'user' ? cleanUserText(item.text).trim() : item.text.trim();
      if (text) out.push({ key: `${key}-${part++}`, role, content: text, createdAt });
    } else if (type === 'thinking' || type === 'redactedThinking') {
      const text = firstNonEmpty(item.thinking, item.text);
      if (text) out.push({ key: `${key}-${part++}`, role: 'thinking', content: { text, durationMs: 0, isRedacted: type === 'redactedThinking' }, createdAt });
    } else if (type === 'toolRequest') {
      const toolUseId = firstNonEmpty(item.id) || `${key}-${part}`;
      const call = isRecord(item.toolCall) ? (isRecord(item.toolCall.value) ? item.toolCall.value : item.toolCall) : {};
      out.push({
        key: `${key}-${part++}`,
        role: 'tool_use',
        content: {
          toolUseId,
          toolName: firstNonEmpty(call.name, item.name) || 'tool',
          input: parseMaybeJson(call.arguments ?? item.arguments),
        },
        toolUseId,
        createdAt,
      });
    } else if (type === 'toolResponse') {
      const toolUseId = firstNonEmpty(item.id);
      const res = isRecord(item.toolResult) ? (item.toolResult.value ?? item.toolResult) : item.content ?? item.output;
      const text = stringifyOutput(res);
      if (toolUseId && text) out.push({ key: `${key}-${part++}`, role: 'tool_result', content: text, toolUseId, createdAt });
    }
  }
  return out;
}

async function list(ctx: ScanContext): Promise<SourceListResult> {
  const sessions: SourceSession[] = [];
  const seen = new Set<string>();
  let unreadableCount = 0;

  for (const dir of gooseSessionDirs(ctx.homeDir)) {
    if (!(await dirExists(dir))) continue;
    const dbPath = path.join(dir, 'sessions.db');
    if (await fileExists(dbPath)) {
      try {
        await withSqliteSnapshot(dbPath, (db) => {
          const hasSessions = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='sessions'").get();
          const hasMessages = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='messages'").get();
          if (!hasSessions || !hasMessages) return;
          const cols = new Set((db.prepare('PRAGMA table_info(sessions)').all() as Array<{ name: string }>).map((c) => c.name));
          const rows = db.prepare(`
            SELECT s.id,
              ${cols.has('name') ? 's.name' : "''"} AS name,
              ${cols.has('description') ? 's.description' : "''"} AS description,
              ${cols.has('working_dir') ? 's.working_dir' : "''"} AS working_dir,
              ${cols.has('created_at') ? 's.created_at' : '0'} AS created_at,
              ${cols.has('updated_at') ? 's.updated_at' : '0'} AS updated_at,
              COUNT(m.id) AS msg_count,
              COALESCE(SUM(LENGTH(m.content_json)), 0) AS total_bytes
            FROM sessions s
            LEFT JOIN messages m ON m.session_id = s.id
            GROUP BY s.id
          `).all() as Array<Record<string, unknown>>;
          for (const row of rows) {
            const id = str(row.id).trim();
            if (!id || seen.has(id) || Number(row.msg_count ?? 0) === 0) continue;
            const title = makeTitle(firstNonEmpty(row.name, row.description), '') || 'Goose';
            const cwd = str(row.working_dir).trim() || null;
            const updatedAt = toMs(row.updated_at) || toMs(row.created_at) || Date.now();
            const createdAt = toMs(row.created_at) || updatedAt;
            seen.add(id);
            sessions.push({
              source: 'goose',
              sourceSessionId: id,
              title,
              cwd,
              createdAt,
              updatedAt,
              archived: false,
              sizeBytes: Math.max(1024, Number(row.total_bytes ?? 0)),
              locator: JSON.stringify({ kind: 'db', dbPath, id } satisfies GooseLocator),
              dialogue: !cwd,
            });
          }
        });
      } catch {
        unreadableCount += 1;
      }
    }

    // 旧版 JSONL 文件
    const files = await walkFiles(dir, (name) => name.endsWith('.jsonl'), { maxDepth: 2 });
    for (const f of files) {
      if (f.size === 0) continue;
      const id = path.basename(f.file, '.jsonl');
      if (seen.has(id)) continue;
      try {
        let title = '';
        let cwd: string | null = null;
        let firstAt = 0;
        let hasContent = false;
        let lineNo = 0;
        for await (const line of readLines(f.file, { maxBytes: 256 * 1024 })) {
          lineNo += 1;
          const obj = parseJsonLine(line);
          if (!obj) continue;
          if (lineNo === 1 && !obj.role) {
            title = makeTitle(firstNonEmpty(obj.description, obj.name), '');
            cwd = firstNonEmpty(obj.working_dir, obj.workingDir, obj.cwd) || null;
            firstAt = toMs(obj.created_at ?? obj.created);
            continue;
          }
          const role = obj.role === 'user' ? 'user' : obj.role === 'assistant' ? 'assistant' : null;
          if (!role) continue;
          const msgs = parseGooseBlocks(role, obj.content, String(lineNo), toMs(obj.created));
          if (msgs.length > 0) hasContent = true;
          firstAt = firstAt || toMs(obj.created);
          if (!title && role === 'user') {
            const firstUser = msgs.find((m) => m.role === 'user' && typeof m.content === 'string');
            if (firstUser) title = makeTitle(firstUser.content as string, '');
          }
          if (title && hasContent) break;
        }
        if (!hasContent) continue;
        seen.add(id);
        sessions.push({
          source: 'goose',
          sourceSessionId: id,
          title: title || 'Goose',
          cwd,
          createdAt: firstAt || Math.floor(f.mtimeMs),
          updatedAt: Math.floor(f.mtimeMs),
          archived: false,
          sizeBytes: f.size,
          locator: JSON.stringify({ kind: 'jsonl', file: f.file } satisfies GooseLocator),
          dialogue: !cwd,
        });
      } catch {
        unreadableCount += 1;
      }
    }
  }

  return { sessions, internalCount: 0, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as GooseLocator;
  if (loc.kind === 'db') {
    const rows = await withSqliteSnapshot(loc.dbPath, (db) => {
      return db.prepare(
        'SELECT id, role, content_json AS contentJson, created_timestamp AS createdAt FROM messages WHERE session_id = ? ORDER BY id ASC',
      ).all(loc.id) as Array<{ id: number | string; role: string; contentJson: string; createdAt: unknown }>;
    });
    if (!rows) return;
    let bytes = 0;
    for (const row of rows) {
      if (ctx.signal?.aborted) return;
      bytes += (row.contentJson ?? '').length;
      ctx.onBytes?.(bytes);
      const role = row.role === 'user' ? 'user' : row.role === 'assistant' ? 'assistant' : null;
      if (!role) continue;
      let parsed: unknown;
      try { parsed = JSON.parse(row.contentJson); } catch { continue; }
      for (const m of parseGooseBlocks(role, parsed, String(row.id), toMs(row.createdAt))) yield m;
    }
    return;
  }

  if (!(await fileExists(loc.file))) return;
  let lineNo = 0;
  for await (const line of readLines(loc.file, { signal: ctx.signal, onBytes: ctx.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    const role = obj.role === 'user' ? 'user' : obj.role === 'assistant' ? 'assistant' : null;
    if (!role) continue;
    for (const m of parseGooseBlocks(role, obj.content, String(lineNo), toMs(obj.created))) yield m;
  }
}

export const gooseAdapter: SourceAdapter = { id: 'goose', label: 'Goose', list, read };

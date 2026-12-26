import { createRequire } from 'node:module';
import path from 'node:path';
// eslint-disable-next-line no-restricted-imports -- Foreign SQLite reads run off the Electron main thread.
import { Worker } from 'node:worker_threads';

import {
  resolveBetterSqliteModuleEntry,
  resolveBetterSqliteNativeBinding,
} from '../../localDb/betterSqliteFactory.js';
import { withDecodedProjectPaths } from '../directoryProbe.js';
import { parseJsonLine, readLines } from '../lineReader.js';
import type { NormalizedMessage, ReadContext, ScanContext, SourceAdapter, SourceListResult, SourceSession } from '../types.js';
import {
  cleanUserText,
  editorGlobalStorageDirs,
  fileExists,
  fileUriToPath,
  firstNonEmpty,
  isRecord,
  makeTitle,
  parseMaybeJson,
  snapshotSqlite,
  str,
  stringifyOutput,
  toMs,
  walkFiles,
} from './common.js';

type CursorLocator =
  | { kind?: 'jsonl'; file: string; mtimeMs: number }
  | { kind: 'vscdb'; dbPath: string; composerId: string };

interface CursorVscdbBubbleSnippet {
  text: unknown;
  rawText: unknown;
}

interface CursorVscdbComposerSummary {
  composerId: string;
  rawLength: number;
  name: unknown;
  title: unknown;
  createdAt: unknown;
  lastUpdatedAt: unknown;
  updatedAt: unknown;
  isArchived: boolean;
  workspacePath: unknown;
  cwd: unknown;
  workspaceUris: unknown;
  attachedFoldersNew: unknown;
  contextFolders: unknown;
  headerCount: number;
  inlineCount: number;
  headerTitleCandidates: CursorVscdbBubbleSnippet[];
  inlineTitleCandidate: CursorVscdbBubbleSnippet | null;
}

interface CursorVscdbBubbleItem {
  id: string;
  raw: string;
  bubble: Record<string, unknown>;
}

const CURSOR_VSCDB_WORKER_TIMEOUT_MS = 30_000;

export const CURSOR_COMPOSER_LIST_SQL = `
  SELECT
    key,
    length(CAST(value AS TEXT)) AS rawLength,
    json_extract(CAST(value AS TEXT), '$.name') AS name,
    json_extract(CAST(value AS TEXT), '$.title') AS title,
    json_extract(CAST(value AS TEXT), '$.createdAt') AS createdAt,
    json_extract(CAST(value AS TEXT), '$.lastUpdatedAt') AS lastUpdatedAt,
    json_extract(CAST(value AS TEXT), '$.updatedAt') AS updatedAt,
    json_type(CAST(value AS TEXT), '$.isArchived') = 'true' AS isArchived,
    json_extract(CAST(value AS TEXT), '$.workspacePath') AS workspacePath,
    json_extract(CAST(value AS TEXT), '$.cwd') AS cwd,
    json_extract(CAST(value AS TEXT), '$.workspaceUris') AS workspaceUris,
    json_extract(CAST(value AS TEXT), '$.attachedFoldersNew') AS attachedFoldersNew,
    json_extract(CAST(value AS TEXT), '$.contextFolders') AS contextFolders,
    CASE
      WHEN json_type(CAST(value AS TEXT), '$.fullConversationHeadersOnly') = 'array'
      THEN json_array_length(CAST(value AS TEXT), '$.fullConversationHeadersOnly')
      ELSE 0
    END AS headerCount,
    CASE
      WHEN json_type(CAST(value AS TEXT), '$.conversation') = 'array'
      THEN json_array_length(CAST(value AS TEXT), '$.conversation')
      ELSE 0
    END AS inlineCount
  FROM cursorDiskKV
  WHERE key >= 'composerData:' AND key < 'composerData;'
    AND value IS NOT NULL
    AND CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_type(CAST(value AS TEXT)) END = 'object'
`;

const CURSOR_HEADER_SNIPPETS_SQL = `
  SELECT
    json_extract(j.value, '$.type') AS type,
    json_extract(j.value, '$.bubbleId') AS bubbleId
  FROM cursorDiskKV, json_each(CAST(cursorDiskKV.value AS TEXT), '$.fullConversationHeadersOnly') AS j
  WHERE cursorDiskKV.key = ?
  LIMIT 6
`;

const CURSOR_BUBBLE_TEXT_SQL = `
  SELECT
    CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_extract(CAST(value AS TEXT), '$.text') END AS text,
    CASE WHEN json_valid(CAST(value AS TEXT)) THEN json_extract(CAST(value AS TEXT), '$.rawText') END AS rawText
  FROM cursorDiskKV
  WHERE key = ?
`;

const CURSOR_INLINE_FIRST_USER_SQL = `
  SELECT
    json_extract(j.value, '$.text') AS text,
    json_extract(j.value, '$.rawText') AS rawText
  FROM cursorDiskKV, json_each(CAST(cursorDiskKV.value AS TEXT), '$.conversation') AS j
  WHERE cursorDiskKV.key = ?
    AND json_type(j.value) = 'object'
    AND CAST(json_extract(j.value, '$.type') AS REAL) = 1
  LIMIT 1
`;

const CURSOR_VSCDB_WORKER_SOURCE = `
const loadBuiltin = (id) => (typeof require === 'function' ? require(id) : process.getBuiltinModule(id));
const { createRequire } = loadBuiltin('node:module');
const { parentPort, workerData } = loadBuiltin('node:worker_threads');

function hasPlainTitle(value) {
  return typeof value === 'string' && value.trim().length > 0 && !value.includes('<') && !value.includes('[');
}

function parseJsonArray(raw) {
  if (typeof raw !== 'string') return null;
  try {
    const parsed = JSON.parse(raw);
    return Array.isArray(parsed) ? parsed : null;
  } catch {
    return null;
  }
}

function isPlainRecord(value) {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

let db;
try {
  const req = createRequire(workerData.requireAnchor);
  const loaded = req(workerData.modulePath);
  const Constructor = loaded && 'default' in loaded ? loaded.default : loaded;
  db = new Constructor(workerData.file, {
    readonly: true,
    fileMustExist: true,
    ...(workerData.nativeBinding ? { nativeBinding: workerData.nativeBinding } : {}),
  });
  db.pragma('busy_timeout = 3000');

  if (workerData.operation === 'list') {
    const hasKv = db.prepare("SELECT 1 FROM sqlite_master WHERE type='table' AND name='cursorDiskKV'").get();
    if (!hasKv) {
      parentPort.postMessage({ ok: true, data: [] });
    } else {
      const listStmt = db.prepare(workerData.sql.list);
      const headerStmt = db.prepare(workerData.sql.headerSnippets);
      const bubbleTextStmt = db.prepare(workerData.sql.bubbleText);
      const inlineUserStmt = db.prepare(workerData.sql.inlineFirstUser);
      const summaries = [];
      for (const row of listStmt.iterate()) {
        const composerId = typeof row.key === 'string' ? row.key.slice('composerData:'.length).trim() : '';
        const headerCount = Number(row.headerCount) || 0;
        const inlineCount = Number(row.inlineCount) || 0;
        if (!composerId || (headerCount === 0 && inlineCount === 0)) continue;

        const needsFallback = !hasPlainTitle(row.name) && !hasPlainTitle(row.title);
        const headerTitleCandidates = [];
        let inlineTitleCandidate = null;

        if (needsFallback && headerCount > 0) {
          for (const h of headerStmt.all(row.key)) {
            if (Number(h.type) !== 1 || typeof h.bubbleId !== 'string' || !h.bubbleId) continue;
            const b = bubbleTextStmt.get('bubbleId:' + composerId + ':' + h.bubbleId);
            if (b && (b.text !== null || b.rawText !== null)) {
              headerTitleCandidates.push({ text: b.text, rawText: b.rawText });
            }
          }
        }
        if (needsFallback && inlineCount > 0) {
          const u = inlineUserStmt.get(row.key);
          if (u && (u.text !== null || u.rawText !== null)) {
            inlineTitleCandidate = { text: u.text, rawText: u.rawText };
          }
        }

        summaries.push({
          composerId,
          rawLength: Number(row.rawLength) || 0,
          name: row.name,
          title: row.title,
          createdAt: row.createdAt,
          lastUpdatedAt: row.lastUpdatedAt,
          updatedAt: row.updatedAt,
          isArchived: Number(row.isArchived) === 1,
          workspacePath: row.workspacePath,
          cwd: row.cwd,
          workspaceUris: parseJsonArray(row.workspaceUris),
          attachedFoldersNew: parseJsonArray(row.attachedFoldersNew),
          contextFolders: parseJsonArray(row.contextFolders),
          headerCount,
          inlineCount,
          headerTitleCandidates,
          inlineTitleCandidate,
        });
      }
      parentPort.postMessage({ ok: true, data: summaries });
    }
  } else {
    const row = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?').get('composerData:' + workerData.composerId);
    if (!row || !row.value) {
      parentPort.postMessage({ ok: true, data: [] });
    } else {
      const doc = JSON.parse(typeof row.value === 'string' ? row.value : row.value.toString('utf8'));
      if (!isPlainRecord(doc)) {
        parentPort.postMessage({ ok: true, data: [] });
      } else {
        const out = [];
        const headers = Array.isArray(doc.fullConversationHeadersOnly) ? doc.fullConversationHeadersOnly : [];
        if (headers.length > 0) {
          const stmt = db.prepare('SELECT value FROM cursorDiskKV WHERE key = ?');
          for (const h of headers) {
            if (!isPlainRecord(h) || typeof h.bubbleId !== 'string' || !h.bubbleId) continue;
            const bRow = stmt.get('bubbleId:' + workerData.composerId + ':' + h.bubbleId);
            if (!bRow || !bRow.value) continue;
            const raw = typeof bRow.value === 'string' ? bRow.value : bRow.value.toString('utf8');
            try {
              const parsed = JSON.parse(raw);
              if (isPlainRecord(parsed)) out.push({ id: h.bubbleId, raw, bubble: parsed });
            } catch {}
          }
        } else if (Array.isArray(doc.conversation)) {
          doc.conversation.forEach((entry, idx) => {
            if (isPlainRecord(entry)) {
              const id = typeof entry.bubbleId === 'string' && entry.bubbleId ? entry.bubbleId : String(idx);
              out.push({ id, raw: JSON.stringify(entry), bubble: entry });
            }
          });
        }
        parentPort.postMessage({ ok: true, data: out });
      }
    }
  }
} catch (error) {
  parentPort.postMessage({ ok: false, error: error instanceof Error ? error.message : String(error) });
} finally {
  try { db && db.close(); } catch {}
}
`;

function resolveWorkerSqlitePath(): string {
  const resolved = resolveBetterSqliteModuleEntry();
  if (resolved) return resolved;
  const req = createRequire(typeof __filename === 'string' ? __filename : import.meta.url);
  return req.resolve('better-sqlite3');
}

async function runCursorVscdbWorker<T>(
  dbPath: string,
  payload: { operation: 'list' } | { operation: 'read'; composerId: string },
  signal?: AbortSignal,
): Promise<T | null> {
  if (signal?.aborted) return null;
  const snap = await snapshotSqlite(dbPath);
  if (!snap) return null;
  const requireAnchor = typeof __filename === 'string' ? __filename : import.meta.url;
  const worker = new Worker(CURSOR_VSCDB_WORKER_SOURCE, {
    name: 'cindy-cursor-vscdb',
    eval: true,
    workerData: {
      ...payload,
      file: snap.file,
      requireAnchor,
      modulePath: resolveWorkerSqlitePath(),
      nativeBinding: resolveBetterSqliteNativeBinding(),
      sql: {
        list: CURSOR_COMPOSER_LIST_SQL,
        headerSnippets: CURSOR_HEADER_SNIPPETS_SQL,
        bubbleText: CURSOR_BUBBLE_TEXT_SQL,
        inlineFirstUser: CURSOR_INLINE_FIRST_USER_SQL,
      },
    },
  });
  try {
    return await new Promise<T | null>((resolve, reject) => {
      let settled = false;
      const cleanup = () => {
        clearTimeout(timer);
        signal?.removeEventListener('abort', onAbort);
      };
      const done = (fn: () => void) => {
        if (settled) return;
        settled = true;
        cleanup();
        fn();
      };
      const onAbort = () => {
        done(() => resolve(null));
      };
      const timer = setTimeout(() => {
        done(() => reject(new Error('Cursor vscdb worker timed out')));
      }, CURSOR_VSCDB_WORKER_TIMEOUT_MS);
      if (signal) {
        if (signal.aborted) {
          onAbort();
          return;
        }
        signal.addEventListener('abort', onAbort, { once: true });
      }
      worker.once('message', (message: { ok?: boolean; data?: T; error?: string }) => {
        if (message.ok) done(() => resolve(message.data ?? null));
        else done(() => reject(new Error(message.error || 'Cursor vscdb worker failed')));
      });
      worker.once('error', (error) => done(() => reject(error)));
      worker.once('exit', () => done(() => reject(new Error('Cursor vscdb worker exited unexpectedly'))));
    });
  } finally {
    await worker.terminate().catch(() => undefined);
    await snap.dispose();
  }
}

function cursorRoot(homeDir: string): string {
  return path.join(homeDir, '.cursor', 'projects');
}

function cursorStateDbPaths(homeDir: string): string[] {
  return editorGlobalStorageDirs(homeDir, ['Cursor']).map((d) => path.join(d, 'state.vscdb'));
}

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

async function list(ctx: ScanContext, decode: (name: string) => Promise<string | null>): Promise<SourceListResult> {
  const byId = new Map<string, SourceSession>();
  const files = await walkFiles(cursorRoot(ctx.homeDir), (name, full) => name.endsWith('.jsonl') && full.includes(`${path.sep}agent-transcripts${path.sep}`), { maxDepth: 5 });
  let internalCount = 0;
  let unreadableCount = 0;

  for (const f of files) {
    if (f.file.includes(`${path.sep}subagents${path.sep}`)) {
      internalCount += 1;
      continue;
    }
    if (f.size === 0) continue;
    const id = path.basename(f.file, '.jsonl');
    const project = projectOf(f.file);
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
    if (!title) continue;
    byId.set(id, {
      source: 'cursor',
      sourceSessionId: id,
      title,
      cwd: project === 'empty-window' ? null : await decode(project),
      createdAt: firstAt || Math.floor(f.mtimeMs),
      updatedAt: Math.floor(f.mtimeMs),
      archived: false,
      sizeBytes: f.size,
      locator: JSON.stringify({ kind: 'jsonl', file: f.file, mtimeMs: f.mtimeMs } satisfies CursorLocator),
      dialogue: project === 'empty-window',
    });
  }

  for (const dbPath of cursorStateDbPaths(ctx.homeDir)) {
    if (!(await fileExists(dbPath))) continue;
    try {
      const summaries = await runCursorVscdbWorker<CursorVscdbComposerSummary[]>(dbPath, { operation: 'list' });
      if (!summaries) continue;
      for (const summary of summaries) {
        let title = makeTitle(firstNonEmpty(summary.name, summary.title), '');
        if (!title) {
          for (const snippet of summary.headerTitleCandidates) {
            title = makeTitle(unwrapCursorUserText(firstNonEmpty(snippet.text, snippet.rawText)).text, '');
            if (title) break;
          }
        }
        if (!title && summary.inlineTitleCandidate) {
          title = makeTitle(
            unwrapCursorUserText(
              firstNonEmpty(summary.inlineTitleCandidate.text, summary.inlineTitleCandidate.rawText),
            ).text,
            '',
          );
        }
        if (!title) continue;

        const cliPrev = byId.get(summary.composerId);
        const cwd = composerWorkspaceCwd({
          workspaceUris: summary.workspaceUris,
          attachedFoldersNew: summary.attachedFoldersNew,
          contextFolders: summary.contextFolders,
          workspacePath: summary.workspacePath,
          cwd: summary.cwd,
        }) ?? cliPrev?.cwd ?? null;
        const createdAt = toMs(summary.createdAt) || cliPrev?.createdAt || Date.now();
        const updatedAt = Math.max(toMs(summary.lastUpdatedAt ?? summary.updatedAt), cliPrev?.updatedAt ?? 0, createdAt);
        const estimatedSize = Math.max(summary.rawLength, summary.headerCount * 1024, cliPrev?.sizeBytes ?? 0);

        byId.set(summary.composerId, {
          source: 'cursor',
          sourceSessionId: summary.composerId,
          title,
          cwd,
          createdAt,
          updatedAt,
          archived: summary.isArchived,
          sizeBytes: estimatedSize,
          locator: JSON.stringify({ kind: 'vscdb', dbPath, composerId: summary.composerId } satisfies CursorLocator),
          dialogue: !cwd && (cliPrev ? cliPrev.dialogue === true : true),
        });
      }
    } catch {
      unreadableCount += 1;
    }
  }

  return { sessions: [...byId.values()], internalCount, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const loc = JSON.parse(session.locator) as CursorLocator;
  if (loc.kind === 'vscdb') {
    const bubbles = await runCursorVscdbWorker<CursorVscdbBubbleItem[]>(
      loc.dbPath,
      { operation: 'read', composerId: loc.composerId },
      ctx.signal,
    );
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

export const cursorAdapter: SourceAdapter = { id: 'cursor', label: 'Cursor', list: withDecodedProjectPaths(list), read };

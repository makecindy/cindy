/**
 * Antigravity 来源适配器（CLI / IDE / App 2.0，支持就近交接给 Antigravity ACP 插件引擎）。
 *
 * - 根目录：`~/.gemini/antigravity-cli`、`~/.gemini/antigravity`、`~/.gemini/antigravity-ide`
 *   （支持 `ANTIGRAVITY_HOME` 覆盖）；自动排除 Cindy 自身 `plugin-engine-accounts` 下的私有实例目录；
 * - 索引：优先读取 `conversation_summaries.db`（via snapshotSqlite，不抢锁），子会话
 *   （`nesting_depth > 0` 或有 `parent_conversation_id`）归入 internalCount；无库时兜底扫描
 *   `brain/<id>/.system_generated/logs/transcript[_full].jsonl` 与 `annotations/<id>.pbtxt`；
 * - 历史：优先读 `transcript_full.jsonl`，缺省退回 `transcript.jsonl`。
 *   `USER_INPUT` 拆开 `<USER_REQUEST>` 并去掉 `<ADDITIONAL_METADATA>` / `<USER_SETTINGS_CHANGE>`，
 *   `PLANNER_RESPONSE` 拆出 thinking / assistant / tool_calls，`GENERIC` 按 FIFO 配对为 tool_result。
 */

import { promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { parseJsonLine, readLines } from '../lineReader.js';
import type {
  NormalizedImage,
  NormalizedMessage,
  ReadContext,
  ScanContext,
  SourceAdapter,
  SourceListResult,
  SourceSession,
} from '../types.js';
import {
  cleanUserText,
  dirExists,
  envDir,
  fileExists,
  fileUriToPath,
  firstNonEmpty,
  hasCindyInjection,
  isCindyToolName,
  isRecord,
  makeTitle,
  num,
  str,
  stringifyOutput,
  toMs,
  withSqliteSnapshot,
} from './common.js';

interface AntigravityLocator {
  transcript: string;
}

const MIME_BY_EXT: Record<string, string> = {
  '.png': 'image/png',
  '.jpg': 'image/jpeg',
  '.jpeg': 'image/jpeg',
  '.gif': 'image/gif',
  '.webp': 'image/webp',
};

const USER_REQUEST_RE = /<USER_REQUEST>\s*([\s\S]*?)\s*<\/USER_REQUEST>/i;
const AGY_META_BLOCKS = /<(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>[\s\S]*?<\/(?:ADDITIONAL_METADATA|USER_SETTINGS_CHANGE|CONTEXT_SUMMARY)>\s*/gi;

function isTempDirPath(p: string): boolean {
  const norm = p.replace(/\\/g, '/').toLowerCase();
  const sysTmp = os.tmpdir().replace(/\\/g, '/').toLowerCase().replace(/\/+$/, '');
  return (!!sysTmp && (norm === sysTmp || norm.startsWith(`${sysTmp}/`)))
    || norm === '/tmp' || norm.startsWith('/tmp/')
    || norm.startsWith('/private/tmp/')
    || norm.includes('/var/folders/');
}

function pickWorkspaceCwd(rawUris: unknown): string | null {
  let uris: unknown[] = [];
  if (Array.isArray(rawUris)) uris = rawUris;
  else if (typeof rawUris === 'string' && rawUris.trim().startsWith('[')) {
    try {
      const parsed = JSON.parse(rawUris) as unknown;
      if (Array.isArray(parsed)) uris = parsed;
    } catch { /* ignore */ }
  } else if (typeof rawUris === 'string' && rawUris.trim()) {
    uris = [rawUris];
  }
  const paths = uris
    .map((u) => (typeof u === 'string' ? fileUriToPath(u) : null))
    .filter((p): p is string => !!p);
  return paths.find((p) => !isTempDirPath(p)) ?? paths[0] ?? null;
}

/** 拆开 Antigravity USER_INPUT 的 `<USER_REQUEST>` 包装并去掉元数据块。 */
export function cleanAntigravityUserText(raw: string): string {
  const unwrapped = raw.match(USER_REQUEST_RE)?.[1] ?? raw.replace(AGY_META_BLOCKS, '');
  return cleanUserText(unwrapped).trim();
}

function antigravityRoots(ctx: ScanContext): string[] {
  const candidates = [
    envDir('ANTIGRAVITY_HOME', ctx.homeDir),
    path.join(ctx.homeDir, '.gemini', 'antigravity-cli'),
    path.join(ctx.homeDir, '.gemini', 'antigravity'),
    path.join(ctx.homeDir, '.gemini', 'antigravity-ide'),
  ].filter((p): p is string => !!p);
  const cindyRoot = ctx.cindyUserDataDir ? path.resolve(ctx.cindyUserDataDir) : null;
  const out = new Set<string>();
  for (const dir of candidates) {
    const resolved = path.resolve(dir);
    if (cindyRoot && (resolved === cindyRoot || resolved.startsWith(`${cindyRoot}${path.sep}`))) continue;
    if (resolved.includes(`${path.sep}plugin-engine-accounts${path.sep}`)) continue;
    out.add(resolved);
  }
  return [...out];
}

async function resolveTranscriptFile(root: string, id: string): Promise<{ file: string; size: number; mtimeMs: number } | null> {
  const logsDir = path.join(root, 'brain', id, '.system_generated', 'logs');
  for (const name of ['transcript_full.jsonl', 'transcript.jsonl']) {
    const full = path.join(logsDir, name);
    const stat = await fsp.stat(full).catch(() => null);
    if (stat?.isFile() && stat.size > 0) return { file: full, size: stat.size, mtimeMs: stat.mtimeMs };
  }
  return null;
}

async function readPbtxtTitle(root: string, id: string): Promise<string> {
  const raw = await fsp.readFile(path.join(root, 'annotations', `${id}.pbtxt`), 'utf8').catch(() => '');
  if (!raw) return '';
  const m = raw.match(/(?:^|\n)\s*title\s*:\s*"((?:[^"\\]|\\.)*)"/);
  if (!m?.[1]) return '';
  try {
    return JSON.parse(`"${m[1]}"`) as string;
  } catch {
    return m[1];
  }
}

interface SummaryRow {
  id: string;
  title: string;
  cwd: string | null;
  updatedAt: number;
  createdAt: number;
  internal: boolean;
}

async function readSummaryDb(root: string): Promise<Map<string, SummaryRow>> {
  const out = new Map<string, SummaryRow>();
  const dbPath = path.join(root, 'conversation_summaries.db');
  await withSqliteSnapshot(dbPath, (db) => {
    const table = db.prepare("SELECT name FROM sqlite_master WHERE type='table' AND name='conversation_summaries'").get();
    if (!table) return;
    const cols = new Set((db.prepare('PRAGMA table_info(conversation_summaries)').all() as Array<{ name: string }>).map((c) => c.name));
    if (!cols.has('conversation_id')) return;
    const select = [
      'conversation_id',
      cols.has('title') ? 'title' : "'' AS title",
      cols.has('workspace_uris') ? 'workspace_uris' : "NULL AS workspace_uris",
      cols.has('last_modified_time') ? 'last_modified_time' : '0 AS last_modified_time',
      cols.has('created_time') ? 'created_time' : '0 AS created_time',
      cols.has('parent_conversation_id') ? 'parent_conversation_id' : "'' AS parent_conversation_id",
      cols.has('nesting_depth') ? 'nesting_depth' : '0 AS nesting_depth',
    ].join(', ');
    const rows = db.prepare(`SELECT ${select} FROM conversation_summaries`).all() as Array<Record<string, unknown>>;
    for (const row of rows) {
      const id = str(row.conversation_id).trim();
      if (!id) continue;
      const internal = num(row.nesting_depth) > 0 || !!str(row.parent_conversation_id).trim();
      out.set(id, {
        id,
        title: str(row.title).trim(),
        cwd: pickWorkspaceCwd(row.workspace_uris),
        updatedAt: toMs(row.last_modified_time),
        createdAt: toMs(row.created_time),
        internal,
      });
    }
  }).catch(() => null);
  return out;
}

function userInputRawText(obj: Record<string, unknown>): string {
  if (typeof obj.content === 'string') return obj.content;
  if (typeof obj.text === 'string') return obj.text;
  if (isRecord(obj.user_input)) return firstNonEmpty(obj.user_input.text, obj.user_input.content);
  if (Array.isArray(obj.items)) {
    return obj.items.map((it) => (isRecord(it) ? str(it.text) : '')).filter(Boolean).join('\n');
  }
  return '';
}

function userInputImages(obj: Record<string, unknown>): NormalizedImage[] {
  const media = Array.isArray(obj.media) ? obj.media : Array.isArray(obj.attachments) ? obj.attachments : [];
  const out: NormalizedImage[] = [];
  for (const item of media) {
    if (!isRecord(item)) continue;
    const uri = firstNonEmpty(item.uri, item.path, item.file_path);
    const filePath = uri ? fileUriToPath(uri) : null;
    if (!filePath) continue;
    const mimeType = firstNonEmpty(item.mime_type, item.mimeType) || MIME_BY_EXT[path.extname(filePath).toLowerCase()] || '';
    if (mimeType.startsWith('image/')) out.push({ mimeType, filePath });
  }
  return out;
}

async function headSummary(file: string): Promise<{ firstUser: string; firstAt: number; ranByCindy: boolean; hasContent: boolean }> {
  let firstUser = '';
  let firstAt = 0;
  let ranByCindy = false;
  let hasContent = false;
  let lines = 0;
  for await (const line of readLines(file, { maxBytes: 256 * 1024 })) {
    lines += 1;
    if (lines > 250 && firstUser && ranByCindy) break;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    const kind = str(obj.type).toUpperCase();
    firstAt = firstAt || toMs(obj.timestamp ?? obj.created_at ?? obj.time);
    if (kind === 'USER_INPUT' || kind === 'USER') {
      const raw = userInputRawText(obj);
      if (!ranByCindy && hasCindyInjection(raw)) ranByCindy = true;
      const cleaned = cleanAntigravityUserText(raw);
      if (cleaned) {
        hasContent = true;
        if (!firstUser) firstUser = makeTitle(cleaned, '');
      }
    } else if (kind === 'PLANNER_RESPONSE' || kind === 'ASSISTANT') {
      if (str(obj.content).trim() || str(obj.thinking).trim()) hasContent = true;
      if (Array.isArray(obj.tool_calls)) {
        for (const call of obj.tool_calls) {
          if (isRecord(call)) {
            hasContent = true;
            if (!ranByCindy && isCindyToolName(firstNonEmpty(call.name, call.tool_name))) ranByCindy = true;
          }
        }
      }
    }
  }
  return { firstUser, firstAt, ranByCindy, hasContent };
}

async function list(ctx: ScanContext): Promise<SourceListResult> {
  const byId = new Map<string, SourceSession>();
  const internalIds = new Set<string>();
  let unreadableCount = 0;

  for (const root of antigravityRoots(ctx)) {
    if (!(await dirExists(root))) continue;
    const dbMap = await readSummaryDb(root);
    const ids = new Set<string>(dbMap.keys());
    const brainDir = path.join(root, 'brain');
    const entries = await fsp.readdir(brainDir, { withFileTypes: true }).catch(() => []);
    for (const entry of entries) {
      if (entry.isDirectory() && !entry.name.startsWith('.')) ids.add(entry.name);
    }

    for (const id of ids) {
      const meta = dbMap.get(id);
      if (meta?.internal) {
        internalIds.add(id);
        continue;
      }
      const transcript = await resolveTranscriptFile(root, id);
      if (!transcript) continue;
      const head = await headSummary(transcript.file).catch(() => null);
      if (!head) {
        unreadableCount += 1;
        continue;
      }
      if (!head.hasContent) continue;
      const pbTitle = meta?.title ? '' : await readPbtxtTitle(root, id);
      const title = makeTitle(firstNonEmpty(meta?.title, pbTitle), '') || head.firstUser || 'Antigravity';
      const updatedAt = Math.max(meta?.updatedAt ?? 0, Math.floor(transcript.mtimeMs));
      const createdAt = Math.min(meta?.createdAt || updatedAt, head.firstAt || updatedAt);
      const prev = byId.get(id);
      if (prev && prev.updatedAt >= updatedAt) continue;
      byId.set(id, {
        source: 'antigravity',
        sourceSessionId: id,
        title,
        cwd: meta?.cwd ?? null,
        createdAt,
        updatedAt,
        archived: false,
        sizeBytes: transcript.size,
        locator: JSON.stringify({ transcript: transcript.file } satisfies AntigravityLocator),
        dialogue: !meta?.cwd,
        ...(head.ranByCindy ? { ranByCindy: true } : {}),
      });
    }
  }
  return { sessions: [...byId.values()], internalCount: internalIds.size, unreadableCount };
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const { transcript } = JSON.parse(session.locator) as AntigravityLocator;
  if (!(await fileExists(transcript))) return;
  let lineNo = 0;
  let toolSeq = 0;
  const pendingToolIds: string[] = [];
  for await (const line of readLines(transcript, { signal: ctx.signal, onBytes: ctx.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    const kind = str(obj.type).toUpperCase();
    const createdAt = toMs(obj.timestamp ?? obj.created_at ?? obj.time);
    let part = 0;
    if (kind === 'USER_INPUT' || kind === 'USER') {
      const text = cleanAntigravityUserText(userInputRawText(obj));
      const images = userInputImages(obj);
      if (text || images.length) {
        yield {
          key: `${lineNo}-${part++}`,
          role: 'user',
          content: text,
          ...(images.length ? { images } : {}),
          createdAt,
        };
      }
      continue;
    }
    if (kind === 'PLANNER_RESPONSE' || kind === 'ASSISTANT') {
      const model = firstNonEmpty(obj.model, obj.model_name);
      const agentMeta = model ? { model } : null;
      const thinking = firstNonEmpty(obj.thinking, obj.thought);
      if (thinking) {
        yield {
          key: `${lineNo}-${part++}`,
          role: 'thinking',
          content: { text: thinking, durationMs: 0, isRedacted: false },
          agentMeta,
          createdAt,
        };
      }
      const text = firstNonEmpty(obj.content, obj.response);
      if (text) {
        yield { key: `${lineNo}-${part++}`, role: 'assistant', content: text, agentMeta, createdAt };
      }
      const calls = Array.isArray(obj.tool_calls) ? obj.tool_calls : [];
      for (const call of calls) {
        if (!isRecord(call)) continue;
        const toolUseId = firstNonEmpty(call.id, call.tool_call_id) || `agy-${lineNo}-${toolSeq++}`;
        pendingToolIds.push(toolUseId);
        yield {
          key: `${lineNo}-${part++}`,
          role: 'tool_use',
          content: {
            toolUseId,
            toolName: firstNonEmpty(call.name, call.tool_name) || 'tool',
            input: call.args ?? call.arguments ?? call.input ?? null,
          },
          toolUseId,
          agentMeta,
          createdAt,
        };
      }
      continue;
    }
    if (kind === 'GENERIC' || kind === 'TOOL_RESULT' || kind === 'TOOL_OUTPUT') {
      const explicitId = firstNonEmpty(obj.tool_call_id, obj.tool_use_id, obj.call_id);
      const toolUseId = explicitId || pendingToolIds.shift() || '';
      if (explicitId) {
        const idx = pendingToolIds.indexOf(explicitId);
        if (idx >= 0) pendingToolIds.splice(idx, 1);
      }
      const output = stringifyOutput(obj.content ?? obj.output ?? obj.result ?? obj.text);
      if (toolUseId && output) {
        yield { key: `${lineNo}-${part++}`, role: 'tool_result', content: output, toolUseId, createdAt };
      }
    }
  }
}

export const antigravityAdapter: SourceAdapter = {
  id: 'antigravity',
  label: 'Antigravity',
  preferredPluginEngine: 'antigravity',
  list,
  read,
};

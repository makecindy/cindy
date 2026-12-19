import { constants as fsConstants, promises as fsp } from 'node:fs';
import type { Dirent } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import type Database from 'better-sqlite3';

import { createBetterSqliteDatabase } from '../../localDb/betterSqliteFactory.js';
import type { NormalizedMessage } from '../types.js';

export function isRecord(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && !Array.isArray(value);
}

export function str(value: unknown): string {
  return typeof value === 'string' ? value : '';
}

export function num(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value)) return value;
  if (typeof value === 'bigint') return Number(value);
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    return Number.isFinite(n) ? n : 0;
  }
  return 0;
}

export function firstNonEmpty(...values: unknown[]): string {
  for (const value of values) {
    const s = str(value).trim();
    if (s) return s;
  }
  return '';
}

export function toMs(value: unknown): number {
  if (typeof value === 'number' && Number.isFinite(value) && value > 0) {
    return value > 10_000_000_000 ? Math.floor(value) : Math.floor(value * 1000);
  }
  if (typeof value === 'bigint' && value > 0) return toMs(Number(value));
  if (typeof value === 'string' && value.trim()) {
    const n = Number(value);
    if (Number.isFinite(n) && n > 0) return toMs(n);
    const parsed = Date.parse(value);
    return Number.isFinite(parsed) ? parsed : 0;
  }
  return 0;
}

export function makeTitle(text: string, fallback: string): string {
  const cleaned = cleanUserText(text);
  if (TRUNCATED_REMINDER.test(cleaned)) return fallback;
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 120) || fallback;
}

export function isTimestampTitle(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(?:[-_ T:.]\d{2}){0,4}(?:\.\d+)?Z?$/.test(text.trim());
}

const INJECTED_CONTEXT_TAGS = new Set([
  'environment_context', 'user_instructions', 'turn_aborted', 'subagent_notification', 'heartbeat',
  'guardian_tool_descriptions', 'node_repl_review_evidence', 'recommended_plugins', 'external_codex_apps_open_page',
  'system-reminder', 'system', 'local-command-caveat', 'local-command-stdout', 'local-command-stderr',
  'command-name', 'command-message', 'command-args', 'task-notification',
]);

export function isInjectedContextText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^# AGENTS\.md instructions\b/.test(t)) return true;
  const m = t.match(/^<([a-z][a-z0-9_-]*)(?:\s[^>]*)?>/i);
  if (!m || !INJECTED_CONTEXT_TAGS.has(m[1].toLowerCase())) return false;
  return t.endsWith(`</${m[1]}>`);
}

const CINDY_UI_LANGUAGE_NOTE = /\[UI language\] System note appended each turn\.[\s\S]*?Only user-facing error reports must use the interface language\.[ \t]*\n*/g;
const CINDY_HOST_BLOCK = /<(cindy-[a-z0-9-]+|bot_persona)>[\s\S]*?<\/\1>\s*/g;
const CINDY_TAGGED_PARAGRAPH = /^\[(?:消息来源|客户端说明|输入说明|渠道说明|系统|UI_ACTION_TRIGGER|Session fork · internal context)\][^\n]*(?:\n(?!\n)[^\n]*)*\n*/gm;

const CINDY_MARKER = new RegExp(
  [
    String.raw`\[UI language\] System note appended each turn`,
    String.raw`<(?:cindy-[a-z0-9-]+|bot_persona|ghost-roster|cindy-skills)>`,
    String.raw`(?:^|\n)\[(?:(?:消息来源|客户端说明|输入说明|渠道说明|系统|UI_ACTION_TRIGGER|Session fork · internal context)\]|From Orca Worker |From Orca Lead\b|Auto-bridged:)`,
    String.raw`(?:^|\n)# Maker Memory\b`,
    String.raw`\bmcp__(?:cindy_[a-z0-9_]+|orca_worker_bridge|companion_import|lizi_[a-z0-9_]+)__`,
  ].join('|'),
);

const CINDY_TOOL_NAME = /^(?:mcp_+)?(?:cindy_[a-z0-9_]+|orca_worker_bridge|companion_import|lizi_[a-z0-9_]+)(?:_+|$)/i;

export function hasCindyInjection(text: string): boolean {
  return CINDY_MARKER.test(text);
}

export function isCindyToolName(name: string): boolean {
  return !!name && CINDY_TOOL_NAME.test(name.trim());
}

export function hasCindyToolCall(content: unknown): boolean {
  if (!Array.isArray(content)) return false;
  for (const block of content) {
    if (!isRecord(block)) continue;
    const bt = str(block.type);
    if ((bt === 'tool_use' || bt === 'toolCall' || bt === 'function_call') && isCindyToolName(str(block.name))) {
      return true;
    }
  }
  return false;
}

export function stripCindyInjection(text: string): string {
  if (!text.includes('[') && !text.includes('<')) return text;
  return text
    .replace(CINDY_UI_LANGUAGE_NOTE, '')
    .replace(CINDY_HOST_BLOCK, '')
    .replace(CINDY_TAGGED_PARAGRAPH, '')
    .trim();
}

const SYSTEM_REMINDER_BLOCK = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>\s*/g;
const TRUNCATED_REMINDER = /^<system-reminder(?:[\s>]|$)/;

export function stripSystemReminders(text: string): string {
  return text.includes('<system-reminder') ? text.replace(SYSTEM_REMINDER_BLOCK, '').trim() : text;
}

const USER_QUERY_WRAPPER = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/g;

export function cleanUserText(text: string): string {
  if (!text.includes('<') && !text.includes('[')) return text;
  const out = stripSystemReminders(stripCindyInjection(text));
  return out.includes('<user_query>') ? out.replace(USER_QUERY_WRAPPER, '$1').trim() : out;
}

export async function walkFiles(
  root: string,
  match: (name: string, full: string) => boolean,
  opts: { maxDepth?: number; skipDir?: (name: string) => boolean } = {},
): Promise<Array<{ file: string; mtimeMs: number; size: number }>> {
  const out: Array<{ file: string; mtimeMs: number; size: number }> = [];
  const maxDepth = opts.maxDepth ?? 6;
  const statBatchSize = 4;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    const pending: string[] = [];
    const flush = async () => {
      const stats = await Promise.all(pending.map((file) =>
        fsp.stat(file).then((stat) => ({ file, mtimeMs: stat.mtimeMs, size: stat.size }), () => null),
      ));
      pending.length = 0;
      for (const stat of stats) if (stat) out.push(stat);
    };
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (pending.length > 0) await flush();
        if (opts.skipDir?.(entry.name)) continue;
        await visit(full, depth + 1);
      } else if (entry.isFile() && match(entry.name, full)) {
        pending.push(full);
        if (pending.length === statBatchSize) await flush();
      }
    }
    if (pending.length > 0) await flush();
  };
  await visit(root, 0);
  return out;
}

export async function dirExists(p: string): Promise<boolean> {
  const stat = await fsp.stat(p).catch(() => null);
  return !!stat?.isDirectory();
}

export async function fileExists(p: string): Promise<boolean> {
  const stat = await fsp.stat(p).catch(() => null);
  return !!stat?.isFile();
}

export function blocksText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (isRecord(content) && typeof content.text === 'string') return content.text;
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (typeof block === 'string') parts.push(block);
    else if (isRecord(block) && typeof block.text === 'string'
      && (!block.type || ['text', 'input_text', 'output_text'].includes(str(block.type)))) {
      parts.push(block.text);
    }
  }
  return parts.join('\n\n');
}

export function parseDataUrl(raw: string): { mimeType: string; base64Data: string } | null {
  const v = raw.trim();
  const comma = v.indexOf(',');
  if (!v.startsWith('data:') || comma < 0) return null;
  const parts = v.slice(5, comma).split(';').map((p) => p.trim().toLowerCase());
  if (!parts.includes('base64') || !parts[0]?.startsWith('image/')) return null;
  return { mimeType: parts[0], base64Data: v.slice(comma + 1) };
}

export function parseMaybeJson(value: unknown): unknown {
  if (typeof value !== 'string') return value ?? null;
  const t = value.trim();
  if (!(t.startsWith('{') || t.startsWith('['))) return value;
  try {
    return JSON.parse(t);
  } catch {
    return value;
  }
}

export function stringifyOutput(value: unknown): string {
  if (typeof value === 'string') return value;
  if (value == null) return '';
  if (isRecord(value) && typeof value.content === 'string') return value.content;
  if (isRecord(value) && typeof value.output === 'string') return value.output;
  const text = blocksText(value);
  if (text) return text;
  try {
    return JSON.stringify(value);
  } catch {
    return String(value);
  }
}

export function envDir(name: string, homeDir: string): string | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  return path.resolve(raw.replace(/^~(?=$|[\\/])/, homeDir));
}

export async function snapshotSqlite(dbPath: string): Promise<{ file: string; dispose: () => Promise<void> } | null> {
  if (!(await fileExists(dbPath))) return null;
  const dir = await fsp.mkdtemp(path.join(os.tmpdir(), 'cindy-import-'));
  const file = path.join(dir, path.basename(dbPath));
  const dispose = async () => {
    await fsp.rm(dir, { recursive: true, force: true }).catch(() => undefined);
  };
  try {
    for (const suffix of ['', '-wal', '-shm']) {
      await fsp.copyFile(`${dbPath}${suffix}`, `${file}${suffix}`, fsConstants.COPYFILE_FICLONE).catch((err: NodeJS.ErrnoException) => {
        if (suffix === '' || err.code !== 'ENOENT') throw err;
      });
    }
    return { file, dispose };
  } catch (err) {
    await dispose();
    throw err;
  }
}

export async function withSqliteSnapshot<T>(dbPath: string, fn: (db: Database.Database) => T): Promise<T | null> {
  const snap = await snapshotSqlite(dbPath);
  if (!snap) return null;
  let db: Database.Database | null = null;
  try {
    db = createBetterSqliteDatabase(snap.file, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    return fn(db);
  } finally {
    try { db?.close(); } catch { }
    await snap.dispose();
  }
}

export function localFileUriToPath(raw: string, options?: { windows?: boolean }): string | null {
  const trimmed = raw.trim();
  if (!trimmed || !/^file:\/\//i.test(trimmed)) return null;
  let parsed: URL;
  try {
    parsed = new URL(trimmed);
  } catch {
    return null;
  }
  if (parsed.protocol !== 'file:' || parsed.username || parsed.password || parsed.port || parsed.search || parsed.hash) {
    return null;
  }
  const host = parsed.hostname.toLowerCase();
  if (host !== '' && host !== 'localhost') return null;
  let filePath: string;
  try {
    filePath = fileURLToPath(parsed, options);
  } catch {
    return null;
  }
  const windows = options?.windows ?? process.platform === 'win32';
  const pathImpl = windows ? path.win32 : path.posix;
  if (!filePath || filePath.includes('\0') || filePath.startsWith('\\\\') || filePath.startsWith('//') || !pathImpl.isAbsolute(filePath)) {
    return null;
  }
  if (windows && !/^[A-Za-z]:\\/.test(filePath)) return null;
  return filePath;
}

export function fileUriToPath(raw: string): string | null {
  const trimmed = raw.trim();
  if (!trimmed) return null;
  if (!trimmed.startsWith('file://')) return path.isAbsolute(trimmed) ? trimmed : null;
  try {
    return fileURLToPath(trimmed);
  } catch {
    return null;
  }
}

export function editorGlobalStorageDirs(homeDir: string, productNames: readonly string[]): string[] {
  const bases: string[] = [];
  if (process.platform === 'darwin') {
    bases.push(path.join(homeDir, 'Library', 'Application Support'));
  } else if (process.platform === 'win32') {
    const appData = envDir('APPDATA', homeDir) ?? path.join(homeDir, 'AppData', 'Roaming');
    bases.push(appData);
  } else {
    bases.push(envDir('XDG_CONFIG_HOME', homeDir) ?? path.join(homeDir, '.config'));
  }
  const dirs: string[] = [];
  for (const base of bases) {
    for (const product of productNames) {
      dirs.push(path.join(base, product, 'User', 'globalStorage'));
    }
  }
  return dirs;
}

export function editorWorkspaceStorageDirs(homeDir: string, productNames: readonly string[]): string[] {
  return editorGlobalStorageDirs(homeDir, productNames).map((d) => path.join(path.dirname(d), 'workspaceStorage'));
}

export interface ImageLike {
  mimeType: string;
  base64Data?: string;
}

export function anthropicBlocks(
  role: 'user' | 'assistant',
  content: unknown,
  key: string,
  createdAt: number,
): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  let part = 0;
  if (typeof content === 'string') {
    const text = role === 'user' ? cleanUserText(content) : content;
    if (text.trim() && !(role === 'user' && isInjectedContextText(text))) {
      out.push({ key: `${key}-${part++}`, role, content: text, createdAt });
    }
    return out;
  }
  if (!Array.isArray(content)) return out;
  const texts: string[] = [];
  const images: ImageLike[] = [];
  const flushText = () => {
    const joined = texts.join('\n\n');
    const text = (role === 'user' ? cleanUserText(joined) : joined).trim();
    texts.length = 0;
    if (!text && images.length === 0) return;
    if (role === 'user' && isInjectedContextText(text) && images.length === 0) return;
    out.push({ key: `${key}-${part++}`, role, content: text, ...(role === 'user' && images.length ? { images: images.splice(0) } : {}), createdAt });
  };
  for (const block of content) {
    if (typeof block === 'string') {
      texts.push(block);
      continue;
    }
    if (!isRecord(block)) continue;
    const type = str(block.type);
    if ((type === 'text' || type === 'input_text' || type === 'output_text') && typeof block.text === 'string') {
      texts.push(block.text);
    } else if (type === 'image' && role === 'user') {
      const source = isRecord(block.source) ? block.source : null;
      const data = source ? str(source.data) : '';
      const mimeType = source ? firstNonEmpty(source.media_type, source.mediaType, source.mime_type) : '';
      if (data && mimeType) images.push({ mimeType, base64Data: data });
    } else if (type === 'thinking' || type === 'reasoning') {
      flushText();
      const text = firstNonEmpty(block.thinking, block.text);
      if (text) out.push({ key: `${key}-${part++}`, role: 'thinking', content: { text, durationMs: 0, isRedacted: false }, createdAt });
    } else if (type === 'tool_use' && role === 'assistant') {
      flushText();
      const toolUseId = str(block.id) || `${key}-${part}`;
      out.push({
        key: `${key}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName: str(block.name) || 'tool', input: parseMaybeJson(block.input ?? block.arguments) },
        toolUseId,
        createdAt,
      });
    } else if (type === 'tool_result') {
      flushText();
      const toolUseId = firstNonEmpty(block.tool_use_id, block.toolUseId, block.id);
      const text = stringifyOutput(block.content ?? block.output);
      if (toolUseId) out.push({ key: `${key}-${part++}`, role: 'tool_result', content: text, toolUseId, createdAt });
    }
  }
  flushText();
  return out;
}

export function genaiParts(
  role: 'user' | 'assistant',
  parts: unknown,
  key: string,
  createdAt: number,
): NormalizedMessage[] {
  const out: NormalizedMessage[] = [];
  const clean = (text: string) => (role === 'user' ? cleanUserText(text) : text);
  if (typeof parts === 'string') {
    const text = clean(parts);
    return text.trim() ? [{ key: `${key}-0`, role, content: text, createdAt }] : out;
  }
  const list = Array.isArray(parts) ? parts : isRecord(parts) ? [parts] : [];
  let part = 0;
  const texts: string[] = [];
  const images: ImageLike[] = [];
  const flushText = () => {
    const text = clean(texts.join('')).trim();
    texts.length = 0;
    if (!text && images.length === 0) return;
    out.push({ key: `${key}-${part++}`, role, content: text, ...(role === 'user' && images.length ? { images: images.splice(0) } : {}), createdAt });
  };
  for (const p of list) {
    if (typeof p === 'string') {
      texts.push(p);
      continue;
    }
    if (!isRecord(p)) continue;
    if (typeof p.text === 'string' && p.thought === true) {
      flushText();
      if (p.text.trim()) out.push({ key: `${key}-${part++}`, role: 'thinking', content: { text: p.text, durationMs: 0, isRedacted: false }, createdAt });
    } else if (typeof p.text === 'string') {
      texts.push(p.text);
    } else if (isRecord(p.inlineData) && role === 'user') {
      const mimeType = str(p.inlineData.mimeType);
      const data = str(p.inlineData.data);
      if (mimeType.startsWith('image/') && data) images.push({ mimeType, base64Data: data });
    } else if (isRecord(p.functionCall)) {
      flushText();
      const toolUseId = str(p.functionCall.id) || `${key}-${part}`;
      out.push({
        key: `${key}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName: str(p.functionCall.name) || 'tool', input: p.functionCall.args ?? null },
        toolUseId,
        createdAt,
      });
    } else if (isRecord(p.functionResponse)) {
      flushText();
      const toolUseId = str(p.functionResponse.id);
      const response = p.functionResponse.response;
      const text = isRecord(response) && 'output' in response ? stringifyOutput(response.output)
        : isRecord(response) && 'error' in response ? stringifyOutput(response.error) : stringifyOutput(response);
      if (toolUseId) out.push({ key: `${key}-${part++}`, role: 'tool_result', content: text, toolUseId, createdAt });
    }
  }
  flushText();
  return out;
}

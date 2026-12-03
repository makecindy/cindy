/** 各来源适配器共用的小工具。只处理通用形态，来源格式细节留在各自适配器里。 */

import { constants as fsConstants, promises as fsp, statSync } from 'node:fs';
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

/** ISO 字符串、秒或毫秒时间戳统一成毫秒；无法识别返回 0。 */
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

/**
 * 所有来源的任务标题都经这里：先去掉工具与 Cindy 注入的上下文，只留用户说的话。
 * 记录里的注入块可能被截断（只剩开头标记）；这时整段都不是用户的话，用 fallback。
 */
export function makeTitle(text: string, fallback: string): string {
  const cleaned = cleanUserText(text);
  if (TRUNCATED_REMINDER.test(cleaned)) return fallback;
  return cleaned.replace(/\s+/g, ' ').trim().slice(0, 120) || fallback;
}

/** 标题只有日期时间（例如 `2026-11-22-23-52-07`）：来源给的占位名，不是会话标题。 */
export function isTimestampTitle(text: string): boolean {
  return /^\d{4}-\d{2}-\d{2}(?:[-_ T:.]\d{2}){0,4}(?:\.\d+)?Z?$/.test(text.trim());
}

/**
 * 各工具以「用户」身份自动注入的上下文标签（按真实记录整理）。只认这些：用户自己发的
 * `<request>…</request>`、整段 HTML/XML 照常保留。
 */
const INJECTED_CONTEXT_TAGS = new Set([
  // Codex
  'environment_context', 'user_instructions', 'turn_aborted', 'subagent_notification', 'heartbeat',
  'guardian_tool_descriptions', 'node_repl_review_evidence', 'recommended_plugins', 'external_codex_apps_open_page',
  // Claude 风格（Factory、WorkBuddy 复用）与 Kimi
  'system-reminder', 'system', 'local-command-caveat', 'local-command-stdout', 'local-command-stderr',
  'command-name', 'command-message', 'command-args', 'task-notification',
]);

/**
 * 整条消息都是工具自动注入的上下文（`<environment_context>…</environment_context>`、
 * `# AGENTS.md instructions` 等），不是用户说的话。
 */
export function isInjectedContextText(text: string): boolean {
  const t = text.trim();
  if (!t) return false;
  if (/^# AGENTS\.md instructions\b/.test(t)) return true;
  const m = t.match(/^<([a-z][a-z0-9_-]*)(?:\s[^>]*)?>/i);
  if (!m || !INJECTED_CONTEXT_TAGS.has(m[1].toLowerCase())) return false;
  return t.endsWith(`</${m[1]}>`);
}

/**
 * Cindy 运行任务时附在用户消息里给模型看的说明：界面语言提示、`[消息来源]` / `[客户端说明]` /
 * `[渠道说明]` / `[系统]` / `[UI_ACTION_TRIGGER]` / 分叉上下文段落与 `<cindy-…>` / `<bot_persona>` 块。出现它们说明这条记录是某个 Cindy（例如另一个
 * 测试版或另一个账号）自己运行的任务。
 */
const CINDY_UI_LANGUAGE_NOTE = /\[UI language\] System note appended each turn\.[\s\S]*?Only user-facing error reports must use the interface language\.[ \t]*\n*/g;
const CINDY_HOST_BLOCK = /<(cindy-[a-z0-9-]+|bot_persona)>[\s\S]*?<\/\1>\s*/g;
const CINDY_TAGGED_PARAGRAPH = /^\[(?:消息来源|客户端说明|渠道说明|系统|UI_ACTION_TRIGGER|Session fork · internal context)\][^\n]*(?:\n(?!\n)[^\n]*)*\n*/gm;

/** 识别只看开头标记（记录里的摘要常被截断，结束标记不一定在）。 */
const CINDY_MARKER = new RegExp(
  [
    String.raw`\[UI language\] System note appended each turn`,
    String.raw`<(?:cindy-[a-z0-9-]+|bot_persona|ghost-roster|cindy-skills)>`,
    String.raw`(?:^|\n)\[(?:(?:消息来源|客户端说明|渠道说明|系统|UI_ACTION_TRIGGER|Session fork · internal context)\]|From Orca Worker |From Orca Lead\b|Auto-bridged:)`,
    String.raw`(?:^|\n)# Maker Memory\b`,
    String.raw`\bmcp__(?:cindy_[a-z0-9_]+|orca_worker_bridge|companion_import|lizi_[a-z0-9_]+)__`,
  ].join('|'),
);

/** Cindy 专属 MCP 工具名前缀（Claude `mcp__cindy_*__`、Antigravity `mcp_cindy_*`、Codex / Pi 同理）。 */
const CINDY_TOOL_NAME = /^(?:mcp_+)?(?:cindy_[a-z0-9_]+|orca_worker_bridge|companion_import|lizi_[a-z0-9_]+)(?:_+|$)/i;

export function hasCindyInjection(text: string): boolean {
  return CINDY_MARKER.test(text);
}

export function isCindyToolName(name: string): boolean {
  return !!name && CINDY_TOOL_NAME.test(name.trim());
}

/** 助手消息里的 tool_use / toolCall 是否调用了 Cindy 专属 MCP 工具。 */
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

/** 去掉 Cindy 附加给模型的说明，只留下用户实际写的内容。 */
export function stripCindyInjection(text: string): string {
  if (!text.includes('[') && !text.includes('<')) return text;
  return text
    .replace(CINDY_UI_LANGUAGE_NOTE, '')
    .replace(CINDY_HOST_BLOCK, '')
    .replace(CINDY_TAGGED_PARAGRAPH, '')
    .trim();
}

/**
 * 工具自己附加给模型的 `<system-reminder>` 块（不是用户写的），从显示与标题里去掉。
 * 可带属性：WorkBuddy 写成 `<system-reminder data-role="user-context">`。
 */
const SYSTEM_REMINDER_BLOCK = /<system-reminder(?:\s[^>]*)?>[\s\S]*?<\/system-reminder>\s*/g;
const TRUNCATED_REMINDER = /^<system-reminder(?:[\s>]|$)/;

export function stripSystemReminders(text: string): string {
  return text.includes('<system-reminder') ? text.replace(SYSTEM_REMINDER_BLOCK, '').trim() : text;
}

/** WorkBuddy 把用户真正的提问包在 `<user_query>…</user_query>` 里：去掉标记，保留内容。 */
const USER_QUERY_WRAPPER = /<user_query>\s*([\s\S]*?)\s*<\/user_query>/g;

/**
 * 用户消息的公共清洗：去掉 Cindy 附加的说明与工具注入的 `<system-reminder>`，拆开
 * `<user_query>` 包装。标题（makeTitle）与导入的用户消息共用，保证两处一致。
 */
export function cleanUserText(text: string): string {
  if (!text.includes('<') && !text.includes('[')) return text;
  const out = stripSystemReminders(stripCindyInjection(text));
  return out.includes('<user_query>') ? out.replace(USER_QUERY_WRAPPER, '$1').trim() : out;
}

/** 递归列出目录下符合条件的文件（带深度上限与 mtime），读取失败的目录跳过。 */
export async function walkFiles(
  root: string,
  match: (name: string, full: string) => boolean,
  opts: { maxDepth?: number; skipDir?: (name: string) => boolean } = {},
): Promise<Array<{ file: string; mtimeMs: number; size: number }>> {
  const out: Array<{ file: string; mtimeMs: number; size: number }> = [];
  const maxDepth = opts.maxDepth ?? 6;
  const visit = async (dir: string, depth: number): Promise<void> => {
    if (depth > maxDepth) return;
    let entries: Dirent[];
    try {
      entries = await fsp.readdir(dir, { withFileTypes: true });
    } catch {
      return;
    }
    for (const entry of entries) {
      const full = path.join(dir, entry.name);
      if (entry.isDirectory()) {
        if (opts.skipDir?.(entry.name)) continue;
        await visit(full, depth + 1);
      } else if (entry.isFile() && match(entry.name, full)) {
        const stat = await fsp.stat(full).catch(() => null);
        if (stat) out.push({ file: full, mtimeMs: stat.mtimeMs, size: stat.size });
      }
    }
  };
  await visit(root, 0);
  return out;
}

export async function dirExists(p: string): Promise<boolean> {
  const stat = await fsp.stat(p).catch(() => null);
  return !!stat?.isDirectory();
}

/** 同步判断目录是否存在（给 decodeDashedPath 逐段试探用）。 */
export function dirExistsSync(p: string): boolean {
  try {
    return statSync(p).isDirectory();
  } catch {
    return false;
  }
}

export async function fileExists(p: string): Promise<boolean> {
  const stat = await fsp.stat(p).catch(() => null);
  return !!stat?.isFile();
}

/** 把文本类内容块（text / input_text / output_text）拼成纯文本。 */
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

/** data:image/...;base64,xxx → { mimeType, base64Data } */
export function parseDataUrl(raw: string): { mimeType: string; base64Data: string } | null {
  const v = raw.trim();
  const comma = v.indexOf(',');
  if (!v.startsWith('data:') || comma < 0) return null;
  const parts = v.slice(5, comma).split(';').map((p) => p.trim().toLowerCase());
  if (!parts.includes('base64') || !parts[0]?.startsWith('image/')) return null;
  return { mimeType: parts[0], base64Data: v.slice(comma + 1) };
}

/** 尝试把 JSON 字符串参数解析成对象，失败保留原字符串。 */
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

/**
 * 把「路径分隔符被替换成 -」的目录名还原成磁盘上真实存在的路径（Cursor、Qwen 等用这种转码）。
 * `-` 在原路径里也可能出现，所以逐段试探：每一段要么开始新目录，要么与上一段用 `-` 连起来，
 * 只沿着磁盘上存在的前缀继续。找不到返回 null。
 */
export function decodeDashedPath(name: string, exists: (p: string) => boolean): string | null {
  const tokens = name.replace(/^-+/, '').split('-').filter((t) => t.length > 0);
  if (tokens.length === 0) return null;
  const leading = process.platform === 'win32' && /^[A-Za-z]$/.test(tokens[0]!) ? `${tokens.shift()}:` : '';
  let best: string | null = null;
  let budget = 4000;
  const walk = (i: number, current: string, segment: string): void => {
    if (best || budget-- <= 0) return;
    if (i === tokens.length) {
      const full = `${current}/${segment}`;
      if (exists(full)) best = full;
      return;
    }
    const token = tokens[i]!;
    // 先试与当前段相连（目录名里本来就有 -），再试开新段。
    walk(i + 1, current, `${segment}-${token}`);
    const closed = `${current}/${segment}`;
    if (exists(closed)) walk(i + 1, closed, token);
  };
  walk(1, leading, tokens[0]!);
  return best;
}

/** 环境变量里的目录（展开开头的 ~）；未设置返回 null。 */
export function envDir(name: string, homeDir: string): string | null {
  const raw = process.env[name]?.trim();
  if (!raw) return null;
  return path.resolve(raw.replace(/^~(?=$|[\\/])/, homeDir));
}

/**
 * 其他工具的 SQLite 库：先拷一份快照再打开（APFS 上是写时复制，几乎不占时间与空间），
 * 原库与它的 -wal / -shm 一个字节都不动，也不和正在运行的工具抢锁。用完调用 dispose。
 */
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

/** 只读打开一个 SQLite 库快照，回调结束后自动关闭并删除临时副本。 */
export async function withSqliteSnapshot<T>(dbPath: string, fn: (db: Database.Database) => T): Promise<T | null> {
  const snap = await snapshotSqlite(dbPath);
  if (!snap) return null;
  let db: Database.Database | null = null;
  try {
    db = createBetterSqliteDatabase(snap.file, { readonly: true, fileMustExist: true });
    db.pragma('busy_timeout = 3000');
    return fn(db);
  } finally {
    try { db?.close(); } catch { /* ignore */ }
    await snap.dispose();
  }
}

/** 把 `file:///...` URI 转为本机绝对路径；非 file URI 或无效格式返回 null。 */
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

/** 主流 VS Code 家族编辑器的 `User/globalStorage` 目录（跨平台 macOS / Windows / Linux）。 */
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

/** 主流 VS Code 家族编辑器的 `User/workspaceStorage` 目录（跨平台）。 */
export function editorWorkspaceStorageDirs(homeDir: string, productNames: readonly string[]): string[] {
  return editorGlobalStorageDirs(homeDir, productNames).map((d) => path.join(path.dirname(d), 'workspaceStorage'));
}

export interface ImageLike {
  mimeType: string;
  base64Data?: string;
}

/**
 * Anthropic 风格的内容块（text / thinking / tool_use / tool_result / image）→ 统一消息。
 * Factory 等「与 Claude Code 相似」的来源共用；Claude Code 自己的解析仍在 claude.ts。
 */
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

/**
 * Google genai 风格的 parts（Gemini CLI、Qwen Code）：text / thought / functionCall /
 * functionResponse / inlineData。
 */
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

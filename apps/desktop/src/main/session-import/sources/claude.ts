import { createReadStream, promises as fsp } from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { sanitizeClaudeProjectKey } from '@cindy/maker-core';

import { createLogger } from '../../logger.js';
import { claudeConfigDir } from '../../remote-agent/controller/projectFiles.js';

import { stripCompleteIdeOpenedFileBlocks } from '../../maker-host/imported-user-content.js';
import { migrationNativeContext } from '../../session-share/migrationNativeContext.js';
import { writeMigratedTranscript } from '../../session-share/migrationTranscriptWriter.js';
import { parseJsonLine, readLines } from '../lineReader.js';
import type {
  NativeMaterialization,
  NormalizedImage,
  NormalizedMessage,
  ReadContext,
  SourceAdapter,
  SourceListResult,
  SourceSession,
  VerifyOutcome,
} from '../types.js';
import { firstNonEmpty, hasCindyInjection, hasCindyToolCall, isRecord, makeTitle, num, str, stripCindyInjection, stripSystemReminders, toMs, walkFiles } from './common.js';

const HEAD_FIRST_PASS_BYTES = 384 * 1024;
const HEAD_MAX_BYTES = 16 * 1024 * 1024;
const HEAD_MAX_LINES = 400;
const TAIL_TITLE_WINDOW_BYTES = 256 * 1024;
const log = createLogger('session-import-claude');
const SESSION_ID = /^[0-9a-fA-F-]{20,}$/;
const INTERNAL_CLAUDE_ENTRYPOINTS = new Set(['sdk-cli', 'sdk-py']);
const INTERNAL_CLAUDE_SESSION_KINDS = new Set(['daemon', 'daemon-worker']);

interface ClaudeLocator {
  file: string;
}

export function resolveClaudeProjectsRoot(): string {
  return path.join(claudeConfigDir(), 'projects');
}

function sessionIdFromFile(file: string): string {
  return path.basename(file, '.jsonl');
}

function isSyntheticUserText(content: string): boolean {
  const t = content.trimStart();
  return t.startsWith('<local-command-caveat>') || t.startsWith('<command-name>')
    || t.startsWith('<local-command-stdout>') || t.startsWith('<local-command-stderr>')
    || t.startsWith('<task-notification>');
}

function rawUserText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .map((b) => (isRecord(b) && (b.type === 'text' || b.type === 'input_text') && typeof b.text === 'string' ? b.text : ''))
    .join('\n\n');
}

export function claudeUserText(content: unknown): string {
  if (typeof content === 'string') {
    const text = stripSystemReminders(stripCindyInjection(stripCompleteIdeOpenedFileBlocks(content)));
    return isSyntheticUserText(text) ? '' : text;
  }
  if (!Array.isArray(content)) return '';
  const parts: string[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type === 'tool_result') continue;
    if ((block.type === 'text' || block.type === 'input_text') && typeof block.text === 'string') {
      parts.push(stripCompleteIdeOpenedFileBlocks(block.text));
    }
  }
  return stripSystemReminders(stripCindyInjection(parts.join('\n\n')));
}

function isInternalReviewText(text: string): boolean {
  const tag = text.trimStart().match(/^<channel\b[^>]*>/i)?.[0];
  if (!tag) return false;
  for (const m of tag.matchAll(/\bsource\s*=\s*(["'])([^"']+)\1/gi)) {
    const source = m[2]?.trim().toLowerCase();
    if (source === 'review-session-channel' || source === 'local-review') return true;
  }
  return false;
}

function xmlTag(content: string, tag: string): string {
  const m = content.match(new RegExp(`<${tag}>([\\s\\S]*?)</${tag}>`));
  return m?.[1]?.trim() ?? '';
}

function toolResultText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (!Array.isArray(content)) return '';
  return content
    .filter((b) => isRecord(b) && (b.type === 'text' || b.type === 'output_text') && typeof b.text === 'string')
    .map((b) => (b as { text: string }).text)
    .join('\n');
}

function toolResults(content: unknown): Array<{ toolUseId: string; text: string }> {
  if (typeof content === 'string') {
    const t = content.trim();
    if (!t.startsWith('<task-notification>')) return [];
    const id = xmlTag(t, 'tool-use-id');
    return id ? [{ toolUseId: id, text: xmlTag(t, 'result') || xmlTag(t, 'summary') || t }] : [];
  }
  if (!Array.isArray(content)) return [];
  const out: Array<{ toolUseId: string; text: string }> = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'tool_result') continue;
    const id = str(block.tool_use_id);
    const text = toolResultText(block.content);
    if (id && text) out.push({ toolUseId: id, text });
  }
  return out;
}

function userImages(content: unknown): NormalizedImage[] {
  if (!Array.isArray(content)) return [];
  const out: NormalizedImage[] = [];
  for (const block of content) {
    if (!isRecord(block) || block.type !== 'image' || !isRecord(block.source)) continue;
    if (str(block.source.type) !== 'base64') continue;
    const mimeType = firstNonEmpty(block.source.media_type, block.source.mime_type, block.source.mediaType, block.source.mimeType);
    const base64Data = str(block.source.data);
    if (mimeType && base64Data) out.push({ mimeType, base64Data });
  }
  return out;
}

function recordMeta(obj: Record<string, unknown>, fallbackSessionId: string): Record<string, unknown> {
  const meta: Record<string, unknown> = {};
  const isAssistant = str(obj.type) === 'assistant';
  const sourceToolAssistantUuid = str(obj.sourceToolAssistantUUID);
  const transcriptParentUuid = firstNonEmpty(
    obj.parentUuid, obj.parent_uuid, obj.logicalParentUuid, obj.logical_parent_uuid,
    !isAssistant ? sourceToolAssistantUuid : '',
  );
  const parentUuid = firstNonEmpty(
    obj.parent_tool_use_id, obj.parentToolUseId, obj.parentToolUseID,
    isAssistant ? sourceToolAssistantUuid : '',
  );
  const uuid = str(obj.uuid);
  if (uuid) meta.uuid = uuid;
  if (transcriptParentUuid) meta.transcriptParentUuid = transcriptParentUuid;
  if (parentUuid) meta.parentUuid = parentUuid;
  meta.sdkSessionId = firstNonEmpty(obj.sessionId, obj.session_id, fallbackSessionId);
  return meta;
}

function assistantMeta(obj: Record<string, unknown>, fallbackSessionId: string): Record<string, unknown> {
  const meta = recordMeta(obj, fallbackSessionId);
  const message = isRecord(obj.message) ? obj.message : {};
  const model = str(message.model);
  if (model) meta.model = model;
  const stopReason = firstNonEmpty(message.stop_reason, message.stopReason);
  if (stopReason) meta.stopReason = stopReason;
  const requestId = str(message.id);
  if (requestId) meta.requestId = requestId;
  if (isRecord(message.usage)) {
    const u = message.usage;
    meta.usage = {
      inputTokens: num(u.input_tokens) || undefined,
      outputTokens: num(u.output_tokens) || undefined,
      cacheReadInputTokens: num(u.cache_read_input_tokens) || undefined,
      cacheCreationInputTokens: num(u.cache_creation_input_tokens) || undefined,
    };
  }
  return meta;
}

export function parseClaudeLine(obj: Record<string, unknown>, lineNo: number, sdkSessionId: string): NormalizedMessage[] {
  if (obj.isSidechain === true) return [];
  const type = str(obj.type);
  if ((type !== 'user' && type !== 'assistant') || !isRecord(obj.message)) return [];
  if (type === 'user' && (obj.isMeta === true || obj.isCompactSummary === true)) return [];
  const createdAt = toMs(obj.timestamp) || Date.now();
  const content = obj.message.content;
  const out: NormalizedMessage[] = [];
  let part = 0;
  if (type === 'user') {
    const meta = recordMeta(obj, sdkSessionId);
    for (const r of toolResults(content)) {
      out.push({ key: `${lineNo}-${part++}`, role: 'tool_result', content: r.text, toolUseId: r.toolUseId, agentMeta: meta, createdAt });
    }
    const text = claudeUserText(content).trim();
    const images = userImages(content);
    if (text || images.length) {
      out.push({ key: `${lineNo}-${part++}`, role: 'user', content: text, images: images.length ? images : undefined, agentMeta: meta, createdAt });
    }
    return out;
  }
  if (!Array.isArray(content)) return [];
  const meta = assistantMeta(obj, sdkSessionId);
  for (const block of content) {
    if (!isRecord(block)) continue;
    const bt = str(block.type);
    if (bt === 'text' && typeof block.text === 'string' && block.text) {
      out.push({ key: `${lineNo}-${part++}`, role: 'assistant', content: block.text, agentMeta: meta, createdAt });
    } else if (bt === 'tool_use') {
      const toolUseId = str(block.id);
      out.push({
        key: `${lineNo}-${part++}`,
        role: 'tool_use',
        content: { toolUseId, toolName: str(block.name), input: block.input ?? null },
        toolUseId: toolUseId || null,
        agentMeta: meta,
        createdAt,
      });
    } else if (bt === 'thinking' && typeof block.thinking === 'string') {
      out.push({ key: `${lineNo}-${part++}`, role: 'thinking', content: { text: block.thinking, durationMs: 0, isRedacted: false }, agentMeta: meta, createdAt });
    } else if (bt === 'redacted_thinking') {
      out.push({ key: `${lineNo}-${part++}`, role: 'thinking', content: { text: '', durationMs: 0, isRedacted: true }, agentMeta: meta, createdAt });
    }
  }
  return out;
}

async function scanHead(file: string, maxBytes: number): Promise<{ title: string; cwd: string; internal: boolean; ok: boolean; cindy: boolean; customTitle: string; aiTitle: string; lineCapped: boolean }> {
  let firstText = '';
  let aiTitle = '';
  let customTitle = '';
  let cwd = '';
  let saw = false;
  let cindy = false;
  let lineCapped = false;
  let lines = 0;
  for await (const line of readLines(file, { maxBytes })) {
    lines += 1;
    if (lines > HEAD_MAX_LINES && (firstText || aiTitle || customTitle)) {
      lineCapped = true;
      break;
    }
    const obj = parseJsonLine(line);
    if (!obj || obj.isSidechain === true) continue;
    const entrypoint = str(obj.entrypoint);
    const sessionKind = str(obj.sessionKind);
    if (INTERNAL_CLAUDE_ENTRYPOINTS.has(entrypoint) || INTERNAL_CLAUDE_SESSION_KINDS.has(sessionKind)) {
      return { title: '', cwd, internal: true, ok: true, cindy, customTitle, aiTitle, lineCapped };
    }
    const lineCwd = str(obj.cwd);
    if (lineCwd) cwd = lineCwd;
    const type = str(obj.type);
    if (type === 'custom-title') { customTitle = str(obj.customTitle) || customTitle; continue; }
    if (type === 'ai-title') { aiTitle = str(obj.aiTitle) || aiTitle; continue; }
    if (type === 'last-prompt') {
      if (!cindy && hasCindyInjection(str(obj.lastPrompt))) cindy = true;
      continue;
    }
    if (type !== 'user' && type !== 'assistant') continue;
    if (!saw && parseClaudeLine(obj, lines, '').length > 0) saw = true;
    if (type === 'user' && !cindy && isRecord(obj.message) && hasCindyInjection(rawUserText(obj.message.content))) cindy = true;
    if (type === 'assistant' && !cindy && isRecord(obj.message) && hasCindyToolCall(obj.message.content)) cindy = true;
    if (type === 'user' && !firstText && isRecord(obj.message) && obj.isCompactSummary !== true && obj.isMeta !== true) {
      const text = claudeUserText(obj.message.content).trim();
      if (text && isInternalReviewText(text)) return { title: '', cwd, internal: true, ok: true, cindy, customTitle, aiTitle, lineCapped };
      firstText = makeTitle(text, '');
    }
  }
  const title = makeTitle(customTitle, '') || makeTitle(aiTitle, '') || firstText;
  return { title, cwd, internal: false, ok: saw, cindy, customTitle, aiTitle, lineCapped };
}

async function tailTitles(
  file: string,
  size: number,
  reportReadError: (code: string) => void,
): Promise<{ customTitle: string; aiTitle: string } | null> {
  const start = Math.max(0, size - TAIL_TITLE_WINDOW_BYTES);
  const readStart = start > 0 ? start - 1 : 0;
  let handle: Awaited<ReturnType<typeof fsp.open>> | undefined;
  try {
    handle = await fsp.open(file, 'r');
    const buf = Buffer.alloc(size - readStart);
    const { bytesRead } = await handle.read(buf, 0, buf.length, readStart);
    const lines = buf.toString('utf8', start > 0 ? 1 : 0, bytesRead).split('\n');
    if (start > 0 && buf[0] !== 0x0a) lines.shift();
    const titles = { customTitle: '', aiTitle: '' };
    for (const line of lines) {
      const obj = parseJsonLine(line);
      if (!obj || obj.isSidechain === true) continue;
      if (obj.type === 'custom-title') titles.customTitle = str(obj.customTitle) || titles.customTitle;
      else if (obj.type === 'ai-title') titles.aiTitle = str(obj.aiTitle) || titles.aiTitle;
    }
    return titles;
  } catch (err) {
    const raw = err && typeof err === 'object' && 'code' in err ? err.code : undefined;
    const code = typeof raw === 'string' && raw ? raw : 'UNKNOWN';
    if (code !== 'ENOENT') reportReadError(code);
    return null;
  } finally {
    await handle?.close().catch(() => undefined);
  }
}

async function headSummary(
  file: string,
  size: number,
  reportReadError: (code: string) => void,
) {
  const head = await scanHead(file, HEAD_FIRST_PASS_BYTES);
  const base = (head.ok || head.internal || size <= HEAD_FIRST_PASS_BYTES) ? head : await scanHead(file, HEAD_MAX_BYTES);
  if (base.internal || !base.ok || (size <= HEAD_FIRST_PASS_BYTES && !base.lineCapped)) return base;
  const tail = await tailTitles(file, size, reportReadError);
  if (!tail) return base;
  return { ...base, title: makeTitle(tail.customTitle, '') || makeTitle(base.customTitle, '') || makeTitle(tail.aiTitle, '') || makeTitle(base.aiTitle, '') || base.title };
}

async function list(): Promise<SourceListResult> {
  const root = resolveClaudeProjectsRoot();
  const files = await walkFiles(root, (name) => name.endsWith('.jsonl'), {
    maxDepth: 1,
    skipDir: (name) => name === 'subagents' || name === 'tool-results',
  });
  const sessions: SourceSession[] = [];
  let internalCount = 0;
  let unreadableCount = 0;
  let tailReadErrorLogged = false;
  const reportTailReadError = (code: string): void => {
    if (tailReadErrorLogged) return;
    tailReadErrorLogged = true;
    log.warn('failed to read Claude Code transcript tail', { code });
  };
  for (const f of files) {
    const id = sessionIdFromFile(f.file);
    if (!SESSION_ID.test(id) || f.size === 0) continue;
    const head = await headSummary(f.file, f.size, reportTailReadError).catch(() => null);
    if (!head) { unreadableCount += 1; continue; }
    if (head.internal) { internalCount += 1; continue; }
    if (!head.ok) continue;
    const birth = (await fsp.stat(f.file).catch(() => null))?.birthtimeMs ?? f.mtimeMs;
    sessions.push({
      source: 'claude',
      sourceSessionId: id,
      title: head.title || 'Claude Code',
      cwd: head.cwd || null,
      createdAt: Math.floor(Math.min(birth, f.mtimeMs)),
      updatedAt: Math.floor(f.mtimeMs),
      archived: false,
      sizeBytes: f.size + (await sidecarSize(f.file)),
      locator: JSON.stringify({ file: f.file } satisfies ClaudeLocator),
      ...(head.cindy ? { ranByCindy: true } : {}),
    });
  }
  return { sessions, internalCount, unreadableCount };
}

async function sidecarSize(file: string): Promise<number> {
  const dir = path.join(path.dirname(file), sessionIdFromFile(file));
  const files = await walkFiles(dir, () => true, { maxDepth: 3 });
  return files.reduce((a, f) => a + f.size, 0);
}

async function* read(session: SourceSession, ctx: ReadContext): AsyncIterable<NormalizedMessage> {
  const { file } = JSON.parse(session.locator) as ClaudeLocator;
  let lineNo = 0;
  for await (const line of readLines(file, { signal: ctx.signal, onBytes: ctx.onBytes })) {
    lineNo += 1;
    const obj = parseJsonLine(line);
    if (!obj) continue;
    if (ctx.nativeSessionId && str(obj.sessionId) === session.sourceSessionId) obj.sessionId = ctx.nativeSessionId;
    yield* parseClaudeLine(obj, lineNo, ctx.nativeSessionId ?? session.sourceSessionId);
  }
}

function importContext(sourceSessionId: string, ctx: ReadContext) {
  return migrationNativeContext(
    `session-import:claude:${ctx.ownerId ?? ''}:${ctx.cindySessionId}:${sourceSessionId}`,
    [sourceSessionId],
  );
}

async function materialize(session: SourceSession, ctx: ReadContext): Promise<NativeMaterialization> {
  const { file } = JSON.parse(session.locator) as ClaudeLocator;
  const oldId = session.sourceSessionId;
  const context = importContext(oldId, ctx);
  const newId = context.id(oldId);
  const cwd = session.cwd || os.homedir();
  const targetDir = path.join(resolveClaudeProjectsRoot(), sanitizeClaudeProjectKey(cwd));
  const target = path.join(targetDir, `${newId}.jsonl`);
  await writeMigratedTranscript(createReadStream(file), ctx.pathFor?.(target) ?? target, { context, agent: 'cc' }, ctx.assertCurrent, { pinned: !!ctx.pathFor });
  const sidecar = path.join(path.dirname(file), oldId);
  for (const f of await walkFiles(sidecar, () => true, { maxDepth: 3 })) {
    const rel = path.relative(sidecar, f.file);
    if (rel.startsWith('..') || path.isAbsolute(rel)) continue;
    const dest = path.join(targetDir, newId, rel);
    await writeMigratedTranscript(
      createReadStream(f.file),
      ctx.pathFor?.(dest) ?? dest,
      f.file.endsWith('.jsonl') ? { context, agent: 'cc' } : null,
      ctx.assertCurrent,
      { pinned: !!ctx.pathFor },
    );
  }
  return { sdkSessionId: newId };
}

async function verify(m: NativeMaterialization, session: SourceSession): Promise<VerifyOutcome> {
  const cwd = session.cwd || os.homedir();
  const target = path.join(resolveClaudeProjectsRoot(), sanitizeClaudeProjectKey(cwd), `${m.sdkSessionId}.jsonl`);
  let sawOwnRecord = false;
  try {
    for await (const line of readLines(target, { maxBytes: HEAD_MAX_BYTES })) {
      const obj = parseJsonLine(line);
      if (!obj || obj.isSidechain === true) continue;
      const type = str(obj.type);
      if ((type === 'user' || type === 'assistant') && str(obj.sessionId) === m.sdkSessionId) {
        sawOwnRecord = true;
        break;
      }
    }
  } catch (err) {
    return { ok: false, reason: 'native-unloadable', detail: err instanceof Error ? err.message : String(err) };
  }
  return sawOwnRecord ? { ok: true } : { ok: false, reason: 'native-unloadable', detail: 'copied transcript has no records for the new session id' };
}

export const claudeAdapter: SourceAdapter = {
  id: 'claude',
  label: 'Claude Code',
  native: 'cc',
  list,
  read,
  materialize,
  verify,
};

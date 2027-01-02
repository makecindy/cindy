import path from 'node:path';
import { stat } from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { unified } from 'unified';
import remarkParse from 'remark-parse';
import { visit } from 'unist-util-visit';
import { describeToolUse, createdPathsFromDescriptor } from '@cindy/maker-shared/tool-use-descriptor';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import { isContentToolFailureLike } from '@cindy/maker-shared/message-presentation';
import { isSubagentParentToolUseId } from '@cindy/maker-shared/message-render';
import { parseToolResultPayload, extractTurnFiles, isDeliveryTool } from '@cindy/maker-shared/payload-summary';
import { extractCommandOutputPathCandidates } from '../../shared/commandOutputPaths.js';
import { findPathMatches } from '../../shared/bareFilePathTokens.js';
import { stripWindowsDriveUriSlash } from '../../shared/pathText.js';
import { getDbClient } from '../localDb/client/current.js';
import { resolveBusinessUserDataDir } from '../attachedClientDataCore.js';
import { createBlobStore } from '../cindy-media/blobStore.js';
import { sessionCanRead } from '../cindy-media/ledger.js';
import { legacyImageCacheRoot } from '../imageCacheStore.js';
import { getUserDataDir } from '../userDataPath.js';
import { isProfileTaskFile, matchInsidePaths, resolveRealTarget } from './deviceProfileBoundary.js';
import type { SharedTaskPeerCapture } from './sharedTaskDispatch.js';

const markdown = unified().use(remarkParse);
const visibleHistory = `EXISTS (SELECT 1 FROM sessions s WHERE s.id = messages.session_id
  AND (s.cleared_at IS NULL OR messages.created_at > s.cleared_at))`;

function record(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}
function decode(value: string): unknown {
  try { return JSON.parse(value); } catch { return value; }
}
function notPublicMain(meta: Record<string, unknown> | null): boolean {
  return Boolean(meta?.parentToolUseId || meta?.parent_tool_use_id || meta?.failedSamplingAttempt || meta?.botPrivateReply
    || (typeof meta?.parentUuid === 'string' && isSubagentParentToolUseId(meta.parentUuid)));
}

function toolResultFailed(content: unknown): boolean {
  let value = content;
  for (;;) {
    const parsed = typeof value === 'string' ? decode(value) : value;
    const envelope = record(parsed);
    if (!envelope) return typeof parsed === 'string' && isContentToolFailureLike({ body: '', secondaryBody: parsed });
    if (envelope.ok === false || envelope.success === false || envelope.isError === true || envelope.is_error === true) return true;
    const status = typeof envelope.status === 'string' ? envelope.status.toLowerCase() : '';
    if (['error', 'failed', 'failure', 'denied', 'declined'].includes(status)) return true;
    if ([envelope.exitCode, envelope.exit_code].some((code) => typeof code === 'number' && Number.isFinite(code) && code !== 0)) return true;
    if (['error', 'errors', 'exception'].some((key) => {
      const error = envelope[key];
      if (typeof error === 'string') return error.trim().length > 0;
      if (Array.isArray(error)) return error.length > 0;
      return error === true || (typeof error === 'number' && error !== 0) || record(error) !== null;
    })) return true;
    const success = envelope.ok === true || envelope.success === true || envelope.isError === false || envelope.is_error === false
      || envelope.exitCode === 0 || envelope.exit_code === 0 || ['success', 'completed', 'ok'].includes(status);
    if (!success && typeof envelope.message === 'string'
      && isContentToolFailureLike({ body: '', secondaryBody: envelope.message })) return true;
    if (envelope.ok !== true || !record(envelope.result)) return false;
    value = envelope.result;
  }
}

function references(content: unknown, role: string, includeText: boolean, filesOnly: boolean): string[] {
  const body = record(content);
  if (role === 'tool_use') {
    const tool = parseMessageToolUse({ role, content });
    const descriptor = describeToolUse(tool.toolName, tool.input);
    if (descriptor.kind === 'command') return filesOnly ? [] : extractCommandOutputPathCandidates(descriptor.command);
    return createdPathsFromDescriptor(descriptor);
  }
  if (role === 'tool_result') {
    const payload = parseToolResultPayload(typeof content === 'string' ? content : JSON.stringify(content));
    if (payload?._xdt_render_image === false) return [];
    const produced = Array.isArray(payload?.xdt_media_produced) ? payload.xdt_media_produced : [];
    const models = Array.isArray(payload?._xdt_model_files) ? payload._xdt_model_files.map((file) => record(file)?.url) : [];
    const text = typeof content === 'string' ? content : JSON.stringify(content);
    const delivered = [...extractTurnFiles('deliver_files', text), ...extractTurnFiles('ghost_call', text)];
    return [...delivered.map(file => file.url), ...produced, ...models].filter((url): url is string => typeof url === 'string');
  }
  if (filesOnly && role !== 'user') return [];
  const result: string[] = [];
  for (const key of ['files', 'images']) {
    if (!Array.isArray(body?.[key])) continue;
    for (const attachment of body[key]) {
      const file = record(attachment);
      if (typeof file?.path === 'string') result.push(file.path);
      if (typeof file?.url === 'string') result.push(file.url);
    }
  }
  if (!includeText) return result;
  const text = typeof content === 'string' ? content : typeof body?.text === 'string' ? body.text : '';
  result.push(text);
  const tree = markdown.parse(text);
  const definitions = new Map<string, string>();
  visit(tree, 'definition', (node) => {
    if (!definitions.has(node.identifier)) definitions.set(node.identifier, node.url);
  });
  visit(tree, (node, _index, parent) => {
    if (node.type === 'link' || node.type === 'image') result.push(node.url);
    else if (node.type === 'inlineCode') result.push(node.value);
    else if (node.type === 'text' && parent?.type !== 'link' && parent?.type !== 'linkReference') {
      result.push(...findPathMatches(node.value).map((match) => match.value));
    } else if (node.type === 'linkReference' || node.type === 'imageReference') {
      const url = definitions.get(node.identifier);
      if (url) result.push(url);
    }
  });
  return result;
}

export function referencePath(reference: string, workingDir: string, pathApi: Pick<typeof path, 'isAbsolute' | 'resolve'> = path): string | null {
  let value = reference.trim();
  const sandbox = value.match(/^sandbox:\/*(?:([a-z]:[\\/][^\n]*)|(\/[^\n]*))$/i);
  if (sandbox) value = sandbox[1] ?? sandbox[2] ?? value;
  try {
    if (value.startsWith('xdt-file://') || value.startsWith('xdt-audio://')) {
      const url = new URL(value);
      if (url.searchParams.has('remoteHostId')) return null;
      const queryPath = url.searchParams.get('path');
      const raw = queryPath === null && value.startsWith('xdt-file:///') ? decodeURIComponent(value.slice('xdt-file://'.length)) : '';
      if (/^\/[A-Za-z]:[\\/]/.test(raw) && /(?:^|[\\/])\.\.(?:[\\/]|$)/.test(raw)) return null;
      value = queryPath ?? (/^\/[A-Za-z]:[\\/]/.test(raw) ? stripWindowsDriveUriSlash(raw) : raw);
    } else if (value.startsWith('file://')) {
      value = fileURLToPath(value);
    } else {
      if (/^[a-z][a-z0-9+.-]*:\/\//i.test(value)) return null;
      value = value.replace(/(?::\d+(?::\d+)?|#L\d+(?:-L\d+)?)$/, '');
    }
    if (!value || value.includes('\0')) return null;
    if (!pathApi.isAbsolute(value) && !/^(?:\.\.?)[\\/]/.test(value)) return null;
    return pathApi.resolve(workingDir, value);
  } catch { return null; }
}

const profileDir = () => resolveBusinessUserDataDir(getUserDataDir());
const { resolveHashRef } = createBlobStore({ getUserDataDir: profileDir });

function isGuestWritable(meta: Record<string, unknown> | null): boolean {
  const pluginId = record(meta?.sourcePlugin)?.pluginId;
  return Boolean(meta?.sharedTaskAuthor) || (typeof pluginId === 'string' && pluginId.startsWith('mcp-app:'));
}

async function isStoredAttachment(requested: string, sessionId: string): Promise<boolean> {
  const uploads = path.join(legacyImageCacheRoot(profileDir()), sessionId);
  const [file, stored] = await Promise.all([resolveRealTarget(requested), resolveRealTarget(uploads)]);
  return matchInsidePaths([stored])(file) || isReadableBlob(file, sessionId);
}

async function isReadableBlob(file: string, sessionId: string): Promise<boolean> {
  const ext = path.extname(file);
  try {
    const blob = resolveHashRef(path.basename(file, ext), ext);
    return await resolveRealTarget(blob.absPath) === file && await sessionCanRead(blob.hash, sessionId);
  } catch { return false; }
}

export async function isTaskStorage(file: string, sessionId: string): Promise<boolean> {
  return isProfileTaskFile(await resolveRealTarget(profileDir()), file, sessionId) || isReadableBlob(file, sessionId);
}

export async function sharedTaskReferencesFile(
  requested: string, workingDir: string, capture: SharedTaskPeerCapture, filesOnly = false,
): Promise<boolean> {
  const name = path.basename(requested);
  const encodedName = encodeURIComponent(name);
  const needles = [name, encodedName, encodedName.replace(/[!'()*]/g, (char) => '%' + char.charCodeAt(0).toString(16)), JSON.stringify(name).slice(1, -1)];
  let after = 0;
  while (capture.isCurrent()) {
    const rows = await getDbClient().query<{ rowid: number; role: string; content: string; agentMeta: string | null; toolUseId: string | null; createdAt: number }>(
      `SELECT rowid, role, content, agent_meta AS agentMeta, tool_use_id AS toolUseId, created_at AS createdAt FROM messages
       WHERE session_id = ? AND rewind_at IS NULL AND rowid > ?
         AND ${visibleHistory}
         AND role IN ('user', 'assistant', 'tool_use', 'tool_result')
         AND (instr(lower(content), lower(?)) > 0 OR instr(lower(content), lower(?)) > 0 OR instr(lower(content), lower(?)) > 0 OR instr(lower(content), lower(?)) > 0)
       ORDER BY rowid LIMIT 64`,
      [capture.author.sessionId, after, ...needles],
    );
    if (!capture.isCurrent()) return false;
    for (const row of rows) {
      const meta = row.agentMeta ? record(decode(row.agentMeta)) : null;
      if (row.role === 'user' && row.agentMeta && !meta) continue;
      const content = decode(row.content);
      const guestWritable = row.role === 'user' && isGuestWritable(meta);
      if (!references(content, row.role, !filesOnly && !guestWritable, filesOnly).some((reference) => {
        const candidate = referencePath(reference, workingDir);
        return candidate !== null && path.relative(requested, candidate) === '';
      })) continue;
      if (guestWritable && !await isStoredAttachment(requested, capture.author.sessionId)) continue;
      if (row.role === 'tool_result') {
        if (!row.toolUseId) continue;
        const uses = await getDbClient().query<{ content: string; agentMeta: string | null }>(
          `SELECT content, agent_meta AS agentMeta FROM messages WHERE session_id = ? AND role = 'tool_use'
           AND rewind_at IS NULL AND tool_use_id = ? AND rowid < ?
           AND ${visibleHistory} ORDER BY rowid DESC LIMIT 1`,
          [capture.author.sessionId, row.toolUseId, row.rowid],
        );
        if (!capture.isCurrent()) return false;
        if (!uses.length) continue;
        const tool = parseMessageToolUse({ role: 'tool_use', content: decode(uses[0].content) });
        const descriptor = describeToolUse(tool.toolName, tool.input);
        const text = typeof content === 'string' ? content : JSON.stringify(content);
        const toolName = tool.mcpToolName ?? tool.toolName;
        const delivered = extractTurnFiles('deliver_files', text);
        if (delivered.length && !isDeliveryTool(toolName)) continue;
        const saved = extractTurnFiles('ghost_call', text);
        const receiptTool = extractTurnFiles(toolName, text).length > 0;
        if (saved.length && !delivered.length && !receiptTool) continue;
        if ((delivered.length || saved.length) && (notPublicMain(meta)
          || notPublicMain(uses[0].agentMeta ? record(decode(uses[0].agentMeta)) : null))) continue;
        if (!receiptTool && descriptor.kind !== 'mcp' && descriptor.kind !== 'dynamic') continue;
        if (toolResultFailed(content)) continue;
      }
      if (row.role === 'tool_use') {
        const tool = parseMessageToolUse({ role: row.role, toolUseId: row.toolUseId, content });
        if (!tool.toolUseId) continue;
        const results = await getDbClient().query<{ content: string; createdAt: number }>(
          `SELECT content, created_at AS createdAt FROM messages WHERE session_id = ? AND role = 'tool_result'
           AND rewind_at IS NULL AND tool_use_id = ? AND rowid > ?
           AND ${visibleHistory} ORDER BY rowid LIMIT 1`,
          [capture.author.sessionId, tool.toolUseId, row.rowid],
        );
        if (!capture.isCurrent()) return false;
        if (!results.length) continue;
        const result = decode(results[0].content);
        const descriptor = describeToolUse(tool.toolName, tool.input);
        if (toolResultFailed(result)) continue;
        if (descriptor.kind === 'command' || descriptor.kind === 'mcp') {
          const start = row.createdAt;
          const end = results[0].createdAt;
          if (!Number.isFinite(start) || !Number.isFinite(end) || end < start) continue;
          const file = await stat(requested).catch(() => null);
          if (!capture.isCurrent()) return false;
          if (!file?.isFile() || !Number.isFinite(file.mtimeMs) || file.mtimeMs < start || file.mtimeMs >= end + 1) continue;
        }
      }
      return true;
    }
    if (rows.length < 64) return false;
    const last = rows[rows.length - 1].rowid;
    if (last <= after) return false;
    after = last;
  }
  return false;
}

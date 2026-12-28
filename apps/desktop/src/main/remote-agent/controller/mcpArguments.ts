import { isUtf8 } from 'node:buffer';

import { resolveExecutorShell } from '../executor/shell';
import { pathTextContext, type ExecutorWorkspace } from '../executor/workspace';
import { localText } from './eventProjection';

const PATH_ARGUMENTS = new Set([
  'path', 'paths', 'filepath', 'filepaths', 'directory', 'directories', 'dir', 'dirs',
  'workingdir', 'workdir', 'cwd', 'root', 'libraryroot', 'sourcepath', 'destinationpath',
  'savedir', 'outpath', 'htmlpath', 'imagepath', 'iconsource', 'attachments', 'extradirs', 'writabledirs',
  'debugimageout',
]);

const TEXT_ARGUMENTS = new Set(['message', 'commitmessage', 'body', 'content', 'text', 'description']);
const ENCODED_TEXT_ARGUMENTS = new Set(['message', 'body', 'content', 'text']);

function isTextEncoding(encoding: unknown): boolean {
  return encoding === undefined || (typeof encoding === 'string' && /^(?:text|utf-?8)$/i.test(encoding));
}

function hasNonTextContent(value: unknown): boolean {
  if (typeof value === 'string') {
    if (value.includes('\0')) return true;
    if (/^\s*[{["]/.test(value)) {
      try { return hasNonTextContent(JSON.parse(value)); } catch { }
    }
    return value.includes('\n') && value.split('\n').some(hasNonTextContent);
  }
  if (Array.isArray(value)) return value.some(hasNonTextContent);
  if (!value || typeof value !== 'object') return false;
  return !isTextEncoding((value as Record<string, unknown>).encoding) || Object.values(value).some(hasNonTextContent);
}

const HANDOFF_TEXT_ARGUMENTS: ReadonlyMap<string, ReadonlySet<string>> = new Map([
  ['cindy_orca', new Set(['message', 'initial_task'])],
  ['orca_worker_bridge', new Set(['message'])],
  ['cindy_helper', new Set(['message'])],
]);

function mapArguments(
  value: unknown,
  workspace: ExecutorWorkspace,
  handoffText: ReadonlySet<string> | undefined,
  key = '',
  textContent = true,
): unknown {
  if (typeof value === 'string') {
    if (key === 'args') {
      try {
        const parsed = JSON.parse(value);
        if (parsed && typeof parsed === 'object') return JSON.stringify(mapArguments(parsed, workspace, handoffText, '', textContent));
      } catch { }
    }
    if (/^(?:cmd|command)$/.test(key)) return workspace.mapCommand(value, resolveExecutorShell().dialect);
    if (key === 'prompt' || handoffText?.has(key)) return workspace.mapTextFromAgent(value);
    const fieldContext = pathTextContext(key);
    if (fieldContext === 'ambiguous-path') return workspace.mapTextFromAgent(value, fieldContext);
    if (fieldContext === 'path' || PATH_ARGUMENTS.has(key.replace(/_/g, '').toLowerCase())) return workspace.mapAlias(value);
    if (textContent && TEXT_ARGUMENTS.has(key.replace(/_/g, '').toLowerCase()) && !hasNonTextContent(value)) {
      return localText(value, workspace);
    }
    return value;
  }
  if (Array.isArray(value)) return value.map((item) => mapArguments(item, workspace, handoffText, key, textContent));
  if (!value || typeof value !== 'object') return value;
  const encoding = (value as Record<string, unknown>).encoding;
  const hasContent = Object.keys(value).some((name) => name.toLowerCase() === 'content');
  return Object.fromEntries(Object.entries(value).map(([name, item]) => {
    const field = name.toLowerCase();
    const encoded = hasContent ? field === 'content' : ENCODED_TEXT_ARGUMENTS.has(field);
    return [name, mapArguments(item, workspace, handoffText, name, textContent && (!encoded || isTextEncoding(encoding)))];
  }));
}

function collectChanges(before: unknown, after: unknown, changes: Map<string, string>): void {
  if (typeof before === 'string') {
    if (typeof after === 'string' && after !== before) changes.set(before, after);
  } else if (before && after && typeof before === 'object') {
    for (const [key, item] of Object.entries(before)) collectChanges(item, (after as Record<string, unknown>)[key], changes);
  }
}

export function mapMcpRequestBody(
  body: Buffer,
  workspace: ExecutorWorkspace,
  serverName?: string,
  changes = new Map<string, string>(),
): Buffer {
  if (!isUtf8(body)) return body;
  try {
    const message = JSON.parse(body.toString('utf8'));
    const before = message.params?.arguments;
    if (message.method !== 'tools/call' || !before) return body;
    const after = mapArguments(before, workspace, serverName === undefined ? undefined : HANDOFF_TEXT_ARGUMENTS.get(serverName));
    if (JSON.stringify(after) === JSON.stringify(before)) return body;
    collectChanges(before, after, changes);
    message.params.arguments = after;
    return Buffer.from(JSON.stringify(message));
  } catch {
    return body;
  }
}

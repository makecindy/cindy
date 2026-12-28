import { isUtf8 } from 'node:buffer';

import { resolveExecutorShell } from '../executor/shell';
import { pathTextContext, type ExecutorWorkspace } from '../executor/workspace';
import { localText } from './eventProjection';
import { rewriteJson } from './jsonText';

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

function parseContainer(text: string): object | undefined {
  try {
    const value: unknown = JSON.parse(text);
    return value && typeof value === 'object' ? value : undefined;
  } catch {
    return undefined;
  }
}

function mapArguments(
  value: unknown,
  workspace: ExecutorWorkspace,
  handoffText: ReadonlySet<string> | undefined,
  key = '',
  textContent = true,
): unknown {
  if (typeof value === 'string') {
    if (key === 'args') {
      const parsed = parseContainer(value);
      if (parsed) {
        const rewritten = rewriteJson(value, mapArguments(parsed, workspace, handoffText, '', textContent));
        if (rewritten === null) throw new Error('Arguments cannot be rewritten without other changes');
        return rewritten;
      }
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

export interface TextArgument {
  name: string;
  before: string;
  after: string;
}

function textArguments(before: unknown, after: unknown): TextArgument[] {
  if (!before || typeof before !== 'object' || Array.isArray(before)) return [];
  return Object.entries(before).flatMap(([name, item]) => {
    const mapped = (after as Record<string, unknown>)[name];
    return typeof item === 'string' ? [{ name, before: item, after: String(mapped) }] : textArguments(item, mapped);
  });
}

export function mapMcpToolCall(
  body: Buffer,
  workspace: ExecutorWorkspace,
  serverName?: string,
): { body: Buffer; texts: TextArgument[] } | null {
  if (!isUtf8(body)) return null;
  try {
    const text = body.toString('utf8');
    const message = JSON.parse(text);
    const before = message.params?.arguments;
    if (message.method !== 'tools/call' || !before) return null;
    const after = mapArguments(before, workspace, serverName === undefined ? undefined : HANDOFF_TEXT_ARGUMENTS.get(serverName));
    message.params.arguments = after;
    const rewritten = rewriteJson(text, message);
    return rewritten === null || rewritten === text ? null : { body: Buffer.from(rewritten), texts: textArguments(before, after) };
  } catch {
    return null;
  }
}

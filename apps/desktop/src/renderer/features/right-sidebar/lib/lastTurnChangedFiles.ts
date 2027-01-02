import { isSteerUserRow } from '@cindy/maker-shared/message-render';
import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import { normalizeResolvedPathSegments, resolveToolFilePath } from '@/lib/localPathResolver';
import type { ChatMessage } from '@/lib/makerChatStore';
import { stripWindowsLongPathPrefix } from '../../../../shared/workingDir';

const EDIT_TOOL_NAMES = new Set(['Edit', 'Write', 'MultiEdit', 'NotebookEdit', 'edit', 'write']);

function slashPath(p: string): string {
  return p.replace(/\\/g, '/').replace(/\/+/g, '/');
}

function normalizeForCompare(p: string, platform: string): string {
  const normalized = slashPath(p);
  return platform === 'win32' ? normalized.toLowerCase() : normalized;
}

function defaultPlatform(): string {
  return typeof window === 'undefined' ? '' : (window.electronAPI?.platform ?? '');
}

function normalizeAbsoluteChangePath(value: string): string {
  const path = stripWindowsLongPathPrefix(value).replace(/\\/g, '/');
  const shareRoot = /^\/\/([^/]+)\/+([^/]+)(?=\/|$)/.exec(path);
  if (!shareRoot) return slashPath(normalizeResolvedPathSegments(path));

  const [prefix, server, share] = shareRoot;
  const relativeToShare = slashPath(normalizeResolvedPathSegments(path.slice(prefix.length)));
  return `//${server}/${share}${relativeToShare}`;
}

export function absoluteToWorkdirRelative(
  filePath: string,
  workdir: string,
  platform = defaultPlatform(),
): string | null {
  if (!filePath || !workdir) return null;
  const normalizedFile = normalizeAbsoluteChangePath(filePath);
  const normalizedRoot = normalizeAbsoluteChangePath(workdir).replace(/\/$/, '');
  if (normalizedFile.startsWith('//') !== normalizedRoot.startsWith('//')) return null;
  if (normalizedFile.split('/').includes('..')) return null;
  const file = platform === 'win32' ? normalizedFile.toLowerCase() : normalizedFile;
  const root = platform === 'win32' ? normalizedRoot.toLowerCase() : normalizedRoot;
  if (file === root) return '';
  if (!file.startsWith(`${root}/`)) return null;
  return normalizedFile.slice(normalizedRoot.length + 1);
}

function addPathLike(paths: string[], value: unknown): void {
  if (typeof value === 'string' && value.trim()) paths.push(value);
}

function collectCodexFileChangePaths(input: Record<string, unknown> | null): string[] {
  const paths: string[] = [];
  const changes = input?.changes;
  if (!Array.isArray(changes)) return paths;
  for (const change of changes) {
    if (!change || typeof change !== 'object') continue;
    const record = change as Record<string, unknown>;
    addPathLike(paths, record.path);
    const kind = record.kind;
    if (kind && typeof kind === 'object') {
      const kindRecord = kind as Record<string, unknown>;
      addPathLike(paths, kindRecord.move_path);
      addPathLike(paths, kindRecord.movePath);
    }
    addPathLike(paths, record.move_path);
    addPathLike(paths, record.movePath);
  }
  return paths;
}

function extractToolFilePaths(msg: ChatMessage): string[] {
  if (msg.role !== 'tool_use' || !msg.toolName || msg.mcpToolName) return [];
  const input = (msg.toolInput as Record<string, unknown> | null) ?? null;
  if (msg.toolName === 'file_change') {
    const paths = collectCodexFileChangePaths(input);
    if (paths.length || !msg.acp) return paths;
  }
  if (msg.acp) {
    const descriptor = describeToolUse(msg.toolName, input, { acp: msg.acp, includeCommandIntent: false });
    if (descriptor.kind === 'file') {
      return descriptor.action !== 'read' && descriptor.filePath ? [descriptor.filePath] : [];
    }
    if (descriptor.kind !== 'generic') return [];
  }
  if (!EDIT_TOOL_NAMES.has(msg.toolName)) return [];
  const filePath = input?.file_path ?? input?.path;
  return typeof filePath === 'string' && filePath ? [filePath] : [];
}

function turnAnchor(message: ChatMessage): string {
  return message.queuedBatchHeadClientId || message.clientId;
}

function lastTurnStart(messages: readonly ChatMessage[]): number {
  let start = 0;
  let anchor: string | undefined;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    const message = messages[i];
    if (message.role !== 'user' || isSteerUserRow(message) || isContinuationMessage(message)) continue;
    const id = turnAnchor(message);
    if (anchor !== undefined && id !== anchor) break;
    start = i;
    if (message.clientId === id) break;
    anchor = id;
  }
  return start;
}

export function collectLastTurnPaths(
  messages: readonly ChatMessage[],
  workdir: string | null,
  platform = defaultPlatform(),
): Set<string> {
  return collectLastTurnEvidence(messages, workdir, platform).paths;
}

export function collectLastTurnEvidence(
  messages: readonly ChatMessage[],
  workdir: string | null,
  platform = defaultPlatform(),
) {
  const paths = new Set<string>();
  const anchors = new Set<string>();
  if (!workdir) return { paths, anchors };
  for (let i = lastTurnStart(messages); i < messages.length; i += 1) {
    const message = messages[i];
    if (message.role === 'user') anchors.add(turnAnchor(message));
    for (const rel of editedPathsOfToolCall(message, workdir, platform)) paths.add(rel);
  }
  return { paths, anchors };
}

export function editedPathsOfToolCall(
  message: ChatMessage,
  workdir: string | null,
  platform = defaultPlatform(),
): string[] {
  if (!workdir) return [];
  const paths: string[] = [];
  for (const filePath of extractToolFilePaths(message)) {
    const rel = absoluteToWorkdirRelative(resolveToolFilePath(filePath, workdir), workdir, platform);
    if (rel) paths.push(rel);
  }
  return paths;
}

export function isSameWorkdirPath(
  a: string,
  b: string,
  platform = defaultPlatform(),
): boolean {
  return normalizeForCompare(a, platform) === normalizeForCompare(b, platform);
}

export function wasFileChangedInLastTurn(
  messages: readonly ChatMessage[],
  workdir: string,
  absoluteFilePath: string,
  platform = defaultPlatform(),
): boolean {
  const target = absoluteToWorkdirRelative(absoluteFilePath, workdir, platform);
  if (!target) return false;
  const normalizedTarget = normalizeForCompare(target, platform);
  return [...collectLastTurnPaths(messages, workdir, platform)].some(
    (path) => normalizeForCompare(path, platform) === normalizedTarget,
  );
}

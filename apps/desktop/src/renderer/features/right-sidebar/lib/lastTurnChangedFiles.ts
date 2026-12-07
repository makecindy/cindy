/**
 * 从最近一轮消息里的文件编辑产物提取改动路径。
 *
 * 这是 renderer 已经拿到的会话产物，不需要额外扫描磁盘或给文件挂 watcher。
 * Review 的「最近一轮」过滤与本地 HTML 预览刷新共用同一套口径。
 */

import { describeToolUse } from '@cindy/maker-shared/tool-use-descriptor';
import type { ChatMessage } from '@/lib/makerChatStore';

// CC 大写(file_path 字段)+ pi 小写(path 字段,见 toolUseDescriptor.ts 数据来源约定)。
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

function isAbsoluteLikePath(filePath: string): boolean {
  return (
    filePath.startsWith('/') || /^[a-zA-Z]:[\\/]/.test(filePath) || filePath.startsWith('\\\\')
  );
}

function normalizeWorkdirRelativePath(filePath: string): string | null {
  const rel = slashPath(filePath).replace(/^\.\//, '');
  return rel && rel !== '.' ? rel : null;
}

export function absoluteToWorkdirRelative(
  filePath: string,
  workdir: string,
  platform = defaultPlatform(),
): string | null {
  if (!filePath || !workdir) return null;
  const file = normalizeForCompare(filePath, platform);
  const root = normalizeForCompare(workdir, platform).replace(/\/$/, '');
  if (file === root) return '';
  if (!file.startsWith(`${root}/`)) return null;
  return slashPath(filePath).slice(slashPath(workdir).replace(/\/$/, '').length + 1);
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

function toolPathToWorkdirRelative(
  filePath: string,
  workdir: string,
  platform: string,
): string | null {
  if (isAbsoluteLikePath(filePath)) {
    return absoluteToWorkdirRelative(filePath, workdir, platform);
  }
  return normalizeWorkdirRelativePath(filePath);
}

export function collectLastTurnPaths(
  messages: readonly ChatMessage[],
  workdir: string | null,
  platform = defaultPlatform(),
): Set<string> {
  const paths = new Set<string>();
  if (!workdir) return paths;
  let start = 0;
  for (let i = messages.length - 1; i >= 0; i -= 1) {
    if (messages[i].role === 'user') {
      start = i;
      break;
    }
  }
  for (let i = start; i < messages.length; i += 1) {
    for (const rel of editedPathsOfToolCall(messages[i], workdir, platform)) paths.add(rel);
  }
  return paths;
}

/**
 * 一条工具调用消息触碰的文件(工作目录相对路径)。
 *
 * 不是编辑工具 / 路径不在 workdir 内 → 空数组。
 */
export function editedPathsOfToolCall(
  message: ChatMessage,
  workdir: string | null,
  platform = defaultPlatform(),
): string[] {
  if (!workdir) return [];
  const paths: string[] = [];
  for (const filePath of extractToolFilePaths(message)) {
    const rel = toolPathToWorkdirRelative(filePath, workdir, platform);
    if (rel) paths.push(rel);
  }
  return paths;
}

/** 两个工作目录相对路径是否指向同一个文件(按平台做大小写归一)。 */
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

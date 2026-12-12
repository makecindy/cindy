import { GHOST_MANUAL_ENTRY_FILE } from '../../shared/ghost.js';

// eslint-disable-next-line no-control-regex -- Markdown 只允许换行/制表等文本控制符。
const FORBIDDEN_MARKDOWN_CONTROL_RE = /[\u0000-\u0008\u000b\u000c\u000e-\u001f\u007f]/;
// eslint-disable-next-line no-control-regex -- 逻辑路径与制品相对路径都拒绝 C0/DEL 和反斜杠。
const FORBIDDEN_MANUAL_PATH_CHAR_RE = /[\u0000-\u001f\u007f\\]/;

export const GHOST_MANUAL_LOGICAL_PATH_MAX_CHARS = 1024;

export function parseGhostManualLogicalPath(rawPath: string): string[] | null {
  if (rawPath.length === 0 || rawPath.length > GHOST_MANUAL_LOGICAL_PATH_MAX_CHARS) return null;
  if (FORBIDDEN_MANUAL_PATH_CHAR_RE.test(rawPath)) return null;
  const segments = rawPath.split('/');
  if (segments.some((segment) => segment.length === 0 || segment === '.' || segment === '..')) {
    return null;
  }
  return segments;
}

export function ghostManualLogicalPathForEntry(
  itemName: string,
  relativePath: string,
  kind: 'directory' | 'file',
): string | null {
  if (parseGhostManualLogicalPath(relativePath) === null) return null;
  if (kind === 'file' && !isGhostManualMarkdownFile(relativePath)) return null;
  const logicalPath =
    kind === 'file' && relativePath === GHOST_MANUAL_ENTRY_FILE
      ? itemName
      : `${itemName}/${relativePath}`;
  return parseGhostManualLogicalPath(logicalPath) === null ? null : logicalPath;
}

export function isGhostManualMarkdownFile(relativePath: string): boolean {
  return relativePath.toLowerCase().endsWith('.md');
}

export function decodeGhostManualMarkdown(
  bytes: Uint8Array,
): { ok: true; content: string } | { ok: false; reason: string } {
  let content: string;
  try {
    content = new TextDecoder('utf-8', { fatal: true }).decode(bytes);
  } catch {
    return { ok: false, reason: '不是合法 UTF-8 文本' };
  }
  if (FORBIDDEN_MARKDOWN_CONTROL_RE.test(content)) {
    return { ok: false, reason: '包含二进制控制字符' };
  }
  return { ok: true, content };
}

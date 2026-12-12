import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXEC_SERVER_NOT_FOUND_CODE = -32004;

const LOOKUP_METHODS = new Set(['fs/getMetadata', 'fs/canonicalize', 'fs/readFile', 'fs/readDirectory']);
const MAX_LOOKUP_MESSAGE_CHARS = 16 * 1024;
const MAPPED_TOP_LEVEL = new Set(['home', 'tmp', 'additional']);

export interface ExecServerShortcutLayout {
  mirrorRoot: string;
  mappedRoot: string;
  ancestorAbsence?: ReadonlyArray<{ dir: string; absent: ReadonlySet<string> }>;
  taskAncestorAbsence?: ReadonlyArray<{ dir: string; absent: ReadonlySet<string> }>;
}

function isWithin(target: string, root: string): boolean {
  const relative = path.relative(root, target);
  return relative === '' || (!relative.startsWith('..') && !path.isAbsolute(relative));
}

function reportedAbsent(target: string, ancestors: ExecServerShortcutLayout['ancestorAbsence']): boolean {
  return (ancestors ?? []).some(({ dir, absent }) => (
    target !== dir && isWithin(target, dir) && absent.has(path.relative(dir, target).split(path.sep)[0])
  ));
}

function unreachableOnTaskComputer(target: string, layout: ExecServerShortcutLayout): boolean {
  if (!path.isAbsolute(target)) return false;
  const resolved = path.resolve(target);
  const mirrorRoot = path.resolve(layout.mirrorRoot);
  if (isWithin(resolved, mirrorRoot)) {
    if (resolved === mirrorRoot) return true;
    const first = path.relative(mirrorRoot, resolved).split(path.sep)[0];
    if (MAPPED_TOP_LEVEL.has(process.platform === 'win32' ? first.toLowerCase() : first)) return false;
    if (!isWithin(resolved, path.resolve(layout.mappedRoot))) return true;
    return reportedAbsent(resolved, layout.ancestorAbsence);
  }
  return reportedAbsent(resolved, layout.taskAncestorAbsence);
}

export function createExecServerShortcut(layout: ExecServerShortcutLayout): (data: string) => string | null {
  return (data) => {
    if (data.length > MAX_LOOKUP_MESSAGE_CHARS || !data.includes('"fs/')) return null;
    let message: { id?: unknown; method?: unknown; params?: { path?: unknown } };
    try {
      message = JSON.parse(data) as typeof message;
    } catch {
      return null;
    }
    if (!message || typeof message !== 'object' || typeof message.method !== 'string' || !LOOKUP_METHODS.has(message.method)) return null;
    if (typeof message.id !== 'number' && typeof message.id !== 'string') return null;
    const uri = message.params?.path;
    if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
    let target: string;
    try {
      target = fileURLToPath(uri);
    } catch {
      return null;
    }
    if (!unreachableOnTaskComputer(target, layout)) return null;
    return JSON.stringify({ id: message.id, error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } });
  };
}

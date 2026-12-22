import path from 'node:path';
import { fileURLToPath } from 'node:url';

export const EXEC_SERVER_NOT_FOUND_CODE = -32004;

const LOOKUP_METHODS = new Set(['fs/getMetadata', 'fs/canonicalize', 'fs/readFile', 'fs/readDirectory']);
const BATCH_METADATA_METHOD = 'fs/getMetadataBatch';
const MAX_LOOKUP_MESSAGE_CHARS = 16 * 1024;
const MAPPED_TOP_LEVEL = new Set(['home', 'tmp', 'additional']);

export interface ExecServerShortcutLayout {
  mirrorRoot: string;
  mappedRoot: string;
  crossPlatformTask?: boolean;
  previousMirrorRoots?: readonly string[];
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

function isUnmappedHostOnlyPath(resolved: string): boolean {
  return process.platform === 'win32'
    ? /^(?:[A-Za-z]:[\\/]|[\\/]{2})/.test(resolved)
    : !/^\/[A-Za-z]:(?:\/|$)/.test(resolved);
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
  if (layout.crossPlatformTask && isUnmappedHostOnlyPath(resolved)) {
    if ((layout.previousMirrorRoots ?? []).some((root) => isWithin(resolved, path.resolve(root)))) return false;
    return true;
  }
  return reportedAbsent(resolved, layout.taskAncestorAbsence);
}

function localFileUriPath(uri: unknown): string | null {
  if (typeof uri !== 'string' || !uri.startsWith('file://')) return null;
  try {
    return fileURLToPath(uri);
  } catch {
    return null;
  }
}

export function createExecServerShortcut(layout: ExecServerShortcutLayout): (data: string) => string | null {
  return (data) => {
    if (data.length > MAX_LOOKUP_MESSAGE_CHARS || !data.includes('"fs/')) return null;
    let message: { id?: unknown; method?: unknown; params?: { path?: unknown; paths?: unknown } };
    try {
      message = JSON.parse(data) as typeof message;
    } catch {
      return null;
    }
    if (!message || typeof message !== 'object' || typeof message.method !== 'string') return null;
    if (typeof message.id !== 'number' && typeof message.id !== 'string') return null;
    if (message.method === BATCH_METADATA_METHOD) {
      const uris = message.params?.paths;
      if (!Array.isArray(uris) || uris.length === 0) return null;
      for (const uri of uris) {
        const target = localFileUriPath(uri);
        if (target === null || !unreachableOnTaskComputer(target, layout)) return null;
      }
      return JSON.stringify({
        id: message.id,
        result: {
          results: uris.map(() => ({ Err: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } })),
        },
      });
    }
    if (!LOOKUP_METHODS.has(message.method)) return null;
    const target = localFileUriPath(message.params?.path);
    if (target === null || !unreachableOnTaskComputer(target, layout)) return null;
    return JSON.stringify({ id: message.id, error: { code: EXEC_SERVER_NOT_FOUND_CODE, message: 'No such file or directory (os error 2)' } });
  };
}

import type { DirEntry } from '@cindy/file-browser-core';
import { createIpcError } from '../../shared/ipc-errors.js';
import { isWorkdirRoot, toWorkdirRel } from '../../shared/workdirPath.js';
import type { HtmlPreviewArgs } from './html-preview.js';

export interface RemotePreviewSource {
  cached?(args: HtmlPreviewArgs, root: string, rel: string): Promise<string | null>;
  stat(
    args: HtmlPreviewArgs,
    root: string,
    rel: string,
    signal?: AbortSignal,
  ): Promise<Omit<DirEntry, 'name'>>;
  read(
    args: HtmlPreviewArgs,
    root: string,
    entry: DirEntry,
    signal?: AbortSignal,
    previewBaseDir?: string,
  ): Promise<string>;
}

export function sharedTaskPreviewSource(
  remote: RemotePreviewSource,
  workdir: string,
  previewRoot: string,
): RemotePreviewSource & { readonly cached: undefined } {
  const dir = isWorkdirRoot(workdir, previewRoot) ? '' : toWorkdirRel(workdir, previewRoot);
  if (dir === null || dir.includes('\\')) {
    throw createIpcError('PERMISSION_DENIED', 'Preview is outside the shared task');
  }
  const taskPath = (rel: string) => {
    if (rel.includes('\\') || rel.split('/').some((part) => !part || part === '..' || part === '.')) {
      throw createIpcError('PERMISSION_DENIED', 'Invalid preview resource');
    }
    return dir ? `${dir}/${rel}` : rel;
  };
  return {
    cached: undefined,
    async stat(args, _root, rel, signal) {
      const relPath = taskPath(rel);
      const stat = await remote.stat(args, workdir, relPath, signal);
      if (stat.relPath !== relPath) throw createIpcError('NOT_FOUND', 'Preview path changed');
      return { ...stat, relPath: rel };
    },
    read(args, _root, entry, signal) {
      return remote.read(args, workdir, { ...entry, relPath: taskPath(entry.relPath) }, signal, previewRoot);
    },
  };
}

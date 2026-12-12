import type { Editor } from '@tiptap/core';
import { Mapping } from '@tiptap/pm/transform';
import type { Transaction } from '@tiptap/pm/state';

import { toWorkdirRelativePath } from './pastePipeline';
import type { MentionChipAttrs } from './MentionChipNode';

export type PathStatKind = 'dir' | 'file' | 'missing';

export interface PathStatContext {
  remoteHostId?: string | null;
  deviceLinkDeviceId?: string | null;
}

export interface PendingPathRange {
  absPath: string;
  from: number;
  to: number;
}

export async function statPastedPath(
  absPath: string,
  ctx: PathStatContext,
): Promise<PathStatKind> {
  try {
    if (ctx.remoteHostId) {
      const res = await window.electronAPI.remoteSsh.statRemotePath(ctx.remoteHostId, absPath);
      return res.kind;
    }
    if (ctx.deviceLinkDeviceId) {
      const { deviceLinkBrowseAdapter } = await import('./remoteBrowseAdapters');
      const res = await deviceLinkBrowseAdapter(ctx.deviceLinkDeviceId).statPath(absPath);
      return res.kind;
    }
    const res = await window.electronAPI.fsBrowse.statPath(absPath);
    return res.kind;
  } catch {
    return 'missing';
  }
}

function chipAttrsForPath(
  absPath: string,
  workingDir: string,
  kind: 'dir' | 'file',
): MentionChipAttrs {
  const relPath = toWorkdirRelativePath(absPath, workingDir);
  const segs = relPath.split('/');
  const basename = segs[segs.length - 1] || relPath;
  return { kind, label: basename, path: relPath, titled: false };
}

export function upgradePastedPathsToChips(
  editor: Editor,
  ranges: PendingPathRange[],
  workingDir: string,
  ctx: PathStatContext,
  statPath: (absPath: string, ctx: PathStatContext) => Promise<PathStatKind> = statPastedPath,
): void {
  if (ranges.length === 0) return;
  const mapping = new Mapping();
  const onTransaction = ({ transaction }: { transaction: Transaction }) => {
    mapping.appendMapping(transaction.mapping);
  };
  editor.on('transaction', onTransaction);
  let pending = ranges.length;
  const settle = () => {
    pending -= 1;
    if (pending === 0) editor.off('transaction', onTransaction);
  };
  const statOnce = new Map<string, Promise<PathStatKind>>();
  for (const range of ranges) {
    let promise = statOnce.get(range.absPath);
    if (!promise) {
      promise = statPath(range.absPath, ctx);
      statOnce.set(range.absPath, promise);
    }
    void promise
      .then((kind) => {
        if (kind === 'missing' || editor.isDestroyed) return;
        const from = mapping.map(range.from, 1);
        const to = mapping.map(range.to, -1);
        if (to <= from) return;
        const { state } = editor;
        if (to > state.doc.content.size) return;
        const current = state.doc.textBetween(from, to, '\u0000', '\u0000');
        if (current !== range.absPath) return;
        const attrs = chipAttrsForPath(range.absPath, workingDir, kind);
        if (!attrs.path) return;
        const tr = state.tr.replaceWith(
          from,
          to,
          state.schema.nodes.mentionChip.create(attrs),
        );
        tr.setMeta('addToHistory', false);
        editor.view.dispatch(tr);
      })
      .catch(() => {
      })
      .finally(settle);
  }
}

import type { Terminal } from '@xterm/xterm';
import type { FitAddon } from '@xterm/addon-fit';

export interface XtermEntry {
  terminal: Terminal;
  fitAddon: FitAddon;
  lastSize: { cols: number; rows: number };
  ptyAttached: boolean;
  ptyAttachmentRevision?: number;
  output?: { generation: string; cursor: number };
  needsHostRestore?: boolean;
  restored?: Promise<void>;
}

export const xtermEntries = new Map<string, XtermEntry>();

export const xtermSnapshots = new Map<string, {
  data: Uint8Array;
  lastSize: XtermEntry['lastSize'];
  ptyAttached: boolean;
  viewportY: number;
  output: XtermEntry['output'];
}>();

export function markAllPtyDetached(): void {
  for (const tabId of xtermEntries.keys()) markPtyDetached(tabId);
  for (const snapshot of xtermSnapshots.values()) snapshot.ptyAttached = false;
}

export function markPtyDetached(tabId: string): void {
  const entry = xtermEntries.get(tabId);
  if (entry) {
    entry.ptyAttached = false;
    entry.ptyAttachmentRevision = (entry.ptyAttachmentRevision ?? 0) + 1;
  }
  const snapshot = xtermSnapshots.get(tabId);
  if (snapshot) snapshot.ptyAttached = false;
}

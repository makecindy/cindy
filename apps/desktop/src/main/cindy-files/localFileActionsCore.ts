import { onWebContentsEvent } from '../webContentsEventHubCore.js';
import fs from 'node:fs';
import path from 'node:path';
import type { WebContents } from 'electron';

const documents = new WeakMap<WebContents, { stamp: object; committed: boolean }>();

function trackFileDocument(sender: WebContents, committed: boolean, onFirstCommit?: () => void) {
  const known = documents.get(sender);
  if (known) return known;
  const tracked = { stamp: {}, committed };
  documents.set(sender, tracked);
  const invalidate = () => { tracked.stamp = {}; };
  onWebContentsEvent(sender, 'did-start-navigation', (details, _url, inPlace, main) => {
    if ((details.isMainFrame ?? main) && !(details.isSameDocument ?? inPlace)) invalidate();
  });
  onWebContentsEvent(sender, 'did-navigate', (_event, url) => {
    invalidate();
    if (tracked.committed || url === 'about:blank') return;
    tracked.committed = true;
    onFirstCommit?.();
  });
  onWebContentsEvent(sender, 'render-process-gone', invalidate);
  return tracked;
}

export function awaitFirstFileDocument(sender: WebContents, onCommit: () => void): void {
  if (sender.isDestroyed() || documents.has(sender)) return;
  trackFileDocument(sender, false, onCommit);
}

export function currentFileDocument(sender: WebContents): object | null {
  if (sender.isDestroyed() || !sender.mainFrame) return null;
  return trackFileDocument(sender, true).stamp;
}

export function committedFileDocument(sender: WebContents): object | null | undefined {
  if (sender.isDestroyed()) return null;
  const tracked = trackFileDocument(sender, true);
  if (!tracked.committed) return undefined;
  return sender.mainFrame ? tracked.stamp : null;
}

export function createFileCallerCapture(ownerKey: () => string | null, onBoundary: (invalidate: () => void) => unknown) {
  let generation = 0, tracking = false;
  return (sender: WebContents) => {
    if (!tracking) { onBoundary(() => { generation++; }); tracking = true; }
    const owner = ownerKey(), epoch = generation, document = currentFileDocument(sender);
    if (!document) throw new Error('Calling document unavailable');
    const assertDelivery = () => {
      if (!owner || ownerKey() !== owner || currentFileDocument(sender) !== document) throw new Error('Calling document changed');
    };
    return { generation: epoch, document, senderId: sender.id, assertDelivery, assertCurrent() {
      assertDelivery();
      if (generation !== epoch) throw new Error('File action expired');
    } };
  };
}

export function selectedFileVersion(stat: fs.BigIntStats): string | null {
  return stat.isFile() && stat.ino !== 0n
    ? [stat.dev, stat.ino, stat.size, stat.ctimeNs, stat.mtimeNs].join(':') : null;
}

export function selectLocalFile(filePath: string) {
  try {
    const physical = fs.realpathSync.native(filePath);
    const version = selectedFileVersion(fs.lstatSync(filePath, { bigint: true }));
    if (!version) return null;
    const current = () => {
      try {
        return path.relative(physical, fs.realpathSync.native(filePath)) === ''
          && selectedFileVersion(fs.lstatSync(filePath, { bigint: true })) === version;
      } catch { return false; }
    };
    return { physical, version, current };
  } catch { return null; }
}

export type SelectedLocalFile = NonNullable<ReturnType<typeof selectLocalFile>>;

export function captureDirectory(directory: string) {
  let anchor = path.resolve(directory);
  let stat: fs.BigIntStats;
  for (;;) {
    try { stat = fs.statSync(anchor, { bigint: true }); break; }
    catch (error) {
      const parent = path.dirname(anchor);
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT' || parent === anchor) throw error;
      anchor = parent;
    }
  }
  if (!stat.isDirectory() || !stat.ino) throw new Error('Invalid directory');
  const canonical = fs.realpathSync.native(anchor);
  const physical = path.join(canonical, path.relative(anchor, path.resolve(directory)));
  const check = () => {
    const now = fs.statSync(anchor, { bigint: true });
    if (now.dev !== stat.dev || now.ino !== stat.ino || path.relative(canonical, fs.realpathSync.native(anchor)))
      throw new Error('Directory changed');
    let cursor = anchor;
    for (const part of path.relative(anchor, directory).split(path.sep).filter(Boolean)) {
      cursor = path.join(cursor, part);
      const entry = fs.lstatSync(cursor, { bigint: true, throwIfNoEntry: false });
      if (!entry) break;
      if (!entry.isDirectory()) throw new Error('Directory changed');
    }
  };
  return { physical, check };
}

export function stageLocalFiles(parent: string, prefix: string) {
  const parentIdentity = captureDirectory(parent);
  const root = fs.mkdtempSync(path.join(parentIdentity.physical, prefix));
  const anchor = captureDirectory(root);
  const directories = new Map<string, ReturnType<typeof captureDirectory>>([[root, anchor]]);
  const files = new Map<string, fs.BigIntStats>();
  const check = () => { parentIdentity.check(); anchor.check(); };
  return {
    root, check,
    verifyContents() {
      check();
      for (const [dir, identity] of directories) {
        identity.check();
        for (const child of fs.readdirSync(dir)) {
          const name = path.join(dir, child);
          if (!directories.has(name) && !files.has(name)) throw new Error('Staging contents changed');
        }
      }
      for (const [name, original] of files) {
        const entry = fs.lstatSync(name, { bigint: true });
        if (entry.dev !== original.dev || entry.ino !== original.ino || entry.ctimeNs !== original.ctimeNs || entry.nlink !== 1n)
          throw new Error('Staged file changed');
      }
    },
    write(relative: string, bytes: Buffer, mode: number) {
      check();
      const parts = relative.split('/');
      if (parts.some(part => !part || /[\\:\0]/u.test(part) || part === '.' || part === '..')) throw new Error('Invalid package path');
      let dir = root;
      for (const part of parts.slice(0, -1)) {
        dir = path.join(dir, part);
        const known = directories.get(dir);
        if (known) known.check();
        else {
          fs.mkdirSync(dir, { mode: 0o700 });
          directories.set(dir, captureDirectory(dir));
        }
      }
      const name = path.join(dir, parts[parts.length - 1]!);
      const fd = fs.openSync(name, 'wx', mode);
      try {
        files.set(name, fs.fstatSync(fd, { bigint: true }));
        fs.writeFileSync(fd, bytes);
        files.set(name, fs.fstatSync(fd, { bigint: true }));
      } finally { fs.closeSync(fd); }
    },
    cleanup() {
      for (const [name, original] of files) {
        try {
          check();
          directories.get(path.dirname(name))!.check();
          const entry = fs.lstatSync(name, { bigint: true });
          if (entry.isFile() && entry.nlink === 1n && entry.ino === original.ino && entry.dev === original.dev)
            fs.unlinkSync(name);
        } catch { }
      }
      for (const [name, identity] of [...directories].reverse()) {
        try { check(); identity.check(); fs.rmdirSync(name); } catch { }
      }
    },
  };
}

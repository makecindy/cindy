import type { Dirent } from 'node:fs';
import path from 'node:path';

interface DirectoryPage {
  entries: Promise<Dirent[]>;
  expiresAt: number;
}

interface WorkspacePages {
  pages: Map<string, DirectoryPage>;
  lastCompleted?: string;
}

export class WorkspaceDirectoryCache {
  private roots = new Map<string, WorkspacePages>();

  constructor(private readonly now = Date.now, private readonly pageLimit = 8192) {
    if (!Number.isSafeInteger(pageLimit) || pageLimit < 1) throw new RangeError('Invalid directory page limit');
  }

  invalidate(root: string, directory: string, subtree = false) {
    const pages = this.roots.get(root)?.pages;
    if (!pages) return;
    pages.delete(directory);
    if (subtree) {
      const prefix = path.join(directory, path.sep);
      for (const key of pages.keys()) if (key.startsWith(prefix)) pages.delete(key);
    }
  }

  read(root: string, directory: string, read: () => Promise<Dirent[]>) {
    let workspace = this.roots.get(root);
    if (!workspace) {
      workspace = { pages: new Map() };
      if (this.roots.size >= 6) this.roots.delete(this.roots.keys().next().value!);
    }
    this.roots.delete(root);
    this.roots.set(root, workspace);
    const { pages } = workspace;
    const now = this.now();
    const previous = pages.get(directory);
    if (previous && now < previous.expiresAt) return { entries: previous.entries, reused: true };
    const entries = read();
    const page = { entries, expiresAt: Infinity };
    if (previous) {
      pages.delete(directory);
    } else if (pages.size >= this.pageLimit) {
      const [oldest, oldestPage] = pages.entries().next().value!;
      const tail = workspace.lastCompleted;
      const preservePrefix = oldestPage.expiresAt > now && tail !== undefined && pages.has(tail);
      pages.delete(preservePrefix ? tail : oldest);
    }
    if (workspace.lastCompleted === directory) workspace.lastCompleted = undefined;
    pages.set(directory, page);
    entries.then(() => {
      if (pages.get(directory) !== page) return;
      page.expiresAt = this.now() + 10_000;
      workspace.lastCompleted = directory;
    }, () => {
      if (pages.get(directory) === page) pages.delete(directory);
    });
    return { entries, reused: false };
  }
}

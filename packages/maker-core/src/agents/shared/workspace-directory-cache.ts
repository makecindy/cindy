import type { Dirent } from 'node:fs';
import path from 'node:path';

interface DirectoryPage {
  entries: Promise<Dirent[]>;
  expiresAt: number;
}

export class WorkspaceDirectoryCache {
  private roots = new Map<string, Map<string, DirectoryPage>>();

  constructor(private readonly now = Date.now) {}

  invalidate(root: string, directory: string, subtree = false) {
    const pages = this.roots.get(root);
    if (!pages) return;
    pages.delete(directory);
    if (subtree) {
      const prefix = path.join(directory, path.sep);
      for (const key of pages.keys()) if (key.startsWith(prefix)) pages.delete(key);
    }
  }

  read(root: string, directory: string, read: () => Promise<Dirent[]>) {
    let pages = this.roots.get(root);
    if (!pages) {
      pages = new Map();
      if (this.roots.size >= 6) this.roots.delete(this.roots.keys().next().value!);
    }
    this.roots.delete(root);
    this.roots.set(root, pages);
    const previous = pages.get(directory);
    if (previous && this.now() < previous.expiresAt) return { entries: previous.entries, reused: true };
    const entries = read();
    const page = { entries, expiresAt: Infinity };
    if (!previous && pages.size >= 8192) pages.delete(pages.keys().next().value!);
    pages.set(directory, page);
    entries.then(() => { page.expiresAt = this.now() + 10_000; }, () => {
      if (pages.get(directory) === page) pages.delete(directory);
    });
    return { entries, reused: false };
  }
}

import fs from 'node:fs';

import {
  coerceLayout,
  createDefaultLayout,
  validateLayout,
  type Layout,
} from '../../shared/layoutTree.js';

export const LAYOUT_FILE_NAME = 'layout.v1.json';

export interface LayoutStoreLogger {
  info(message: string, meta?: Record<string, unknown>): void;
  warn(message: string, meta?: Record<string, unknown>): void;
}

export interface LayoutStoreOptions {
  getFilePath: () => string;
  onChanged?: (layout: Layout, tabGroupResetToken?: string) => void;
  log?: LayoutStoreLogger;
}

export interface LayoutMutationResult {
  layout: Layout;
  persisted: boolean;
}

function fileStamp(file: string): string | null {
  try {
    const stat = fs.statSync(file, { bigint: true });
    return `${stat.dev}:${stat.ino}:${stat.size}:${stat.mtimeNs}:${stat.ctimeNs}`;
  } catch {
    return null;
  }
}

export class LayoutStore {
  private cached: Layout | null = null;
  private cachedStamp: string | null = null;

  constructor(private readonly options: LayoutStoreOptions) {}

  getLayout(): Layout {
    const file = this.options.getFilePath();
    if (this.cached) {
      const stamp = fileStamp(file);
      if (stamp === null || stamp === this.cachedStamp) return this.cached;
    }
    this.cachedStamp = fileStamp(file);
    let raw: unknown = null;
    let readError: string | null = null;
    try {
      if (fs.existsSync(file)) {
        raw = JSON.parse(fs.readFileSync(file, 'utf-8'));
      } else {
        readError = 'file missing';
      }
    } catch (err) {
      readError = err instanceof Error ? err.message : String(err);
    }

    const { layout, fallback, reason } = coerceLayout(raw);
    this.cached = layout;
    if (fallback) {
      this.options.log?.warn('layout store falling back to default layout', {
        path: file,
        readError,
        reason,
      });
      this.persist(layout);
    }
    return layout;
  }

  setLayout(raw: unknown): LayoutMutationResult | { rejection: string } {
    let cloned: Layout;
    try {
      cloned = structuredClone(raw) as Layout;
    } catch {
      return { rejection: 'layout is not cloneable' };
    }
    const v = validateLayout(cloned);
    if (!v.ok) return { rejection: v.reason };

    this.cached = cloned;
    const persisted = this.persist(cloned);
    this.options.onChanged?.(cloned);
    return { layout: cloned, persisted };
  }

  reset(tabGroupResetToken?: string): LayoutMutationResult {
    const layout = createDefaultLayout();
    this.cached = layout;
    const persisted = this.persist(layout);
    if (persisted && tabGroupResetToken) this.options.onChanged?.(layout, tabGroupResetToken);
    else this.options.onChanged?.(layout);
    return { layout, persisted };
  }

  ensurePersisted(): void {
    const file = this.options.getFilePath();
    if (fs.existsSync(file)) {
      this.getLayout();
      return;
    }
    this.persist(this.getLayout());
  }

  private persist(layout: Layout): boolean {
    const file = this.options.getFilePath();
    const tmp = `${file}.tmp`;
    try {
      fs.writeFileSync(tmp, JSON.stringify(layout, null, 2), 'utf-8');
      fs.renameSync(tmp, file);
      this.cachedStamp = fileStamp(file);
      return true;
    } catch (err) {
      this.options.log?.warn('layout store persist failed', {
        path: file,
        error: err instanceof Error ? err.message : String(err),
      });
      try {
        fs.unlinkSync(tmp);
      } catch {
      }
      return false;
    }
  }
}

export const COMPOSER_CLIPBOARD_REGISTER = 'clipboard:composer-register';
export const COMPOSER_CLIPBOARD_REGISTERED = 'clipboard:composer-registered';
export const COMPOSER_CLIPBOARD_LIST = 'clipboard:composer-list';

export type ComposerClipboardKind = 'chips' | 'mention';

export interface ComposerClipboardEntry {
  id: string;
  kind: ComposerClipboardKind;
  content: string;
  createdAt: number;
}

export interface ComposerClipboardBridge {
  prepare: () => void;
  register: (kind: ComposerClipboardKind, content: string) => string | null;
  resolve: (kind: ComposerClipboardKind, id: string) => string | null;
}

export const COMPOSER_CLIPBOARD_MAX_ENTRIES_PER_KIND = 32;
export const COMPOSER_CLIPBOARD_MAX_CONTENT_CHARS = 16_000_000;
export const COMPOSER_CLIPBOARD_MAX_TOTAL_CHARS = 32_000_000;
export const COMPOSER_CLIPBOARD_TTL_MS = 24 * 60 * 60 * 1000;

const ENTRY_ID_RE = /^[0-9a-f]{32}$/;

export function parseComposerClipboardEntry(value: unknown): ComposerClipboardEntry | null {
  if (!value || typeof value !== 'object') return null;
  const { id, kind, content, createdAt } = value as Record<string, unknown>;
  if (typeof id !== 'string' || !ENTRY_ID_RE.test(id)) return null;
  if (kind !== 'chips' && kind !== 'mention') return null;
  if (typeof content !== 'string' || !content || content.length > COMPOSER_CLIPBOARD_MAX_CONTENT_CHARS) return null;
  if (typeof createdAt !== 'number' || !Number.isFinite(createdAt)) return null;
  return { id, kind, content, createdAt };
}

export class ComposerClipboardStore {
  private readonly entries = new Map<string, ComposerClipboardEntry>();

  constructor(private readonly now: () => number = Date.now) {}

  add(entry: ComposerClipboardEntry): boolean {
    if (this.entries.has(entry.id)) return false;
    this.entries.set(entry.id, entry);
    this.prune();
    return this.entries.has(entry.id);
  }

  resolve(kind: ComposerClipboardKind, id: string): string | null {
    this.prune();
    const entry = this.entries.get(id);
    return entry?.kind === kind ? entry.content : null;
  }

  list(): ComposerClipboardEntry[] {
    this.prune();
    return [...this.entries.values()];
  }

  private prune(): void {
    const newestFirst = [...this.entries.values()].reverse().sort((a, b) => b.createdAt - a.createdAt);
    const now = this.now();
    const counts = { chips: 0, mention: 0 };
    let total = 0;
    for (const entry of newestFirst) {
      counts[entry.kind] += 1;
      total += entry.content.length;
      if (
        Math.abs(now - entry.createdAt) > COMPOSER_CLIPBOARD_TTL_MS ||
        counts[entry.kind] > COMPOSER_CLIPBOARD_MAX_ENTRIES_PER_KIND ||
        total > COMPOSER_CLIPBOARD_MAX_TOTAL_CHARS
      ) {
        this.entries.delete(entry.id);
      }
    }
  }
}

import type { ComposerClipboardKind } from '../../shared/composerClipboard';

const COPY_ID_ATTRIBUTE = 'data-cindy-copy';
const COPY_ID_RE = new RegExp(`\\s${COPY_ID_ATTRIBUTE}="([0-9a-f]{32})"`);

export function prepareComposerClipboard(): void {
  window.electronAPI?.composerClipboard?.prepare?.();
}

export function registerComposerClipboardContent(kind: ComposerClipboardKind, content: string): string | null {
  const id: unknown = window.electronAPI?.composerClipboard?.register?.(kind, content);
  return typeof id === 'string' ? id : null;
}

export function resolveComposerClipboardContent(kind: ComposerClipboardKind, id: string): string | null {
  const content: unknown = window.electronAPI?.composerClipboard?.resolve?.(kind, id);
  return typeof content === 'string' ? content : null;
}

function withCopyId(html: string, id: string): string {
  return html.replace(/^<[a-z][a-z0-9]*/i, (tag) => `${tag} ${COPY_ID_ATTRIBUTE}="${id}"`);
}

export function signComposerHtml(html: string): string | null {
  const id = registerComposerClipboardContent('chips', html);
  return id ? withCopyId(html, id) : null;
}

export function resolveOwnComposerHtml(html: string): string | null {
  const id = COPY_ID_RE.exec(html)?.[1];
  const original = id ? resolveComposerClipboardContent('chips', id) : null;
  if (!id || original === null) return null;
  const normalize = (value: string) => value.replace(/\r\n?/g, '\n');
  const parts = normalize(html).split(normalize(withCopyId(original, id)));
  if (parts.length !== 2) return null;
  const surrounding = parts.join('').replace(/<!--[\s\S]*?-->|<[^>]*>/g, '');
  return surrounding.trim() ? null : original;
}

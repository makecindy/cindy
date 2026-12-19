import { useEffect, useSyncExternalStore } from 'react';
import type { MiniHomeReply } from '../../../shared/catMini';
import { miniCompanions } from '../cc-agent/sidebar/miniRowStatus';

let hiddenKey: string | null = null;
let pendingKey: string | null = null;
let preferredKey: string | null = null;
let away = false;
const listeners = new Set<() => void>();
function emit() {
  for (const listener of listeners) listener();
}
const subscribe = (listener: () => void) => {
  listeners.add(listener);
  return () => {
    listeners.delete(listener);
  };
};

function visibleRect(el: Element) {
  const rect = el.getBoundingClientRect();
  if (rect.width < 4 || rect.height < 4) return null;
  if (
    rect.right <= 0 ||
    rect.bottom <= 0 ||
    rect.left >= window.innerWidth ||
    rect.top >= window.innerHeight
  )
    return null;
  return rect;
}
function catElements() {
  return [...document.querySelectorAll<HTMLElement>('[data-mini-cat-key]')];
}
const idOf = (key: string) => {
  try {
    return (JSON.parse(key) as [string | null, string])[1];
  } catch {
    return null;
  }
};

export function pickDesktopCatKey(viewedSessionId?: string | null): string | null {
  const visible = catElements().filter((el) => visibleRect(el));
  const key = (el: HTMLElement) => el.dataset.miniCatKey ?? null;
  if (
    preferredKey &&
    (visible.some((el) => key(el) === preferredKey) ||
      miniCompanions().some((c) => c.key === preferredKey))
  )
    return preferredKey;
  const viewed = viewedSessionId
    ? visible.find((el) => idOf(key(el) ?? '') === viewedSessionId)
    : undefined;
  if (viewed) return key(viewed);
  if (visible[0]) return key(visible[0]);
  const companions = miniCompanions();
  return (
    companions.find((c) => viewedSessionId && idOf(c.key) === viewedSessionId)?.key ??
    companions[0]?.key ??
    null
  );
}

export function representedDesktopCatKey(viewedSessionId?: string | null) {
  return hiddenKey ?? pickDesktopCatKey(viewedSessionId);
}
export function desktopCatHome(viewedSessionId?: string | null): MiniHomeReply {
  const key = representedDesktopCatKey(viewedSessionId);
  if (!hiddenKey) pendingKey = key;
  if (!key || document.visibilityState !== 'visible') return { key, rect: null };
  const el = catElements().find((item) => item.dataset.miniCatKey === key && visibleRect(item));
  if (!el) return { key, rect: null };
  const pet = (el.firstElementChild as HTMLElement | null) ?? el;
  const rect = visibleRect(pet) ?? el.getBoundingClientRect();
  return {
    key,
    rect: { x: rect.left + rect.width / 2, y: rect.top + rect.height / 2, size: rect.width },
  };
}

export function setDesktopCatAway(next: boolean, viewedSessionId?: string | null) {
  away = next;
  const key = next ? (hiddenKey ?? pendingKey ?? pickDesktopCatKey(viewedSessionId)) : null;
  pendingKey = null;
  preferredKey = null;
  if (key === hiddenKey) return;
  hiddenKey = key;
  emit();
}

export function ensureDesktopCatKey(viewedSessionId?: string | null) {
  if (!away || hiddenKey) return;
  const key = pickDesktopCatKey(viewedSessionId);
  if (!key) return;
  hiddenKey = key;
  emit();
}

export function preferDesktopCatKey(key: string | null) {
  if (!away) preferredKey = key;
}

export function useDesktopCatAway(key: string | null | undefined) {
  useEffect(() => {
    if (key) ensureDesktopCatKey();
  }, [key]);
  return useSyncExternalStore(subscribe, () => !!key && hiddenKey === key);
}

export function resetDesktopCatHomeForTests() {
  hiddenKey = null;
  pendingKey = null;
  preferredKey = null;
  away = false;
  emit();
}

function isEditableComposerElement(el: Element | null): el is HTMLElement {
  if (!(el instanceof HTMLElement)) return false;
  if (el.matches('.ProseMirror[contenteditable="true"], [contenteditable="true"]')) return true;
  if (el.tagName === 'TEXTAREA') return true;
  if (el.tagName === 'INPUT') {
    const type = ((el as HTMLInputElement).type || 'text').toLowerCase();
    return type === 'text' || type === 'search' || type === '';
  }
  return false;
}

export function activeMainComposerPoint(): { x: number; y: number } | null {
  if (typeof document === 'undefined' || document.visibilityState !== 'visible') return null;

  const active = document.activeElement;
  if (isEditableComposerElement(active)) {
    const ar = visibleRect(active);
    if (ar) {
      const center = { x: ar.left + ar.width / 2, y: ar.top + ar.height / 2 };
      if (active.isContentEditable && typeof window !== 'undefined') {
        try {
          const sel = window.getSelection();
          if (sel && sel.rangeCount > 0 && active.contains(sel.anchorNode)) {
            const range = sel.getRangeAt(0).cloneRange();
            range.collapse(false);
            const cr = range.getClientRects()[0] ?? range.getBoundingClientRect();
            if (
              cr &&
              Number.isFinite(cr.left) &&
              Number.isFinite(cr.top) &&
              cr.height > 0 &&
              (cr.left !== 0 || cr.top !== 0)
            ) {
              const x = Math.min(ar.right, Math.max(ar.left, cr.left + cr.width / 2));
              const y = Math.min(ar.bottom, Math.max(ar.top, cr.top + cr.height / 2));
              return { x, y };
            }
          }
        } catch {
          return center;
        }
      }
      return center;
    }
  }

  const editors = [
    ...document.querySelectorAll<HTMLElement>('.ProseMirror[contenteditable="true"]'),
    ...document.querySelectorAll<HTMLElement>('textarea'),
  ];
  for (const el of editors) {
    const r = visibleRect(el);
    if (r) return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
  }
  return null;
}

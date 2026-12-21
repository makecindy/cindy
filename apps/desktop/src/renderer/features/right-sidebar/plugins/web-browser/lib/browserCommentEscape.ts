import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import { hasOpenLightboxLayer } from '@/lib/lightboxLayer';
import { isVimHintsActive } from '@/lib/vimModePreference';
import { takeUnconsumedComposerEscape } from '@/components/new-chat/composerEscape';

const BLOCKING_OVERLAY_SELECTOR = [
  '[data-lightbox-layer]',
  '[data-morph-side]',
  '[role="dialog"][aria-modal="true"]:not([hidden]):not([aria-hidden="true"])',
  '[role="dialog"][data-state="open"]:not([hidden]):not([aria-hidden="true"])',
  '[role="alertdialog"]:not([hidden]):not([aria-hidden="true"])',
  '[data-radix-popper-content-wrapper] [role="dialog"]',
  '[data-radix-popper-content-wrapper] [role="menu"]',
  '[data-radix-popper-content-wrapper] [role="listbox"]',
  '[role="menu"][data-state="open"]',
  '[role="listbox"][data-state="open"]',
  '[data-rail-panel]',
].join(', ');

const ISOLATED_TARGET_SELECTOR = [
  '.xterm',
  '.cm-editor',
  '[role="dialog"]',
  '[role="alertdialog"]',
  '[role="menu"]',
  '[role="listbox"]',
].join(', ');

export interface BrowserCommentHostEscapeContext {
  root: Element | null;
  wrapper: Element | null;
  chromeOverlayOpen: boolean;
}

function isPlainEscape(event: KeyboardEvent): boolean {
  return (
    event.key === 'Escape' &&
    !event.repeat &&
    !event.isComposing &&
    event.keyCode !== 229 &&
    !event.altKey &&
    !event.ctrlKey &&
    !event.metaKey &&
    !event.shiftKey
  );
}

export function isPlainUnconsumedEscape(event: KeyboardEvent): boolean {
  return !event.defaultPrevented && isPlainEscape(event);
}

export function hasBlockingEscapeOverlay(doc: Document): boolean {
  if (doc.body?.dataset.appShortcutRecording === '1') return true;
  if (isAppInteractionLocked()) return true;
  if (hasOpenLightboxLayer()) return true;
  if (isVimHintsActive()) return true;
  return doc.querySelector(BLOCKING_OVERLAY_SELECTOR) !== null;
}

export function shouldBrowserCommentHandleHostEscape(
  event: KeyboardEvent,
  context: BrowserCommentHostEscapeContext,
): boolean {
  if (!isPlainEscape(event)) return false;
  const unconsumedComposerEscape = takeUnconsumedComposerEscape(event);
  if (event.defaultPrevented && !unconsumedComposerEscape) return false;
  if (context.chromeOverlayOpen) return false;
  const doc = context.root?.ownerDocument ?? document;
  if (hasBlockingEscapeOverlay(doc)) return false;

  const target = event.target;
  if (
    target === null ||
    target === window ||
    target === doc ||
    target === doc.documentElement ||
    target === doc.body
  ) {
    return true;
  }
  if (!(target instanceof Element)) return false;
  if (target.closest(ISOLATED_TARGET_SELECTOR) !== null) return false;
  if (
    target instanceof HTMLInputElement ||
    target instanceof HTMLTextAreaElement ||
    target instanceof HTMLSelectElement
  ) {
    return false;
  }

  const inChatInput = target.closest('[data-chat-input-root]') !== null;
  const isContentEditable =
    (target instanceof HTMLElement && target.isContentEditable) ||
    target.closest('[contenteditable="true"]') !== null;
  if (isContentEditable) {
    return inChatInput;
  }

  if (context.root?.contains(target)) return true;
  if (context.wrapper?.contains(target)) return true;
  const pane = context.root?.closest('[data-panel-drag-root]');
  if (pane?.contains(target)) return true;
  return inChatInput;
}

export function shouldFocusWebviewForCommentSelection(
  context: BrowserCommentHostEscapeContext,
): boolean {
  if (context.chromeOverlayOpen) return false;
  const doc = context.root?.ownerDocument ?? document;
  if (hasBlockingEscapeOverlay(doc)) return false;
  const active = doc.activeElement;
  if (!active || active === doc.body || active === doc.documentElement) return true;
  if (active.closest(ISOLATED_TARGET_SELECTOR) !== null) return false;
  if (
    active instanceof HTMLInputElement ||
    active instanceof HTMLTextAreaElement ||
    active instanceof HTMLSelectElement
  ) {
    return false;
  }
  const inChatInput = active.closest('[data-chat-input-root]') !== null;
  const isContentEditable =
    (active instanceof HTMLElement && active.isContentEditable) ||
    active.closest('[contenteditable="true"]') !== null;
  if (isContentEditable) return inChatInput;
  return true;
}

import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { isAppInteractionLocked } from '@/lib/appInteractionLock';
import { isComposerVimImeKeyEvent, resolveComposerVimImeKey } from '@/lib/vimImeKeys';
import {
  VIM_HINTS_ACTIVE_DATASET_KEY,
  clearComposerVimPending,
  registerVimHintsDismiss,
  useVimModeEnabled,
} from '@/lib/vimModePreference';
import {
  DEFAULT_VIMIUM_HINT_ALPHABET,
  VIMIUM_OVERLAY_ATTR,
  activateHintTarget,
  canTriggerVimiumHintsFromTarget,
  collectClickableHintTargets,
  isTargetInComposerCommandMode,
  scrollLeftSidebar,
  scrollMainPane,
  type VimiumHintTarget,
} from '@/lib/vimiumHints';
import { VimShortcutsDialog } from './VimShortcutsDialog';

const ALPHABET_SET = new Set(DEFAULT_VIMIUM_HINT_ALPHABET.split(''));

export function VimiumHintOverlay() {
  const { t } = useTranslation();
  const [vimModeEnabled] = useVimModeEnabled();
  const [hints, setHints] = useState<VimiumHintTarget[]>([]);
  const [typedPrefix, setTypedPrefix] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);

  const hintsRef = useRef<VimiumHintTarget[]>([]);
  const typedPrefixRef = useRef('');

  const clearHints = useCallback(() => {
    if (hintsRef.current.length > 0) {
      hintsRef.current = [];
      setHints([]);
    }
    if (typedPrefixRef.current !== '') {
      typedPrefixRef.current = '';
      setTypedPrefix('');
    }
    if (typeof document !== 'undefined' && document.body?.dataset?.[VIM_HINTS_ACTIVE_DATASET_KEY]) {
      delete document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY];
    }
  }, []);

  useEffect(() => {
    if (!vimModeEnabled) {
      clearHints();
      setHelpOpen(false);
      return;
    }

    const onKeyDown = (event: KeyboardEvent) => {
      if (document.body?.dataset?.appShortcutRecording === '1') return;
      const imeLike = isComposerVimImeKeyEvent(event);
      const key = imeLike ? resolveComposerVimImeKey(event) : event.key;
      if (key === null) return;

      const activeHints = hintsRef.current;

      if (activeHints.length > 0) {
        if (key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          clearHints();
          return;
        }
        if (key === 'Backspace') {
          event.preventDefault();
          event.stopImmediatePropagation();
          const currentPrefix = typedPrefixRef.current;
          if (currentPrefix.length === 0) {
            clearHints();
          } else {
            const nextPrefix = currentPrefix.slice(0, -1);
            typedPrefixRef.current = nextPrefix;
            setTypedPrefix(nextPrefix);
          }
          return;
        }
        if (['Shift', 'Control', 'Meta', 'Alt', 'CapsLock'].includes(key)) {
          return;
        }
        if (event.ctrlKey || event.metaKey || event.altKey) {
          clearHints();
          return;
        }

        event.preventDefault();
        event.stopImmediatePropagation();

        const lower = key.toLowerCase();
        if (lower.length !== 1 || !ALPHABET_SET.has(lower)) {
          clearHints();
          return;
        }

        const nextPrefix = typedPrefixRef.current + lower;
        const matches = activeHints.filter((hint) => hint.label.startsWith(nextPrefix));
        if (matches.length === 0) {
          clearHints();
          return;
        }

        const exact = matches.length === 1 && matches[0].label === nextPrefix ? matches[0] : null;
        if (exact) {
          const targetElement = exact.element;
          clearHints();
          activateHintTarget(targetElement);
          return;
        }

        typedPrefixRef.current = nextPrefix;
        setTypedPrefix(nextPrefix);
        return;
      }

      if (isAppInteractionLocked()) return;
      if (!canTriggerVimiumHintsFromTarget(event.target)) return;

      const lowerKey = key.toLowerCase();

      if (
        !event.repeat &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        key === '?'
      ) {
        clearComposerVimPending();
        event.preventDefault();
        event.stopImmediatePropagation();
        setHelpOpen((prev) => !prev);
        return;
      }

      if (
        event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (lowerKey === 'd' || lowerKey === 'u')
      ) {
        clearComposerVimPending();
        event.preventDefault();
        event.stopImmediatePropagation();
        scrollMainPane(lowerKey === 'd' ? 'down' : 'up', 'halfPage');
        return;
      }

      if (
        event.altKey &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.shiftKey &&
        (event.code === 'KeyJ' || event.code === 'KeyK' || lowerKey === 'j' || lowerKey === 'k')
      ) {
        clearComposerVimPending();
        event.preventDefault();
        event.stopImmediatePropagation();
        const isDown = event.code === 'KeyJ' || lowerKey === 'j';
        scrollLeftSidebar(isDown ? 'down' : 'up');
        return;
      }

      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (key === 'j' || key === 'k') &&
        !isTargetInComposerCommandMode(event.target)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        scrollMainPane(key === 'j' ? 'down' : 'up', 'step');
        return;
      }

      if (
        event.repeat ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        key !== 'f'
      ) {
        return;
      }

      const targets = collectClickableHintTargets(document, window, DEFAULT_VIMIUM_HINT_ALPHABET);
      if (targets.length === 0) return;

      clearComposerVimPending();
      event.preventDefault();
      event.stopImmediatePropagation();
      hintsRef.current = targets;
      typedPrefixRef.current = '';
      if (document.body) {
        document.body.dataset[VIM_HINTS_ACTIVE_DATASET_KEY] = '1';
      }
      setHints(targets);
      setTypedPrefix('');
    };

    const onCancel = () => {
      if (hintsRef.current.length > 0) {
        clearHints();
      }
    };

    const unregisterHintsDismiss = registerVimHintsDismiss(clearHints);
    window.addEventListener('keydown', onKeyDown, true);
    window.addEventListener('mousedown', onCancel, true);
    window.addEventListener('wheel', onCancel, { capture: true, passive: true });
    window.addEventListener('resize', onCancel);
    window.addEventListener('blur', onCancel);

    return () => {
      unregisterHintsDismiss();
      window.removeEventListener('keydown', onKeyDown, true);
      window.removeEventListener('mousedown', onCancel, true);
      window.removeEventListener('wheel', onCancel, true);
      window.removeEventListener('resize', onCancel);
      window.removeEventListener('blur', onCancel);
      clearHints();
    };
  }, [vimModeEnabled, clearHints]);

  if (!vimModeEnabled || typeof document === 'undefined' || !document.body) {
    return null;
  }

  const visibleHints = typedPrefix
    ? hints.filter((hint) => hint.label.startsWith(typedPrefix))
    : hints;
  const viewportW = typeof window !== 'undefined' ? window.innerWidth : 1280;
  const viewportH = typeof window !== 'undefined' ? window.innerHeight : 800;

  return (
    <>
      {hints.length > 0 &&
        createPortal(
          <div
            {...{ [VIMIUM_OVERLAY_ATTR]: 'true' }}
            data-testid="vimium-hints-overlay"
            aria-label={t('vimium.hintsOverlayAria')}
            className="pointer-events-none fixed inset-0 z-toast-top select-none"
          >
            {visibleHints.map((hint) => {
              const left = Math.max(2, Math.min(viewportW - 30, Math.round(hint.rect.left)));
              const top = Math.max(2, Math.min(viewportH - 22, Math.round(hint.rect.top)));
              const matchedPart = hint.label.slice(0, typedPrefix.length);
              const remainingPart = hint.label.slice(typedPrefix.length);
              return (
                <span
                  key={hint.label}
                  data-vim-hint-label={hint.label}
                  style={{ left: `${left}px`, top: `${top}px` }}
                  className="fixed inline-flex items-center rounded-[4px] border border-[var(--warning-fg)] bg-[var(--task-tag-yellow)] px-1 py-px font-mono text-11 font-semibold uppercase leading-tight tracking-wide text-[var(--text-primary)] shadow-[shadow:var(--shadow-menu)] dark:text-[var(--accent-pure-cta-fg)]"
                >
                  {matchedPart && <span className="opacity-45">{matchedPart}</span>}
                  <span>{remainingPart}</span>
                </span>
              );
            })}
          </div>,
          document.body,
        )}
      <VimShortcutsDialog open={helpOpen} onClose={() => setHelpOpen(false)} />
    </>
  );
}

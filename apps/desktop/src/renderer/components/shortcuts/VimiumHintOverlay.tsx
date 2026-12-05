import { useCallback, useEffect, useRef, useState } from 'react';
import { createPortal } from 'react-dom';
import { useTranslation } from 'react-i18next';

import { isAppInteractionLocked } from '@/lib/appInteractionLock';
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
  isTargetInComposerNormalMode,
  scrollLeftSidebar,
  scrollMainPane,
  type VimiumHintTarget,
} from '@/lib/vimiumHints';
import { VimShortcutsDialog } from './VimShortcutsDialog';

const ALPHABET_SET = new Set(DEFAULT_VIMIUM_HINT_ALPHABET.split(''));

/**
 * 全局类 Vimium 交互宿主（挂载在 App 根部）：
 *
 * - 设置项默认关闭；关闭时不挂载任何全局监听。
 * - 开启后，在非输入框页面或聊天输入框 Vim Normal 模式下支持：
 *   - `f`：显示所有可见可点击元素的黄色导航标签，键入标签直接点击/聚焦，`Esc` 退出；
 *   - `j` / `k`：滚动主展示区（输入框 Normal 模式下多行先在框内移动，边界/单行时滚动主区）；
 *   - `Ctrl+d` / `Ctrl+u`：半屏向下/向上滚动主展示区；
 *   - `Alt+j` / `Alt+k`：向下/向上滚动左侧导航栏；
 *   - `?`：打开/关闭 Vim 快捷键速查弹窗。
 */
export function VimiumHintOverlay() {
  const { t } = useTranslation();
  const [vimModeEnabled] = useVimModeEnabled();
  const [hints, setHints] = useState<VimiumHintTarget[]>([]);
  const [typedPrefix, setTypedPrefix] = useState('');
  const [helpOpen, setHelpOpen] = useState(false);

  // window capture keydown 需要同步读写最新状态，避免在快速连击时读到旧闭包。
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
      if (event.isComposing || event.keyCode === 229) return;
      if (document.body?.dataset?.appShortcutRecording === '1') return;

      const activeHints = hintsRef.current;

      // ── Hint 激活态：接管所有按键直到命中或取消 ──
      if (activeHints.length > 0) {
        if (event.key === 'Escape') {
          event.preventDefault();
          event.stopImmediatePropagation();
          clearHints();
          return;
        }
        if (event.key === 'Backspace') {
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
        // 纯修饰键放过，不取消提示
        if (['Shift', 'Control', 'Meta', 'Alt', 'CapsLock'].includes(event.key)) {
          return;
        }
        // 带修饰键的快捷键不作为 hint 字母，先关闭提示再让位给应用快捷键
        if (event.ctrlKey || event.metaKey || event.altKey) {
          clearHints();
          return;
        }

        event.preventDefault();
        event.stopImmediatePropagation();

        const lower = event.key.toLowerCase();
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

      const lowerKey = event.key.toLowerCase();

      // ── `?`：切换 Vim 快捷键速查弹窗 ──
      if (
        !event.repeat &&
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        event.key === '?'
      ) {
        clearComposerVimPending();
        event.preventDefault();
        event.stopImmediatePropagation();
        setHelpOpen((prev) => !prev);
        return;
      }

      // ── `Ctrl+d` / `Ctrl+u`：半屏向下 / 向上滚动主展示区 ──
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

      // ── `Alt+j` / `Alt+k`：向下 / 向上滚动左侧导航栏（兼容 macOS Option+j/k 字符）──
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

      // ── 非输入框页面 `j` / `k`：滚动主展示区（输入框 Normal 模式由 composerVim 协同处理）──
      if (
        !event.ctrlKey &&
        !event.metaKey &&
        !event.altKey &&
        !event.shiftKey &&
        (event.key === 'j' || event.key === 'k') &&
        !isTargetInComposerNormalMode(event.target)
      ) {
        event.preventDefault();
        event.stopImmediatePropagation();
        scrollMainPane(event.key === 'j' ? 'down' : 'up', 'step');
        return;
      }

      // ── 待命态：监听裸 `f` 触发快速导航 ──
      if (
        event.repeat ||
        event.ctrlKey ||
        event.metaKey ||
        event.altKey ||
        event.shiftKey ||
        event.key !== 'f'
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

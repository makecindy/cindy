import { useRef } from 'react';
import * as Dialog from '@radix-ui/react-dialog';
import { Keyboard, X } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import {
  formatAppShortcutCombo,
  type AppShortcutCombo,
} from '../../../shared/appShortcuts';
import { getAppShortcutPlatform } from '@/lib/appShortcutStore';
import { WINDOW_NO_DRAG_STYLE } from '@/components/layout/windowDrag';
import { Button } from '@/components/ui/button';
import { Kbd } from '@/components/ui/kbd';

export interface VimShortcutsDialogProps {
  open: boolean;
  onClose: () => void;
  /** 可选覆盖平台（用于跨平台测试注入，默认取当前运行平台）。 */
  platform?: string;
}

export type VimShortcutKeySpec = string | AppShortcutCombo;

function ctrlKey(code: string): AppShortcutCombo {
  return { code, meta: false, ctrl: true, alt: false, shift: false };
}

function altKey(code: string): AppShortcutCombo {
  return { code, meta: false, ctrl: false, alt: true, shift: false };
}

/**
 * 按目标平台格式化 Vim 快捷键键帽：
 * - 带修饰键组合复用 `formatAppShortcutCombo`（macOS 显示 `⌥J`/`⌥K`/`⌃D`/`⌃U`/`⌃R`，
 *   Windows/Linux 显示 `Alt+J`/`Alt+K`/`Ctrl+D`/`Ctrl+U`/`Ctrl+R`）；
 * - 裸 Vim 键保留精确大小写（如 `d`/`D`、`p`/`P`、`gg`/`G`）。
 */
export function formatVimShortcutKey(spec: VimShortcutKeySpec, platform: string): string {
  if (typeof spec === 'string') return spec;
  return formatAppShortcutCombo(spec, platform);
}

interface VimShortcutRow {
  keys: readonly VimShortcutKeySpec[];
  labelKey: string;
}

interface VimShortcutGroup {
  id: string;
  titleKey: string;
  items: readonly VimShortcutRow[];
}

const VIM_SHORTCUT_GROUPS: readonly VimShortcutGroup[] = [
  {
    id: 'navigation',
    titleKey: 'vimium.help.groups.navigation',
    items: [
      { keys: ['f'], labelKey: 'vimium.help.items.hints' },
      { keys: ['j', 'k'], labelKey: 'vimium.help.items.scrollMain' },
      { keys: [ctrlKey('KeyD'), ctrlKey('KeyU')], labelKey: 'vimium.help.items.scrollHalfPage' },
      { keys: [altKey('KeyJ'), altKey('KeyK')], labelKey: 'vimium.help.items.scrollSidebar' },
      { keys: ['?'], labelKey: 'vimium.help.items.toggleHelp' },
    ],
  },
  {
    id: 'motions',
    titleKey: 'vimium.help.groups.motions',
    items: [
      { keys: ['Esc'], labelKey: 'vimium.help.items.enterNormal' },
      { keys: ['i', 'a', 'I', 'A', 'o', 'O'], labelKey: 'vimium.help.items.enterInsert' },
      { keys: ['h', 'j', 'k', 'l'], labelKey: 'vimium.help.items.moveCharLine' },
      { keys: ['w', 'b', 'e'], labelKey: 'vimium.help.items.moveWord' },
      { keys: ['0', '^', '$'], labelKey: 'vimium.help.items.moveLineEdge' },
      { keys: ['gg', 'G'], labelKey: 'vimium.help.items.moveDocEdge' },
    ],
  },
  {
    id: 'editing',
    titleKey: 'vimium.help.groups.editing',
    items: [
      { keys: ['d', 'dd', 'D'], labelKey: 'vimium.help.items.delete' },
      { keys: ['y', 'yy', 'Y'], labelKey: 'vimium.help.items.yank' },
      { keys: ['c', 'cc', 'C'], labelKey: 'vimium.help.items.change' },
      { keys: ['x', 'X', 's'], labelKey: 'vimium.help.items.deleteChar' },
      { keys: ['p', 'P'], labelKey: 'vimium.help.items.paste' },
      { keys: ['u', ctrlKey('KeyR')], labelKey: 'vimium.help.items.undoRedo' },
      { keys: ['2w', '3dd'], labelKey: 'vimium.help.items.countPrefix' },
    ],
  },
];

/**
 * Vim 模式快捷键速查弹窗（在非输入框或输入框 Normal 模式下按 `?` 触发）。
 * 沿用 ShortcutCheatSheetDialog 的 modal-scrim / modal-panel / Kbd 视觉规范。
 */
export function VimShortcutsDialog({ open, onClose, platform }: VimShortcutsDialogProps) {
  return open ? <VimShortcutsDialogContent onClose={onClose} platform={platform} /> : null;
}

function VimShortcutsDialogContent({
  onClose,
  platform,
}: {
  onClose: () => void;
  platform?: string;
}) {
  const { t } = useTranslation();
  const effectivePlatform = platform ?? getAppShortcutPlatform();
  const contentRef = useRef<HTMLDivElement>(null);
  const previousFocusRef = useRef<HTMLElement | null>(null);

  return (
    <Dialog.Root
      open
      onOpenChange={(nextOpen) => {
        if (!nextOpen) onClose();
      }}
    >
      <Dialog.Portal>
        <Dialog.Overlay className="modal-scrim fixed inset-0 z-modal" />
        <Dialog.Content
          ref={contentRef}
          tabIndex={-1}
          aria-describedby={undefined}
          data-testid="vim-shortcuts-dialog"
          style={WINDOW_NO_DRAG_STYLE}
          className="modal-panel fixed inset-4 z-modal m-auto flex h-fit max-h-[82vh] max-w-[760px] flex-col overflow-hidden focus:outline-none"
          onPointerDownOutside={(event) => event.preventDefault()}
          onEscapeKeyDown={(event) => {
            if (event.isComposing) {
              event.preventDefault();
              return;
            }
            event.stopPropagation();
          }}
          onOpenAutoFocus={(event) => {
            event.preventDefault();
            previousFocusRef.current =
              document.activeElement instanceof HTMLElement ? document.activeElement : null;
            contentRef.current?.focus();
          }}
          onCloseAutoFocus={(event) => {
            event.preventDefault();
            previousFocusRef.current?.focus();
          }}
        >
          <div className="flex items-center justify-between gap-3 border-b border-[var(--cmd-palette-border)] px-4 py-3">
            <div className="flex items-center gap-2">
              <Keyboard size={16} className="text-[var(--cmd-palette-item-meta)]" aria-hidden />
              <Dialog.Title className="text-15 font-medium text-[var(--confirm-title)]">
                {t('vimium.help.title')}
              </Dialog.Title>
            </div>
            <Button
              type="button"
              variant="secondary"
              tone="quiet"
              size="sm"
              className="w-7 px-0"
              aria-label={t('common.dismiss')}
              onClick={onClose}
            >
              <X size={15} aria-hidden />
            </Button>
          </div>

          <div className="flex-1 overflow-y-auto p-4">
            <div className="grid grid-cols-1 gap-4 md:grid-cols-2">
              {VIM_SHORTCUT_GROUPS.map((group) => (
                <section
                  key={group.id}
                  className="flex flex-col rounded-xl border border-[var(--border-default)] bg-[var(--surface-elevated)] p-3"
                >
                  <h3 className="mb-2 text-12 font-medium text-[var(--text-tertiary)]">
                    {t(group.titleKey)}
                  </h3>
                  <div className="flex flex-col divide-y divide-[var(--border-default)]">
                    {group.items.map((item) => (
                      <div
                        key={item.labelKey}
                        className="flex items-center justify-between gap-2 py-1.5 text-13"
                      >
                        <span className="min-w-0 text-[var(--text-primary)]">
                          {t(item.labelKey)}
                        </span>
                        <span className="flex shrink-0 flex-wrap items-center justify-end gap-1">
                          {item.keys.map((keySpec) => {
                            const formatted = formatVimShortcutKey(keySpec, effectivePlatform);
                            return <Kbd key={formatted}>{formatted}</Kbd>;
                          })}
                        </span>
                      </div>
                    ))}
                  </div>
                </section>
              ))}
            </div>
          </div>

          <div className="border-t border-[var(--cmd-palette-border)] px-4 py-2.5 text-12 text-[var(--text-tertiary)]">
            {t('vimium.help.footerHint')}
          </div>
        </Dialog.Content>
      </Dialog.Portal>
    </Dialog.Root>
  );
}

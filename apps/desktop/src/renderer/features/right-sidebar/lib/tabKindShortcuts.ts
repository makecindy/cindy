import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import type { AppShortcutId } from '../../../../shared/appShortcuts';
import type { TabKindId } from '../types';

export const TAB_KIND_SHORTCUT_IDS: Partial<Record<TabKindId, AppShortcutId>> = {
  terminal: 'open-terminal',
  'file-browser': 'open-file-browser',
  review: 'toggle-review-tab',
  'web-browser': 'open-browser-tab',
};

/** 实时读取工具面板内置页签对应的有效快捷键（跟随用户改绑与平台，无绑定时为空）。 */
export function useTabCreationShortcuts(): Partial<Record<TabKindId, string>> {
  const terminal = useAppShortcutDisplay('open-terminal');
  const fileBrowser = useAppShortcutDisplay('open-file-browser');
  const review = useAppShortcutDisplay('toggle-review-tab');
  const webBrowser = useAppShortcutDisplay('open-browser-tab');
  return {
    terminal: terminal || undefined,
    'file-browser': fileBrowser || undefined,
    review: review || undefined,
    'web-browser': webBrowser || undefined,
  };
}

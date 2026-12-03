import { createLucideIcon, ListChecks } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from './AttentionDot';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useTaskListModeSwitch } from '@/features/cc-agent/sidebar/TaskInboxIntro';

/**
 * 任务列表模式图标：文件夹在后（沿 Lucide `FolderClock` 遮挡规范在右下角让位），
 * 两条任务横杠在前叠加于右下角并与底部齐平；整体外框对齐 `ListChecks`（x: 3..21, y: 4.5..19.5）
 * 以保证两模式视觉体量一致。
 */
const ModeFolderListIcon = createLucideIcon('ModeFolderList', [
  [
    'path',
    {
      d: 'M9 19.5H4.8a1.8 1.8 0 0 1-1.8-1.8V6.3a1.8 1.8 0 0 1 1.8-1.8h3.3a1.6 1.6 0 0 1 1.35.74l.65 1.02a1.6 1.6 0 0 0 1.35.74H19.2A1.8 1.8 0 0 1 21 8.8v1.7',
      key: 'folder-back',
    },
  ],
  ['path', { d: 'M12.5 14.5h8.5', key: 'bar-top' }],
  ['path', { d: 'M12.5 19.5h8.5', key: 'bar-bot' }],
]);

/**
 * 任务列表 ↔ 收件箱模式切换钮：侧边栏顶部 chrome 行（前进 / 后退这一排）的最右端，
 * 只在任务列表视图出现（2026-11-18 用户决定）。图标表达当前所处模式：
 * - 任务列表模式：文件夹在后、两条杠在前的遮挡图标（收件箱有待处理未读时右上角亮绿点），点击切入收件箱；
 * - 收件箱模式：打钩 + 三条杠（`ListChecks`），点击切回任务列表。
 * 两个图标常驻在各自 HTML wrapper 上，通过 globals.css `.task-mode-toggle`
 * 按 motion token 平滑过渡并支持快速点击中断回切。
 * 这台电脑第一次开启收件箱时弹出介绍。
 */
export function TaskListModeToggle({ hasUnread }: { hasUnread: boolean }) {
  const { t } = useTranslation();
  const { mode, switchMode, intro } = useTaskListModeSwitch();
  const inbox = mode === 'inbox';
  const showUnread = !inbox && hasUnread;
  const label = t(inbox ? 'ccAgent.sidebar.taskListMode.leaveInbox' : 'ccAgent.sidebar.taskListMode.enterInbox');
  const toggleInboxShortcut = useAppShortcutDisplay('toggle-inbox');
  return (
    <>
      <ChromeIconButton
        aria-label={label}
        aria-pressed={inbox}
        aria-description={showUnread ? t('bots.devicePicker.unread') : undefined}
        tooltip={label}
        tooltipShortcut={toggleInboxShortcut}
        tooltipSide="bottom"
        data-task-list-mode-toggle=""
        data-mode={mode}
        onClick={() => switchMode(inbox ? 'tasks' : 'inbox')}
        className="task-mode-toggle relative shrink-0"
      >
        <span className="relative grid h-[15px] w-[15px] place-items-center" aria-hidden="true">
          <span
            data-mode-icon="tasks"
            className="col-start-1 row-start-1 flex items-center justify-center"
          >
            <ModeFolderListIcon size={15} />
          </span>
          <span
            data-mode-icon="inbox"
            className="col-start-1 row-start-1 flex items-center justify-center"
          >
            <ListChecks size={15} />
          </span>
        </span>
        {hasUnread && (
          <span
            aria-hidden="true"
            data-mode-unread={showUnread ? 'visible' : 'hidden'}
            className="task-mode-toggle-dot pointer-events-none absolute right-1 top-1 flex"
          >
            <AttentionDot />
          </span>
        )}
      </ChromeIconButton>
      {intro}
    </>
  );
}

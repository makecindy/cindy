import { createLucideIcon, ListChecks } from 'lucide-react';
import { useTranslation } from 'react-i18next';

import { AttentionDot } from './AttentionDot';
import { ChromeIconButton } from '@/components/title-bar/ChromeIconButton';
import { useAppShortcutDisplay } from '@/hooks/useAppShortcut';
import { useTaskListModeSwitch } from '@/features/cc-agent/sidebar/TaskInboxIntro';

export const ModeFolderListIcon = createLucideIcon('ModeFolderList', [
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

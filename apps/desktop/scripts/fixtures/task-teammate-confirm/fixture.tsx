import { useTranslation } from 'react-i18next';
import { mountPage } from '../../ui-page/harness';
import { PermissionPrompt } from '../../../src/renderer/components/new-chat/PermissionPrompt';

function Fixture() {
  const { t } = useTranslation();
  return (
    <main className="flex h-screen flex-col justify-end bg-[var(--surface)] p-5 text-[var(--text-primary)]">
      <PermissionPrompt
        permission={{
          requestId: 'fixture-task-teammate',
          toolName: 'mcp__cindy_helper__set_task_teammate',
          input: { teammate_id: 'teammate-example', session_ids: ['task-example'] },
          description: `${t('taskActionConfirmation.once')}\n${t('taskActionConfirmation.teammateHistoryAccess')}`,
        }}
        onRespond={() => undefined}
      />
    </main>
  );
}

void mountPage({ route: '/chat/fixture-task-teammate', render: () => <Fixture /> });

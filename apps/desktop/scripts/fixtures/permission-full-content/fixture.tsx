import { mountPage } from '../../ui-page/harness';
import { PermissionPrompt } from '../../../src/renderer/components/new-chat/PermissionPrompt';

const readmeDiff = ['@@ -1,2 +1,30 @@', ...Array.from({ length: 30 }, (_, index) => `+Step ${index + 1}: describe the setup in detail`)].join('\n');

function Fixture() {
  return (
    <main className="flex h-screen flex-col justify-end bg-[var(--surface)] p-5 text-[var(--text-primary)]">
      <PermissionPrompt
        permission={{
          requestId: 'fixture-permission-full-content',
          toolName: 'file_change',
          input: {
            changes: [
              { path: 'docs/README.md', kind: { type: 'update' }, diff: readmeDiff },
              { path: 'config/settings.json', kind: { type: 'update' }, diff: '@@ -1 +1 @@\n-{"level":1}\n+{"level":2}' },
              { path: 'data/backup.sql', kind: { type: 'delete' }, diff: '-select 1;' },
            ],
          },
        }}
        onRespond={() => {}}
      />
    </main>
  );
}

void mountPage({
  route: '/chat/fixture-permission-full-content',
  render: () => <Fixture />,
});

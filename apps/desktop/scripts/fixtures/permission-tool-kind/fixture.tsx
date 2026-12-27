import { mountPage } from '../../ui-page/harness';
import { PermissionPrompt } from '../../../src/renderer/components/new-chat/PermissionPrompt';

const requests = [
  { requestId: 'fixture-command', toolName: 'bash', input: { command: 'npm test', cwd: '/projects/demo' } },
  { requestId: 'fixture-file', toolName: 'write', input: { path: '/projects/demo/notes.md', content: 'Hello' } },
  {
    requestId: 'fixture-browser',
    toolName: 'mcp__cindy_browser__call_tool',
    input: { name: 'browser', args: { action: 'open', url: 'https://example.com' } },
  },
];

function Fixture() {
  return (
    <main className="flex min-h-screen flex-col justify-end gap-4 bg-[var(--surface)] p-5 text-[var(--text-primary)]">
      {requests.map((permission) => (
        <PermissionPrompt key={permission.requestId} permission={permission} onRespond={() => {}} />
      ))}
    </main>
  );
}

void mountPage({
  route: '/chat/fixture-permission-tool-kind',
  render: () => <Fixture />,
});

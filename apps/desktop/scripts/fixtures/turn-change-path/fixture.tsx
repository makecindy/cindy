import { AppFrame, mountPage } from '../../ui-page/harness';
import { TurnChangesCard } from '../../../src/renderer/components/chat/TurnChangesCard';
import type { TurnChangeSetSummary } from '../../../src/shared/turnChangeSet';

const files = ['Button.tsx', 'Dialog.tsx'].map((name, index) => ({
  id: `file-${index}`,
  path: `src/features/very-long-shared-directory/components/${name}`,
  oldPath: null,
  status: 'modified' as const,
  additions: 3,
  deletions: 1,
}));
const changeSet: TurnChangeSetSummary = {
  id: 'change-1', sessionId: 'session-1', anchorClientId: 'user-1', provider: 'codex',
  providerTurnId: 'turn-1', cwd: '/workspace', state: 'complete', workspaceState: 'applied',
  isReversible: false, incompleteReasons: [], createdAt: 1, completedAt: 2,
  files, fileCount: 2, additions: 6, deletions: 2,
};

void mountPage({
  route: '/fixture',
  render: () => <AppFrame><main className="p-6"><div data-card-container style={{ width: 300 }}>
    <TurnChangesCard sessionId="session-1" changeSet={changeSet} />
  </div></main></AppFrame>,
});

import { useState, type CSSProperties } from 'react';
import { MessageStream } from '../../../src/renderer/components/chat/MessageStream';
import { RightSidebarToggle } from '../../../src/renderer/components/layout/RightSidebarToggle';
import { TaskActionBar } from '../../../src/renderer/features/cc-agent/TaskActionBar';
import { TaskRemoteDesktopButton } from '../../../src/renderer/features/remote-desktop/TaskRemoteDesktopButton';
import { STANDARD_CHAT_MESSAGE_WIDTH, useProportionalWidth } from '../../../src/renderer/hooks/useProportionalWidth';
import type { TurnChangeSetSummary } from '../../../src/shared/turnChangeSet';
import { ctx, mountPage, subscription } from '../../ui-page/harness';

const change: TurnChangeSetSummary = {
  id: 'changes', sessionId: 'demo', anchorClientId: 'prompt', cwd: '/demo',
  provider: 'codex', providerTurnId: null, state: 'complete', workspaceState: 'applied',
  isReversible: false, incompleteReasons: [], createdAt: 1, completedAt: 2,
  fileCount: 2, additions: 1234574, deletions: 7654324,
  files: [
    { id: 'short', path: 'src/catalog.ts', status: 'modified', oldPath: null, additions: 7, deletions: 3 },
    { id: 'long', path: 'src/catalog/'.repeat(10) + 'labels.ts', status: 'modified', oldPath: null, additions: 1234567, deletions: 7654321 },
  ],
};

function Scene() {
  const [collapsed, setCollapsed] = useState(true);
  const embedded = ctx.case === 'embedded';
  const side = ctx.case === 'left' ? 'left' : 'right';
  const layout = useProportionalWidth(STANDARD_CHAT_MESSAGE_WIDTH);
  return (
    <main ref={layout.containerRef} className="group/chat-main relative flex h-screen flex-col bg-content-area"
      style={{ [`--content-top-${side}-actions-inset`]: '64px' } as CSSProperties}>
      {!embedded && (
        <>
          <div data-task-corner-actions="" className={`absolute top-1 z-float flex gap-1 ${side === 'left' ? 'left-2 flex-row-reverse' : 'right-2'}`}>
            {ctx.case !== 'empty' && (
              <>
                <TaskRemoteDesktopButton deviceId="demo-device" />
                <RightSidebarToggle collapsed={collapsed} side={side} onToggle={() => setCollapsed(!collapsed)} />
              </>
            )}
          </div>
          <TaskActionBar syncing={ctx.case === 'syncing'} />
        </>
      )}
      <div className="relative min-h-0 flex-1">
        <MessageStream sessionId={change.sessionId} workingDir={change.cwd} remoteHostId={null}
          messages={[{ clientId: 'prompt', role: 'user', content: 'Check the catalog' },
            { clientId: 'answer', role: 'assistant', content: 'Updated the labels.', turnCompleted: true }]}
          historyLoaded contentWidth={layout.messageWidth} getContentWidth={layout.getMessageWidth}
          header={<div className="h-40" />} bottomPadding={ctx.viewport.height} />
      </div>
    </main>
  );
}

void mountPage({
  route: '/cc-agent/demo',
  host: {
    maker: { listTurnChangeSets: async () => [change], onTurnChangeSetUpdated: subscription('changes') },
    agentIsland: { onSessionActivity: subscription('activity') },
    onSelectionContextMenuAddToChat: subscription('selection'),
    openRemoteDesktop: async () => { document.body.dataset.remote = 'opened'; },
    rightSidebarWindow: {
      sendCommand: async ({ command }: { command: { type: string; selectedDiffId: string } }) => {
        if (command.type === 'open-turn-review') document.body.dataset.review = command.selectedDiffId;
        return 'queued';
      },
    },
  },
  render: () => <Scene />,
});

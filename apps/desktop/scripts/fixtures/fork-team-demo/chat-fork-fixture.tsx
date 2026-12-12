import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { mountPage, subscription } from '../../ui-page/harness';
import { UserMessage } from '../../../src/renderer/components/chat/UserMessage';
import { AssistantMessage } from '../../../src/renderer/components/chat/AssistantMessage';

void mountPage({
  route: '/cc-agent/shared-task',
  host: ctx => ({
    safeStorageRead: async () => null,
    deviceLink: {
      listDevices: async () => [], onPresenceChanged: subscription('presence'),
      onStatusChanged: subscription('linkStatus'), onControlTargetChanged: subscription('controlTargets'),
      onRemotePush: subscription('remotePush'),
    },
    maker: {
      fork: async (request: { action: string; forkTeamContext?: true }) => {
        if (request.action === 'capabilities') {
          const handoffMembers = ctx.case === 'empty' ? [] : ctx.case === 'narrow'
            ? ['内容审阅员', 'AccessibilityReview'.repeat(6), '视觉设计师'] : ['审阅员', '设计师'];
          return { forkRequestVersion: 1, forkTeamContext: true, handoffMembers };
        }
        document.documentElement.dataset.forkChoice = request.forkTeamContext ? 'team' : 'ordinary';
        return { state: 'complete', session: { id: 'fixture-child' }, outcome: 'history-handoff' };
      },
    },
  }),
  render: () => <div data-ui-page-subject className="space-y-8 p-4">
    <UserMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/project" content="请审阅方案。" sessionId="shared-task" messageClientId="question" agentKind="cc" />
    <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/project" content="审阅和设计已完成。" currentSessionId="shared-task" messageClientId="reply" agentKind="cc" showActionBar />
  </div>,
});

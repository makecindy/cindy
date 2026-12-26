import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { mountPage, subscription } from '../../ui-page/harness';
import { AssistantMessage } from '../../../src/renderer/components/chat/AssistantMessage';
import { UserMessage } from '../../../src/renderer/components/chat/UserMessage';
import type { UiPageRuntime } from '../../ui-page/harness/types';

const senderTitle = '设计复核';
const longSenderTitle = '跨电脑发布检查与回归验证任务（含 Windows 打包与多语言界面检查）';
const longPreview = '已经把修复方案发给工作室那台电脑上的「发布检查」任务，它会接着跑完整测试并回报结果。';
const replyContent = `${longPreview}\n\n第二段内容只在展开后显示。`;

let state = { remoteControlEnabled: false, revokedControllers: [] as string[] };

void mountPage({
  route: '/cc-agent/local-task',
  host: {
    deviceLink: {
      getState: async () => ({ ...state, linkStatus: 'online' }),
      setEnabled: async (enabled: boolean) => {
        state = { ...state, remoteControlEnabled: enabled };
        (window as unknown as { __uiPage: UiPageRuntime }).__uiPage.emit?.('controlEnabled', state);
        return { remoteControlEnabled: enabled };
      },
      restore: async (deviceId: string) => {
        state = { ...state, revokedControllers: state.revokedControllers.filter(id => id !== deviceId) };
        (window as unknown as { __uiPage: UiPageRuntime }).__uiPage.emit?.('controlEnabled', state);
        return { ok: true };
      },
      onControlEnabledChanged: subscription('controlEnabled'),
      listDevices: async () => [],
      onPresenceChanged: subscription('presence'), onStatusChanged: subscription('linkStatus'),
      onControlTargetChanged: subscription('controlTargets'), onRemotePush: subscription('remotePush'),
    },
    maker: {
      getCapabilities: async () => ({ availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], fork: { supported: true }, rewind: { supported: false } }),
    },
  },
  render: (ctx) => {
    const title = ctx.case === 'narrow' ? longSenderTitle : senderTitle;
    return (
      <div className="mx-auto flex w-full max-w-[680px] flex-col gap-6 p-6" data-ui-page-subject>
        <div className="w-full" data-fixture-row="reply">
          <AssistantMessage
            pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
            workingDir=""
            currentSessionId="host-task"
            messageClientId="reply-letter"
            agentKind="cc"
            simplifiedBotConversation
            content={ctx.case === 'short' ? 'OK' : replyContent}
            buddyLetterReplyTarget={{ senderSessionId: 'buddy-task', senderTitle: title }}
          />
        </div>
        {ctx.case === 'pr-link' ? (
          <div className="w-full" data-fixture-row="letter">
            <UserMessage
              pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES}
              workingDir=""
              sessionId="host-task"
              messageClientId="letter"
              agentKind="cc"
              simplifiedBotConversation
              content={longPreview}
              automationOrigin={{ kind: 'session', senderSessionId: 'buddy-task', senderSessionTitle: title }}
            />
          </div>
        ) : null}
      </div>
    );
  },
});

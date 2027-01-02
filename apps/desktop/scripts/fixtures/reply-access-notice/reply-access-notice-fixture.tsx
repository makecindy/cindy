import { EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES } from '@/cindy-brain/PluginUiContributions';
import { ctx, mountPage, subscription } from '../../ui-page/harness';
import { AssistantMessage } from '../../../src/renderer/components/chat/AssistantMessage';
import { SessionNavigationModeProvider } from '../../../src/renderer/features/cc-agent/embeddedSessionNavigation';
import type { ReplyAccessPrompt } from '../../../src/renderer/components/chat/BotStartedTasks';
import type { UiPageRuntime } from '../../ui-page/harness/types';

let state = { remoteControlEnabled: false, revokedControllers: [] as string[] };

const rows: Array<{ id: string; content: string; created?: boolean; prompt: ReplyAccessPrompt }> = [
  { id: 'sent', content: '已经把修复方案发给工作室那台电脑上的「发布检查」任务，它会接着跑完整测试。',
    prompt: { block: 'remote-control', deviceId: 'studio', delivered: true } },
  { id: 'not-sent', content: '工作室那台电脑的版本较旧，这次消息没有发出去。',
    prompt: { block: 'remote-control', deviceId: 'studio', delivered: false } },
];

void mountPage({
  route: '/cc-agent/local-task',
  host: {
    getDeviceId: async () => 'local-device',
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
      openSessionInNewWindow: async (sessionId: string, deviceId: string) => {
        ctx.data.openedTask = { sessionId, deviceId };
      },
      getCapabilities: async () => ({ availableModels: [], hasFastMode: false, effortLevels: [], permissionModes: [], fork: { supported: true }, rewind: { supported: false } }),
    },
  },
  render: (ctx) => {
    if (ctx.case === 'embedded-task') {
      return (
        <SessionNavigationModeProvider mode="sidebar-embedded">
          <div className="p-6" data-ui-page-subject>
            <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/project" currentSessionId="local-task"
              messageClientId="thread-reply" content={rows[0]!.content} agentKind="cc"
              botStartedTasks={[{ sessionId: 'studio::release-check', title: '发布检查', created: false }]} />
          </div>
        </SessionNavigationModeProvider>
      );
    }
    if (ctx.case === 'revoked') state = { remoteControlEnabled: true, revokedControllers: ['studio'] };
    const shown = ctx.case === 'revoked'
      ? [{ ...rows[0]!, prompt: { block: 'controller-revoked' as const, deviceId: 'studio', delivered: true } }]
      : rows;
    return (
      <div className="mx-auto flex max-w-[760px] flex-col gap-8 p-6" data-ui-page-subject>
        {shown.map((row) => (
          <div key={row.id} data-fixture-row={row.id}>
            <AssistantMessage pluginUi={EMPTY_PLUGIN_UI_MESSAGE_CANDIDATES} workingDir="/project" currentSessionId="local-task"
              messageClientId={`reply-${row.id}`} content={row.content} agentKind="cc"
              botStartedTasks={row.prompt.delivered ? [{ sessionId: 'studio::release-check', title: '发布检查', created: false }] : []}
              replyAccess={[row.prompt]} />
          </div>
        ))}
      </div>
    );
  },
});

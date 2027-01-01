import { BotChannelsPage } from '../../../src/renderer/features/bots/BotChannelsPage';
import { BotImConnectionDialog } from '../../../src/renderer/features/bots/BotImConnectionDialog';
import type { BotImConnectionView } from '../../../src/shared/botImConnection';
import type { BotProfile } from '../../../src/renderer/features/bots/botStore';
import { forbid, mountPage, subscription } from '../../ui-page/harness';

mountPage({
  route: '/bots/fixture-cindy?settings=1&settingsPage=channels',
  host: (ctx) => {
    let saved = false;
    const connections = ctx.data.imessage ? [{ id: 'aabbccddeeff', botId: 'fixture-cindy', channel: 'imessage',
      createdAt: 1, status: { kind: 'connected', appId: 'fixture' }, identity: { username: null, ownerUserId: null },
      ...(ctx.data.denied ? { health: { uncertainInputs: 0, uncertainSends: 1, automationDenied: true } } : {}),
      ...(ctx.data.groupEdit ? { botContextId: 'fixture' } : {}) }] : ctx.data.connected ? [{
        id: 'feishu-local', botId: 'fixture-cindy', channel: 'feishu', service: 'lark', createdAt: 1,
        status: { kind: 'connected', appId: 'cli_0123456789abcdef' },
        botContextId: 'cli_0123456789abcdef', identity: { username: null, ownerUserId: null },
      }] : [];
    return {
    botImConnection: {
      list: async () => ({ connections }),
      getIMessageConfig: async () => ({ serverUrl: 'http://192.168.1.20:1234', ownerAddress: 'owner@example.test',
        chatGuids: ['any;-;owner@example.test', ...(ctx.data.groupEdit === 'replace' ? ['any;+;old-group'] : [])], listenHost: '192.168.1.10', listenPort: 18747 }),
      updateIMessageConfig: ctx.data.groupEdit ? async () => { saved = true; return { connections }; } : forbid('botImConnection.updateIMessageConfig'),
      ...(ctx.data.groupEdit ? {
        listGroups: async () => ({ connectionId: 'aabbccddeeff', groups: saved
          ? [{ chatId: 'any;+;new-group', chatName: 'New group', activation: 'mention' }]
          : ctx.data.groupEdit === 'replace' ? [{ chatId: 'any;+;old-group', chatName: 'Old group', activation: 'mention' }] : [] }),
        setGroupActivation: forbid('botImConnection.setGroupActivation'),
      } : {}),
      onChanged: subscription('connections'),
      add: forbid('botImConnection.add'),
      listAdoptable: async () => ({
        bots: ctx.data.adoptableFeishu
          ? [{ channel: 'feishu', identity: 'cli_personal1234', service: 'feishu' }]
          : [],
      }),
      adopt: forbid('botImConnection.adopt'),
      feishuRegistrationBegin: async () => ({
        ok: true,
        userCode: 'FEISHU-DEMO',
        verificationUrl: 'https://open.feishu.cn/page/cli?user_code=FEISHU-DEMO',
        expiresIn: 300,
        runId: 1,
      }),
      feishuRegistrationCancel: async () => ({ ok: true }),
      onFeishuRegistrationStatus: subscription('feishuRegistration'),
      remove: ctx.data.removeFailure
        ? async () => { throw new Error('Simulated connection removal failure'); }
        : forbid('botImConnection.remove'),
    },
    openExternal: async () => undefined,
    maker: {
      imDefaultSettingsGet: async () => ({ agentKind: 'codex', agents: { codex: { model: 'gpt-6.1-sol' } } }),
      ...(ctx.data.groupEdit ? {
        imChatSettingsList: async (channel: string) => ({
          channel,
          connected: true,
          source: 'local',
          listError: null,
          chats: [
            { chatId: '@dm', kind: 'dm', name: null, avatarUrl: null, project: null, route: null, permissionMode: null, members: false, membersPaused: false, memberLimit: 10 },
            ...(saved
              ? [{ chatId: 'any;+;new-group', kind: 'group', name: 'New group', avatarUrl: null, project: null, route: null, permissionMode: null, members: false, memberPermission: 'default', groupActivation: 'mention', membersPaused: false, memberLimit: 10 }]
              : ctx.data.groupEdit === 'replace'
                ? [{ chatId: 'any;+;old-group', kind: 'group', name: 'Old group', avatarUrl: null, project: null, route: null, permissionMode: null, members: false, memberPermission: 'default', groupActivation: 'mention', membersPaused: false, memberLimit: 10 }]
                : []),
          ],
          projects: [],
          channelProject: null,
          companionDefaults: { botId: 'fixture-cindy', name: 'Cindy', route: null, permissionMode: 'auto' },
        }),
        imChatSettingsSet: forbid('maker.imChatSettingsSet'),
        imChatSettingsResumeMembers: forbid('maker.imChatSettingsResumeMembers'),
      } : {}),
    },
    wechatBot: {
      getState: async () => ({ phase: 'disconnected', bound: false, queuedTasks: 0 }),
      getChannelSettings: async () => ({ version: 1, workingDir: null, workingDirAvailable: true }),
      onStateChange: subscription('wechatState'),
      onChannelSettingsChange: subscription('wechatSettings'),
    },
    };
  },
  render: (ctx) => {
    if (ctx.data.connected) {
      const larkConnection: BotImConnectionView = {
        id: 'feishu-local',
        botId: 'fixture-cindy',
        channel: 'feishu',
        service: 'lark',
        createdAt: 1,
        status: { kind: 'connected', appId: 'cli_0123456789abcdef' },
        botContextId: 'cli_0123456789abcdef',
        identity: { username: null, ownerUserId: null },
      };
      return (
        <div className="mx-auto max-w-xl p-4">
          <BotImConnectionDialog
            connection={larkConnection}
            api={window.electronAPI.botImConnection}
            botName="Cindy"
            open
          />
        </div>
      );
    }
    return (
      <div className="mx-auto max-w-xl p-4">
        <BotChannelsPage bot={{ id: 'fixture-cindy', name: 'Cindy', status: 'active' } as BotProfile} />
      </div>
    );
  },
});

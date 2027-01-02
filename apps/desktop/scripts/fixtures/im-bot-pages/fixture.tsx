import { BUNDLED_CATALOG, type ProviderView } from '@cindy/model-providers';

import { useTranslation } from 'react-i18next';
import { SettingsSidebar } from '../../../src/renderer/components/settings/SettingsSidebar';
import { SettingsSidebarNav } from '../../../src/renderer/components/settings/SettingsSidebarNav';
import { TAB_IDS } from '../../../src/renderer/lib/tabLabels';
import { ImBotSection } from '../../../src/renderer/components/settings/ImBotSection';
import { ConfirmDialogProvider } from '../../../src/renderer/components/ui/confirm-dialog-provider';
import { ToastContainer } from '../../../src/renderer/components/ui/toast/ToastContainer';
import { getDataOwnerGeneration } from '../../../src/renderer/contexts/dataOwnerGeneration';
import { beginProvidersRefresh, commitProvidersSnapshot } from '../../../src/renderer/lib/providersSnapshotStore';
import { IM_DEFAULT_SETTINGS } from '../../../src/shared/imDefaultSettings';
import { resolveAutomaticImSettings } from '../../../src/shared/imAutomaticModel';
import { forbid, mountPage, subscription } from '../../ui-page/harness';

const provider: ProviderView = {
  ...BUNDLED_CATALOG.providers.find((p) => p.id === 'openai')!,
  connected: true,
  agents: ['codex'],
  access: { kind: 'subscription' },
  models: {
    codex: [{ id: 'gpt-6.1-sol', name: 'GPT-6.1-Sol', contextWindow: 200000, group: 'gpt', efforts: ['low', 'medium', 'high'], defaultEffort: 'high' }],
  },
};

const idle = { kind: 'idle' };

function ImSettingsPage() {
  const { t } = useTranslation();
  return (
    <div className="flex h-screen w-full bg-[var(--settings-bg)] pb-5 text-[var(--text-primary)] max-sm:flex-col">
      <SettingsSidebar title={t('settings.title')} onBack={() => {}}>
        <SettingsSidebarNav tabIds={TAB_IDS.filter((id) => id !== 'billing' && id !== 'usage')}
          activeTab="im-bot" onSelectTab={() => {}} />
      </SettingsSidebar>
      <main className="flex min-h-0 min-w-0 flex-1 flex-col overflow-y-auto pl-4 pr-6 [scrollbar-gutter:stable]">
        <div role="tabpanel" aria-labelledby="settings-tab-im-bot" className="mx-auto w-full min-w-0 max-w-[920px] px-1 pb-32 pt-7">
          <ImBotSection targetGroup={null} />
        </div>
      </main>
    </div>
  );
}

void mountPage({
  route: '/settings?tab=im-bot',
  host: (ctx) => {
    const owner = getDataOwnerGeneration();
    commitProvidersSnapshot(beginProvidersRefresh(), {
      dataOwnerId: owner.dataOwnerId,
      ownerGeneration: owner.generation,
      providers: [provider],
      providerOrder: ['openai'],
    });
    const settings = {
      ...resolveAutomaticImSettings(IM_DEFAULT_SETTINGS, [provider])!,
      automaticModel: !ctx.data.fixedModel,
      isCustomized: false,
      customizedKeys: [],
      defaults: IM_DEFAULT_SETTINGS,
    };
    if (ctx.data.buddies) (globalThis as { __imBotFixtureBuddies?: unknown }).__imBotFixtureBuddies = ctx.data.buddies;
    let connections = ctx.data.companionConnections ?? [];
    let personalFeishuReply = {};
    const connectionList = () => ({ connections, personalFeishuReply });
    let telegramCompanion: string | null = ctx.data.telegramCompanion ?? null;
    const listedProjects: Record<string, string> = {
      'demo-shop': '/Users/me/Projects/demo-shop',
      notes: '/Users/me/Projects/notes',
      'Buddy 小美': '/Users/me/Cindy/owners/demo/bots/bot-mei/workspace',
    };
    const removedProjects: Record<string, string> = {};
    let defaultProject: string | null = 'demo-shop';
    const projectsHook = () => {
      const lane = { enabled: false, url: '', status: 'disabled', lastError: null, available: true, capabilityPending: false, binding: null, defaultWorkspace: null };
      return { hook: {
        enabled: false, lifecycleAnnouncement: false, url: '', status: 'disabled', lastError: null, binding: null, bindings: [],
        pendingBind: null, serverMultiTeam: false, workspaces: { ...listedProjects }, removedProjects: { ...removedProjects },
        telegram: { ...lane, enabled: true, defaultWorkspace: defaultProject }, x: lane, feishu: lane, discord: lane, wecom: lane, dingtalk: lane,
      } };
    };
    const moveProject = (from: Record<string, string>, to: Record<string, string>, directory: string) => {
      const name = Object.keys(from).find((key) => from[key] === directory);
      if (!name) throw new Error('Unknown fixture project');
      to[name] = directory;
      delete from[name];
      if (from === listedProjects && defaultProject === name) defaultProject = null;
      return projectsHook();
    };
    const projects = [{ dir: '/Users/me/Projects/demo-shop', name: 'demo-shop' }, { dir: '/Users/me/Projects/notes', name: 'notes' }];
    const channelProject: Record<string, string | null> = { telegram: ctx.data.telegramProject ?? null };
    const channelState = (channel: string) => ({
      channel, projectDir: channelProject[channel] ?? null, companionBotId: channel === 'telegram' ? telegramCompanion : channel === 'feishu' ? ctx.data.feishuCompanion ?? null : null, projects,
    });
    const prefs = [{ workspace: 'demo-shop', agentKind: 'codex', model: 'gpt-6.1-sol', effort: 'high', permissionMode: 'auto' }];
    const projectToken = 'a'.repeat(24);
    const chat = (chatId: string, name: string | null, extra: Record<string, unknown> = {}) => ({
      chatId, kind: 'group', name, avatarUrl: null, project: null, route: null, permissionMode: null,
      members: false, memberPermission: 'default', membersPaused: false, memberLimit: 10, ...extra,
    });
    const telegramChats = [
      chat('@dm', '', {
        kind: 'dm', name: null,
        route: { agentKind: 'codex', model: 'gpt-6.1-sol', providerId: 'openai', agentDeviceId: null, effort: 'medium' },
      }),
      chat('-1001', '产品讨论组', {
        project: { token: projectToken, name: 'demo-shop', available: true, config: { route: null, permissionMode: 'auto' } },
        permissionMode: 'bypassPermissions',
        members: true,
        memberPermission: 'all',
        groupActivation: 'always',
      }),
      chat('-1002', '周末徒步群', { members: true, membersPaused: true, groupActivation: 'mention' }),
      chat('-1003', '家里人', { groupActivation: 'mention' }),
    ];
    const feishuChats = [telegramChats[0], chat('oc_demo', '视频测试群', { receiveTopicVideos: false, members: true, memberPermission: 'default' })];
    const wecomChats = [telegramChats[0], chat('wrk-fixture-120456', null), chat('wrk-fixture-987654', null)];
    let existingTasks = ctx.data.existingTasks ?? [];
    let sources: Array<Record<string, unknown>> = [];
    const chatsFor = (channel: string) => channel === 'feishu' ? feishuChats : channel === 'wecom' ? wecomChats : telegramChats;
    function updateChat(channel: string, chatId: string, patch: Partial<ReturnType<typeof chat>>) {
      const chats = chatsFor(channel);
      const index = chats.findIndex((item) => item.chatId === chatId);
      if (index < 0) throw new Error('Unknown fixture chat');
      chats[index] = { ...chats[index], ...patch };
      return chats[index];
    }
    const chatList = (channel: string, options?: { connectionId?: string | null }) => {
      const companionId = options?.connectionId
        ? (connections.find((c: { id: string; botId: string }) => c.id === options.connectionId)?.botId ?? 'bot-dash')
        : channel === 'telegram' ? telegramCompanion : channel === 'feishu' ? (ctx.data.feishuCompanion ?? null) : null;
      return {
        channel, connected: true, source: 'local', listError: null,
        chats: chatsFor(channel),
        projects: [{ token: projectToken, name: 'demo-shop', permissionMode: 'auto' }], channelProject: null,
        ...(companionId ? {
          companionDefaults: {
            botId: companionId,
            name: companionId === 'bot-dash' ? 'Dash' : '小美',
            route: { agentKind: 'codex', model: 'gpt-6.1-sol', providerId: 'openai', agentDeviceId: null, effort: 'high' },
            permissionMode: 'auto',
          },
        } : {}),
      };
    };
    return {
      deviceLink: {
        listDevices: async () => ({ devices: [] }),
        onPresenceChanged: subscription('presence'),
        onControlTargetChanged: subscription('controlTarget'),
        onStatusChanged: subscription('deviceLinkStatus'),
      },
      maker: {
        imDefaultSettingsGet: async () => settings,
        imDefaultSettingsSet: async () => settings,
        imExistingTasksList: async () => ({ tasks: existingTasks, projectUses: ctx.data.projectUses ?? [] }),
        imExistingTasksFollowDefault: async (sessionIds: string[]) => {
          existingTasks = existingTasks.map((task: { sessionId: string }) =>
            sessionIds.includes(task.sessionId) ? { ...task, followsDefault: true } : task);
          return { tasks: existingTasks, changed: sessionIds.length };
        },
        imChatSettingsList: async (channel: string, options?: { connectionId?: string | null }) => chatList(channel, options),
        imChatSettingsSet: async (channel: string, chatId: string, patch: Record<string, unknown>) =>
          updateChat(channel, chatId, {
            ...(typeof patch.receiveTopicVideos === 'boolean' ? { receiveTopicVideos: patch.receiveTopicVideos } : {}),
            ...(typeof patch.members === 'boolean' ? { members: patch.members, membersPaused: false, ...(patch.members ? {} : { memberPermission: 'default' }) } : {}),
            ...(typeof patch.memberPermission === 'string' ? { memberPermission: patch.memberPermission } : {}),
            ...(typeof patch.groupActivation === 'string' ? { groupActivation: patch.groupActivation } : {}),
            ...(patch.permissionMode !== undefined ? { permissionMode: patch.permissionMode } : {}),
            ...(patch.route !== undefined ? { route: patch.route } : {}),
            ...(typeof patch.memberLimit === 'number' ? { memberLimit: patch.memberLimit, membersPaused: false } : {}),
          }),
        imChatSettingsResumeMembers: async (channel: string, chatId: string) =>
          updateChat(channel, chatId, { membersPaused: false }),
        listAvailableAgents: async () => ['claude-code', 'codex', 'pi'],
        getCapabilities: async () => ({
          availableModels: provider.models.codex.map((m) => ({ ...m, displayName: m.name })),
          effortLevels: [],
          permissionModes: [{ id: 'auto', displayName: 'Auto' }],
          turnPermissionPolicy: { supported: { supported: true }, unsupportedPermissionModes: [] },
        }),
        onProvidersChanged: subscription('providers'),
      },
      ghosts: { listSync: () => ({ ghosts: [] }), onChanged: subscription('ghosts') },
      botImConnection: {
        list: async () => connectionList(),
        remove: forbid('botImConnection.remove'),
        setFeishuReplySetting: async ({ id, setting, enabled }: { id: string; setting: string; enabled: boolean }) => {
          if (id === 'personal') personalFeishuReply = { ...personalFeishuReply, [setting]: enabled };
          else connections = connections.map((row: { id: string; feishuReply?: object }) =>
            row.id === id ? { ...row, feishuReply: { ...row.feishuReply, [setting]: enabled } } : row);
          return connectionList();
        },
        onChanged: subscription('botImConnections'),
        getPersonalReplyTarget: async ({ channel }: { channel: string }) => ({ channel, companionBotId: channel === 'telegram' ? telegramCompanion : channel === 'feishu' ? ctx.data.feishuCompanion ?? null : null }),
        setPersonalReplyTarget: async ({ channel, companionBotId: next }: { channel: string; companionBotId: string | null }) => {
          if (channel === 'telegram') telegramCompanion = next;
          return { channel, companionBotId: next };
        },
        onPersonalReplyTargetChanged: subscription('replyTarget'),
        getPersonalChannel: async ({ channel }: { channel: string }) => channelState(channel),
        setPersonalChannelProject: async ({ channel, projectDir }: { channel: string; projectDir: string | null }) => {
          channelProject[channel] = projectDir;
          return channelState(channel);
        },
        onPersonalChannelChanged: subscription('personalChannel'),
      },
      telegramBot: {
        getStatus: async () => ({ status: { kind: 'connected', appId: '7712345678' }, ownerUserId: '5512345678', botUsername: 'cindy_home_bot' }),
        onStatusChange: subscription('telegram-status'),
        getBehavior: async () => ({ emojiReactions: 'minimal', replyQuoteGroup: 'first', replyQuoteDm: 'off' }),
        getPersona: async () => ({ botName: 'Cindy', soul: '' }),
        listGroups: async () => ({ groups: [] }),
      },
      wechatBot: {
        getState: async () => ({ phase: 'connected', bound: true, queuedTasks: 0 }),
        getChannelSettings: async () => ({ version: 1, workingDir: null, workingDirAvailable: true }),
        onStateChange: subscription('wechat-state'),
        onChannelSettingsChange: subscription('wechat-settings'),
      },
      discordBot: {
        getStatus: async () => ({ status: idle, ownerUserId: null, lifecycleAnnouncement: false }),
        onStatusChange: subscription('discord-status'),
      },
      feishuBot: {
        getState: async () => ctx.data.feishuPersonal
          ? { status: 'connected', appId: 'cli_abcde123456789', hasSecret: true, ownerOpenId: 'ou_12345678', lifecycleAnnouncement: false }
          : { status: 'idle', appId: null, appSecret: null, hasSecret: false, ownerOpenId: null, lifecycleAnnouncement: false },
        onStatusChange: subscription('feishu-status'),
        onRegistrationStatus: subscription('feishu-registration'),
      },
      wecomBot: {
        getStatus: async () =>
          ctx.data.wecomState ?? {
            status: idle,
            botId: null,
            ownerUserId: null,
            lifecycleAnnouncement: true,
          },
        onStatusChange: subscription('wecom-status'),
        setLifecycleAnnouncement: async () => ({ ok: true }),
        reconnect: async () =>
          ctx.data.wecomState ?? {
            status: idle,
            botId: null,
            ownerUserId: null,
            lifecycleAnnouncement: true,
          },
        registrationBegin: async () => ({
          ok: true,
          runId: 1,
          verificationUrl: 'https://work.weixin.qq.com/ai/qc/c?s=fixture-demo-scode',
          qrPageUrl: 'https://work.weixin.qq.com/ai/qc/gen?source=cindy&scode=fixture-demo-scode',
          expiresIn: 300,
        }),
        registrationCancel: async () => undefined,
        onRegistrationStatus: subscription('wecom-registration'),
      },
      wecomGroupNotification: { getState: async () => ({ configured: false, enabled: false }) },
      dingtalkBot: {
        getState: async () => ({ status: idle, appKey: null, hasSecret: false, ownerUserId: null }),
        onStatusChange: subscription('dingtalk-status'),
        onOwnerChange: subscription('dingtalk-owner'),
      },
      hookControl: {
        getSharedProjectPrefs: async () => ({ prefs: { prefs } }),
        onSharedProjectPrefsChanged: subscription('hook-shared-prefs'),
        get: async () => ctx.data.projectsPage ? projectsHook()
          : { hook: { workspaces: Object.fromEntries(projects.map(({ dir, name }) => [name, dir])) } },
        onStatusChanged: subscription('hook-status'),
        removeProject: async (directory: string) => moveProject(listedProjects, removedProjects, directory),
        addProject: async (directory: string) => moveProject(removedProjects, listedProjects, directory),
        setSharedProjectPrefs: async (workspace: string, patch: Record<string, unknown>) => {
          const index = prefs.findIndex((row) => row.workspace === workspace);
          prefs[index] = { ...prefs[index], ...patch };
          return { prefs: { prefs } };
        },
        setWorkspaceProviderSource: async (entry: Record<string, unknown>) => {
          sources = [...sources.filter((row) => row.workspace !== entry.workspace), entry];
          return { entries: sources };
        },
        getWorkspaceProviderSources: async () => ({ entries: sources }),
        onWorkspaceProviderSourcesChanged: subscription('hook-sources'),
        onTelegramBehaviorChanged: subscription('telegram-behavior'),
        listTelegramGroups: async () => ({ groups: [] }),
      },
    };
  },
  render: (ctx) => (
    <ConfirmDialogProvider>
      <ToastContainer />
      {ctx.data.sidebar ? <ImSettingsPage /> : <main className="min-h-screen bg-[var(--surface)] px-8 py-8 text-[var(--text-primary)]">
        <div className="mx-auto w-full max-w-[720px]">
          <ImBotSection targetGroup={null} />
        </div>
      </main>}
    </ConfirmDialogProvider>
  ),
});

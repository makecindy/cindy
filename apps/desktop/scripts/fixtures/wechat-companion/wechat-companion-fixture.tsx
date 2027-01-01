import { useState } from 'react';

import { BotChannelsPage } from '../../../src/renderer/features/bots/BotChannelsPage';
import { BotImConnectionDialog } from '../../../src/renderer/features/bots/BotImConnectionDialog';
import type { BotImConnectionView } from '../../../src/shared/botImConnection';
import { BotSettingsTargetContext, type BotSettingsTarget } from '../../../src/renderer/features/bots/botSettingsTarget';
import type { BotProfile } from '../../../src/renderer/features/bots/botStore';
import { localBotSettingsTarget } from '../../../src/renderer/features/bots/localBotSettingsTarget';
import { ImChannelSettingsCard } from '../../../src/renderer/components/settings/ImChannelSettingsCard';
import { Switch } from '../../../src/renderer/components/ui/switch';
import { mountPage, subscription, forbid } from '../../ui-page/harness';

function HeaderActionCard({ summary }: { summary: string | null }) {
  const [expanded, setExpanded] = useState(false);
  const [enabled, setEnabled] = useState(false);
  return (
    <ImChannelSettingsCard
      id="fixture-action"
      title="Slack"
      description="Cindy channel"
      routeSummary={summary}
      status={<span role="status">Connected</span>}
      headerAction={<Switch aria-label="Enable Slack" checked={enabled} onCheckedChange={setEnabled} />}
      expanded={expanded}
      onToggle={() => setExpanded((value) => !value)}
    >
      <span>Channel settings</span>
    </ImChannelSettingsCard>
  );
}

function remoteTarget(withX: boolean): BotSettingsTarget {
  return {
    ...localBotSettingsTarget,
    kind: 'remote',
    deviceId: 'remote-studio',
    deviceName: 'Studio',
    channels: {
      im: window.electronAPI.botImConnection,
      canEnterCredentials: false,
      wechat: window.electronAPI.wechatBot,
      x: withX
        ? {
            get: async () => ({
              available: true,
              visible: true,
              enabled: true,
              connected: true,
              companionBotId: 'fixture-cindy',
            }),
            setCompanion: forbid('channels.x.setCompanion'),
          }
        : null,
    },
  };
}

mountPage({
  route: '/bots/fixture-cindy?settings=1&settingsPage=channels',
  host: (ctx) => ({
    botImConnection: {
      list: async () => ({ connections: ctx.data.hiddenIm ? [{
        id: 'fixture-feishu', botId: 'fixture-cindy', channel: 'feishu', createdAt: 1,
        botContextId: 'cli_aa53dc2c', status: { kind: 'connected', appId: 'cli_aa53dc2c' },
        identity: { ownerUserId: 'owner' },
      }] : [] }),
      getPersonalChannel: async ({ channel }: { channel: string }) => ({
        channel,
        companionBotId: null,
      }),
      listLanes: async () => ({ connectionId: 'fixture-feishu', lanes: [
        { sessionId: 'fixture-main', kind: 'owner-dm', name: null, chatId: null, threadId: null,
          state: 'idle', lastActivityAt: Date.now() - 3600000, contextMessageCount: 0 },
        { sessionId: 'fixture-topic', kind: 'topic', name: '拉拉, 徐紫旎, 姚刘浏', chatId: 'group', threadId: '8c9b5c',
          state: 'running', lastActivityAt: Date.now() - 300000, contextMessageCount: 11 },
      ] }),
      resetLane: forbid('botImConnection.resetLane'),
      archiveLane: forbid('botImConnection.archiveLane'),
      onChanged: subscription('connections'),
      onPersonalChannelChanged: subscription('personalChannel'),
    },
    hookControl: {
      get: async () => ({
        hook: {
          enabled: true,
          status: 'connected',
          workspaces: { cindy: '/code/cindy', twimo: '/code/twimo' },
          x: {
            enabled: true,
            status: 'connected',
            companionBotId: ctx.data.localHandedOver ? 'fixture-cindy' : 'other-bot',
            binding: {
              provider: 'x',
              state: 'confirmed',
              attemptId: null,
              bindingId: 'x-bind-1',
              principalId: '10001',
              principalName: 'cindymaker',
              scopeId: 'askmycindy',
              scopeName: '@askmycindy',
              connectUrl: null,
              bindCode: null,
              expiresAt: null,
              reason: null,
              remediationUrl: null,
              actions: ['revoke'],
            },
          },
        },
      }),
      setXCompanion: forbid('hookControl.setXCompanion'),
      onStatusChanged: subscription('hookControl'),
    },
    maker: {
      imDefaultSettingsGet: async () => ({ agentKind: 'codex', agents: { codex: { model: 'gpt-6.1-sol' } } }),
    },
    wechatBot: {
      getState: async () => ({ phase: ctx.data.bound ? 'connected' : 'disconnected', bound: !!ctx.data.bound, queuedTasks: 0 }),
      getChannelSettings: async () => ({
        version: 1,
        workingDir: null,
        workingDirAvailable: true,
        companionBotId: ctx.data.localHandedOver ? 'fixture-cindy' : ctx.data.companionBotId,
      }),
      onStateChange: subscription('wechatState'),
      onChannelSettingsChange: subscription('wechatSettings'),
      setCompanion: forbid('wechatBot.setCompanion'),
      authorize: forbid('wechatBot.authorize'),
      unbind: forbid('wechatBot.unbind'),
    },
  }),
  render: (ctx) => {
    const bot = {
      id: 'fixture-cindy',
      name: ctx.data.botName ?? 'Cindy',
      status: 'active',
    } as BotProfile;
    const isHiddenTasksDialog = Boolean(ctx.data.hiddenIm && !ctx.data.localHandedOver);
    if (isHiddenTasksDialog) {
      const feishuConnection: BotImConnectionView = {
        id: 'fixture-feishu',
        botId: 'fixture-cindy',
        channel: 'feishu',
        createdAt: 1,
        botContextId: 'cli_aa53dc2c',
        status: { kind: 'connected', appId: 'cli_aa53dc2c' },
        identity: { username: null, ownerUserId: 'owner' },
      };
      return (
        <div
          className="mx-auto flex max-w-full flex-col gap-4 p-4"
          style={{ width: Number(ctx.data.cardWidth ?? 586) + 32 }}
        >
          <BotImConnectionDialog
            connection={feishuConnection}
            api={window.electronAPI.botImConnection}
            botName={bot.name}
            open
          />
        </div>
      );
    }
    const isLocal = Boolean(ctx.data.localClean || ctx.data.localHandedOver);
    const content = <BotChannelsPage bot={bot} />;
    return (
      <div
        className="mx-auto flex max-w-full flex-col gap-4 p-4"
        style={{ width: Number(ctx.data.cardWidth ?? 586) + 32 }}
      >
        {isLocal ? content : (
          <BotSettingsTargetContext.Provider value={remoteTarget(Boolean(ctx.data.remoteX))}>
            {content}
          </BotSettingsTargetContext.Provider>
        )}
        {ctx.data.headerAction ? (
          <HeaderActionCard summary={typeof ctx.data.summary === 'string' ? ctx.data.summary : null} />
        ) : null}
      </div>
    );
  },
});

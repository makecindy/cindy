import { isDiscordLaneAdmitted, TELEGRAM_DEFAULT_BEHAVIOR, type DiscordIM, type TelegramIM } from '@cindy/im';
import type { BotImConnectionRecord } from '../../../shared/botImConnection.js';
import { IM_DEFAULT_EFFORT_OVERRIDES, IM_DEFAULT_SETTINGS } from '../../../shared/imDefaultSettings.js';
import type { createBotImTransports } from '../hostCore.js';
import { wireIMessageOrchestrator } from '../imessage/adapter.js';
import { wireFeishuOrchestrator, type WireFeishuOrchestratorOptions } from '../feishu/index.js';
import { wireDingTalkOrchestrator } from '../dingtalk/index.js';
import { wireWecomOrchestrator } from '../wecom/index.js';
import { DISCORD_ORCHESTRATOR_CONFIG } from '../discord/index.js';
import { TELEGRAM_ORCHESTRATOR_CONFIG } from '../telegram/index.js';
import { FEISHU_ORCHESTRATOR_CONFIG } from './feishuOrchestratorConfig.js';
import type { ImOrchestratorConfig } from './types.js';
import type { ImOrchestrator } from './orchestrator.js';
import type { BotImTransportInstance } from './botImConnectionCore.js';
import { readBotImConnection, secretKeyPrefixFor } from './botImConnectionStore.js';
import type { WechatIM } from '../wechat/WechatIMCore.js';

export const DINGTALK_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: 'auto',
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};

export const WECOM_CONFIG: ImOrchestratorConfig = {
  agentKind: IM_DEFAULT_SETTINGS.agentKind,
  defaultModel: IM_DEFAULT_SETTINGS.agents[IM_DEFAULT_SETTINGS.agentKind].model,
  defaultPermissionMode: IM_DEFAULT_SETTINGS.permissionMode,
  effortOverrides: IM_DEFAULT_EFFORT_OVERRIDES,
};

type Bind<T> = (im: T, config: ImOrchestratorConfig, options: {
  instanceKey: string;
  companionBotId: string;
  inboundSource: 'teammate';
  guestFallbackAllowed?: (botContextId: string, chatId: string) => boolean;
}) => ImOrchestrator;

export function createBotImTransport(record: BotImConnectionRecord, bots: ReturnType<typeof createBotImTransports>, adapters: {
  feishu: WireFeishuOrchestratorOptions['adapterPorts'];
  telegram: Bind<TelegramIM>;
  discord: Bind<DiscordIM>;
  check?(): void;
}): BotImTransportInstance {
  const { id, channel, botId } = record;
  const prefix = secretKeyPrefixFor(id);
  const options = { instanceKey: `${channel}#${id}`, companionBotId: botId, inboundSource: 'teammate' as const };
  const read = () => { adapters.check?.(); return readBotImConnection(id); };
  switch (channel) {
    case 'imessage': {
      const im = bots.createBotIMessageIM(prefix, id);
      return { kind: channel, im, orchestrator: wireIMessageOrchestrator(im, DINGTALK_CONFIG, { ...options, connectionId: id }) };
    }
    case 'telegram': {
      const im = bots.createBotTelegramIM(prefix, {
        behavior: () => {
          const groupActivation = read()?.groupActivation;
          return { ...TELEGRAM_DEFAULT_BEHAVIOR, ...(groupActivation ? { groupActivation } : {}) };
        },
      });
      return {
        kind: channel,
        im,
        orchestrator: adapters.telegram(im, TELEGRAM_ORCHESTRATOR_CONFIG, {
          ...options,
          guestFallbackAllowed: (_botId, chatId) => im.groupApprovalOf(chatId) === 'approved',
        }),
      };
    }
    case 'feishu': {
      const im = bots.createBotFeishuIM(prefix, id);
      return { kind: channel, im, orchestrator: wireFeishuOrchestrator(im, FEISHU_ORCHESTRATOR_CONFIG, {
        ...options, adapterPorts: adapters.feishu,
      }) };
    }
    case 'wecom': {
      const im = bots.createBotWecomIM(prefix, id);
      return { kind: channel, im, orchestrator: wireWecomOrchestrator(im, WECOM_CONFIG, options) };
    }
    case 'dingtalk': {
      const im = bots.createBotDingTalkIM(prefix);
      return { kind: channel, im, orchestrator: wireDingTalkOrchestrator(im, DINGTALK_CONFIG, options) };
    }
    case 'discord': {
      const im = bots.createBotDiscordIM(prefix, {
        connectionId: id,
        channelAccess: { read: () => read()?.discordChannelAccess ?? { channels: [] } },
      });
      return {
        kind: channel,
        im,
        orchestrator: adapters.discord(im, DISCORD_ORCHESTRATOR_CONFIG, {
          ...options,
          guestFallbackAllowed: (_botId, chatId) => {
            const [guildId, channelId] = chatId.split('/');
            return Boolean(
              guildId
              && channelId
              && isDiscordLaneAdmitted(read()?.discordChannelAccess ?? { channels: [] }, { guildId, channelId, threadId: '' }, false),
            );
          },
        }),
      };
    }
  }
}

export function removeWechatCompanionBinding(
  wechat: Pick<WechatIM, 'updateCompanionBinding'>, update: () => void, isCurrent: () => boolean,
  check: () => void, options?: Parameters<WechatIM['updateCompanionBinding']>[1],
) {
  return wechat.updateCompanionBinding(() => { check(); update(); }, {
    ...options,
    cancelPendingIf: () => { check(); return isCurrent(); },
  });
}

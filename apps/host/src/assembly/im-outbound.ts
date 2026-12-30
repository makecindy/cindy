import { resolveLiziMcpSessionContext, type LiziMcpProvider } from '@cindy/mcps';
import {
  listTelegramKnownGroups,
  readOfficialTelegramLocalMessages,
} from '../../../desktop/src/main/hook-control/groupWindow.js';
import type { ImOutboundBridge } from '../../../desktop/src/main/hook-control/imOutboundBridge.js';
import type { HookControlManager } from '../../../desktop/src/main/hook-control/manager.js';
import type { SlackToolBridge } from '../../../desktop/src/main/hook-control/slackToolBridge.js';
import { readChannelToolScope } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { getImOrchestrator } from '../../../desktop/src/main/im/shared/orchestrator.js';
import { feishuOutboundPlacementOf } from '../../../desktop/src/main/mcp-integrations/feishuOutboundPlacementCore.js';
import {
  createImOutboundAdapter,
  type ImOutboundPersonalInstances,
} from '../../../desktop/src/main/mcp-integrations/imOutboundAdapters.js';
import {
  createImOutboundCallerAuthorizer,
  createImOutboundMcpServer,
  IM_OUTBOUND_CAPABILITY,
} from '../../../desktop/src/main/mcp-integrations/imOutboundMcpServer.js';
import type { PeerInbox } from '../../../desktop/src/main/peer-inbox/peerInboxCore.js';
import { createPeerOutbound } from '../../../desktop/src/main/peer-inbox/peerInboxOutboundCore.js';
import { createHostImChannelCaller, type HostImCallerPorts } from './im-channel-caller.js';

export interface HostOfficialImConnection {
  readonly manager: Pick<HookControlManager, 'getOfficialImAvailability' | 'callOfficialImTool'>;
  assertCurrent(): void;
}

export interface HostImOutboundPorts extends HostImCallerPorts {
  officialConnection(): HostOfficialImConnection | null;
  slackBridge(): SlackToolBridge | null;
  peerInbox(): PeerInbox | null;
  outboundFetch: typeof fetch;
}

function refuseOffline(): never {
  throw new Error('BOT_NOT_CONNECTED');
}

const idle = () => ({ kind: 'idle' as const });

const OFFLINE: ImOutboundPersonalInstances = {
  telegram: {
    botContextId: '', getStatus: idle, getOwnerUserId: () => '', getBotUsername: () => '',
    isKnownOwnMessage: () => false,
    sendOutboundMarkdown: refuseOffline, sendMedia: refuseOffline, sendOutboundPoll: refuseOffline,
    editOutboundMessage: refuseOffline, deleteOutboundMessage: refuseOffline,
    setOutboundReaction: refuseOffline, pinOutboundMessage: refuseOffline,
  },
  feishu: {
    getStatus: idle, getBotAppId: () => null, getOwnerOpenId: () => null,
    callApi: refuseOffline, getMessage: refuseOffline, getChatInfo: refuseOffline, listChatMembers: refuseOffline,
    fetchChatHistoryPage: refuseOffline, sendProactiveText: refuseOffline, sendFile: refuseOffline,
    patchMarkdownCard: refuseOffline, recallMessage: refuseOffline, addReactionStrict: refuseOffline,
    removeMessageReaction: refuseOffline, pinMessage: refuseOffline, unpinMessage: refuseOffline,
  },
  discord: { botContextId: '', getStatus: idle, getOwnerUserId: () => '', captureTools: refuseOffline },
  wecom: {
    getStatus: idle, getOwnerUserId: () => '',
    getConfigState: () => ({ status: idle(), botId: null, ownerUserId: null, lifecycleAnnouncement: false }),
    sendText: refuseOffline, sendMarkdownText: refuseOffline, sendFile: refuseOffline,
  },
  dingtalk: {
    getStatus: idle, getOwnerUserId: () => '', getPublicState: () => ({ status: idle(), appKey: null, hasSecret: false, ownerUserId: null }),
    sendText: refuseOffline, sendMarkdownText: refuseOffline, sendFile: refuseOffline,
  },
  wechat: { getStatus: idle, getMostRecentPeerId: async () => null, sendText: refuseOffline, sendFile: refuseOffline },
};

function liveIm<C extends keyof ImOutboundPersonalInstances>(channel: C): ImOutboundPersonalInstances[C] {
  const im: unknown = getImOrchestrator(channel)?.adapter.im;
  return im ? im as ImOutboundPersonalInstances[C] : OFFLINE[channel];
}

const personal: ImOutboundPersonalInstances = {
  get telegram() { return liveIm('telegram'); },
  get feishu() { return liveIm('feishu'); },
  get discord() { return liveIm('discord'); },
  get wecom() { return liveIm('wecom'); },
  get dingtalk() { return liveIm('dingtalk'); },
  get wechat() { return liveIm('wechat'); },
};

function officialBridgeOf(connection: HostOfficialImConnection | null): ImOutboundBridge | null {
  if (!connection) return null;
  const { manager, assertCurrent } = connection;
  const readLocal = async <T>(read: () => Promise<T[]>): Promise<T[]> => {
    assertCurrent();
    const rows = await read().catch(() => []);
    assertCurrent();
    return rows;
  };
  return {
    availability: () => manager.getOfficialImAvailability(),
    callTool: async (provider, tool, args) => {
      assertCurrent();
      return manager.callOfficialImTool(provider, tool, args);
    },
    listOfficialTelegramLocalGroups: principalId => readLocal(() => listTelegramKnownGroups(principalId)),
    readOfficialTelegramLocalMessages: args => readLocal(() => readOfficialTelegramLocalMessages(args)),
  };
}

export function createHostImOutboundProvider(ports: HostImOutboundPorts): LiziMcpProvider {
  const caller = createHostImChannelCaller(ports);
  const officialConnection = () => {
    try { return ports.officialConnection(); }
    catch { return null; }
  };
  const adapter = createImOutboundAdapter({
    personal,
    officialBridge: () => officialBridgeOf(officialConnection()),
    slackBridge: () => ports.slackBridge(),
    outboundFetch: ports.outboundFetch,
  });
  const authorizeCaller = createImOutboundCallerAuthorizer(caller.createImOutboundAuthorizerDeps({
    resolveFeishuPlacement: context => feishuOutboundPlacementOf(readChannelToolScope(context)),
  }));
  const peer = createPeerOutbound(() => ports.peerInbox());
  return {
    name: 'cindy_im',
    capability: IM_OUTBOUND_CAPABILITY,
    isEnabled: () => true,
    toClaudeSdkConfig: context => ({
      type: 'sdk',
      name: 'cindy_im',
      instance: createImOutboundMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(context),
        adapter,
        peer,
        authorizeCaller,
        authorizeFile: (current, file) => caller.authorizeSessionPath(current, file, 'cindy_im.send_file', 'read'),
      }),
    }),
  };
}

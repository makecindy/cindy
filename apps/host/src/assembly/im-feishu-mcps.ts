import type { BigIntStats } from 'node:fs';
import fs from 'node:fs/promises';
import type { FeishuIM } from '@cindy/im';
import {
  createFeishuBotMcpServer,
  resolveLiziMcpSessionContext,
  type FeishuBotLaneTransport,
  type FeishuBotMcpDeps,
  type FeishuBotSendFileResult,
  type LiziMcpProvider,
  type LiziMcpSessionContext,
} from '@cindy/mcps';
import { createIntegrationCache } from '../../../desktop/src/main/cindy-media/integrationCacheCore.js';
import { readOfficialGroupImage } from '../../../desktop/src/main/hook-control/groupImageBridge.js';
import { sendFeishuSessionNotification } from '../../../desktop/src/main/im/feishu/notificationOrigin.js';
import {
  companionFeishuConnection,
  hasConnectedFeishu,
  hasScheduledCardDelivery,
  isFeishuConnectionAttached,
  personalFeishuConnection,
} from '../../../desktop/src/main/im/feishu/personalCards.js';
import { readFeishuReplyFileScope, type FeishuToolTransport } from '../../../desktop/src/main/im/shared/channelToolScope.js';
import { readGroupHistoryImage } from '../../../desktop/src/main/im/shared/groupHistoryImages.js';
import { createLogger } from '../../../desktop/src/main/logger.js';
import { createPluginRegistry } from '../../../desktop/src/main/maker-host/plugins/index.js';
import { createFeishuTransportResolver } from '../../../desktop/src/main/mcp-integrations/feishuTransportRouting.js';
import { createGroupHistoryMcpServer } from '../../../desktop/src/main/mcp-integrations/groupHistoryMcpServer.js';
import { gateBuiltinMcpProviders } from '../../../desktop/src/main/mcp-integrations/provider-gate.js';
import { hasImChannelVendorOptions } from '../../../desktop/src/shared/botImConnection.js';
import { hostBlobStore, hostMediaIngest } from '../media-store.js';
import {
  HostImCallerError,
  SELF_ZONE_IM_CHANNEL_SOURCES,
  type HostImChannelCaller,
} from './im-channel-caller.js';
import { isOutsideWorkingDir } from './im-channel-mcps.js';

const NOT_CONNECTED = 'FEISHU_NOT_CONNECTED';

export interface HostFeishuMcpPorts {
  caller: HostImChannelCaller;
  interactiveCard(input: Parameters<NonNullable<FeishuBotMcpDeps['interactiveCard']>>[0], session: LiziMcpSessionContext): Promise<unknown>;
  personalIm?: () => FeishuIM | null;
  companionIm?: (botId: string, ownerOpenId?: string) => FeishuToolTransport | null;
  isAttached?: (im: FeishuToolTransport) => boolean;
  hasOfficialConnection?: () => boolean;
  getPluginRegistry?: typeof createPluginRegistry;
}

interface FeishuTarget {
  im: FeishuToolTransport;
  personal: FeishuIM | null;
  requesterIsOwner: boolean;
  assertCurrent(): void;
}

const callerCode = (error: unknown): string | null => error instanceof HostImCallerError ? error.code : null;

function withCallerCode<T>(run: () => T): T {
  try {
    return run();
  } catch (error) {
    const code = callerCode(error);
    throw code ? new Error(code) : error;
  }
}

function readFeishuChatId(ctx: LiziMcpSessionContext): string | null {
  const raw = ctx.vendorOptions?.feishuChatId;
  return typeof raw === 'string' && raw.length > 0 ? raw : null;
}

export function createHostFeishuMcpProviders(ports: HostFeishuMcpPorts): LiziMcpProvider[] {
  const { caller } = ports;
  const personalIm = ports.personalIm ?? personalFeishuConnection;
  const isAttached = ports.isAttached ?? isFeishuConnectionAttached;
  const log = createLogger('mcp/cindy_feishu_bot');
  const cache = createIntegrationCache({ blobStore: hostBlobStore, ingestMedia: hostMediaIngest.ingestMedia });

  const transportFor = createFeishuTransportResolver({
    readTurnScope: () => null,
    getCompanionTransport: ports.companionIm ?? companionFeishuConnection,
    get personalIm(): FeishuToolTransport {
      const im = personalIm();
      if (!im) throw new Error(NOT_CONNECTED);
      return im;
    },
  });

  const personalOf = (im: FeishuToolTransport): FeishuIM | null => {
    const personal = personalIm();
    return personal === im ? personal : null;
  };
  const captureLane = (ctx: LiziMcpSessionContext) => caller.captureActiveChannelScope(ctx, 'feishu');
  const laneTarget = ({ scope, assertCurrent }: NonNullable<ReturnType<typeof captureLane>>): FeishuTarget => ({
    im: scope.im, personal: personalOf(scope.im), requesterIsOwner: scope.requesterIsOwner, assertCurrent,
  });

  async function resolveTarget(ctx: LiziMcpSessionContext, ownerOpenId?: string): Promise<FeishuTarget> {
    const lane = captureLane(ctx);
    if (lane) {
      return laneTarget(lane);
    }
    const access = await caller.authorizePersonalCapability(ctx, 'outboundIm', { allowedSources: SELF_ZONE_IM_CHANNEL_SOURCES });
    const transport = await transportFor(ctx, ownerOpenId);
    const assertCurrent = () => {
      access.assertCurrent();
      transport.assertCurrent();
      if (!isAttached(transport.im)) throw new HostImCallerError('CALLER_CHANGED', 'Feishu connection changed.');
    };
    assertCurrent();
    return { im: transport.im, personal: personalOf(transport.im), requesterIsOwner: true, assertCurrent };
  }

  async function sendAuthorizedFile(
    ctx: LiziMcpSessionContext,
    target: Pick<FeishuTarget, 'im' | 'requesterIsOwner' | 'assertCurrent'>,
    to: string,
    absPath: string,
    displayName?: string,
  ): Promise<FeishuBotSendFileResult & { messageId?: string }> {
    if (ctx.remoteHostId) return { ok: false, reason: 'FILE_ACCESS_DENIED' };
    let realPath: string;
    let stat: BigIntStats;
    try {
      realPath = await fs.realpath(absPath);
      stat = await fs.stat(realPath, { bigint: true });
    } catch {
      return { ok: false, reason: 'NOT_FOUND' };
    }
    if (!stat.isFile()) return { ok: false, reason: 'FILE_ACCESS_DENIED' };
    if (await isOutsideWorkingDir(realPath, ctx.workingDir)) {
      if (!target.requesterIsOwner || !await caller.authorizeSessionPath(ctx, realPath, 'cindy_feishu_bot.send_file', 'read')) {
        return { ok: false, reason: 'FILE_ACCESS_DENIED' };
      }
    }
    target.assertCurrent();
    return target.im.sendFile(to, realPath, displayName, {
      assertCurrent: target.assertCurrent,
      expectedFileIdentity: { realPath, dev: stat.dev, ino: stat.ino },
    });
  }

  function laneTransport(ctx: LiziMcpSessionContext, target: FeishuTarget): FeishuBotLaneTransport {
    const { im } = target;
    const assertCurrent = () => withCallerCode(target.assertCurrent);
    const write = async <T>(run: () => Promise<T>): Promise<T> => {
      assertCurrent();
      return run();
    };
    const read = async <T>(run: () => Promise<T>): Promise<T> => {
      const value = await write(run);
      assertCurrent();
      return value;
    };
    return {
      getService: () => im.getService(),
      getBotAppId: () => im.getBotAppId(),
      sendText: (to, text) => write(() => im.sendText(to, text)),
      sendMarkdownText: (to, markdown) => write(() => im.sendMarkdownText(to, markdown)),
      replyText: (id, text) => write(() => im.replyText(id, text)),
      replyMarkdownText: (id, markdown) => write(() => im.replyMarkdownText(id, markdown)),
      sendFile: (to, absPath, displayName) => write(() => sendAuthorizedFile(ctx, { ...target, assertCurrent }, to, absPath, displayName)),
      reactToMessage: (id, emoji) => write(() => im.reactToMessage(id, emoji)),
      removeMessageReaction: (id, reaction) => write(() => im.removeMessageReaction(id, reaction)),
      getChatInfo: id => read(() => im.getChatInfo(id)),
      listChatMembers: (id, options) => read(() => im.listChatMembers(id, options)),
      getMessage: id => read(() => im.getMessage(id)),
      pinMessage: id => write(() => im.pinMessage(id)),
      unpinMessage: id => write(() => im.unpinMessage(id)),
      recallMessage: id => write(() => im.recallMessage(id)),
      callApi: request => (request.method === 'GET' ? read : write)(() => im.callApi(request)),
    };
  }

  const feishuProvider: LiziMcpProvider = {
    name: 'cindy_feishu_bot',
    isEnabled: ctx => caller.isHostCurrent() && (
      hasConnectedFeishu()
      || ports.hasOfficialConnection?.() === true
      || hasImChannelVendorOptions(ctx.vendorOptions, 'feishu')
      || ((ctx.agentKind === 'codex' || ctx.agentKind === 'pi') && !ctx.workingDir)
    ),
    toClaudeSdkConfig: ctx => {
      const current = () => resolveLiziMcpSessionContext(ctx);
      const source = ctx.vendorOptions?.source;
      return {
        type: 'sdk',
        name: 'cindy_feishu_bot',
        instance: createFeishuBotMcpServer({
          ...(typeof source === 'string' && source ? { sessionSource: source } : {}),
          interactiveCard: input => ports.interactiveCard(input, current()),
          hasScheduledCardDelivery: () => caller.isHostCurrent() && hasScheduledCardDelivery(current()),
          getLaneScope: () => {
            const session = current();
            const lane = withCallerCode(() => captureLane(session));
            if (!lane) return null;
            const { scope } = lane;
            return {
              im: laneTransport(session, laneTarget(lane)),
              laneUserId: scope.laneUserId,
              chatId: scope.chatId,
              threadId: scope.threadId,
              chatKind: scope.chatKind,
              requesterIsOwner: scope.requesterIsOwner,
              triggerMessageId: scope.triggerMessageId,
              companion: scope.companion,
              ...(session.workingDir ? { workingDir: session.workingDir } : {}),
            };
          },
          getReplyFileScope: () => {
            const session = current();
            const reply = readFeishuReplyFileScope(session);
            if (!reply) return null;
            const assertCurrent = withCallerCode(() => caller.captureActiveScopeGuard(session, 'feishu'));
            return {
              async sendFile(file, displayName) {
                withCallerCode(assertCurrent);
                return reply.sendFile(file, displayName);
              },
            };
          },
          getChatId: async () => {
            const session = current();
            const chatId = readFeishuChatId(session);
            try {
              const lane = captureLane(session);
              if (lane && !lane.scope.requesterIsOwner) return lane.scope.laneUserId;
              const target = await resolveTarget(session, chatId ?? undefined);
              return chatId ?? target.im.getOwnerOpenId();
            } catch (error) {
              if (error instanceof Error && error.message === NOT_CONNECTED) return null;
              return withCallerCode(() => { throw error; });
            }
          },
          sendFile: async (chatId, absPath, displayName) => {
            const session = current();
            try {
              return await sendAuthorizedFile(session, await resolveTarget(session, chatId), chatId, absPath, displayName);
            } catch (error) {
              const code = callerCode(error);
              if (!code) log.warn('sendFile failed target=...%s', chatId.slice(-8));
              return { ok: false, reason: code ?? 'SEND_FAIL' };
            }
          },
          sendMessage: async (chatId, markdown) => {
            const session = current();
            try {
              const target = await resolveTarget(session, chatId);
              target.assertCurrent();
              if (target.personal && session.sessionId && !readFeishuChatId(session) && chatId === target.personal.getOwnerOpenId()) {
                const { messageId, sessionLinked } = await sendFeishuSessionNotification(target.personal, session.sessionId, markdown);
                return { ok: true, messageId, sessionLinked };
              }
              const { messageId } = await target.im.sendMarkdownText(chatId, markdown);
              return { ok: true, messageId };
            } catch (error) {
              const code = callerCode(error);
              if (!code) log.warn('sendMessage failed target=...%s', chatId.slice(-8));
              return { ok: false, reason: code ?? 'SEND_FAIL' };
            }
          },
          logger: log,
        }),
      };
    },
  };

  const historyProvider: LiziMcpProvider = {
    name: 'cindy_group_history',
    isEnabled: () => true,
    toClaudeSdkConfig: ctx => ({
      type: 'sdk',
      name: 'cindy_group_history',
      instance: createGroupHistoryMcpServer({
        getSessionContext: () => resolveLiziMcpSessionContext(ctx),
        captureScopeGuard: context => caller.captureActiveScopeGuard(context),
        readImage: args => readGroupHistoryImage({ ...cache, resolveSafe: hostBlobStore.resolveSafe, readOfficialGroupImage }, args),
      }),
    }),
  };

  return [...gateBuiltinMcpProviders([feishuProvider], ports.getPluginRegistry ?? createPluginRegistry), historyProvider];
}

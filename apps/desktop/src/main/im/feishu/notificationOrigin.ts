import { readChannelReplyInput } from '../shared/replyInput';
import { and, eq, isNull } from 'drizzle-orm';
import type { FeishuIM, IMMessageEvent } from '@cindy/im';
import { getDbClient } from '../../localDb/client/current';
import { botProfiles, botSessionLinks, imNotificationOrigins, sessions } from '../../localDb/schema';
import type { ImMessageSource } from '../../../shared/imMessageSource';
import { createLogger } from '../../logger';
import { isOfficialCompanionRouteKey } from '../../hook-control/officialCompanionLane';
import { feishuLaneFromRoute, isFeishuPrivateTopic } from '../shared/imBotBindingRoute';
import { bindingStore } from '../binding';
import { isFeishuDirectRoot } from '../bindingSnapshot';
import {
  captureImAccountGeneration,
  isImAccountGenerationCurrent,
  ImAccountScopeClosedError,
  runInImAccountGeneration,
} from '../accountBoundary';

const log = createLogger('im:feishu:notification');
const sending = new Map<string, Set<Promise<unknown>>>();

export async function hasFeishuOutputAssociation(
  sessionId: string, { includeNotifications = false }: { includeNotifications?: boolean } = {},
): Promise<boolean> {
  const generation = captureImAccountGeneration();
  if (generation === null) throw new ImAccountScopeClosedError();
  const db = getDbClient();
  const [row] = await db.drizzle.select({ source: sessions.source }).from(sessions)
    .where(eq(sessions.id, sessionId)).limit(1);
  const [notification] = includeNotifications ? await db.drizzle.select({ sessionId: imNotificationOrigins.sessionId }).from(imNotificationOrigins)
    .where(and(eq(imNotificationOrigins.channel, 'feishu'), eq(imNotificationOrigins.sessionId, sessionId))).limit(1) : [];
  const links = await db.drizzle.select({ routeKey: botSessionLinks.routeKey }).from(botSessionLinks)
    .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, 'channel'), isNull(botSessionLinks.archivedAt))).limit(8);
  if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
  return row?.source === 'feishu' || !!notification || links.some(
    link => link.routeKey?.startsWith('im:feishu:') && !isOfficialCompanionRouteKey(link.routeKey, 'feishu'),
  );
}

export async function readFeishuReplyInput(sessionId: string, clientId: string): Promise<ImMessageSource | null> {
  const input = await readChannelReplyInput(sessionId, clientId);
  return input?.im === 'feishu' || input?.im === 'lark' ? input : null;
}

export async function resolveFeishuReplyInput(
  im: FeishuIM, sessionId: string, input: ImMessageSource, companionBotId?: string,
): Promise<{ userId: string; scopeKey: string } | null> {
  const source = input.feishuReply;
  if (!source || typeof source.scopeKey !== 'string' || source.ownerId !== im.getOwnerOpenId() ||
      im.getStatus().kind !== 'connected' || source.botContextId !== im.getBotAppId()) return null;
  const scope = /^feishu-topic:(om_[A-Za-z0-9_-]+):(omt_[A-Za-z0-9_-]+):(oc_[A-Za-z0-9_-]+)$/.exec(source.scopeKey);
  if (!isFeishuPrivateTopic(source.scopeKey)) return null;
  const generation = captureImAccountGeneration();
  if (generation === null) throw new ImAccountScopeClosedError();
  const [row] = await getDbClient().drizzle.select({
    workingDir: sessions.workingDir, status: sessions.status, orcaRole: sessions.orcaRole,
    source: sessions.source, feishuBotAppId: sessions.feishuBotAppId,
    feishuOpenId: sessions.feishuOpenId, imUserId: sessions.imUserId,
  }).from(sessions).where(eq(sessions.id, sessionId)).limit(1);
  if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
  if (!row?.workingDir || row.status !== 'active' || row.orcaRole === 'worker') return null;
  let ordinaryTopic = false;
  const directRoot = isFeishuDirectRoot('feishu', source.ownerId, source.scopeKey);
  const binding = directRoot && row.source !== 'bot' ? bindingStore.findByTarget(sessionId) : null;
  const directRootBinding = !!binding && binding.channel === 'feishu' &&
    binding.botContextId === source.botContextId &&
    binding.userId === source.ownerId && !binding.scopeKey;
  if (!directRootBinding) {
    if (companionBotId) {
      const [link] = await getDbClient().drizzle.select({ botId: botSessionLinks.botId, role: botSessionLinks.role, routeKey: botSessionLinks.routeKey }).from(botSessionLinks)
        .innerJoin(botProfiles, eq(botProfiles.id, botSessionLinks.botId))
        .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.botId, companionBotId),
          isNull(botSessionLinks.archivedAt), eq(botProfiles.status, 'active'))).limit(1);
      if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
      if (!link || link.botId !== companionBotId) return null;
      ordinaryTopic = link.role === 'channel' && !!link.routeKey &&
        feishuLaneFromRoute(source.botContextId, link.routeKey, source.ownerId) === source.scopeKey;
    } else {
      ordinaryTopic = !binding && row.source === 'feishu' && row.feishuBotAppId === source.botContextId &&
        row.feishuOpenId === source.scopeKey && row.imUserId === source.ownerId;
    }
  }
  if (!isImAccountGenerationCurrent(generation) || im.getStatus().kind !== 'connected' ||
      im.getBotAppId() !== source.botContextId || im.getOwnerOpenId() !== source.ownerId) {
    throw new ImAccountScopeClosedError();
  }
  if (directRootBinding || ordinaryTopic) return { userId: source.ownerId, scopeKey: source.scopeKey };
  if (!scope) return null;
  const target = await resolveFeishuNotificationReply(im, {
    senderId: source.ownerId, contextId: source.botContextId, chatId: scope[3]!,
    replyThread: { rootMessageId: scope[1]!, threadId: scope[2]! },
  } as IMMessageEvent);
  return target === sessionId ? { userId: source.ownerId, scopeKey: source.scopeKey } : null;
}

function sendingKey(generation: number, appId: string, userId: string): string {
  return JSON.stringify([generation, appId, userId]);
}

export function sendFeishuSessionNotification(
  im: FeishuIM, sessionId: string, text: string,
): Promise<{ messageId: string; chatId?: string; sessionLinked: boolean }> {
  const generation = captureImAccountGeneration();
  const status = im.getStatus();
  const userId = im.getOwnerOpenId();
  if (generation === null || status.kind !== 'connected' || !userId) {
    return Promise.reject(new Error('Feishu notification channel is not ready'));
  }
  const db = getDbClient();
  const key = sendingKey(generation, status.appId, userId);
  const operation = runInImAccountGeneration(generation, async () => {
    const current = im.getStatus();
    if (current.kind !== 'connected' || current.appId !== status.appId || im.getOwnerOpenId() !== userId) {
      throw new ImAccountScopeClosedError();
    }
    const receipt = await im.sendNotification(userId, text);
    try {
      if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
      if (!receipt.chatId) throw new Error('Notification receipt has no chat id');
      await db.drizzle.insert(imNotificationOrigins).values({
        channel: 'feishu',
        botContextId: status.appId,
        userId,
        messageId: receipt.messageId,
        chatId: receipt.chatId,
        sessionId,
        createdAt: Date.now(),
      });
    } catch {
      log.error('notification sent but session link persistence failed', { message: receipt.messageId.slice(-8) });
      return { ...receipt, sessionLinked: false };
    }
    log.info('notification linked', { message: receipt.messageId.slice(-8), session: sessionId.slice(-8) });
    return { ...receipt, sessionLinked: true };
  });
  const pending = sending.get(key) ?? new Set<Promise<unknown>>();
  sending.set(key, pending);
  pending.add(operation);
  const remove = () => {
    pending.delete(operation);
    if (!pending.size) sending.delete(key);
  };
  void operation.then(remove, remove);
  return operation;
}

export async function resolveFeishuNotificationReply(im: FeishuIM, event: IMMessageEvent): Promise<string | null> {
  if (!event.replyThread || event.speaker || event.senderId !== im.getOwnerOpenId()) return null;
  const status = im.getStatus();
  if (status.kind !== 'connected' || status.appId !== event.contextId) return null;
  const generation = captureImAccountGeneration();
  if (generation === null) throw new ImAccountScopeClosedError();
  const db = getDbClient();
  const readOrigin = async () => {
    if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
    const [origin] = await db.drizzle.select({ sessionId: imNotificationOrigins.sessionId })
      .from(imNotificationOrigins).where(and(
        eq(imNotificationOrigins.channel, 'feishu'),
        eq(imNotificationOrigins.botContextId, event.contextId),
        eq(imNotificationOrigins.userId, event.senderId),
        eq(imNotificationOrigins.messageId, event.replyThread!.rootMessageId),
        eq(imNotificationOrigins.chatId, event.chatId),
      )).limit(1);
    if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
    return origin;
  };
  const pending = new Set(sending.get(sendingKey(generation, status.appId, event.senderId)));
  let origin = await readOrigin();
  if (!origin && pending.size) {
    const remaining = new Map([...pending].map((operation) => [
      operation, operation.then(() => ({ operation }), () => ({ operation })),
    ]));
    let timer: ReturnType<typeof setTimeout> | undefined;
    const timeout = new Promise<null>((resolve) => {
      timer = setTimeout(() => resolve(null), 10_000);
    });
    try {
      while (!origin && remaining.size) {
        const settled = await Promise.race([...remaining.values(), timeout]);
        origin = await readOrigin();
        if (settled === null) break;
        remaining.delete(settled.operation);
      }
    } finally {
      if (timer) clearTimeout(timer);
    }
  }
  if (!origin) return null;
  const [row] = await db.drizzle.select({ workingDir: sessions.workingDir, status: sessions.status, orcaRole: sessions.orcaRole }).from(sessions).where(eq(sessions.id, origin.sessionId)).limit(1);
  if (!isImAccountGenerationCurrent(generation)) throw new ImAccountScopeClosedError();
  const current = im.getStatus();
  if (current.kind !== 'connected' || current.appId !== event.contextId || im.getOwnerOpenId() !== event.senderId) {
    throw new ImAccountScopeClosedError();
  }
  if (!row?.workingDir || row.status === 'deleted' || row.status === 'archived' || row.orcaRole === 'worker') {
    throw new Error('Notification target session is unavailable');
  }
  log.info('notification reply resolved', { root: event.replyThread.rootMessageId.slice(-8), session: origin.sessionId.slice(-8) });
  return origin.sessionId;
}

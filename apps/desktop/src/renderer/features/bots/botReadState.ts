import { getDataOwnerGeneration, isDataOwnerGenerationCurrent, isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import type { BotGroupSummary } from '../../../shared/botGroupChat';
import type { BotGroupExecutionFailureView, BotGroupMessageView } from '@cindy/maker-shared/botGroupChat';
import { GROUP_FAILURE_READ_PREFIX, groupFailureReadKey } from '@cindy/maker-shared/teammate-status';
import { botReadStateProjection, localBotReadIdentity } from './botReadStateSync';
import { startBotReadStateSync as startLocalReadSync, getBotReadStateSyncStatus } from './botReadStateSync';
export { getBotReadStateSyncStatus };


type HostReadState = { ownerId: string | null; positions: Record<string, number>; acknowledgedPositions?: Record<string, number> };
type HostReadApi = NonNullable<Window['electronAPI']['localDb']['bots']['readState']>;
let hostOwner = getDataOwnerGeneration();
let hostOff: (() => void) | undefined;
let projectionOff: (() => void) | undefined;
let hostUsers = 0;
let seededHost = false;
const hostApi = (): HostReadApi | undefined => window.electronAPI?.localDb?.bots?.readState;
function applyHostState(state: HostReadState | undefined): void {
  if (!state || state.ownerId !== hostOwner.dataOwnerId || !isDataOwnerGenerationCurrent(hostOwner)) return;
  for (const [key, at] of Object.entries(state.acknowledgedPositions ?? state.positions)) {
    if (key.startsWith(GROUP_FAILURE_READ_PREFIX)) continue;
    if (Number.isSafeInteger(at) && at > 0) botReadStateProjection.ack(localBotReadIdentity(key), at);
  }
}
function reportToHost(body: { mark?: Record<string, number>; seed?: Record<string, number> }): void {
  const api = hostApi(); const requestOwner = getDataOwnerGeneration();
  if (!api || !requestOwner.dataOwnerId) return;
  void api.update({ ownerId: requestOwner.dataOwnerId, ...body }).then(state => {
    if (isDataOwnerGenerationCurrent(requestOwner)) applyHostState(state);
  }, () => undefined);
}
function reportSeedsToHost(ids: readonly string[]): void {
  if (getBotReadStateSyncStatus().phase !== 'ready') return;
  const positions = botReadStateProjection.localMap();
  const seed = Object.fromEntries(ids.filter(id => Object.hasOwn(positions, id)).map(id => [id, positions[id]]));
  if (Object.keys(seed).length) reportToHost({ seed });
}
function bindHost(): void {
  const current = getDataOwnerGeneration();
  if (!isDataOwnerGenerationCurrent(hostOwner)) {
    hostOff?.(); hostOff = undefined; seededHost = false; hostOwner = current;
  }
  if (hostUsers === 0) return;
  const api = hostApi();
  if (!api || !current.dataOwnerId) return;
  if (!hostOff) {
    hostOff = api.onChanged((payload, stamp) => {
      if (isDataOwnerPushCurrent(stamp)) applyHostState(payload as HostReadState);
    });
    const requestOwner = current;
    void api.get().then(state => {
      if (isDataOwnerGenerationCurrent(requestOwner)) applyHostState(state);
    }, () => undefined);
  }
  if (!seededHost && getBotReadStateSyncStatus().phase === 'ready') {
    seededHost = true;
    reportToHost({ seed: botReadStateProjection.localMap() });
  }
}
export function startBotReadStateSync(): () => void {
  const stop = startLocalReadSync();
  if (hostUsers++ === 0) projectionOff = botReadStateProjection.subscribe(bindHost);
  bindHost();
  let stopped = false;
  return () => {
    if (stopped) return;
    stopped = true;
    stop();
    if (hostUsers > 0 && --hostUsers === 0) {
      hostOff?.(); hostOff = undefined; projectionOff?.(); projectionOff = undefined; seededHost = false;
    }
  };
}

export function setBotReadStateOwner(ownerId: string | null): void {
  void ownerId;
  botReadStateProjection.ensureOwner();
  bindHost();
}
export const getBotLastReadAtMap = () => botReadStateProjection.localMap();
export const getBotLastReadAt = (botId: string): number | null => botReadStateProjection.read(localBotReadIdentity(botId)) ?? null;

export function markBotRead(botId: string, at: number = Date.now()): boolean {
  if (!botId || !Number.isFinite(at) || at <= 0) return false;
  const changed = botReadStateProjection.ack(localBotReadIdentity(botId), Math.floor(at));
  reportToHost({ mark: { [botId]: Math.floor(at) } });
  return changed;
}

export function acknowledgeGroupFailures(groupId: string, messages: readonly BotGroupMessageView[], failures: readonly BotGroupExecutionFailureView[]): void {
  const visible = new Set(messages.filter(message => !message.deleted).map(message => message.id));
  const mark = Object.fromEntries(failures.flatMap(failure => visible.has(failure.sourceMessageId)
    && Number.isSafeInteger(failure.updatedAt) && failure.updatedAt! > 0
    ? [[groupFailureReadKey(groupId, failure.executionId, failure.epoch), failure.updatedAt!]] : []));
  if (Object.keys(mark).length) reportToHost({ mark });
}
export function seedMissingBotReadState(botIds: readonly string[], at: number = Date.now()): boolean {
  if (!Number.isFinite(at) || at <= 0) return false;
  let changed = false;
  for (const id of botIds) if (id) changed = botReadStateProjection.seed(localBotReadIdentity(id), Math.floor(at)) || changed;
  reportSeedsToHost(botIds);
  return changed;
}
export function pruneBotReadState(botIds: readonly string[]): boolean { void botIds; return false; }
export const subscribeBotReadState = (listener: () => void): (() => void) => botReadStateProjection.subscribe(listener);
export const resetBotReadStateForTests = () => {
  hostOff?.(); hostOff = undefined; projectionOff?.(); projectionOff = undefined; hostUsers = 0; seededHost = false;
  hostOwner = getDataOwnerGeneration();
  botReadStateProjection.reset();
};

export const getRemoteBotReadAt = (deviceId: string, botId: string): number | undefined =>
  botReadStateProjection.read({ kind: 'remote-bot', deviceId, botId });
export function seedRemoteBotReadState(deviceId: string, botId: string, at: number): void {
  botReadStateProjection.seed({ kind: 'remote-bot', deviceId, botId }, at);
}
export function acknowledgeRemoteBotRead(deviceId: string, botId: string, at: number): void {
  botReadStateProjection.ack({ kind: 'remote-bot', deviceId, botId }, at);
}

export const botGroupReadKey = (groupId: string) => `group:${groupId}`;
type GroupReadSummary = Pick<BotGroupSummary, 'id' | 'lastReplyAt'> & Partial<Pick<BotGroupSummary, 'lastMessage' | 'serverUnread'>> & {
  incomingMessageTimes?: readonly string[];
};

function latestGroupReplyAt(group: GroupReadSummary): number {
  const last = group.lastMessage;
  return Math.max(group.lastReplyAt ?? 0,
    last && last.authorKind !== 'system' && (last.authorKind === 'bot' || last.isSelf === false) ? last.createdAt : 0);
}

export function botGroupUnreadCount(group: GroupReadSummary): number {
  if (group.serverUnread) return group.serverUnread.count;
  const readAt = getBotLastReadAt(botGroupReadKey(group.id));
  if (readAt === null) return 0;
  const latestUnread = latestGroupReplyAt(group) > readAt ? 1 : 0;
  const times = group.incomingMessageTimes;
  if (!Array.isArray(times)) return latestUnread;
  let count = 0;
  for (const time of times) {
    const at = Date.parse(time);
    if (Number.isFinite(at) && at > readAt) count += 1;
  }
  return Math.max(count, latestUnread);
}

export function isBotGroupUnread(group: GroupReadSummary): boolean {
  return botGroupUnreadCount(group) > 0;
}
export function seedBotGroupReadState(groups: readonly GroupReadSummary[]): void {
  for (const group of groups) {
    botReadStateProjection.seed(localBotReadIdentity(botGroupReadKey(group.id)), Math.max(1, latestGroupReplyAt(group)));
  }
  reportSeedsToHost(groups.map(group => botGroupReadKey(group.id)));
}

export const botDmThreadReadKey = (threadSessionId: string) => `thread:${threadSessionId}`;

export function isBotDmThreadUnread(thread: { sessionId: string; lastAssistantAt: number | null }): boolean {
  if (thread.lastAssistantAt === null) return false;
  const readAt = getBotLastReadAt(botDmThreadReadKey(thread.sessionId));
  return readAt === null || thread.lastAssistantAt > readAt;
}

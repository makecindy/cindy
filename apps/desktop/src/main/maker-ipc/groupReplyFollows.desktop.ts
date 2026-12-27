import { and, eq, isNull } from 'drizzle-orm';
import type { GroupToolOutcome } from '@cindy/mcps';
import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { tryGetDbClient } from '../localDb/client/current.js';
import { botSessionLinks, sessions } from '../localDb/schema.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import type { GroupChatAgentService } from './chatServerAgentTools.js';
import {
  createGroupReplyFollows,
  GROUP_REPLY_FOLLOW_MAX_RECORDS,
  type GroupReplyFollowDelivery,
  type GroupReplyFollowDeliveryResult,
  type GroupMessageHint,
  type GroupReplyFollowPort,
  type GroupReplyFollowRecord,
  type GroupReplyFollows,
} from './groupReplyFollows.js';
import { runTaskActionRequest } from './taskActionAuthorization.js';

const log = createLogger('group-reply-follows');

interface GroupReplyFollowHost {
  agentTools(): GroupChatAgentService | null | undefined;
  deliver(input: GroupReplyFollowDelivery): Promise<GroupReplyFollowDeliveryResult>;
}

let host: GroupReplyFollowHost | null = null;
let active: { scope: string; follows: GroupReplyFollows } | null = null;

const isText = (value: unknown): value is string => typeof value === 'string' && value.length > 0;
const isSeq = (value: unknown): value is string => typeof value === 'string' && /^\d+$/.test(value);

function isRecord(value: unknown): value is GroupReplyFollowRecord {
  const record = value as Partial<GroupReplyFollowRecord> | null;
  return !!record && isText(record.sessionId) && isText(record.groupId) && isText(record.groupName)
    && isText(record.questionMessageId) && isText(record.askerActorId) && isSeq(record.threadSeq) && isSeq(record.mainSeq)
    && Number.isFinite(record.createdAt) && Number.isFinite(record.expiresAt) && Number.isInteger(record.deliveries);
}

function createStore() {
  return createOverrideSettingsFile<{ records: GroupReplyFollowRecord[] }>({
    filePath: () => ownerScopedUserDataPath('group-reply-follows.json'),
    scopeKey: () => activeOwnerScopeKey(),
    label: 'group-reply-follows',
    defaults: { records: [] },
    maxBytes: 512 * 1024,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
    log,
    normalize(raw) {
      const records = (raw as { records?: unknown }).records;
      if (!Array.isArray(records)) throw new Error('Invalid group reply follow-ups');
      return { records: records.filter(isRecord).slice(-GROUP_REPLY_FOLLOW_MAX_RECORDS) };
    },
  });
}

function follows(): GroupReplyFollows | null {
  if (!host || isAppSessionBoundaryPending()) return null;
  const scope = activeOwnerScopeKey();
  if (scope.includes(':none:')) return null;
  if (active?.scope === scope) return active.follows;
  active?.follows.dispose();
  const store = createStore();
  const unavailable: GroupToolOutcome = { ok: false, errorCode: 'CHAT_UNAVAILABLE', message: 'Group chat is not ready.' };
  const created = createGroupReplyFollows({
    load: () => store.read().records,
    async targetActive(sessionId) {
      const db = tryGetDbClient();
      if (!db) return undefined;
      const [row] = await db.drizzle
        .select({ status: sessions.status, remoteHostId: sessions.remoteHostId })
        .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      return row?.status === 'active' && !row.remoteHostId;
    },
    save: records => store.writePatch({ records }),
    readMessages: input => runTaskActionRequest(async () => (await host?.agentTools()?.readMessages(input)) ?? unavailable),
    deliver: input => host ? host.deliver(input) : Promise.resolve('retry'),
    current: () => !isAppSessionBoundaryPending() && activeOwnerScopeKey() === scope,
    log,
  });
  active = { scope, follows: created };
  return created;
}

export function configureGroupReplyFollows(next: GroupReplyFollowHost): void {
  host = next;
}

export function notifyGroupReplyFollows(groupId: string, messages: ReadonlyArray<GroupMessageHint>, current: () => boolean): void {
  if (current()) follows()?.notifyGroup(groupId, messages);
}

export function resumeGroupReplyFollows(current: () => boolean): void {
  if (current()) follows()?.resumeAll();
}

export function disposeGroupReplyFollows(): void {
  active?.follows.dispose();
  active = null;
}

export const groupReplyFollowPort: GroupReplyFollowPort = {
  async refusal(sessionId) {
    if (!follows()) return '跟进群回复暂不可用。';
    const db = tryGetDbClient();
    if (!db) return '跟进群回复暂不可用。';
    const [row] = await db.drizzle
      .select({ status: sessions.status, remoteHostId: sessions.remoteHostId })
      .from(sessions).where(eq(sessions.id, sessionId)).limit(1);
    if (!row || row.status !== 'active' || row.remoteHostId) return '只有本机进行中的普通任务可以跟进群回复。';
    const [lane] = await db.drizzle
      .select({ role: botSessionLinks.role })
      .from(botSessionLinks)
      .where(and(eq(botSessionLinks.sessionId, sessionId), eq(botSessionLinks.role, 'group'), isNull(botSessionLinks.archivedAt)))
      .limit(1);
    return lane ? '群内会话已经在群里，回复会直接到达，无需跟进。' : null;
  },
  start(input) {
    const current = follows();
    if (!current) throw new Error('GROUP_REPLY_FOLLOW_UNAVAILABLE');
    return current.follow(input);
  },
};

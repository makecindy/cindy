import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { z } from 'zod';
import { isOwnBotGroupFailure, latestRelevantBotGroupFailureAt, teammateChatActivity } from '@cindy/maker-shared/teammate-status';
import { getActiveAppSession, LOCAL_DATA_OWNER_ID } from '../appSessionState.js';
import { isUiMockDataEnabled } from '../localDb/uiMockSeed.js';
import type { BotGroupDetail, BotGroupMessageView, ChatServerApi } from '../../shared/botGroupChat.js';
import type { BotGroupChatService, BotGroupChatServiceDeps } from './botGroupChatService.js';

const groupId = 'ui-mock-group-alert';
const planId = 'ui-mock-group-alert-plan';
const selfActorId = 'ui-mock-self';
const peerActorId = 'ui-mock-peer';
const input = z.object({ status: z.enum(['waiting', 'stopped']), newFailure: z.boolean().default(false),
  peerFailure: z.boolean().default(false),
  pending: z.boolean().default(false), composer: z.boolean().default(false) });
type Input = z.infer<typeof input>;
const at = Date.parse('2026-10-03T00:00:00Z');

function read() {
  if (app.isPackaged || !isUiMockDataEnabled() || process.env.XDT_ISOLATED !== '1'
    || getActiveAppSession().dataOwnerId !== LOCAL_DATA_OWNER_ID) return undefined;
  const file = path.join(app.getPath('userData'), 'ui-mock', 'group-alert.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return { file, raw, data: input.parse(JSON.parse(raw)) };
  } catch { return undefined; }
}

function mockFailureData(data: Input) {
  const plans = [{ id: planId, status: data.status, creator_id: selfActorId }];
  const executions = [{ status: 'failed', plan_id: planId, bot_id: 'ui-mock-member', requester_id: selfActorId, updated_at: new Date(at + 1000).toISOString() },
    ...(data.newFailure ? [{ status: 'failed', bot_id: 'ui-mock-member', requester_id: selfActorId, updated_at: new Date(at + 2000).toISOString() }] : []),
    ...(data.peerFailure ? [{ status: 'failed', bot_id: 'ui-mock-peer-member', requester_id: peerActorId, updated_at: new Date(at + 3000).toISOString() }] : []),
    ...(data.pending ? [{ status: 'needs_input', bot_id: 'ui-mock-member', requester_id: selfActorId }] : [])];
  const isOwnFailure = ({ botId, requesterId, maskOwnerId }: { botId?: string; requesterId?: string; maskOwnerId?: string }) =>
    isOwnBotGroupFailure(
      botId === 'ui-mock-member' ? { assistant: false, isOwned: true }
        : botId === 'ui-mock-peer-member' ? { assistant: false, isOwned: false } : undefined,
      { isSelfRequested: requesterId === selfActorId, maskOwnerId, selfId: selfActorId },
    );
  return { plans, executions, isOwnFailure };
}

function detail(data: Input, errorReadAt = 0): BotGroupDetail {
  const steps = [{ position: 0, botId: 'ui-mock-member', botName: 'Nova', task: '整理检查结果', status: 'failed' as const },
    { position: 1, botId: 'ui-mock-member', botName: 'Nova', task: '复核结果', status: 'pending' as const }];
  const plans = [{ id: planId, status: data.status, organizerBotId: 'ui-mock-member', organizerName: 'Nova',
    steps, currentStep: 0, workDir: null, branch: null, kind: 'work' as const, canManage: true, canAdd: false,
    createdAt: at, updatedAt: at + 1000 }];
  const { executions, plans: activityPlans, isOwnFailure } = mockFailureData(data);
  const latestFailureAt = latestRelevantBotGroupFailureAt({ executions, plans: activityPlans, lastMessageAt: at, isOwnFailure });
  const members = [
    { botId: 'ui-mock-member', name: 'Nova', avatar: '🧭', avatarColor: 'violet', status: 'active' as const, isOwned: true },
    ...(data.peerFailure ? [{ botId: 'ui-mock-peer-member', name: 'Echo', avatar: '🛰️', avatarColor: 'blue', status: 'active' as const, isOwned: false }] : []),
  ];
  return { id: groupId, name: '群告警验收', serverBacked: true, singleSpeaker: true,
    replyMode: 'all', speakingMode: 'auto', organizerBotId: 'ui-mock-member', projectDir: null,
    members,
    serverUnread: { count: 0, mentioned: false },
    teammateActivity: teammateChatActivity({ executions, plans: activityPlans, lastMessageAt: at, lastReadAt: errorReadAt, isOwnFailure }),
    ...(latestFailureAt > errorReadAt ? { latestFailureAt } : {}),
    lastMessage: { authorKind: 'bot', authorName: 'Nova', preview: '检查步骤失败，等待处理。', createdAt: at },
    lastReplyAt: at, speakingBotIds: [], planningBotId: null,
    openPlan: data.status === 'waiting' ? { id: planId, status: 'waiting', kind: 'work', currentStep: 0,
      stepCount: 2, currentBotName: 'Nova', currentStepStatus: 'failed' } : null,
    createdAt: at, updatedAt: at + 1000, round: { status: 'idle', speakers: [], canContinue: false, canStop: false },
    hasMoreBefore: false, plans,
    messages: [{ id: 'ui-mock-plan-card', sequence: 1, kind: 'plan', authorKind: 'bot',
      authorBotId: 'ui-mock-member', authorName: 'Nova', content: '检查步骤失败，等待处理。',
      mentions: { all: false, botIds: [] }, noticeCode: null, planId, files: [], attachments: [], createdAt: at }],
  };
}

export function withBotGroupUiMock(service: BotGroupChatService, deps: BotGroupChatServiceDeps): BotGroupChatService {
  const changed = () => deps.onChanged?.({ groupId, change: 'plan' }, deps.captureOwnerScope?.());
  const sent = new Map<string, BotGroupMessageView>();
  let readState: { raw: string; errorReadAt: number } | null = null;
  const currentErrorReadAt = (raw: string) => (readState?.raw === raw ? readState.errorReadAt : 0);
  const project = (fixture: { raw: string; data: Input }): BotGroupDetail => {
    const base = detail(fixture.data, currentErrorReadAt(fixture.raw));
    return { ...base, messages: [
      ...base.messages, ...[...sent.values()].filter(message => !message.threadRootId),
    ] };
  };
  const accept = (request: { clientId: string; text: string; rootId?: string }) => {
    const previous = sent.get(request.clientId);
    if (previous) return { ok: true as const, messageId: previous.id };
    const message: BotGroupMessageView = { id: request.clientId, sequence: sent.size + 2,
      kind: 'message', authorKind: 'user', authorBotId: null, authorName: 'UI tester', isSelf: true,
      content: request.text, mentions: { all: false, botIds: [] }, noticeCode: null, planId: null,
      files: [], attachments: [], createdAt: Date.now(), threadRootId: request.rootId ?? null };
    sent.set(request.clientId, message);
    if (request.rootId) {
      const root = [...sent.values()].find(value => value.id === request.rootId);
      if (root) root.replyCount = (root.replyCount ?? 0) + 1;
    }
    deps.onChanged?.({ groupId, change: 'messages' }, deps.captureOwnerScope?.());
    return { ok: true as const, messageId: message.id };
  };
  return {
    ...service,
    sendMessage: async (request, origin) => {
      const value = z.object({ groupId: z.literal(groupId), clientId: z.string().uuid(), text: z.string() }).safeParse(request);
      return value.success && read()?.data.composer ? accept(value.data) : service.sendMessage(request, origin);
    },
    get chatServer(): ChatServerApi | undefined {
      const chat = service.chatServer;
      return chat && { ...chat, manage: async request => {
        const fixture = request.groupId === groupId ? read() : undefined;
        if (fixture && request.action.type === 'read') {
          const { executions, plans: activityPlans, isOwnFailure } = mockFailureData(fixture.data);
          const failureAt = latestRelevantBotGroupFailureAt({ executions, plans: activityPlans, lastMessageAt: at, isOwnFailure });
          const prev = currentErrorReadAt(fixture.raw);
          const next = Math.max(prev, Math.min(request.action.failureReadAt ?? failureAt, failureAt));
          readState = { raw: fixture.raw, errorReadAt: next };
          if (next > prev) changed();
          return { ok: true as const };
        }
        return chat.manage(request);
      }, thread: async request => {
        if (request.groupId !== groupId || !read()?.data.composer) return chat.thread(request);
        const root = [...sent.values()].find(message => message.id === request.rootId);
        if (!root) return { ok: false as const, errorCode: 'NOT_FOUND' as const, error: 'Synthetic root not found' };
        return { ok: true as const, root, replies: [...sent.values()].filter(message => message.threadRootId === root.id), hasMore: false };
      }, reply: async request => request.groupId === groupId && read()?.data.composer
        ? accept(request) : chat.reply(request) };
    },
    get agentTools() { return service.agentTools; },
    listGroups: async () => {
      const fixture = read();
      return fixture ? { ok: true, groups: [project(fixture)] } : service.listGroups();
    },
    getGroup: async (id, options) => {
      const fixture = id === groupId ? read() : undefined;
      return fixture ? { ok: true, group: project(fixture) } : service.getGroup(id, options);
    },
    dismissPlan: async request => {
      const fixture = read();
      if (!fixture || !request || typeof request !== 'object'
        || !('groupId' in request) || request.groupId !== groupId
        || !('planId' in request) || request.planId !== planId) return service.dismissPlan(request);
      fs.writeFileSync(fixture.file, JSON.stringify({ ...fixture.data, status: 'stopped' }), 'utf8');
      changed();
      return { ok: true };
    },
  };
}

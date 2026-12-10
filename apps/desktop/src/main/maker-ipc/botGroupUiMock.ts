import fs from 'node:fs';
import path from 'node:path';
import { app } from 'electron';
import { z } from 'zod';
import { GROUP_MENTION_QA_IDS, groupMentionQaFixture, type GroupMentionQaId } from '@cindy/maker-shared/fixtures';
import { groupFailureReadKey, isRelevantBotGroupFailure, teammateChatActivity } from '@cindy/maker-shared/teammate-status';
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

function canUseUiMock() {
  return !app.isPackaged && isUiMockDataEnabled() && process.env.XDT_ISOLATED === '1'
    && getActiveAppSession().dataOwnerId === LOCAL_DATA_OWNER_ID;
}

function read() {
  if (!canUseUiMock()) return undefined;
  const file = path.join(app.getPath('userData'), 'ui-mock', 'group-alert.json');
  try {
    const raw = fs.readFileSync(file, 'utf8');
    return { file, raw, data: input.parse(JSON.parse(raw)) };
  } catch { return undefined; }
}

function mockFailureData(data: Input) {
  const plans = [{ id: planId, status: data.status, creator_id: selfActorId }];
  const executions = [{ id: 'plan-run', epoch: 1, status: 'failed', plan_id: planId, bot_id: 'ui-mock-member', requester_id: selfActorId, updated_at: new Date(at + 1000).toISOString() },
    ...(data.newFailure ? [{ id: 'new-run', epoch: 1, status: 'failed', bot_id: 'ui-mock-member', requester_id: selfActorId, updated_at: new Date(at + 2000).toISOString() }] : []),
    ...(data.peerFailure ? [{ id: 'peer-run', epoch: 1, status: 'failed', bot_id: 'ui-mock-peer-member', requester_id: peerActorId, updated_at: new Date(at + 3000).toISOString() }] : []),
    ...(data.pending ? [{ status: 'needs_input', bot_id: 'ui-mock-member', requester_id: selfActorId }] : [])];
  return { plans, executions };
}

function detail(data: Input, acknowledgements: Readonly<Record<string, number>>): BotGroupDetail {
  const steps = [{ position: 0, botId: 'ui-mock-member', botName: 'Nova', task: '整理检查结果', status: 'failed' as const },
    { position: 1, botId: 'ui-mock-member', botName: 'Nova', task: '复核结果', status: 'pending' as const }];
  const plans = [{ id: planId, status: data.status, organizerBotId: 'ui-mock-member', organizerName: 'Nova',
    steps, currentStep: 0, workDir: null, branch: null, kind: 'work' as const, canManage: true, canAdd: false,
    createdAt: at, updatedAt: at + 1000 }];
  const { executions, plans: activityPlans } = mockFailureData(data);
  const members = [
    { botId: 'ui-mock-member', name: 'Nova', avatar: '🧭', avatarColor: 'violet', status: 'active' as const, isOwned: true },
    ...(data.peerFailure ? [{ botId: 'ui-mock-peer-member', name: 'Echo', avatar: '🛰️', avatarColor: 'blue', status: 'active' as const, isOwned: false }] : []),
  ];
  return { id: groupId, name: '群告警验收', serverBacked: true, singleSpeaker: true,
    replyMode: 'all', speakingMode: 'auto', organizerBotId: 'ui-mock-member', projectDir: null,
    members,
    serverUnread: { count: 0, mentioned: false },
    teammateActivity: teammateChatActivity({ executions, plans: activityPlans, lastMessageAt: at,
      isRelevantFailure: row => isRelevantBotGroupFailure(row, { selfId: selfActorId, member: members.find(member => member.botId === row.bot_id) }),
      isAcknowledgedFailure: row => !!row.id && row.epoch !== undefined && !!acknowledgements[groupFailureReadKey(groupId, row.id, row.epoch)] }),
    executionFailures: executions.flatMap(row => row.status === 'failed' && row.id && row.epoch !== undefined ? [{
      executionId: row.id, epoch: row.epoch, sourceMessageId: 'ui-mock-plan-card', botId: row.bot_id,
      botName: row.bot_id === 'ui-mock-member' ? 'Nova' : 'Echo', code: 'RUNTIME_ERROR', planId: row.plan_id ?? null,
      updatedAt: Date.parse(row.updated_at!),
    }] : []),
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

const mentionInput = z.object({ stage: z.number().int().min(0).max(3) });
function readMentionStage() {
  if (!canUseUiMock()) return undefined;
  try { return mentionInput.parse(JSON.parse(fs.readFileSync(path.join(app.getPath('userData'), 'ui-mock', 'group-mentions.json'), 'utf8'))).stage; }
  catch { return undefined; }
}

const isMentionQaGroup = (id: string): id is GroupMentionQaId => (GROUP_MENTION_QA_IDS as readonly string[]).includes(id);

function withPersonalMentionUiMock(service: BotGroupChatService, deps: BotGroupChatServiceDeps): BotGroupChatService {
  const readIds = new Map<string, Set<string>>();
  const watched = readMentionStage();
  if (watched !== undefined) {
    const directory = path.join(app.getPath('userData'), 'ui-mock');
    const watcher = fs.watch(directory, { persistent: false }, (_event, file) => {
      if (file !== 'group-mentions.json') return;
      const stage = readMentionStage();
      if (stage === undefined) return;
      if (stage === 0) readIds.clear();
      for (const id of GROUP_MENTION_QA_IDS) deps.onChanged?.({ groupId: id, change: 'messages' }, deps.captureOwnerScope?.());
    });
    watcher.on('error', () => watcher.close());
    app.once('will-quit', () => watcher.close());
  }
  const get = (id: unknown) => {
    const stage = readMentionStage();
    return stage === undefined || typeof id !== 'string' || !isMentionQaGroup(id) ? undefined : groupMentionQaFixture(id, stage);
  };
  return {
    ...service,
    get chatServer(): ChatServerApi | undefined {
      const chat = service.chatServer;
      if (!chat) return chat;
      return {
        ...chat,
        status: async () => readMentionStage() !== undefined ? { enabled: true, connected: true, personalMask: true } : chat.status(),
        manage: async request => get(request.groupId) && request.action.type === 'read' ? { ok: true as const } : chat.manage(request),
        mentions: async request => {
          const fixture = get(request.groupId);
          if (!fixture) return chat.mentions?.(request) ?? { ok: false as const, errorCode: 'NOT_FOUND' };
          const seen = readIds.get(request.groupId) ?? new Set<string>();
          if (request.readIds) {
            for (const id of request.readIds) if (fixture.mentions.some(entry => entry.messageId === id)) seen.add(id);
            readIds.set(request.groupId, seen);
          }
          return { ok: true as const, mentions: request.history ? fixture.mentions : fixture.mentions.filter(entry => !seen.has(entry.messageId)), hasMore: false };
        },
      };
    },
    get agentTools() { return service.agentTools; },
    listGroups: async () => {
      const stage = readMentionStage();
      return stage === undefined ? service.listGroups() : { ok: true as const, groups: GROUP_MENTION_QA_IDS.map(id => groupMentionQaFixture(id, stage).group) };
    },
    getGroup: async (id, options) => {
      const fixture = get(id);
      return fixture ? { ok: true as const, group: fixture.group } : service.getGroup(id, options);
    },
  };
}

export function withBotGroupUiMock(base: BotGroupChatService, deps: BotGroupChatServiceDeps): BotGroupChatService {
  const service = withPersonalMentionUiMock(base, deps);
  const changed = () => deps.onChanged?.({ groupId, change: 'plan' }, deps.captureOwnerScope?.());
  const sent = new Map<string, BotGroupMessageView>();
  const project = (fixture: { data: Input }): BotGroupDetail => {
    const base = detail(fixture.data, deps.readGroupFailureAcknowledgements?.() ?? {});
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
        if (fixture && request.action.type === 'read') return { ok: true as const };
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

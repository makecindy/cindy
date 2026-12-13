import { BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_REMOTE_COLLECTION_ID, BOT_GROUP_REMOTE_RESOURCE_KIND,
  type ChatMaskState, type ChatMaskMention, type ChatMaskAction } from '@cindy/maker-shared/botGroupChat';
import { GROUP_MENTION_GEOMETRY_STAGES, GROUP_MENTION_QA_IDS, groupMentionQaFixture, type GroupMentionQaId } from '@cindy/maker-shared/fixtures';
import type { RemoteResourceChangedPayload } from '@cindy/device-link';
const human = { id: 'mask-human', name: 'Alex', avatarUrl: '🙂' };
const companion = { id: 'mask-companion', name: 'Cindy', avatarUrl: 'cindy://avatar/preset/cindy' };
let state: ChatMaskState = { toolAccessSupported: true, revision: 1, status: 'enabled', manualRunning: false,
  self: human, companions: [companion], settings: { companionId: companion.id, enabled: true, access: 'chat', trigger: 'always', start: '09:00', end: '18:00', timeZone: 'Asia/Shanghai', resumeMinutes: 15, collectTodos: true, digest: 'manual' } };
const history: ChatMaskMention[] = [
  { messageId: 'mask-question', sequence: '1', authorName: 'Jamie', text: '@Alex 明天下午 3 点之前能确认交付时间吗？', reply: { companion, text: '已记下需要确认的时间，等 Alex 回来决定。' } },
  { messageId: 'mask-question-2', sequence: '3', authorName: 'Taylor', text: '@Alex 客户询问批量导入是否支持表格附件，麻烦确认一下。' },
  { messageId: 'mask-older-mention', sequence: '0', authorName: 'Jamie', text: '@Alex 上个月的交付计划' },
];
let mentions = history.slice(0, -1);
export function groupMaskVisualFixture(channel: string, raw: unknown): unknown {
  const request = raw as { ref?: { id?: string }; resourceRef?: { id?: string }; actionId?: string; input?: { action?: ChatMaskAction; readIds?: string[]; history?: boolean; originalId?: string } };
  if ((request?.ref?.id ?? request?.resourceRef?.id) !== 'mask-qa') return undefined;
  if (channel === 'maker:remote-resources:get') return {
    ref: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: 'mask-qa' }, revision: String(state.revision),
    display: { title: 'Mask QA · Synthetic data' }, actions: [], links: [],
    blocks: [{ id: 'chat', primitive: BOT_GROUP_CHAT_PRIMITIVE, fallbackMarkdown: mentions.map(m => m.text).join('\n'), data: {
      id: 'mask-qa', name: 'Mask QA · Synthetic data', serverBacked: true, supportsPersonalMask: true, supportsPersonalMentionHistory: true, selfActorId: human.id,
      members: [{ botId: human.id, actorId: human.id, actorKind: 'human', name: human.name, avatar: '🙂', isSelf: true, role: 'member', status: 'active' },
        { botId: 'peer', actorKind: 'human', name: 'Jamie', avatar: '👩', isSelf: false, status: 'active' }],
      messages: [
        { id: 'mask-question', sequence: 1, kind: 'message', authorKind: 'user', authorBotId: 'peer', authorName: 'Jamie', isSelf: false, content: '@Alex 明天下午 3 点之前能确认交付时间吗？', createdAt: 1793250000000 },
        { id: 'mask-answer', sequence: 2, kind: 'message', authorKind: 'user', authorBotId: human.id, authorName: human.name, isSelf: true, content: '已记下需要确认的时间，等 Alex 回来决定。', createdAt: 1793250001000, maskAttribution: { self: human, companion, sourceMessageId: 'mask-question' } },
        { id: 'mask-question-2', sequence: 3, kind: 'message', authorKind: 'user', authorBotId: 'peer', authorName: 'Taylor', isSelf: false, content: '@Alex 客户询问批量导入是否支持表格附件，麻烦确认一下。', createdAt: 1793250002000 },
      ], plans: [], createdAt: 1793250000000, updatedAt: 1793250002000,
    } }],
  };
  if (channel !== 'maker:remote-resources:invoke') return undefined;
  if (request.actionId === 'mask-mentions') {
    if (request.input?.originalId) {
      const entry = history.find(message => message.messageId === request.input?.originalId);
      return { result: { original: entry && { ...entry, deleted: false, text: `${entry.text}\n请确认最终的发布时间。` } }, effects: [] };
    }
    if (request.input?.readIds) mentions = mentions.filter(m => !request.input!.readIds!.includes(m.messageId));
    return { result: { mentions: request.input?.history ? history : mentions, hasMore: false }, effects: [] };
  }
  if (request.actionId === 'mask') {
    const action = request.input?.action;
    if (action?.type === 'save') state = { ...state, settings: action.settings, revision: state.revision + 1, status: action.settings.enabled ? 'enabled' : 'off' };
    if (action?.type === 'participate') state = { ...state, status: 'paused' };
    if (action?.type === 'resume') state = { ...state, status: 'enabled', manualRunning: true };
    if (action?.type === 'stop') state = { ...state, status: 'waiting', manualRunning: false };
    if (action?.type === 'digest') state = { ...state, digestStatus: 'done' };
    return { result: { state }, effects: [] };
  }
  return { effects: [] };
}

let mentionQaStage = 0, mentionQaRunning = false;
const mentionQaReadIds = new Map<string, Set<string>>();
const mentionQaListeners = new Set<(deviceId: string, payload: RemoteResourceChangedPayload) => void>();
const manualQaIds = ['qa-mention-manual-room', 'qa-mention-manual-single', 'qa-mention-geometry'] as const;
const manualQaStages = { room: 0, single: 0, geometry: 0 };
let manualQaPolling = false;

export function subscribeMentionQaChanges(listener: (deviceId: string, payload: RemoteResourceChangedPayload) => void) {
  mentionQaListeners.add(listener);
  return () => { mentionQaListeners.delete(listener); };
}

function publishMentionQaChange(id: string) {
  for (const listener of mentionQaListeners) listener('cindy-visual-mock-mac', {
    collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, resourceRefs: [{ collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id }],
  });
}

function publishMentionQaStage(stage: number) {
  mentionQaStage = stage;
  publishMentionQaChange('qa-mention-room');
}

export function applyManualMentionQaStages(value: unknown) {
  if (!value || typeof value !== 'object') return;
  const requested = value as Record<string, unknown>;
  for (const [key, id, max] of [['room', manualQaIds[0], 2], ['single', manualQaIds[1], 1], ['geometry', manualQaIds[2], GROUP_MENTION_GEOMETRY_STAGES]] as const) {
    const stage = requested[key];
    if (typeof stage !== 'number' || !Number.isInteger(stage) || stage < 0 || stage > max || stage === manualQaStages[key]) continue;
    if (stage < manualQaStages[key]) mentionQaReadIds.delete(id);
    manualQaStages[key] = stage;
    publishMentionQaChange(id);
  }
}

function pollManualMentionQaStages() {
  const url = process.env.EXPO_PUBLIC_CINDY_MENTION_QA_CONTROL_URL;
  if (manualQaPolling || !url || !/^http:\/\/(?:localhost|127\.0\.0\.1|10\.0\.2\.2):\d+\//.test(url)) return;
  manualQaPolling = true;
  const poll = async () => {
    try {
      const response = await fetch(url, { cache: 'no-store' });
      if (response.ok) applyManualMentionQaStages(await response.json());
    } catch {}
    setTimeout(poll, 350);
  };
  void poll();
}

function mentionQaFixture(id: string) {
  if (id === manualQaIds[2]) {
    return { ...groupMentionQaFixture(id, manualQaStages.geometry), stage: manualQaStages.geometry };
  }
  if (id === manualQaIds[0]) {
    const { group, mentions } = groupMentionQaFixture('qa-mention-room', manualQaStages.room);
    const last = group.messages.at(-1)!;
    const tail = manualQaStages.room === 2 ? Array.from({ length: 26 }, (_, index) => ({ ...last,
      id: `qa-manual-tail-${index + 1}`, sequence: group.messages.length + index + 1, createdAt: last.createdAt + (index + 1) * 1000,
      content: `尾部说明 ${index + 1}：普通消息，不包含个人提及。`, mentions: { all: false, botIds: [] },
    })) : [];
    return { group: { ...group, id, name: '设计交流 · 手动 @ 验收群', messages: [...group.messages, ...tail],
      updatedAt: tail.at(-1)?.createdAt ?? group.updatedAt }, mentions, stage: manualQaStages.room };
  }
  if (id === manualQaIds[1]) {
    const { group, mentions } = groupMentionQaFixture('qa-mention-single', 0);
    return { group: { ...group, id, name: '单条 · 手动 @ 验收群', messages: manualQaStages.single ? group.messages : [] },
      mentions: manualQaStages.single ? mentions : [], stage: manualQaStages.single };
  }
  return { ...groupMentionQaFixture(id as GroupMentionQaId, mentionQaStage), stage: mentionQaStage };
}

export function personalMentionQaVisualFixture(channel: string, raw: unknown): unknown {
  const request = raw as { ref?: { id?: string }; resourceRef?: { id?: string }; actionId?: string; input?: { readIds?: string[]; history?: boolean } };
  const id = request?.ref?.id ?? request?.resourceRef?.id;
  const manual = !!id && (manualQaIds as readonly string[]).includes(id);
  if (!id || !manual && !(GROUP_MENTION_QA_IDS as readonly string[]).includes(id)) return undefined;
  if (channel === 'maker:remote-resources:get') {
    if (manual) pollManualMentionQaStages();
    if (id === 'qa-mention-room' && !mentionQaRunning) {
      mentionQaRunning = true;
      setTimeout(() => publishMentionQaStage(1), 25000);
      setTimeout(() => publishMentionQaStage(2), 26100);
      setTimeout(() => publishMentionQaStage(3), 95000);
    }
    const { group, stage } = mentionQaFixture(id);
    return {
      ref: { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id }, revision: String(stage),
      display: { title: group.name }, actions: [], links: [],
      blocks: [{ id: 'chat', primitive: BOT_GROUP_CHAT_PRIMITIVE, fallbackMarkdown: '', data: group }],
    };
  }
  if (channel === 'maker:remote-resources:invoke') {
    if (request.actionId === 'mask-mentions') {
      const { mentions } = mentionQaFixture(id);
      const seen = mentionQaReadIds.get(id) ?? new Set<string>();
      if (request.input?.readIds) {
        for (const messageId of request.input.readIds) if (mentions.some(entry => entry.messageId === messageId)) seen.add(messageId);
        mentionQaReadIds.set(id, seen);
      }
      return { result: { mentions: request.input?.history ? mentions : mentions.filter(entry => !seen.has(entry.messageId)), hasMore: false }, effects: [] };
    }
    return { result: {}, effects: [] };
  }
  return undefined;
}

import { resolveRemoteText, type RemoteActionEffect, type RemoteCollectionItem, type RemoteResource, type RemoteResourceAvatar, type RemoteResourceRef } from '@cindy/device-link';
import {
  BOT_GROUP_ATTACHMENTS_MAX,
  BOT_GROUP_CHAT_PRIMITIVE,
  BOT_GROUP_EXECUTION_PRIMITIVE,
  BOT_GROUP_READ_ONLY_PRIMITIVE,
  BOT_GROUP_MEMBER_LINK_REL,
  BOT_GROUP_REMOTE_COLLECTION_ID,
  BOT_GROUP_REMOTE_RESOURCE_KIND,
  botGroupPluginCardSignature,
  isBotGroupRuntimeFailureCode,
  isBotGroupPluginCard,
  normalizeBotGroupTopicTitle,
  readBotGroupRuntimeFailureReason,
  isBotGroupCapabilityNoticeCode,
  parseBotGroupQuoteView,
  parseBotGroupLiveTaskView,
  parseBotGroupTaskCardView,
  parseBotGroupProcessRef,
  type BotGroupAttachment,
  type BotGroupAttachmentCategory,
  type BotGroupErrorCode,
  type BotGroupFailureDiagnosticStage,
  type BotGroupLastMessage,
  type BotGroupLocalFailureDiagnostic,
  type BotGroupMemberStatus,
  type BotGroupMemberView,
  type BotGroupMention,
  type BotGroupPluginCard,
  type BotGroupMessageView,
  type BotGroupOpenPlanSummary,
  type BotGroupPlanStepView,
  type BotGroupPlanView,
  type BotGroupRemoteChatData,
  type BotGroupRoundView,
  type BotGroupSpeaker,
} from '@cindy/maker-shared/botGroupChat';
import { formatRemoteError } from '@cindy/maker-shared/device-link-contract';
import { isPayloadDesktopLocalMediaUrl } from '@cindy/maker-shared/payload-summary';
import { chatGroupMembership } from '@cindy/maker-shared/botGroupPresentation';
import type { HostedRemoteCollectionItem } from '@/device-link/remoteResources';

export const BOT_GROUP_TEAMMATES_COLLECTION_ID = 'teammates';
export const BOT_GROUP_AVATAR_MEMBERS = 5;
export const BOT_GROUP_CLIENT_PRIMITIVES: readonly string[] = [BOT_GROUP_CHAT_PRIMITIVE, BOT_GROUP_READ_ONLY_PRIMITIVE, BOT_GROUP_EXECUTION_PRIMITIVE];

export function botGroupResourceRef(groupId: string): RemoteResourceRef {
  return { collectionId: BOT_GROUP_REMOTE_COLLECTION_ID, kind: BOT_GROUP_REMOTE_RESOURCE_KIND, id: groupId };
}

export function canManageBotGroup(group: BotGroupRemoteChatData) {
  return group.serverBacked === true && !group.archived && group.supportsSettingsManagement === true
    && group.revision !== undefined && chatGroupMembership(group).manager;
}

function recordOf(value: unknown): Record<string, unknown> | null {
  return value && typeof value === 'object' && !Array.isArray(value) ? value as Record<string, unknown> : null;
}

export function hasBotGroupCollection(manifest: unknown): boolean {
  const collections = recordOf(manifest)?.collections;
  return Array.isArray(collections) && collections.some((collection) => {
    const record = recordOf(collection);
    return record?.id === BOT_GROUP_REMOTE_COLLECTION_ID && record.resourceKind === BOT_GROUP_REMOTE_RESOURCE_KIND;
  });
}

export interface BotGroupMemberLink {
  botId: string;
  label: string;
}

export function botGroupMemberLinks(
  item: Pick<RemoteCollectionItem, 'links'>,
  locale: string,
  limit = Number.POSITIVE_INFINITY,
): BotGroupMemberLink[] {
  const members = new Map<string, BotGroupMemberLink>();
  for (const { rel, target, label } of item.links) {
    if (members.size >= limit) break;
    if (rel !== BOT_GROUP_MEMBER_LINK_REL || target.kind !== 'resource') continue;
    if (target.ref.collectionId !== BOT_GROUP_TEAMMATES_COLLECTION_ID || target.ref.kind !== 'bot') continue;
    if (members.has(target.ref.id)) continue;
    members.set(target.ref.id, { botId: target.ref.id, label: label ? resolveRemoteText(label, locale) : '' });
  }
  return [...members.values()];
}

type BotGroupAvatarRow = Pick<HostedRemoteCollectionItem, 'item' | 'groupMembers'>;

export function botGroupAvatarMembers<Identity>(
  row: BotGroupAvatarRow,
  locale: string,
  identityFor: (botId: string, name: string, member?: NonNullable<BotGroupAvatarRow['groupMembers']>[number]) => Identity,
): Identity[] {
  return botGroupMemberLinks(row.item, locale, BOT_GROUP_AVATAR_MEMBERS).map(({ botId, label }) =>
    identityFor(botId, label, row.groupMembers?.find(member => member.botId === botId)));
}

export function orderedBotGroups<T extends { host: { deviceId: string }; item: RemoteCollectionItem }>(
  rows: readonly T[],
  query: string,
  locale: string,
): T[] {
  const needle = query.normalize('NFKC').trim().toLocaleLowerCase(locale);
  const unique = new Map<string, T>();
  for (const row of rows) {
    if (row.item.ref.collectionId !== BOT_GROUP_REMOTE_COLLECTION_ID || row.item.ref.kind !== BOT_GROUP_REMOTE_RESOURCE_KIND) continue;
    if (needle) {
      const haystack = [
        resolveRemoteText(row.item.display.title, locale),
        row.item.display.subtitle ? resolveRemoteText(row.item.display.subtitle, locale) : '',
        ...botGroupMemberLinks(row.item, locale).map((member) => member.label),
      ].join('\n').normalize('NFKC').toLocaleLowerCase(locale);
      if (!haystack.includes(needle)) continue;
    }
    unique.set(JSON.stringify([row.host.deviceId, row.item.ref.id]), row);
  }
  return [...unique.values()].sort((a, b) => (b.item.display.timestamp ?? 0) - (a.item.display.timestamp ?? 0));
}

const MEMBER_STATUSES = new Set<BotGroupMemberStatus>(['active', 'paused', 'error', 'archived', 'deleting', 'missing']);
const MESSAGE_KINDS = new Set<BotGroupMessageView['kind']>(['message', 'round-end', 'notice', 'plan', 'plan-end']);
const AUTHOR_KINDS = new Set<BotGroupMessageView['authorKind']>(['user', 'bot', 'system']);
const NOTICE_CODES = new Set<string>([
  'member-joined', 'member-failed', 'member-timeout', 'member-unavailable', 'plan-failed', 'plan-stopped', 'workdir-unavailable',
]);
const PLAN_STATUSES = new Set<BotGroupPlanView['status']>([
  'proposed', 'running', 'waiting', 'done', 'stopped', 'dismissed', 'superseded',
]);
const STEP_STATUSES = new Set<BotGroupPlanStepView['status']>(['pending', 'running', 'done', 'failed', 'skipped']);
const SPEAKER_ACTIVITIES = new Set<BotGroupSpeaker['activity']>(['reply', 'planning', 'step']);
const ATTACHMENT_CATEGORIES = new Set<BotGroupAttachmentCategory>(['image', 'pdf', 'text', 'office', 'file']);
const ATTACHMENT_STATES = new Set<NonNullable<BotGroupAttachment['state']>>(['loading', 'unavailable']);
const MAX_ID = 256;
const MAX_NAME = 512;
const MAX_TEXT = 200_000;
const MAX_FILES = 64;

function text(value: unknown, max: number): string | null {
  return typeof value === 'string' && value.length <= max ? value : null;
}
function parseAvatarUrl(value: unknown): string | null {
  const raw = text(value, 4_096);
  if (!raw) return null;
  try {
    const url = new URL(raw);
    return url.protocol === 'https:' && !url.username && !url.password ? url.href : null;
  } catch {
    return null;
  }
}
function id(value: unknown): string | null {
  const parsed = text(value, MAX_ID);
  return parsed ? parsed : null;
}
function optionalId(value: unknown): string | null {
  return value === null || value === undefined ? null : id(value);
}
function finite(value: unknown): number | null {
  return typeof value === 'number' && Number.isFinite(value) ? value : null;
}
function stringList(value: unknown, max: number, itemMax: number): string[] {
  return Array.isArray(value)
    ? value.slice(0, max).flatMap((item) => {
      const parsed = text(item, itemMax);
      return parsed ? [parsed] : [];
    })
    : [];
}
function enumOf<T extends string>(value: unknown, allowed: ReadonlySet<T>): T | null {
  return typeof value === 'string' && allowed.has(value as T) ? value as T : null;
}

function parseMember(value: unknown, defaultActorKind?: 'bot'): BotGroupMemberView | null {
  const record = recordOf(value);
  const botId = id(record?.botId);
  const name = text(record?.name, MAX_NAME);
  if (!record || !botId || name === null) return null;
  const actorKind = record.actorKind ?? defaultActorKind;
  const avatarUrl = parseAvatarUrl(record.avatarUrl);
  const guestAccess = actorKind === 'bot' && (record.guestAccess === 'none' || record.guestAccess === 'chat' || record.guestAccess === 'tools')
    ? record.guestAccess : null;
  return {
    botId,
    name,
    ...(text(record.displayName, MAX_NAME) ? { displayName: text(record.displayName, MAX_NAME)! } : {}),
    ...(text(record.nickname, MAX_NAME) ? { nickname: text(record.nickname, MAX_NAME)! } : {}),
    ...(text(record.orgName, MAX_NAME) ? { orgName: text(record.orgName, MAX_NAME)! } : {}),
    ...(text(record.department, MAX_NAME) ? { department: text(record.department, MAX_NAME)! } : {}),
    ...(text(record.departmentPath, MAX_NAME) ? { departmentPath: text(record.departmentPath, MAX_NAME)! } : {}),
    ...(record.external === true ? { external: true } : {}),
    ...(record.showOrgName === true ? { showOrgName: true } : {}),
    ...(text(record.ownerName, MAX_NAME) ? { ownerName: text(record.ownerName, MAX_NAME)! } : {}),
    ...(id(record.actorId) ? { actorId: id(record.actorId)! } : {}),
    ...(actorKind === 'human' || actorKind === 'bot' || actorKind === 'integration' ? { actorKind } : {}),
    ...(typeof record.isOwned === 'boolean' ? { isOwned: record.isOwned } : {}),
    ...(guestAccess ? { guestAccess } : {}),
    ...(record.assistant === true ? { assistant: true } : {}),
    ...(id(record.homeDeviceId) ? { homeDeviceId: id(record.homeDeviceId)! } : {}),
    ...(typeof record.isSelf === 'boolean' ? { isSelf: record.isSelf } : {}),
    ...(record.role === 'owner' || record.role === 'admin' || record.role === 'member' || record.role === 'guest' ? { role: record.role } : {}),
    avatar: text(record.avatar, 4_096) ?? '',
    ...(avatarUrl ? { avatarUrl } : {}),
    avatarColor: text(record.avatarColor, 64) ?? '',
    status: enumOf(record.status, MEMBER_STATUSES) ?? 'missing',
  };
}

function parseMentions(value: unknown): BotGroupMention {
  const record = recordOf(value);
  return { all: record?.all === true, ...(record?.allBots === true ? { allBots: true } : {}), botIds: stringList(record?.botIds, 32, MAX_ID) };
}

function parseAttachment(value: unknown): BotGroupAttachment | null {
  const record = recordOf(value);
  const attachmentId = id(record?.id);
  const name = text(record?.name, MAX_NAME);
  if (!record || !attachmentId || !name) return null;
  const url = text(record.url, 4_096);
  const size = finite(record.size);
  const state = enumOf(record.state, ATTACHMENT_STATES);
  return {
    id: attachmentId,
    name,
    category: enumOf(record.category, ATTACHMENT_CATEGORIES) ?? 'file',
    mimeType: text(record.mimeType, 255) ?? '',
    size: size !== null && size >= 0 ? size : 0,
    url: url && isPayloadDesktopLocalMediaUrl(url) ? url : null,
    path: null,
    ...(record.annotated === true ? { annotated: true } : {}),
    ...(state ? { state } : {}),
  };
}

function parseMaskAttribution(value: unknown): BotGroupMessageView['maskAttribution'] {
  const record = recordOf(value), self = recordOf(record?.self), companion = recordOf(record?.companion);
  if (!id(record?.sourceMessageId) || !id(self?.id) || !id(companion?.id)
    || typeof self?.name !== 'string' || typeof companion?.name !== 'string') return undefined;
  return { sourceMessageId: id(record?.sourceMessageId)!,
    self: { id: id(self.id)!, name: self.name, avatarUrl: text(self.avatarUrl, 4096) },
    companion: { id: id(companion.id)!, name: companion.name, avatarUrl: text(companion.avatarUrl, 4096) } };
}

const FAILURE_DIAGNOSTIC_STAGES = new Set<BotGroupFailureDiagnosticStage>(['dispatch', 'runtime', 'runtime-closed', 'delivery', 'unknown']);

function parseLocalFailureDiagnostic(value: unknown): BotGroupLocalFailureDiagnostic | undefined {
  const record = recordOf(value);
  if (!record) return undefined;
  const stage = enumOf(record.stage, FAILURE_DIAGNOSTIC_STAGES);
  const summary = text(record.summary, 400)?.trim();
  const recordedAt = finite(record.recordedAt);
  if (!stage || !summary || recordedAt === null) return undefined;
  const errorCode = text(record.errorCode, 80)?.trim();
  const rawStatus = finite(record.httpStatus);
  const httpStatus = rawStatus !== null && Number.isInteger(rawStatus) && rawStatus >= 100 && rawStatus <= 599 ? rawStatus : undefined;
  const sessionId = optionalId(record.sessionId) ?? undefined;
  return {
    stage,
    ...(errorCode ? { errorCode } : {}),
    ...(httpStatus !== undefined ? { httpStatus } : {}),
    summary,
    ...(sessionId ? { sessionId } : {}),
    recordedAt,
  };
}

function parseMessage(value: unknown): BotGroupMessageView | null {
  const record = recordOf(value);
  const messageId = id(record?.id);
  const sequence = finite(record?.sequence);
  const kind = enumOf(record?.kind, MESSAGE_KINDS);
  const authorKind = enumOf(record?.authorKind, AUTHOR_KINDS);
  const content = text(record?.content, MAX_TEXT);
  const createdAt = finite(record?.createdAt);
  if (!record || !messageId || sequence === null || !kind || !authorKind || content === null || createdAt === null) return null;
  const noticeCode = typeof record.noticeCode === 'string' && NOTICE_CODES.has(record.noticeCode)
    ? record.noticeCode as BotGroupMessageView['noticeCode']
    : null;
  const quote = parseBotGroupQuoteView(record.quote);
  const task = authorKind === 'bot' ? parseBotGroupTaskCardView(record.task) : null;
  const parseLiveTaskItem = (raw: unknown) => {
    const view = parseBotGroupLiveTaskView(raw);
    if (!view) return null;
    const item = recordOf(raw);
    return {
      ...view,
      ...(item?.openable === true ? { openable: true } : {}),
      ...(item?.here === true ? { here: true } : {}),
    };
  };
  const liveTasks = authorKind === 'bot' && record.deleted !== true
    ? Array.isArray(record.liveTasks)
      ? record.liveTasks.slice(0, 20).flatMap(raw => {
        const parsed = parseLiveTaskItem(raw);
        return parsed ? [parsed] : [];
      })
      : (() => {
        const single = parseLiveTaskItem(record.liveTask);
        return single ? [single] : [];
      })()
    : [];
  const liveTask = liveTasks[0] ?? null;
  const maskAttribution = parseMaskAttribution(record.maskAttribution);
  const process = (authorKind === 'bot' || Boolean(maskAttribution)) && record.deleted !== true
    ? parseBotGroupProcessRef(record.process) : null;
  const modeChange = kind === 'notice' && authorKind === 'system' && record.deleted !== true
    && (record.threadRootId === undefined || record.threadRootId === null) ? recordOf(record.chatModeChange) : null;
  const actorName = text(modeChange?.actorName, MAX_NAME)?.trim();
  const runtimeFailureReason = kind === 'notice' && authorKind === 'system'
    ? readBotGroupRuntimeFailureReason(record.runtimeFailureCode, record.runtimeFailureReason) : undefined;
  const runtimeFailureDiagnostic = kind === 'notice' && authorKind === 'system' && isBotGroupRuntimeFailureCode(record.runtimeFailureCode)
    ? parseLocalFailureDiagnostic(record.runtimeFailureDiagnostic)
    : undefined;
  const title = typeof record.title === 'string' ? normalizeBotGroupTopicTitle(record.title) : null;
  return {
    id: messageId,
    sequence,
    ...(typeof record.serverSequence === 'string' && /^\d{1,30}$/.test(record.serverSequence) ? { serverSequence: record.serverSequence } : {}),
    kind,
    authorKind,
    maskAttribution,
    ...(kind === 'message' && record.deleted !== true && isBotGroupPluginCard(record.pluginCard) ? { pluginCard: record.pluginCard } : {}),
    ...(typeof record.isSelf === 'boolean' ? { isSelf: record.isSelf } : {}),
    ...(optionalId(record.threadRootId) ? { threadRootId: optionalId(record.threadRootId) } : {}),
    authorBotId: optionalId(record.authorBotId),
    authorName: text(record.authorName, MAX_NAME) ?? '',
    ...(title ? { title } : {}),
    ...(modeChange?.chatMode === 'standard' || modeChange?.chatMode === 'topic'
      ? { chatModeChange: { chatMode: modeChange.chatMode, ...(actorName ? { actorName } : {}) } } : {}),
    ...(record.entryMode === 'standard' || record.entryMode === 'topic' ? { entryMode: record.entryMode } : {}),
    ...(record.locked === true ? { locked: true as const } : {}),
    ...(record.canLock === true ? { canLock: true as const } : {}),
    ...(record.canRenameTopic === true ? { canRenameTopic: true as const } : {}),
    ...(record.canDelete === true ? { canDelete: true as const } : {}),
    content,
    mentions: parseMentions(record.mentions),
    noticeCode,
    ...(isBotGroupRuntimeFailureCode(record.runtimeFailureCode) ? { runtimeFailureCode: record.runtimeFailureCode } : {}),
    ...(id(record.failureSourceMessageId) ? { failureSourceMessageId: id(record.failureSourceMessageId)! } : {}),
    ...(runtimeFailureReason ? { runtimeFailureReason } : {}),
    ...(runtimeFailureDiagnostic ? { runtimeFailureDiagnostic } : {}),
    ...(kind === 'notice' && authorKind === 'bot' && record.deleted !== true && isBotGroupCapabilityNoticeCode(record.capabilityNoticeCode)
      ? { capabilityNoticeCode: record.capabilityNoticeCode } : {}),
    ...(kind === 'notice' && record.capabilityNoticeCode === 'GROUP_ASSISTANT_DEVICE_REQUIRED' && record.canChooseAssistantDevice === true ? { canChooseAssistantDevice: true as const } : {}),
    planId: optionalId(record.planId),
    files: stringList(record.files, MAX_FILES, 1_024),
    ...(record.deleted === true ? { deleted: true } : {}),
    ...(quote ? { quote } : {}),
    ...(task ? { task } : {}),
    ...(liveTask ? { liveTask, liveTasks } : {}),
    ...(process ? { process } : {}),
    attachments: Array.isArray(record.attachments)
      ? record.attachments.slice(0, BOT_GROUP_ATTACHMENTS_MAX).flatMap((raw) => {
        const attachment = parseAttachment(raw);
        return attachment ? [attachment] : [];
      })
      : [],
    createdAt,
  };
}

function parseStep(value: unknown): BotGroupPlanStepView | null {
  const record = recordOf(value);
  const position = finite(record?.position);
  const botId = id(record?.botId);
  const status = enumOf(record?.status, STEP_STATUSES);
  const task = text(record?.task, 4_096);
  if (!record || position === null || !botId || !status || task === null) return null;
  return { position, botId, canStop: record.canStop === true, botName: text(record.botName, MAX_NAME) ?? '', task, status,
    ...(record.resultMessageId === null ? { resultMessageId: null }
      : id(record.resultMessageId) ? { resultMessageId: id(record.resultMessageId)! } : {}),
    ...(id(record.executionId) ? { executionId: id(record.executionId)! } : {}),
    ...(typeof record.executionStatus === 'string' ? { executionStatus: record.executionStatus } : {}) };
}

function parsePlan(value: unknown): BotGroupPlanView | null {
  const record = recordOf(value);
  const planId = id(record?.id);
  const status = enumOf(record?.status, PLAN_STATUSES);
  if (!record || !planId || !status || !Array.isArray(record.steps)) return null;
  const steps = record.steps.slice(0, 32).map(parseStep);
  if (steps.length === 0 || steps.some((step) => step === null)) return null;
  const currentStep = record.currentStep === null ? null : finite(record.currentStep);
  return {
    id: planId,
    status,
    kind: record.kind === 'talk' || record.kind === 'work' ? record.kind : undefined,
    supportsPendingSkip: record.supportsPendingSkip === true,
    canStop: typeof record.canStop === 'boolean' ? record.canStop : record.kind ? false : undefined,
    canManage: typeof record.canManage === 'boolean' ? record.canManage : undefined,
    canAdd: typeof record.canAdd === 'boolean' ? record.canAdd : undefined,
    autoContinue: typeof record.autoContinue === 'boolean' ? record.autoContinue : undefined,
    canSetAutoContinue: record.canSetAutoContinue === true,
    organizerBotId: id(record.organizerBotId) ?? '',
    organizerName: text(record.organizerName, MAX_NAME) ?? '',
    steps: steps as BotGroupPlanStepView[],
    currentStep,
    workDir: null,
    branch: text(record.branch, 1_024),
    createdAt: finite(record.createdAt) ?? 0,
    updatedAt: finite(record.updatedAt) ?? 0,
  };
}

function parseOpenPlan(value: unknown): BotGroupOpenPlanSummary | null {
  const record = recordOf(value);
  const planId = id(record?.id);
  const status = enumOf(record?.status, PLAN_STATUSES);
  if (!record || !planId || !status) return null;
  return {
    id: planId,
    status,
    currentStep: record.currentStep === null ? null : finite(record.currentStep),
    stepCount: finite(record.stepCount) ?? 0,
    currentBotName: text(record.currentBotName, MAX_NAME),
    currentStepStatus: enumOf(record.currentStepStatus, STEP_STATUSES),
  };
}

function parseRound(value: unknown): BotGroupRoundView {
  const record = recordOf(value);
  const speakers = Array.isArray(record?.speakers)
    ? record.speakers.slice(0, 16).flatMap((raw): BotGroupSpeaker[] => {
      const speaker = recordOf(raw);
      const botId = id(speaker?.botId);
      if (!speaker || !botId) return [];
      return [{
        botId,
        ...(id(speaker.sourceMessageId) ? { sourceMessageId: id(speaker.sourceMessageId)! } : {}),
        ...(speaker.threadRootId === null ? { threadRootId: null } : id(speaker.threadRootId) ? { threadRootId: id(speaker.threadRootId)! } : {}),
        sessionId: optionalId(speaker.sessionId),
        activity: enumOf(speaker.activity, SPEAKER_ACTIVITIES) ?? 'reply',
        ...(id(speaker.sourceMessageId) ? { sourceMessageId: id(speaker.sourceMessageId)! } : {}),
        ...(typeof speaker.isSelfRequested === 'boolean' ? { isSelfRequested: speaker.isSelfRequested } : {}),
        ...(typeof speaker.requesterName === 'string' && speaker.requesterName.trim() ? { requesterName: speaker.requesterName.trim() } : {}),
        ...(id(speaker.executionId) ? { executionId: id(speaker.executionId)! } : {}),
        ...(typeof speaker.timelineAt === 'number' && Number.isFinite(speaker.timelineAt) ? { timelineAt: speaker.timelineAt } : {}),
        ...(typeof speaker.startedAt === 'number' && Number.isFinite(speaker.startedAt) ? { startedAt: speaker.startedAt } : {}),
        ...(speaker.stopping === true ? { stopping: true } : {}),
        ...(['queued', 'running', 'needs_input', 'stopping'].includes(String(speaker.executionStatus))
          ? { executionStatus: speaker.executionStatus as BotGroupSpeaker['executionStatus'] } : {}),
      }];
    })
    : [];
  return {
    status: record?.status === 'running' ? 'running' : 'idle',
    speakers,
    canContinue: record?.canContinue === true,
    ...(typeof record?.canStop === 'boolean' ? { canStop: record.canStop } : {}),
    ...(record?.othersActive === true ? { othersActive: true } : {}),
  };
}

function parseLastMessage(value: unknown): BotGroupLastMessage | null {
  const record = recordOf(value);
  const authorKind = enumOf(record?.authorKind, AUTHOR_KINDS);
  const createdAt = finite(record?.createdAt);
  if (!record || !authorKind || createdAt === null) return null;
  return {
    authorKind,
    authorName: text(record.authorName, MAX_NAME) ?? '',
    preview: text(record.preview, 4_096) ?? '',
    ...(typeof record.noticeCode === 'string' && NOTICE_CODES.has(record.noticeCode)
      ? { noticeCode: record.noticeCode as BotGroupMessageView['noticeCode'] } : {}),
    createdAt,
  };
}

export function parseBotGroupChatData(value: unknown): BotGroupRemoteChatData | null {
  const record = recordOf(value);
  const groupId = id(record?.id);
  const name = text(record?.name, MAX_NAME);
  if (!record || !groupId || name === null || !Array.isArray(record.members) || !Array.isArray(record.messages)) return null;
  const serverBacked = record.serverBacked === true;
  const avatarUrl = parseAvatarUrl(record.avatarUrl);
  const members = record.members.slice(0, 16).flatMap((raw) => {
    const member = parseMember(raw, serverBacked ? undefined : 'bot');
    return member ? [member] : [];
  });
  const messages = record.messages.slice(0, 500).flatMap((raw) => {
    const message = parseMessage(raw);
    return message ? [message] : [];
  }).sort((a, b) => a.sequence - b.sequence);
  const plans = Array.isArray(record.plans)
    ? record.plans.slice(0, 200).flatMap((raw) => {
      const plan = parsePlan(raw);
      if (plan && record.serverBacked === true && record.supportsOwnedStop !== true) {
        return [{ ...plan, canStop: false, steps: plan.steps.map(step => ({ ...step, canStop: false })) }];
      }
      return plan ? [plan] : [];
    })
    : [];
  return {
    id: groupId,
    name,
    ...(avatarUrl ? { avatarUrl } : {}),
    ...(text(record.orgName, MAX_NAME) ? { orgName: text(record.orgName, MAX_NAME)! } : {}),
    ...(record.external === true ? { external: true } : {}),
    serverBacked,
    ...(record.supportsGroupExecution === false ? { supportsGroupExecution: false } : {}),
    ...(typeof record.readSequence === 'string' && /^\d{1,30}$/.test(record.readSequence) ? { readSequence: record.readSequence } : {}),
    ...(typeof record.latestFailureAt === 'number' && Number.isSafeInteger(record.latestFailureAt) && record.latestFailureAt > 0
      ? { latestFailureAt: record.latestFailureAt } : {}),
    singleSpeaker: record.singleSpeaker === true,
    independentReplies: record.independentReplies === true,
    canStopAll: false, supportsOwnedStop: record.supportsOwnedStop === true,
    supportsScopedStop: record.supportsScopedStop === true,
    supportsMentionAudiences: record.supportsMentionAudiences === true,
    allowMentionAllBots: record.allowMentionAllBots === true,
    supportsPersonalMentionHistory: record.supportsPersonalMentionHistory === true,
    supportsMemberMentionAll: record.supportsMemberMentionAll === true,
    allowMemberMentionAll: record.allowMemberMentionAll === true,
    supportsMemberInvites: record.supportsMemberInvites === true,
    allowMemberInvites: record.allowMemberInvites === true,
    ...(record.supportsBotReplyInThread === true ? { supportsBotReplyInThread: true, botReplyInThread: record.botReplyInThread === true } : {}),
    ...(record.supportsTopicMode === true ? { supportsTopicMode: true } : {}),
    ...(record.supportsMessageDelete === true ? { supportsMessageDelete: true } : {}),
    ...(record.supportsSlowmode === true ? { supportsSlowmode: true } : {}),
    ...(record.supportsTopicLock === true ? { supportsTopicLock: true } : {}),
    ...(record.supportsTopicLock === true && record.supportsTopicLockManagement === true ? { supportsTopicLockManagement: true } : {}),
    ...(record.supportsTopicRename === true ? { supportsTopicRename: true } : {}),
    ...(record.supportsTopicRename === true && record.supportsTopicRenameManagement === true ? { supportsTopicRenameManagement: true } : {}),
    ...(record.supportsJoinControl === true ? { supportsJoinControl: true } : {}),
    ...(record.joinScope === 'any' || record.joinScope === 'org_only' ? { joinScope: record.joinScope } : {}),
    ...(record.joinVerification === 'open' || record.joinVerification === 'external_approval' || record.joinVerification === 'approval_required' || record.joinVerification === 'closed'
      ? { joinVerification: record.joinVerification } : {}),
    ...(record.memberInvitePermission === 'managers_only' || record.memberInvitePermission === 'org_members' || record.memberInvitePermission === 'all_members'
      ? { memberInvitePermission: record.memberInvitePermission } : {}),
    ...(record.botInvitePermission === 'managers_only' || record.botInvitePermission === 'org_members' || record.botInvitePermission === 'all_members'
      ? { botInvitePermission: record.botInvitePermission } : {}),
    ...(typeof record.canInviteBots === 'boolean' ? { canInviteBots: record.canInviteBots } : {}),
    ...(typeof record.pendingJoinRequestCount === 'number' && Number.isSafeInteger(record.pendingJoinRequestCount) && record.pendingJoinRequestCount >= 0
      ? { pendingJoinRequestCount: record.pendingJoinRequestCount } : {}),
    ...(recordOf(record.orgPolicyLocks) ? { orgPolicyLocks: record.orgPolicyLocks as BotGroupRemoteChatData['orgPolicyLocks'] } : {}),
    ...(record.chatMode === 'topic' || record.chatMode === 'standard' ? { chatMode: record.chatMode } : {}),
    ...(record.topicPostPermission === 'all' || record.topicPostPermission === 'managers' ? { topicPostPermission: record.topicPostPermission } : {}),
    ...(typeof record.chatModeChangedSeq === 'string' && /^\d{1,30}$/.test(record.chatModeChangedSeq) ? { chatModeChangedSeq: record.chatModeChangedSeq } : {}),
    ...(typeof record.slowmodeSeconds === 'number' && Number.isFinite(record.slowmodeSeconds) && record.slowmodeSeconds >= 0 ? { slowmodeSeconds: Math.floor(record.slowmodeSeconds) } : {}),
    ...(typeof record.topicPostSlowmodeSeconds === 'number' && Number.isFinite(record.topicPostSlowmodeSeconds) && record.topicPostSlowmodeSeconds >= 0 ? { topicPostSlowmodeSeconds: Math.floor(record.topicPostSlowmodeSeconds) } : {}),
    supportsDivision: record.supportsDivision === true,
    archived: record.archived === true,
    dissolvedAt: text(record.dissolvedAt, 64),
    supportsDissolve: record.supportsDissolve === true,
    supportsGroupLeave: record.supportsGroupLeave === true,
    supportsListRemoval: record.supportsListRemoval === true,
    ...(Array.isArray(record.assistantComputers) ? {
      assistantDeviceId: text(record.assistantDeviceId, 200),
      assistantComputers: record.assistantComputers.slice(0, 129).flatMap(raw => {
        const device = recordOf(raw);
        const id = text(device?.id, 200), name = text(device?.name, 200);
        return id && name ? [{ id, name }] : [];
      }),
      ...(Array.isArray(record.assistantDeviceWaits) ? { assistantDeviceWaits: record.assistantDeviceWaits.slice(0, 20).flatMap(raw => {
        const wait = recordOf(raw);
        const executionId = text(wait?.executionId, 200), sourceMessageId = text(wait?.sourceMessageId, 200);
        return executionId && sourceMessageId ? [{ executionId, sourceMessageId, requestText: text(wait?.requestText, 500) ?? '' }] : [];
      }) } : {}),
    } : {}),
    supportsNotificationSettings: record.supportsNotificationSettings === true,
    ...(record.notificationMode === 'all' || record.notificationMode === 'mentions' || record.notificationMode === 'none'
      ? { notificationMode: record.notificationMode,
        ...(typeof record.notificationModeInherited === 'boolean' ? { notificationModeInherited: record.notificationModeInherited } : {}) } : {}),
    ...(Number.isSafeInteger(record.revision) && Number(record.revision) > 0 ? { revision: Number(record.revision) } : {}),
    ...(text(record.topic, 250) ? { topic: text(record.topic, 250)! } : {}),
    ...(text(record.description, 2_000) ? { description: text(record.description, 2_000)! } : {}),
    supportsMemberRemoval: record.supportsMemberRemoval === true,
    supportsSettingsManagement: record.supportsSettingsManagement === true,
    ...(record.supportsGroupAssistant === true && typeof record.assistantEnabled === 'boolean' ? {
      supportsGroupAssistant: true, assistantEnabled: record.assistantEnabled,
      supportsAssistantManagement: record.supportsAssistantManagement === true,
    } : {}),
    supportsOwnBotRemoval: record.supportsOwnBotRemoval === true,
    supportsReadReceipts: record.supportsReadReceipts === true,
    ...(record.supportsLocalReadSync === true ? { supportsLocalReadSync: true } : {}),
    supportsPersonalMask: record.supportsPersonalMask === true,
    supportsPluginCards: record.supportsPluginCards === true,
    replyMode: record.replyMode === 'mentioned' ? 'mentioned' : 'all',
    speakingMode: record.speakingMode === 'sequential' ? 'sequential' : 'auto',
    members,
    organizerBotId: optionalId(record.organizerBotId),
    projectDir: null,
    projectDirName: text(record.projectDirName, 1_024) || null,
    lastMessage: parseLastMessage(record.lastMessage),
    speakingBotIds: stringList(record.speakingBotIds, 16, MAX_ID),
    planningBotId: optionalId(record.planningBotId),
    openPlan: parseOpenPlan(record.openPlan),
    createdAt: finite(record.createdAt) ?? 0,
    updatedAt: finite(record.updatedAt) ?? 0,
    messages,
    hasMoreBefore: record.hasMoreBefore === true,
    round: parseRound(record.round),
    plans,
    supportsAttachments: record.supportsAttachments === true,
  };
}

export function botGroupChatDataFromResource(resource: Pick<RemoteResource, 'blocks'>): BotGroupRemoteChatData | null {
  const block = resource.blocks?.find((candidate) => candidate.primitive === BOT_GROUP_CHAT_PRIMITIVE
    || candidate.primitive === BOT_GROUP_READ_ONLY_PRIMITIVE || candidate.primitive === BOT_GROUP_EXECUTION_PRIMITIVE);
  const data = block ? parseBotGroupChatData(block.data) : null;
  if (!data || !block) return null;
  if (block.primitive === BOT_GROUP_EXECUTION_PRIMITIVE)
    return { ...data, supportsGroupExecution: recordOf(block.data)?.supportsGroupExecution === true };
  if (block.primitive === BOT_GROUP_READ_ONLY_PRIMITIVE) return { ...data, supportsGroupExecution: false };
  return data;
}

const ERROR_CODES: readonly BotGroupErrorCode[] = [
  'INVALID_ATTACHMENT',
  'ATTACHMENT_UNAVAILABLE',
  'ATTACHMENT_TOO_LARGE',
  'MEDIA_UPLOAD_FAILED',
  'AUTH_REQUIRED',
  'CHAT_UNAVAILABLE',
  'IMPORT_PENDING',
  'REQUEST_TIMEOUT',
  'PERMISSION_DENIED',
  'SERVICE_ERROR',
  'GROUP_ARCHIVED',
  'GROUP_DISSOLVED',
  'LIFECYCLE_UNAVAILABLE',
  'LAST_OWNER',
  'MEMBER_LIMIT',
  'MEMBER_UNAVAILABLE',
  'MENTION_UNAVAILABLE', 'ALL_BOTS_MENTION_DISABLED', 'ALL_HUMANS_MENTION_FORBIDDEN',
  'TOPIC_POST_FORBIDDEN', 'THREAD_SHARE_FORBIDDEN', 'TOPIC_ROOT_DELETED', 'MESSAGE_DELETE_FORBIDDEN',
  'SLOWMODE_LIMITED', 'TOPIC_LOCKED', 'TOPIC_LOCK_FORBIDDEN', 'TOPIC_RENAME_FORBIDDEN', 'TOPIC_TITLE_REQUIRED',
  'PLAN_OPEN',
  'PLAN_CLOSED',
  'TURN_ALREADY_STARTED',
  'HOST_NOT_READY',
  'NOT_FOUND',
  'INVALID_PARAMS',
  'INTERNAL',
];

export function botGroupErrorCode(error: unknown): BotGroupErrorCode | null {
  const message = formatRemoteError(error);
  return ERROR_CODES.find((code) => new RegExp(`(^|[^A-Z_])${code}([^A-Z_]|$)`).test(message)) ?? null;
}

export function createdBotGroupId(effects: readonly RemoteActionEffect[] | undefined): string | null {
  for (const effect of effects ?? []) {
    if (effect.kind !== 'navigate' || effect.target.kind !== 'resource') continue;
    const ref = effect.target.ref;
    if (ref.collectionId === BOT_GROUP_REMOTE_COLLECTION_ID && ref.kind === BOT_GROUP_REMOTE_RESOURCE_KIND && ref.id) return ref.id;
  }
  return null;
}

export function botGroupMemberAvatar(member: Pick<BotGroupMemberView, 'avatar' | 'avatarColor' | 'name'>): RemoteResourceAvatar {
  const value = member.avatar;
  const kind = value.startsWith('cindy://avatar/')
    ? 'asset'
    : /^[a-z][a-z0-9+.-]*:\/\//i.test(value) || value.startsWith('/')
      ? 'media'
      : value ? 'emoji' : 'text';
  return {
    kind,
    value,
    fallbackText: Array.from(member.name.trim())[0] ?? '',
    ...(member.avatarColor ? { color: member.avatarColor } : {}),
  };
}

export interface BotGroupSendAttempt {
  pluginSignature?: string;
  text: string;
  division: boolean;
  attachmentIds: readonly string[];
  mentionSignature?: string;
  quoteMessageId?: string;
  topicTitle?: string;
  clientId: string;
}

export function nextBotGroupSendAttempt(
  previous: BotGroupSendAttempt | null,
  text: string,
  division: boolean,
  newClientId: () => string,
  attachmentIds: readonly string[] = [],
  mentions?: BotGroupMention,
  quoteMessageId?: string,
  topicTitle?: string,
  pluginCard?: BotGroupPluginCard,
): BotGroupSendAttempt {
  const pluginSignature = botGroupPluginCardSignature(pluginCard);
  const mentionSignature = mentions === undefined ? undefined : JSON.stringify([mentions.all, mentions.allBots === true, mentions.botIds]);
  return previous && previous.text === text && previous.division === division
    && previous.quoteMessageId === quoteMessageId
    && previous.topicTitle === topicTitle && previous.pluginSignature === pluginSignature
    && previous.mentionSignature === mentionSignature
    && previous.attachmentIds.length === attachmentIds.length
    && previous.attachmentIds.every((attachmentId, index) => attachmentId === attachmentIds[index])
    ? previous
    : { text, division, attachmentIds: [...attachmentIds], clientId: newClientId(),
      ...(mentionSignature === undefined ? {} : { mentionSignature }),
      ...(quoteMessageId ? { quoteMessageId } : {}),
      ...(pluginSignature ? { pluginSignature } : {}), ...(topicTitle ? { topicTitle } : {}) };
}

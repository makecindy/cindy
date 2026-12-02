import { and, asc, desc, eq, inArray, lt } from 'drizzle-orm';
import type { DbClient } from '../localDb/client/DbClient.js';
import { botGroupMembers, botGroupMessages, botGroupPlans, botGroupPlanSteps, botGroups, botProfiles } from '../localDb/schema.js';
import {
  readBotGroupRuntimeFailureDetail, type BotGroupAttachment, type BotGroupAttachmentCategory, type BotGroupMemberStatus,
  type BotGroupMemberView, type BotGroupMention, type BotGroupMessageKind, type BotGroupMessageView, type BotGroupNoticeCode,
  type BotGroupPlanStatus, type BotGroupPlanStepStatus, type BotGroupPlanView, type BotGroupReplyMode, type BotGroupSpeakingMode,
  type BotGroupSummary,
} from '../../shared/botGroupChat.js';

export interface MemberRow {
  botId: string;
  position: number;
  lastSeenSequence: number;
  name: string;
  description: string;
  avatar: string;
  avatarColor: string;
  status: string;
}

export interface GroupRow {
  id: string;
  name: string;
  replyMode: BotGroupReplyMode;
  speakingMode: BotGroupSpeakingMode;
  organizerBotId: string | null;
  projectDir: string | null;
  createdAt: number;
  updatedAt: number;
}

export type PlanRow = typeof botGroupPlans.$inferSelect;
export type StepRow = typeof botGroupPlanSteps.$inferSelect;

const PREVIEW_CHARS = 80;

function memberStatus(status: string | null | undefined): BotGroupMemberStatus {
  return status === 'active' || status === 'paused' || status === 'error' || status === 'archived' || status === 'deleting'
    ? status
    : 'missing';
}

export function parseFiles(json: string | null | undefined): string[] {
  try {
    const raw = JSON.parse(json ?? '[]') as unknown;
    return Array.isArray(raw) ? raw.filter((item): item is string => typeof item === 'string') : [];
  } catch {
    return [];
  }
}

const ATTACHMENT_CATEGORIES: ReadonlySet<string> = new Set<BotGroupAttachmentCategory>(['image', 'pdf', 'text', 'office', 'file']);

/** Stored attachments (bot-group-chat.md §3.1); malformed entries are dropped. */
export function parseAttachments(json: string | null | undefined): BotGroupAttachment[] {
  let raw: unknown;
  try {
    raw = JSON.parse(json ?? '[]');
  } catch {
    return [];
  }
  if (!Array.isArray(raw)) return [];
  return raw.flatMap((item): BotGroupAttachment[] => {
    if (!item || typeof item !== 'object') return [];
    const entry = item as Record<string, unknown>;
    if (typeof entry.id !== 'string' || typeof entry.name !== 'string' || typeof entry.mimeType !== 'string'
      || typeof entry.category !== 'string' || !ATTACHMENT_CATEGORIES.has(entry.category)) return [];
    return [{
      id: entry.id,
      name: entry.name,
      category: entry.category as BotGroupAttachmentCategory,
      mimeType: entry.mimeType,
      size: typeof entry.size === 'number' && Number.isFinite(entry.size) ? entry.size : 0,
      url: typeof entry.url === 'string' ? entry.url : null,
      path: typeof entry.path === 'string' ? entry.path : null,
      ...(entry.annotated === true ? { annotated: true } : {}),
    }];
  });
}

function planStatus(status: string): BotGroupPlanStatus {
  return status === 'proposed' || status === 'running' || status === 'waiting' || status === 'done'
    || status === 'stopped' || status === 'dismissed' || status === 'superseded'
    ? status
    : 'stopped';
}

function stepStatus(status: string): BotGroupPlanStepStatus {
  return status === 'running' || status === 'done' || status === 'failed' ? status : 'pending';
}

/** Effective 负责人 (§7.1): the chosen member while usable, else the first usable member. */
export function effectiveOrganizer<T extends { botId: string; status: string }>(
  chosen: string | null,
  members: readonly T[],
): T | null {
  const usable = members.filter((member) => member.status === 'active');
  return usable.find((member) => member.botId === chosen) ?? usable[0] ?? null;
}

export function parseMentions(json: string): BotGroupMention {
  try {
    const raw = JSON.parse(json) as { all?: unknown; botIds?: unknown };
    return {
      all: raw.all === true,
      botIds: Array.isArray(raw.botIds) ? raw.botIds.filter((id): id is string => typeof id === 'string') : [],
    };
  } catch {
    return { all: false, botIds: [] };
  }
}

function preview(text: string): string {
  const flat = text.replace(/\s+/g, ' ').trim();
  const chars = Array.from(flat);
  return chars.length <= PREVIEW_CHARS ? flat : `${chars.slice(0, PREVIEW_CHARS - 1).join('')}…`;
}

export const toLocalGroupRow = (row: typeof botGroups.$inferSelect): GroupRow => ({
  ...row,
  replyMode: row.replyMode === 'mentioned' ? 'mentioned' : 'all',
  speakingMode: row.speakingMode === 'sequential' ? 'sequential' : 'auto',
});

const toMemberView = (row: MemberRow): BotGroupMemberView => ({
  actorKind: 'bot',
  botId: row.botId,
  name: row.name,
  avatar: row.avatar,
  avatarColor: row.avatarColor,
  status: memberStatus(row.status),
});

export const toMessageView = (row: typeof botGroupMessages.$inferSelect): BotGroupMessageView => ({
  id: row.id,
  sequence: row.sequence,
  kind: row.kind as BotGroupMessageKind,
  authorKind: row.authorKind,
  authorBotId: row.authorBotId,
  authorName: row.authorName,
  content: row.kind === 'notice' && readBotGroupRuntimeFailureDetail(row.content) ? '' : row.content,
  mentions: parseMentions(row.mentionsJson),
  noticeCode: (row.noticeCode as BotGroupNoticeCode | null) ?? null,
  ...(row.kind === 'notice' ? { runtimeFailureCode: readBotGroupRuntimeFailureDetail(row.content) } : {}),
  planId: row.planId ?? null,
  files: parseFiles(row.filesJson),
  attachments: parseAttachments(row.attachmentsJson),
  createdAt: row.createdAt,
});

export function createLocalBotGroupReads(getDb: () => DbClient['drizzle']) {
  const readMembers = async (groupId: string): Promise<MemberRow[]> => {
    const rows = await getDb().select({
        botId: botGroupMembers.botId,
        position: botGroupMembers.position,
        lastSeenSequence: botGroupMembers.lastSeenSequence,
        name: botProfiles.displayName,
        description: botProfiles.description,
        avatar: botProfiles.avatar,
        avatarColor: botProfiles.avatarColor,
        status: botProfiles.status,
      })
      .from(botGroupMembers)
      .innerJoin(botProfiles, eq(botProfiles.id, botGroupMembers.botId))
      .where(eq(botGroupMembers.groupId, groupId))
      .orderBy(asc(botGroupMembers.position));
    return rows;
  };

  const readSteps = (planId: string): Promise<StepRow[]> =>
    getDb().select()
      .from(botGroupPlanSteps)
      .where(eq(botGroupPlanSteps.planId, planId))
      .orderBy(asc(botGroupPlanSteps.position));

  /** The group's open plan as stored, without restart recovery (callers that own the step). */
  const readOpenPlanRow = async (groupId: string): Promise<PlanRow | null> => {
    const [row] = await getDb().select()
      .from(botGroupPlans)
      .where(and(eq(botGroupPlans.groupId, groupId), inArray(botGroupPlans.status, ['proposed', 'running', 'waiting'])))
      .orderBy(desc(botGroupPlans.createdAt))
      .limit(1);
    return row ?? null;
  };

  const toPlanView = (plan: PlanRow, steps: StepRow[]): BotGroupPlanView => ({
    id: plan.id,
    status: planStatus(plan.status),
    organizerBotId: plan.organizerBotId,
    organizerName: plan.organizerName,
    steps: steps.map((step) => ({
      position: step.position,
      botId: step.botId,
      botName: step.botName,
      task: step.task,
      status: stepStatus(step.status),
      resultMessageId: step.resultMessageId ?? null,
    })),
    currentStep: plan.currentStep ?? null,
    workDir: plan.workDir ?? null,
    branch: plan.branch ?? null,
    createdAt: plan.createdAt,
    updatedAt: plan.updatedAt,
  });

  const readPlanViews = async (planIds: string[], groupId?: string): Promise<BotGroupPlanView[]> => {
    if (planIds.length === 0) return [];
    const db = getDb();
    const plans = await db.select().from(botGroupPlans).where(and(inArray(botGroupPlans.id, planIds), groupId === undefined ? undefined : eq(botGroupPlans.groupId, groupId)));
    if (!plans.length) return [];
    const steps = await db
      .select()
      .from(botGroupPlanSteps)
      .where(inArray(botGroupPlanSteps.planId, plans.map(plan => plan.id)))
      .orderBy(asc(botGroupPlanSteps.position));
    return plans.map((plan) => toPlanView(plan, steps.filter((step) => step.planId === plan.id)));
  };

  const latestMessages = async (groupId: string) => {
    const db = getDb();
    const [latest] = await db
      .select()
      .from(botGroupMessages)
      .where(eq(botGroupMessages.groupId, groupId))
      .orderBy(desc(botGroupMessages.sequence))
      .limit(1);
    const [latestSpoken] = await db
      .select()
      .from(botGroupMessages)
      .where(and(eq(botGroupMessages.groupId, groupId), eq(botGroupMessages.kind, 'message')))
      .orderBy(desc(botGroupMessages.sequence))
      .limit(1);
    // A local group's only person is its owner, so incoming messages are the Bots' messages:
    // replies and plan cards alike. `lastReplyAt` is the newest of them, so a read position
    // seeded from it never leaves the latest plan card looking unread.
    const incoming = await db.select({ createdAt: botGroupMessages.createdAt })
      .from(botGroupMessages)
      .where(and(eq(botGroupMessages.groupId, groupId), eq(botGroupMessages.authorKind, 'bot'),
        inArray(botGroupMessages.kind, ['message', 'plan'])))
      .orderBy(desc(botGroupMessages.sequence)).limit(99);
    return { latest, latestSpoken, lastReplyAt: incoming[0]?.createdAt ?? 0,
      incomingMessageTimes: incoming.reverse().map((row) => new Date(row.createdAt).toISOString()) };
  };

  const readMessagePage = async (groupId: string, before: number | null, limit: number) => {
    const db = getDb();
    const page = await db
      .select()
      .from(botGroupMessages)
      .where(and(
        eq(botGroupMessages.groupId, groupId),
        ...(before !== null ? [lt(botGroupMessages.sequence, before)] : []),
      ))
      .orderBy(desc(botGroupMessages.sequence))
      .limit(limit + 1);
    const hasMoreBefore = page.length > limit;
    const messages = page.slice(0, limit).reverse().map(toMessageView);
    return { messages, hasMoreBefore };
  };

  return { readMembers, readSteps, readOpenPlanRow, readPlanViews, latestMessages, readMessagePage };
}

export function projectLocalGroupSummary(
  group: GroupRow,
  members: MemberRow[],
  { latestSpoken, lastReplyAt, incomingMessageTimes }: Awaited<ReturnType<ReturnType<typeof createLocalBotGroupReads>['latestMessages']>>,
  openPlan: PlanRow | null,
  openSteps: StepRow[],
): BotGroupSummary {
  const currentStep = openSteps.find(step => step.position === openPlan?.currentStep);
  return {
    id: group.id,
    name: group.name,
    replyMode: group.replyMode,
    speakingMode: group.speakingMode,
    members: members.map(toMemberView),
    organizerBotId: effectiveOrganizer(group.organizerBotId, members)?.botId ?? null,
    projectDir: group.projectDir,
    openPlan: openPlan
      ? {
        id: openPlan.id,
        status: planStatus(openPlan.status),
        currentStep: openPlan.currentStep ?? null,
        stepCount: openSteps.length,
        currentBotName: currentStep
          ? members.find((member) => member.botId === currentStep.botId)?.name ?? currentStep.botName
          : null,
        currentStepStatus: currentStep ? stepStatus(currentStep.status) : null,
      }
      : null,
    planningBotId: null,
    lastReplyAt,
    incomingMessageTimes,
    lastMessage: latestSpoken
      ? {
          authorKind: latestSpoken.authorKind,
          authorName: latestSpoken.authorName,
          preview: preview(latestSpoken.content
            || parseAttachments(latestSpoken.attachmentsJson).map((attachment) => attachment.name).join(', ')),
          createdAt: latestSpoken.createdAt,
        }
      : null,
    speakingBotIds: [],
    createdAt: group.createdAt,
    updatedAt: group.updatedAt,
  };
}

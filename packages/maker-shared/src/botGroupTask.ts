import type { BotGroupMessageView } from './botGroupChat';
import { readBotCollaborationMeta, type BotCollaborationMeta } from './botCollaboration';
import { stripBotGroupAttachmentLinks } from './botGroupAttachmentLinks';

export const BOT_GROUP_TASK_NAMESPACE = 'cindy.task';
export const BOT_GROUP_TASK_SCHEMA_REVISION = 1;

export type BotGroupTaskCardState = 'started' | 'waiting' | 'completed' | 'failed' | 'cancelled' | 'timed-out';
const STATES: readonly BotGroupTaskCardState[] = ['started', 'waiting', 'completed', 'failed', 'cancelled', 'timed-out'];

export interface BotGroupTaskCardView {
  meta: BotCollaborationMeta;
  state: BotGroupTaskCardState;
  title: string;
  summary?: string;
}

export interface BotGroupTaskCard {
  type: 'card';
  namespace: typeof BOT_GROUP_TASK_NAMESPACE;
  schemaRevision: typeof BOT_GROUP_TASK_SCHEMA_REVISION;
  fallback: string;
  data: { meta: BotCollaborationMeta; state: BotGroupTaskCardState; title: string; summary?: string };
}

export function botGroupMessageSummaryText(
  message: Pick<BotGroupMessageView, 'content' | 'task' | 'deleted'> & Partial<Pick<BotGroupMessageView, 'liveTask' | 'liveTasks'>>,
): string {
  const primaryLiveTask = message.liveTasks?.find(task => task.presentation !== 'compact')
    ?? (message.liveTask && message.liveTask.presentation !== 'compact' ? message.liveTask : undefined);
  const text = message.content.trim()
    || (message.deleted ? '' : message.task?.title.trim() ?? primaryLiveTask?.title.trim() ?? '');
  return stripBotGroupAttachmentLinks(text);
}

const TITLE_MAX = 120;
const SUMMARY_MAX = 400;

export interface BotGroupTaskCardLabels {
  task: string;
  untitled: string;
  states: Record<BotGroupTaskCardState, string>;
}

function clip(value: string, max: number): string {
  const text = value.replace(/\s+/g, ' ').trim();
  if (text.length <= max) return text;
  let end = max - 1;
  const high = text.charCodeAt(end - 1);
  if (high >= 0xd800 && high <= 0xdbff) end -= 1;
  return `${text.slice(0, end)}…`;
}

export function buildBotGroupTaskCard(view: BotGroupTaskCardView, labels: BotGroupTaskCardLabels): BotGroupTaskCard {
  const title = clip(view.title, TITLE_MAX) || clip(labels.untitled, TITLE_MAX);
  const summary = view.summary ? clip(view.summary, SUMMARY_MAX) : undefined;
  return {
    type: 'card',
    namespace: BOT_GROUP_TASK_NAMESPACE,
    schemaRevision: BOT_GROUP_TASK_SCHEMA_REVISION,
    fallback: `[${labels.task}] ${title} · ${labels.states[view.state]}${summary ? `: ${summary}` : ''}`,
    data: { meta: view.meta, state: view.state, title, ...(summary ? { summary } : {}) },
  };
}

function viewFromFields(data: Record<string, unknown>): BotGroupTaskCardView | null {
  const meta = readBotCollaborationMeta(data.meta);
  if (!meta || meta.role !== 'delegation-request') return null;
  if (typeof data.state !== 'string' || !STATES.includes(data.state as BotGroupTaskCardState)) return null;
  if (typeof data.title !== 'string') return null;
  if (data.summary !== undefined && typeof data.summary !== 'string') return null;
  return {
    meta,
    state: data.state as BotGroupTaskCardState,
    title: clip(data.title, TITLE_MAX),
    ...(data.summary ? { summary: clip(data.summary, SUMMARY_MAX) } : {}),
  };
}

export function readBotGroupTaskCard(block: unknown): BotGroupTaskCardView | null {
  if (!block || typeof block !== 'object') return null;
  const value = block as { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown };
  if (value.type !== 'card' || value.namespace !== BOT_GROUP_TASK_NAMESPACE
    || value.schemaRevision !== BOT_GROUP_TASK_SCHEMA_REVISION) return null;
  const data = value.data && typeof value.data === 'object' && !Array.isArray(value.data)
    ? value.data as Record<string, unknown> : null;
  return data ? viewFromFields(data) : null;
}

export function parseBotGroupTaskCardView(value: unknown): BotGroupTaskCardView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  return viewFromFields(value as Record<string, unknown>);
}

export const BOT_GROUP_LIVE_TASK_SCHEMA_REVISION = 2;
export type BotGroupLiveTaskState = 'running' | 'waiting' | 'idle' | 'failed';
export type BotGroupLiveTaskPresentation = 'compact';
const LIVE_STATES: readonly BotGroupLiveTaskState[] = ['running', 'waiting', 'idle', 'failed'];

export function botGroupLiveTaskStateOfPhase(phase: string | undefined): BotGroupLiveTaskState | undefined {
  return phase === 'running' || phase === 'provisioning' ? 'running' : phase === 'needs-interaction' ? 'waiting'
    : phase === 'error' ? 'failed' : phase === 'completed' ? 'idle' : undefined;
}

export interface BotGroupLiveTaskView {
  taskId: string;
  deviceId: string | null;
  title: string;
  state: BotGroupLiveTaskState;
  requesterName: string;
  botName: string;
  presentation?: BotGroupLiveTaskPresentation;
  prUrl?: string;
  summary?: string;
}

export interface BotGroupLiveTaskCardLabels {
  task: string;
  untitled: string;
  states: Record<BotGroupLiveTaskState, string>;
}

const PR_URL = /^https:\/\/github\.com\/[A-Za-z0-9_.-]+\/[A-Za-z0-9_.-]+\/pull\/\d+$/;
const NAME_MAX = 80;
const LINE_MAX = 80;

const MARKDOWN_BLOCK_PREFIX_RE = /^(?:#{1,6}\s+|>\s*|[-*+]\s+\[[ xX]\]\s+|[-*+]\s+|\d+[.)]\s+)/;

function stripMarkdownBlockPrefixes(raw: string): string {
  const trimmed = raw.trimStart();
  let rest = trimmed;
  let matched = false;
  for (;;) {
    if (rest.startsWith('```')) return '';
    const m = MARKDOWN_BLOCK_PREFIX_RE.exec(rest);
    if (!m) break;
    matched = true;
    rest = rest.slice(m[0].length);
  }
  return matched ? rest : raw;
}

function stripMarkdownLinks(input: string): string {
  if (!input.includes('[')) return input;
  let out = '';
  let i = 0;
  let nextCloseBracket = -1;
  let noCloseBracket = false;
  let nextCloseParen = -1;
  let noCloseParen = false;
  while (i < input.length) {
    const isImg = input[i] === '!' && input[i + 1] === '[';
    if ((isImg || input[i] === '[') && !noCloseBracket && !noCloseParen) {
      const openBracket = isImg ? i + 1 : i;
      if (nextCloseBracket <= openBracket) {
        nextCloseBracket = input.indexOf(']', openBracket + 1);
        if (nextCloseBracket < 0) noCloseBracket = true;
      }
      if (!noCloseBracket && input[nextCloseBracket + 1] === '(') {
        const parenSearchStart = nextCloseBracket + 2;
        if (nextCloseParen < parenSearchStart) {
          nextCloseParen = input.indexOf(')', parenSearchStart);
          if (nextCloseParen < 0) noCloseParen = true;
        }
        if (!noCloseParen) {
          out += input.slice(openBracket + 1, nextCloseBracket);
          i = nextCloseParen + 1;
          continue;
        }
      }
    }
    out += input[i]!;
    i += 1;
  }
  return out;
}

export function botGroupLiveTaskReplyLine(reply: string): string {
  for (const raw of reply.split(/\r?\n/)) {
    const line = stripMarkdownLinks(stripMarkdownBlockPrefixes(raw))
      .replace(/(\*\*|__|~~|`)/g, '')
      .replace(/(^|[\s(])[*_]([^*_\s][^*_]*)[*_](?=$|[\s.,;:!?)])/g, '$1$2');
    const text = clip(line, LINE_MAX);
    if (text) return text;
  }
  return '';
}

export function buildBotGroupLiveTaskCard(view: BotGroupLiveTaskView, labels: BotGroupLiveTaskCardLabels) {
  const title = clip(view.title, TITLE_MAX) || clip(labels.untitled, TITLE_MAX);
  const compact = view.presentation === 'compact';
  const summary = !compact && view.summary ? clip(view.summary, LINE_MAX) : '';
  const prUrl = !compact && view.prUrl && PR_URL.test(view.prUrl) ? view.prUrl : undefined;
  return {
    type: 'card' as const,
    namespace: BOT_GROUP_TASK_NAMESPACE,
    schemaRevision: BOT_GROUP_LIVE_TASK_SCHEMA_REVISION,
    fallback: `[${labels.task}] ${title} · ${labels.states[view.state]}${summary ? ` · ${summary}` : ''}${prUrl ? ` · ${prUrl}` : ''}`,
    data: { taskId: view.taskId, deviceId: view.deviceId, title, state: view.state,
      requesterName: compact ? '' : clip(view.requesterName, NAME_MAX), botName: clip(view.botName, NAME_MAX),
      ...(compact ? { presentation: 'compact' as const } : {}),
      ...(prUrl ? { prUrl } : {}), ...(summary ? { summary } : {}) },
  };
}

export function readBotGroupLiveTaskCard(block: unknown): BotGroupLiveTaskView | null {
  if (!block || typeof block !== 'object') return null;
  const value = block as { type?: unknown; namespace?: unknown; schemaRevision?: unknown; data?: unknown };
  if (value.type !== 'card' || value.namespace !== BOT_GROUP_TASK_NAMESPACE
    || value.schemaRevision !== BOT_GROUP_LIVE_TASK_SCHEMA_REVISION) return null;
  return parseBotGroupLiveTaskView(value.data);
}

export function readBotGroupLiveTaskCards(blocks: readonly unknown[]): BotGroupLiveTaskView[] {
  const seen = new Set<string>();
  const cards: BotGroupLiveTaskView[] = [];
  for (const block of blocks) {
    const card = readBotGroupLiveTaskCard(block);
    if (!card || seen.has(card.taskId)) continue;
    seen.add(card.taskId);
    cards.push(card);
  }
  return cards;
}

export function parseBotGroupLiveTaskView(value: unknown): BotGroupLiveTaskView | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (typeof data.taskId !== 'string' || !/^[\w-]{1,128}$/.test(data.taskId)) return null;
  if (data.deviceId !== null && (typeof data.deviceId !== 'string' || !/^[\w.:-]{1,128}$/.test(data.deviceId))) return null;
  const state = data.state;
  if (typeof state !== 'string' || !LIVE_STATES.includes(state as BotGroupLiveTaskState)) return null;
  if (typeof data.title !== 'string' || typeof data.requesterName !== 'string' || typeof data.botName !== 'string') return null;
  const presentation = data.presentation === 'compact' ? 'compact' as const : undefined;
  if (data.prUrl !== undefined && (typeof data.prUrl !== 'string' || !PR_URL.test(data.prUrl))) return null;
  if (data.summary !== undefined && typeof data.summary !== 'string') return null;
  const summary = !presentation && typeof data.summary === 'string' ? clip(data.summary, LINE_MAX) : '';
  return { taskId: data.taskId, deviceId: data.deviceId as string | null, title: clip(data.title, TITLE_MAX),
    state: state as BotGroupLiveTaskState, requesterName: presentation ? '' : clip(data.requesterName, NAME_MAX), botName: clip(data.botName, NAME_MAX),
    ...(presentation ? { presentation } : {}),
    ...(!presentation && data.prUrl ? { prUrl: data.prUrl as string } : {}), ...(summary ? { summary } : {}) };
}

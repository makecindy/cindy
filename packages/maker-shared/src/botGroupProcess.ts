import { buildMessageToolResultPairing, parseMessageToolUse } from './messageNormalize';
import { isSyntheticTriggerContent } from './syntheticTrigger';
import { segmentTeammateWork, type ProjectableWorkChild, type WorkActivityMessageLike } from './workActivityProjection';

export interface BotGroupStartedTaskRef {
  taskId: string;
  deviceId?: string | null;
}

export interface BotGroupProcessRef {
  groupId: string;
  executionId: string;
  sessionId: string;
  clientId: string;
  deviceId?: string;
  durationMs?: number;
  startedTasks?: BotGroupStartedTaskRef[];
}

const STARTED_TASK_ID_RE = /^[\w-]{1,128}$/;
const STARTED_TASK_DEVICE_RE = /^[\w.:-]{1,128}$/;
const STARTED_TASKS_MAX = 20;

function parseStartedTasks(value: unknown): BotGroupStartedTaskRef[] | undefined {
  if (!Array.isArray(value)) return undefined;
  const seen = new Set<string>();
  const tasks: BotGroupStartedTaskRef[] = [];
  for (const item of value) {
    if (!item || typeof item !== 'object' || Array.isArray(item)) continue;
    const entry = item as Record<string, unknown>;
    if (typeof entry.taskId !== 'string' || !STARTED_TASK_ID_RE.test(entry.taskId) || seen.has(entry.taskId)) continue;
    if (entry.deviceId !== undefined && entry.deviceId !== null
      && (typeof entry.deviceId !== 'string' || !STARTED_TASK_DEVICE_RE.test(entry.deviceId))) continue;
    seen.add(entry.taskId);
    tasks.push({
      taskId: entry.taskId,
      ...(typeof entry.deviceId === 'string' ? { deviceId: entry.deviceId } : entry.deviceId === null ? { deviceId: null } : {}),
    });
    if (tasks.length >= STARTED_TASKS_MAX) break;
  }
  return tasks.length ? tasks : undefined;
}

export function botGroupProcessCard(ref: BotGroupProcessRef) {
  return { type: 'card', namespace: 'cindy.work-record', schemaRevision: 1, fallback: '', data: { ...ref } };
}
export function readBotGroupProcessCard(value: unknown): BotGroupProcessRef | null {
  if (!value || typeof value !== 'object') return null;
  const block = value as Record<string, unknown>;
  if (block.type !== 'card' || block.namespace !== 'cindy.work-record' || block.schemaRevision !== 1
    || !block.data || typeof block.data !== 'object') return null;
  return parseBotGroupProcessRef(block.data);
}
export function parseBotGroupProcessRef(value: unknown): BotGroupProcessRef | null {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return null;
  const data = value as Record<string, unknown>;
  if (!['groupId', 'executionId', 'sessionId', 'clientId'].every(key => typeof data[key] === 'string'
    && (data[key] as string).length > 0 && (data[key] as string).length <= 500)) return null;
  const startedTasks = parseStartedTasks(data.startedTasks);
  return { groupId: data.groupId as string, executionId: data.executionId as string,
    sessionId: data.sessionId as string, clientId: data.clientId as string,
    ...(typeof data.deviceId === 'string' && data.deviceId.length > 0 && data.deviceId.length <= 500
      ? { deviceId: data.deviceId } : {}),
    ...(typeof data.durationMs === 'number' && Number.isFinite(data.durationMs) && data.durationMs >= 0
      ? { durationMs: data.durationMs } : {}),
    ...(startedTasks ? { startedTasks } : {}) };
}
export interface BotGroupProcessMessage {
  clientId: string;
  role: string;
  content: unknown;
  createdAt?: string;
  toolUseId?: string | null;
  agentMeta?: { assistantPhase?: unknown; botPrivateReply?: unknown; botGroupLane?: unknown; replyToClientId?: unknown; failedSamplingAttempt?: unknown;
    turnCompleted?: unknown; isSyntheticTrigger?: unknown; toolResultIsError?: unknown } | null;
}
export function isBotGroupProcessMessageVisible(row: BotGroupProcessMessage): boolean {
  const meta = row.agentMeta;
  return !meta?.failedSamplingAttempt && (!meta?.botPrivateReply || meta.botGroupLane === true
    || typeof meta.replyToClientId === 'string' && meta.replyToClientId.startsWith('bot-group:'));
}
export interface BotGroupProcessNote { id: string; text: string }
export async function readBotGroupProcessMessages(
  ref: BotGroupProcessRef,
  read: (clientId: string) => Promise<readonly BotGroupProcessMessage[]>,
  cancelled: () => boolean,
  onBoundary?: () => void,
): Promise<BotGroupProcessMessage[]> {
  const messages: BotGroupProcessMessage[] = [];
  const seen = new Set<string>();
  let cursor = ref.clientId;
  let completed = false;
  for (;;) {
    const page = await read(cursor);
    if (cancelled()) return [];
    const anchor = page.findIndex(row => row.clientId === cursor);
    if (anchor < 0) throw new Error('Group process history anchor unavailable');
    if (!messages.length) messages.push(page[anchor]!);
    const tail = page.slice(anchor + 1).filter(row => !seen.has(row.clientId));
    if (!tail.length) return messages;
    for (const row of tail) {
      seen.add(row.clientId);
      const meta = row.agentMeta;
      if (completed && row.role !== 'thinking' && row.role !== 'tool_result'
        || row.role === 'user' && meta?.isSyntheticTrigger !== true && !isSyntheticTriggerContent(row.content)) {
        onBoundary?.();
        return messages;
      }
      if (isBotGroupProcessMessageVisible(row)) {
        messages.push(row.role === 'thinking' || row.role === 'assistant'
          && (meta?.assistantPhase === 'final_answer' || meta?.turnCompleted === true && meta?.assistantPhase !== 'commentary')
          ? { ...row, content: '' } : row);
      }
      if (meta?.turnCompleted === true && !meta.failedSamplingAttempt) completed = true;
    }
    cursor = tail[tail.length - 1]!.clientId;
  }
}

export async function readBotGroupProcessNotes(
  ref: BotGroupProcessRef, read: (clientId: string) => Promise<readonly BotGroupProcessMessage[]>, cancelled: () => boolean,
): Promise<BotGroupProcessNote[]> {
  const messages = await readBotGroupProcessMessages(ref, read, cancelled);
  return projectBotGroupProcess(messages, false).segments.flatMap(segment =>
    segment.kind === 'content' ? [{ id: segment.key, text: segment.item.text ?? '' }] : []);
}

export type BotGroupProcessChild = ProjectableWorkChild & { text?: string };

function scanBotGroupProcess(messages: readonly BotGroupProcessMessage[], visible?: BotGroupProcessMessage[]) {
  let start = Infinity;
  let end = -Infinity;
  for (const row of messages) {
    if (!isBotGroupProcessMessageVisible(row)) continue;
    visible?.push(row);
    if (!row.createdAt) continue;
    const time = Date.parse(row.createdAt);
    if (!Number.isFinite(time)) continue;
    start = Math.min(start, time);
    end = Math.max(end, time);
  }
  return start === Infinity
    ? { startedAtMs: undefined, durationMs: undefined }
    : { startedAtMs: start, durationMs: end - start };
}

export function getBotGroupProcessTiming(messages: readonly BotGroupProcessMessage[]) {
  return scanBotGroupProcess(messages);
}

export function projectBotGroupProcess(messages: readonly BotGroupProcessMessage[], running: boolean) {
  const visible: BotGroupProcessMessage[] = [];
  const { startedAtMs, durationMs } = scanBotGroupProcess(messages, visible);
  const pairing = buildMessageToolResultPairing(visible);
  const items: BotGroupProcessChild[] = [];
  let lastWork = -1;
  for (let index = visible.length - 1; index >= 0; index--) {
    if (['assistant', 'thinking', 'tool_use', 'tool_result'].includes(visible[index]!.role)) {
      lastWork = index;
      break;
    }
  }
  for (const [index, row] of visible.entries()) {
    const key = row.clientId;
    if (row.role === 'thinking') items.push({ kind: 'thinking', key, message: { clientId: key, content: '' } });
    else if (row.role === 'tool_use') {
      const tool = parseMessageToolUse(row);
      const result = pairing.resultContentFor(row, tool);
      const resultIsError = result === undefined ? undefined : pairing.resultIsErrorFor(row, tool);
      const message: WorkActivityMessageLike = { clientId: key, content: '', toolName: tool.mcpToolName ?? tool.toolName, toolInput: tool.input, acp: tool.acp };
      items.push({ kind: 'tools', key, toolCalls: [message],
        resultMap: result === undefined ? new Map() : new Map([[key, result]]),
        ...(resultIsError === undefined ? {} : { resultIsErrorMap: new Map([[key, resultIsError]]) }),
        settledIds: pairing.hasResultFor(row, tool) ? new Set([key]) : new Set() });
    } else if (row.role === 'assistant' && (row.agentMeta?.assistantPhase === 'commentary'
      || !row.agentMeta?.assistantPhase && row.agentMeta?.turnCompleted !== true && (running || index < lastWork))) {
      const text = botGroupProcessText(row.content).trim();
      if (text && !/^(?:NO_REPLY|SILENT)$/i.test(text)) items.push({ kind: 'text', key, text });
    }
  }
  return { segments: segmentTeammateWork(items, item => item.kind !== 'text'), startedAtMs, durationMs, running };
}

export function botGroupProcessText(content: unknown): string {
  if (typeof content === 'string') return content;
  if (Array.isArray(content)) return content.map(botGroupProcessText).filter(Boolean).join('\n');
  if (content && typeof content === 'object') {
    const block = content as Record<string, unknown>;
    if (block.type === 'text' && typeof block.text === 'string') return block.text;
  }
  return '';
}

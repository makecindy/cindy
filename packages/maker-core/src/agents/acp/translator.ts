import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createTwoFilesPatch } from 'diff';
import { isClaudeSubagentToolName } from '@cindy/maker-shared/agent-task';
import { isAntigravityProviderId } from '@cindy/maker-shared/branding';
import {
  ACP_POLICY_REFUSAL_REASON,
  extractProviderSafetyRefusalCategory,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
} from '@cindy/maker-shared/error-redaction';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import {
  collectNativeToolMedia,
  type NativeToolMedia,
} from '@cindy/maker-shared/tool-process-media';
import type { MessageSourcePlugin } from '@cindy/maker-shared/message-source';
import type { AgentEvent, UsageSnapshot, UserMessageEventData } from '../../types/events.js';
import type { TakeMcpToolResult } from '../base-agent.js';
import { AntigravityTaskNoticeFilter } from './antigravity-task-notice.js';
import {
  clipMcpToolResultText,
  isPortableAcpToolMedia,
  parseAcpMcpToolName,
  readAcpMcpInvocationId,
  resolveHostMcpReceipt,
  shouldAttachHostMcpProcessMedia,
} from './mcp-tool-result.js';
import {
  asNonEmptyString,
  asRecord,
  normalizeToolCallFields,
  type AcpCindyRefusal,
  type AcpPlanEntry,
  type AcpRecord,
  type AcpPromptUsageReceipt,
  type AcpStopReason,
  type AcpToolCallFields,
  type AcpTurnTiming,
} from './protocol.js';

const MAX_TOOL_OUTPUT_CHARS = 200_000;
const MAX_RECENT_PERMISSION_REJECTIONS = 256;
const MAX_MCP_INVOCATION_OWNERS = 4096;
export interface AcpMcpInvocationOwner {
  toolCallId: string;
  token: symbol;
  settled: boolean;
}

interface ToolState extends AcpToolCallFields {
  mcpInvocationToken?: symbol;
  settled: boolean;
}

type ToolCallSource = 'update' | 'declaration' | 'permission';

interface ThinkingBlock {
  blockId: string;
  startedAt: number;
  text: string;
}

export interface AcpUpdateTranslatorOptions {
  blockIdPrefix: string;
  now?: () => number;
  takeMcpToolResult?: TakeMcpToolResult;
  mcpServerNames?: readonly string[];
  mcpInvocationOwners?: Map<string, AcpMcpInvocationOwner>;
  userMessageSource?: MessageSourcePlugin;
}

export type AcpTurnOutcome =
  | { stopReason: AcpStopReason; policyRefusal?: AcpCindyRefusal; denialSummary?: string; contextSnapshot?: Pick<UsageSnapshot, 'contextTokens' | 'contextWindow'> }
  | { error: string; reason?: string; signals?: Record<string, unknown>; contextSnapshot?: Pick<UsageSnapshot, 'contextTokens' | 'contextWindow'> };

function clip(text: string): string {
  return clipMcpToolResultText(text, MAX_TOOL_OUTPUT_CHARS);
}

function stringify(value: unknown): string {
  if (typeof value === 'string') return value;
  try {
    return JSON.stringify(value, null, 2) ?? '';
  } catch {
    return '';
  }
}

function rememberBoundedId(ids: Set<string>, id: string, limit: number): void {
  if (ids.has(id)) return;
  if (ids.size >= limit) {
    const oldest = ids.values().next().value;
    if (oldest !== undefined) ids.delete(oldest);
  }
  ids.add(id);
}

function contentBlockText(block: AcpRecord): string {
  switch (block.type) {
    case 'text':
      return typeof block.text === 'string' ? block.text : '';
    case 'resource_link':
      return asNonEmptyString(block.uri) ?? '';
    case 'resource': {
      const resource = asRecord(block.resource);
      return typeof resource.text === 'string' ? resource.text : asNonEmptyString(resource.uri) ?? '';
    }
    default:
      return '';
  }
}

function contentBlockMediaPlaceholder(block: AcpRecord): string {
  if (block.type === 'image') return '[image]';
  if (block.type === 'audio') return '[audio]';
  return '';
}

function userBlockText(value: unknown): string {
  const block = asRecord(value);
  return contentBlockText(block) || contentBlockMediaPlaceholder(block);
}

interface PendingEcho {
  blocks: string[];
  turnsLeft: number;
}

function takeEchoedBlocks(pending: string[], text: string): boolean {
  for (let start = 0; start < pending.length; start += 1) {
    let rest = text;
    for (let end = start; end < pending.length; end += 1) {
      const block = pending[end]!;
      if (end > start && !rest.startsWith(block)) rest = rest.replace(/^\n+/, '');
      if (!rest.startsWith(block)) break;
      rest = rest.slice(block.length);
      if (rest) continue;
      pending.splice(start, end - start + 1);
      return true;
    }
  }
  return false;
}

export function collectAcpToolProcessMedia(
  content: readonly unknown[] | undefined,
  rawOutput: unknown,
): NativeToolMedia[] {
  const blocks: unknown[] = [];
  for (const entry of content ?? []) {
    const item = asRecord(entry);
    if (item.type === 'content' && item.content && typeof item.content === 'object') {
      blocks.push(item.content);
    } else if (item.type !== 'diff' && item.type !== 'terminal') {
      blocks.push(item);
    }
  }
  const fromContent = collectNativeToolMedia(blocks).filter(isPortableAcpToolMedia);
  if (fromContent.length > 0) return fromContent;
  const rawBlocks = Array.isArray(rawOutput) ? rawOutput : asRecord(rawOutput).content;
  return collectNativeToolMedia(rawBlocks).filter(isPortableAcpToolMedia);
}

export function renderAcpToolContent(content: readonly unknown[] | undefined, rawOutput: unknown): string {
  const parts: string[] = [];
  const mediaPlaceholders: string[] = [];
  for (const entry of content ?? []) {
    const item = asRecord(entry);
    if (item.type === 'content') {
      const block = asRecord(item.content);
      const text = contentBlockText(block);
      if (text) parts.push(text);
      else {
        const placeholder = contentBlockMediaPlaceholder(block);
        if (placeholder) mediaPlaceholders.push(placeholder);
      }
    } else if (item.type === 'diff') {
      const path = asNonEmptyString(item.path) ?? 'file';
      const oldText = typeof item.oldText === 'string' ? item.oldText : '';
      const newText = typeof item.newText === 'string' ? item.newText : '';
      parts.push(createTwoFilesPatch(path, path, oldText, newText, undefined, undefined, { context: 3 }));
    } else if (item.type === 'terminal') {
      const terminalId = asNonEmptyString(item.terminalId);
      if (terminalId) parts.push(`[terminal ${terminalId}]`);
    }
  }
  if (parts.length === 0 && mediaPlaceholders.length > 0) {
    return clip(mediaPlaceholders.join('\n'));
  }
  if (parts.length === 0 && rawOutput !== undefined && rawOutput !== null) {
    const text = stringify(rawOutput);
    if (text) parts.push(text);
  }
  return clip(parts.join('\n'));
}

export function acpToolDisplayName(fields: Pick<AcpToolCallFields, 'title' | 'name' | 'kind'>): string {
  return fields.title ?? fields.name ?? fields.kind ?? 'tool';
}

function toCindyPlanStatus(status: string): 'pending' | 'in_progress' | 'completed' {
  switch (status.toLowerCase()) {
    case 'completed':
    case 'done':
    case 'cancelled':
    case 'canceled':
    case 'skipped':
      return 'completed';
    case 'in_progress':
    case 'inprogress':
    case 'running':
      return 'in_progress';
    default:
      return 'pending';
  }
}

const ANTIGRAVITY_SERVICE_NOTICE = [
  '⚠ This service has been disabled in this account for violation of Terms of Service.',
  'Please submit an appeal to continue using this product.',
  'Submit Appeal: https://antigravity.google.com/appeal',
].join('\n');

function normalizeServiceNotice(text: string): string {
  return text.trim().replace(/^⚠\uFE0F/, '⚠').replaceAll('\r\n', '\n');
}

export class AcpUpdateTranslator {
  private segmentText = '';
  private segmentMessageId: string | undefined;
  private idleFlushedText = '';
  private lastText = '';
  private flushedAnswerSegments = 0;
  private checkingServiceNotice = false;
  private taskNotices?: AntigravityTaskNoticeFilter;
  private releasedAfterDenial = false;
  private thinking: ThinkingBlock | null = null;
  private thinkingSeq = 0;
  private planTurnId: string | undefined;
  private readonly tools = new Map<string, ToolState>();
  private readonly recentPermissionRejections = new Set<string>();
  private readonly invocationToolCallIds = new Set<string>();
  private readonly cancelledMcpInvocationIds = new Set<string>();
  private readonly settledToolCalls = new Set<string>();
  private userMessage: { id?: string; text: string; receivedAt: number } | null = null;
  private pendingEchoes: PendingEcho[] = [];
  private plan: AcpPlanEntry[] | null = null;
  private readonly now: () => number;

  constructor(private readonly options: AcpUpdateTranslatorOptions) {
    this.now = options.now ?? Date.now;
  }

  beginPrompt(providerId?: string | null, prompt: readonly unknown[] = []): void {
    this.pendingEchoes.push({ blocks: prompt.map(userBlockText), turnsLeft: 1 });
    this.flushedAnswerSegments = 0;
    const antigravity = isAntigravityProviderId(providerId);
    this.checkingServiceNotice = antigravity;
    this.releasedAfterDenial = false;
    this.taskNotices = antigravity ? new AntigravityTaskNoticeFilter() : undefined;
  }

  noteSteer(prompt: readonly unknown[]): PendingEcho {
    const echo = { blocks: prompt.map(userBlockText), turnsLeft: 2 };
    this.pendingEchoes.push(echo);
    return echo;
  }

  watchReleasedReply(): void {
    this.releasedAfterDenial = false;
  }

  private get pendingSegment(): string {
    return this.segmentText + (this.taskNotices?.unconfirmedText ?? '');
  }

  takeServiceUnavailableNotice(): boolean {
    if (!this.checkingServiceNotice || normalizeServiceNotice(this.pendingSegment) !== ANTIGRAVITY_SERVICE_NOTICE) return false;
    this.taskNotices?.finish();
    this.checkingServiceNotice = false;
    this.segmentText = '';
    this.segmentMessageId = undefined;
    return true;
  }

  verificationWarning(): boolean {
    const replyText = this.idleFlushedText + this.pendingSegment;
    return /^⚠\uFE0F?\s+Verification Required$/.test((replyText || this.lastText).trim());
  }

  licenseWarning(): boolean {
    const pendingText = (this.idleFlushedText + this.pendingSegment).trim();
    if (this.flushedAnswerSegments + Number(pendingText.length > 0) !== 1) return false;
    const text = pendingText || this.lastText.trim();
    return text.length <= 1000 && /^⚠\uFE0F?\s+You do not have a valid license\b[\s\S]*\(#3501\)$/.test(text);
  }

  finishVerificationWarning(): AgentEvent[] {
    const events = this.flushPending();
    this.lastText = '';
    return events;
  }

  getPlan(): AcpPlanEntry[] | null {
    return this.plan;
  }

  getToolCall(toolCallId: string): AcpToolCallFields | undefined {
    return this.tools.get(toolCallId);
  }

  getMcpToolName(toolCallId: string): string | undefined {
    const tool = this.tools.get(toolCallId);
    if (!tool) return undefined;
    const mcp = this.mountedMcpTool(tool);
    return mcp ? `mcp:${mcp.serverName}:${mcp.toolName}` : undefined;
  }

  isPermissionRejected(toolCallId: string): boolean {
    return this.recentPermissionRejections.has(toolCallId);
  }

  shouldIgnoreToolUpdate(update: AcpRecord): boolean {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return false;
    const id = asNonEmptyString(update.toolCallId);
    if (id === undefined) return false;
    if (this.recentPermissionRejections.has(id)) return true;
    if (update.sessionUpdate === 'tool_call_update' && !this.tools.has(id) && this.settledToolCalls.has(id)) return true;
    const expected = this.tools.get(id)?.mcpInvocationId;
    const actual = readAcpMcpInvocationId(update._meta);
    if (actual && this.cancelledMcpInvocationIds.has(actual)) return true;
    if (expected === null) {
      if (actual === undefined || actual === null) return false;
      return update.sessionUpdate !== 'tool_call' || this.options.mcpInvocationOwners?.has(actual) === true;
    }
    if (expected !== undefined) {
      if (actual === expected) return false;
      if (update.sessionUpdate === 'tool_call' && actual) {
        return this.options.mcpInvocationOwners?.has(actual) === true;
      }
      return true;
    }
    if (update.sessionUpdate === 'tool_call' && actual === undefined) return false;
    if (update.sessionUpdate === 'tool_call_update') {
      return actual !== undefined || this.invocationToolCallIds.has(id);
    }
    if (actual === undefined) return this.invocationToolCallIds.has(id);
    return actual !== null && this.options.mcpInvocationOwners?.has(actual) === true;
  }

  cancelMcpInvocation(toolCallId: string): 'tagged' | 'legacy' | null {
    const tool = this.tools.get(toolCallId);
    if (!tool) return null;
    const parsed = this.mountedMcpTool(tool);
    if (!parsed) return null;
    const invocationId = tool.mcpInvocationId;
    if (!invocationId) {
      this.options.takeMcpToolResult?.({ ...parsed, input: tool.rawInput, discard: true });
      return 'legacy';
    }
    rememberBoundedId(this.cancelledMcpInvocationIds, invocationId, MAX_MCP_INVOCATION_OWNERS);
    this.options.takeMcpToolResult?.({ ...parsed, input: tool.rawInput, invocationId, discard: true });
    return 'tagged';
  }

  handleUpdate(update: AcpRecord, ownsTurnPlan = true): AgentEvent[] {
    const events: AgentEvent[] = [];
    if (update.sessionUpdate === 'user_message_chunk') {
      const id = asNonEmptyString(update.messageId);
      if (this.userMessage?.id !== id) this.flushUserMessage(events);
      this.userMessage ??= { id, text: '', receivedAt: this.now() };
      this.userMessage.text += userBlockText(update.content);
      return events;
    }
    this.flushUserMessage(events);
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const block = asRecord(update.content);
        if (block.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) return events;
        this.closeThinking(events);
        const messageId = asNonEmptyString(update.messageId);
        if (messageId && this.segmentMessageId && messageId !== this.segmentMessageId) this.flushText(events, true);
        if (messageId) this.segmentMessageId = messageId;
        const visible = this.taskNotices?.push(block.text) ?? block.text;
        if (!visible) return events;
        this.segmentText += visible;
        if (this.checkingServiceNotice && this.segmentText.length <= 256 &&
          ANTIGRAVITY_SERVICE_NOTICE.startsWith(normalizeServiceNotice(this.segmentText))) return events;
        const text = this.checkingServiceNotice ? this.segmentText : visible;
        this.checkingServiceNotice = false;
        events.push({ type: 'text', data: { text, isFinal: false } });
        return events;
      }
      case 'agent_thought_chunk': {
        const block = asRecord(update.content);
        if (block.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) return events;
        this.flushText(events);
        if (!this.thinking) {
          this.thinking = { blockId: `${this.options.blockIdPrefix}-think-${++this.thinkingSeq}`, startedAt: this.now(), text: '' };
          events.push({ type: 'thinking', data: { stage: 'start', blockId: this.thinking.blockId, startedAt: this.thinking.startedAt } });
        }
        this.thinking.text += block.text;
        events.push({ type: 'thinking', data: { stage: 'delta', blockId: this.thinking.blockId, text: block.text } });
        return events;
      }
      case 'tool_call':
      case 'tool_call_update': {
        if (this.shouldIgnoreToolUpdate(update)) return events;
        const fields = normalizeToolCallFields(update);
        if (fields) this.upsertTool(fields, events, update.sessionUpdate === 'tool_call' ? 'declaration' : 'update');
        return events;
      }
      case 'plan':
      case 'plan_update': {
        const planRecord = asRecord(update.plan);
        const rawEntries = Array.isArray(update.entries)
          ? update.entries
          : Array.isArray(planRecord.entries)
            ? planRecord.entries
            : null;
        if (!rawEntries) return events;
        const parsed = rawEntries.flatMap((entry) => {
          const record = asRecord(entry);
          const content = asNonEmptyString(record.content) ?? asNonEmptyString(record.title) ?? asNonEmptyString(record.step);
          return content
            ? [{ content, priority: String(record.priority ?? 'medium'), status: String(record.status ?? 'pending') }]
            : [];
        });
        const planKey = ownsTurnPlan ? this.planTurnId ?? randomUUID() : randomUUID();
        if (ownsTurnPlan) {
          this.plan = parsed;
          this.planTurnId = planKey;
        }
        this.flushText(events);
        this.closeThinking(events);
        events.push({
          type: 'tool_use',
          data: {
            toolUseId: `plan:${planKey}`,
            toolName: 'update_plan',
            runtimeActivity: 'snapshot',
            input: {
              plan: parsed.map((entry) => ({
                step: entry.content,
                status: toCindyPlanStatus(entry.status),
              })),
            },
          },
        });
        return events;
      }
      default:
        return events;
    }
  }

  noteToolCall(fields: AcpToolCallFields): { events: AgentEvent[]; toolCall: AcpToolCallFields } {
    const events: AgentEvent[] = [];
    this.flushUserMessage(events);
    const tool = this.upsertTool(fields, events, 'permission');
    return { events, toolCall: { ...tool, ...fields } };
  }

  acceptToolCall(fields: AcpToolCallFields, freshPermissionIntroduction = false): AgentEvent[] {
    const tool = this.tools.get(fields.toolCallId);
    if (!tool || tool.settled) return [];
    const previousInvocationId = tool.mcpInvocationId;
    if (typeof fields.mcpInvocationId === 'string' || (freshPermissionIntroduction && tool.mcpInvocationId === undefined)) {
      this.bindMcpInvocation(tool, fields.mcpInvocationId, true);
    }
    if (tool.mcpInvocationId !== previousInvocationId && tool.mcpInvocationId) {
      const events: AgentEvent[] = [];
      this.emitToolUse(tool, events, true);
      return events;
    }
    return [];
  }

  rejectToolCall(toolCallId: string, message: string): AgentEvent[] {
    const tool = this.tools.get(toolCallId);
    if (!tool || tool.settled) return [];
    tool.settled = true;
    tool.status = 'failed';
    this.releaseMcpInvocation(tool);
    releaseOutput(tool);
    this.recentPermissionRejections.add(toolCallId);
    if (this.recentPermissionRejections.size > MAX_RECENT_PERMISSION_REJECTIONS) {
      this.recentPermissionRejections.delete(this.recentPermissionRejections.values().next().value!);
    }
    return [
      {
        type: 'tool_result_full',
        data: {
          toolUseId: tool.toolCallId,
          fullText: clip(message),
          isError: true,
        },
      },
      {
        type: 'tool_result',
        data: { summary: 'failed', toolUseIds: [tool.toolCallId] },
      },
    ];
  }

  flushPending(): AgentEvent[] {
    const events: AgentEvent[] = [];
    this.flushUserMessage(events);
    this.flushText(events, true);
    this.closeThinking(events);
    return events;
  }

  flushPendingUserMessage(): AgentEvent[] {
    const events: AgentEvent[] = [];
    if (!this.checkingServiceNotice || !this.pendingSegment) this.flushUserMessage(events);
    return events;
  }

  flushPendingText(): AgentEvent[] {
    if (this.checkingServiceNotice) return [];
    const events: AgentEvent[] = [];
    this.idleFlushedText += this.emitTextSegment(events);
    return events;
  }

  finish(
    outcome: AcpTurnOutcome,
    receipt?: AcpPromptUsageReceipt & { usageParts?: AcpPromptUsageReceipt[] },
    timing?: AcpTurnTiming,
  ): AgentEvent[] {
    const events = this.flushPending();
    for (const echo of this.pendingEchoes) echo.turnsLeft -= 1;
    this.pendingEchoes = this.pendingEchoes.filter((echo) => echo.turnsLeft > 0);
    this.checkingServiceNotice = false;
    const planOwner = this.planTurnId ? { acpPlanTurnId: this.planTurnId } : {};
    this.planTurnId = undefined;
    this.plan = null;
    const isRefusalStop = !('error' in outcome) && outcome.stopReason === 'refusal';
    const interrupted = 'error' in outcome || outcome.stopReason === 'cancelled' || isRefusalStop;
    const carryOpen = !interrupted && outcome.stopReason === 'end_turn';
    for (const [toolCallId, tool] of this.tools) {
      if (!tool.settled && carryOpen) continue;
      if (!tool.settled) this.settleTool(tool, events, interrupted ? 'interrupted' : 'done');
      this.tools.delete(toolCallId);
      this.rememberSettledToolCall(toolCallId);
    }
    const result = this.lastText;
    this.lastText = '';
    if ('error' in outcome) {
      const safetyRefusal =
        outcome.reason === PROVIDER_SAFETY_REFUSAL_REASON || isProviderSafetyRefusalError(outcome.error);
      const reason =
        outcome.reason ??
        (safetyRefusal ? PROVIDER_SAFETY_REFUSAL_REASON : undefined);
      const refusalCategory = safetyRefusal ? extractProviderSafetyRefusalCategory(outcome.error) : undefined;
      events.push({
        type: 'error',
        data: {
          ...(outcome.signals ?? {}),
          ...(receipt && { type: 'acp/prompt_end', ...receipt, ...timing }),
          ...planOwner,
          message: outcome.error,
          isTerminal: true,
          ...(reason ? { reason } : {}),
          ...(refusalCategory ? { refusalCategory } : {}),
          ...(outcome.contextSnapshot && { contextSnapshot: outcome.contextSnapshot }),
        },
      });
      return events;
    }
    if (isRefusalStop) {
      const policyRefusal = outcome.policyRefusal;
      events.push({
        type: 'error',
        data: {
          ...(receipt && { type: 'acp/prompt_end', ...receipt, ...timing }),
          message: policyRefusal
            ? (policyRefusal.message ?? 'The plugin engine declined this turn under its access policy.')
            : 'The model provider blocked this response under its safety policy.',
          isTerminal: true,
          reason: policyRefusal ? ACP_POLICY_REFUSAL_REASON : PROVIDER_SAFETY_REFUSAL_REASON,
          ...planOwner,
          stopReason: outcome.stopReason,
        },
      });
      return events;
    }
    const pendingDenial = this.releasedAfterDenial ? undefined : outcome.denialSummary;
    const autoReviewBlocked = Boolean(pendingDenial);
    const denialSummary = result ? undefined : pendingDenial;
    if (denialSummary) {
      events.push({ type: 'text', data: { text: denialSummary, isFinal: true, isFullText: true } });
    }
    events.push({
      type: 'done',
      data: {
        type: 'acp/prompt_end',
        status: outcome.stopReason === 'cancelled' ? 'cancelled' : 'completed',
        result: denialSummary ?? (outcome.stopReason === 'cancelled' ? '' : result),
        ...(denialSummary && { replyDelivered: true }),
        stopReason: outcome.stopReason,
        ...(autoReviewBlocked ? { is_error: true, reason: 'MCP_APPROVAL_AUTO_BLOCKED' } : {}),
        ...receipt,
        ...timing,
        ...(outcome.contextSnapshot && { contextSnapshot: outcome.contextSnapshot }),
        ...planOwner,
      },
    });
    return events;
  }

  openToolCount(): number {
    let count = 0;
    for (const tool of this.tools.values()) if (!tool.settled) count += 1;
    return count;
  }

  openTools(): AcpToolCallFields[] {
    const open: AcpToolCallFields[] = [];
    for (const tool of this.tools.values()) if (!tool.settled) open.push(tool);
    return open;
  }

  settleOpenTools(result: 'done' | 'interrupted'): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const tool of this.tools.values()) {
      if (!tool.settled) this.settleTool(tool, events, result);
      this.rememberSettledToolCall(tool.toolCallId);
    }
    this.tools.clear();
    return events;
  }

  pruneSettledTools(): void {
    for (const [toolCallId, tool] of this.tools) {
      if (!tool.settled) continue;
      this.tools.delete(toolCallId);
      this.rememberSettledToolCall(toolCallId);
    }
  }

  isKnownToolCall(toolCallId: string): boolean {
    return this.tools.has(toolCallId) || this.settledToolCalls.has(toolCallId);
  }

  private upsertTool(fields: AcpToolCallFields, events: AgentEvent[], source: ToolCallSource = 'update'): ToolState {
    if (source === 'update' && !this.tools.has(fields.toolCallId) && this.settledToolCalls.has(fields.toolCallId)) {
      return { ...fields, settled: true };
    }
    this.flushText(events);
    this.checkingServiceNotice = false;
    this.closeThinking(events);
    let tool = this.tools.get(fields.toolCallId);
    if (!tool) {
      tool = { ...fields, mcpInvocationId: undefined, settled: false };
      this.tools.set(fields.toolCallId, tool);
      this.bindMcpInvocation(tool, fields.mcpInvocationId, source === 'declaration');
      this.emitToolUse(tool, events);
    } else {
      const previousInvocationId = tool.mcpInvocationId;
      if (!tool.settled) this.bindMcpInvocation(tool, fields.mcpInvocationId, source === 'declaration');
      const namingChanged = !tool.settled && (
        (fields.name !== undefined && fields.name !== tool.name)
        || (fields.title !== undefined && fields.title !== tool.title)
      );
      const wasMountedMcp = namingChanged && this.mountedMcpTool(tool) !== null;
      const metadataChanged = (fields.kind !== undefined && fields.kind !== tool.kind)
        || (fields.locations !== undefined && !isDeepStrictEqual(fields.locations, tool.locations));
      const invocationChanged = tool.mcpInvocationId !== previousInvocationId;
      if (fields.title !== undefined) tool.title = fields.title;
      if (fields.name !== undefined) tool.name = fields.name;
      if (fields.kind !== undefined) tool.kind = fields.kind;
      if (fields.status !== undefined) tool.status = fields.status;
      if (fields.content !== undefined) tool.content = tool.settled ? diffTargetsOnly(fields.content) : fields.content;
      if (fields.locations !== undefined) tool.locations = fields.locations;
      if (!tool.settled && fields.rawOutput !== undefined) tool.rawOutput = fields.rawOutput;
      const inputChanged = fields.rawInput !== undefined && !isDeepStrictEqual(fields.rawInput, tool.rawInput);
      if (!tool.settled && (inputChanged || metadataChanged || invocationChanged
        || (namingChanged && (wasMountedMcp || this.mountedMcpTool(tool))))) {
        if (inputChanged) tool.rawInput = fields.rawInput;
        this.emitToolUse(tool, events, true);
      }
    }
    if (!tool.settled && (tool.status === 'completed' || tool.status === 'failed')) {
      this.settleTool(tool, events, tool.status === 'failed' ? 'failed' : 'done');
    }
    return tool;
  }

  private bindMcpInvocation(tool: ToolState, id: string | null | undefined, declaration: boolean): void {
    if (!declaration) return;
    if (tool.mcpInvocationId !== id) this.releaseMcpInvocation(tool);
    if (id === undefined) {
      tool.mcpInvocationId = undefined;
      tool.mcpInvocationToken = undefined;
      this.invocationToolCallIds.delete(tool.toolCallId);
      return;
    }
    const owners = this.options.mcpInvocationOwners;
    if (id === null) {
      if (tool.mcpInvocationId === undefined) tool.mcpInvocationId = null;
      rememberBoundedId(this.invocationToolCallIds, tool.toolCallId, MAX_MCP_INVOCATION_OWNERS);
      return;
    }
    if (this.cancelledMcpInvocationIds.has(id) || tool.mcpInvocationId === id) return;
    if (owners?.has(id)) {
      tool.mcpInvocationId = null;
      tool.mcpInvocationToken = undefined;
      return;
    }
    tool.mcpInvocationId = id;
    tool.mcpInvocationToken = undefined;
    rememberBoundedId(this.invocationToolCallIds, tool.toolCallId, MAX_MCP_INVOCATION_OWNERS);
    if (!owners) return;
    while (owners.size >= MAX_MCP_INVOCATION_OWNERS) {
      let oldestSettledId: string | undefined;
      for (const [invocationId, owner] of owners) {
        if (owner.settled) {
          oldestSettledId = invocationId;
          break;
        }
      }
      if (oldestSettledId === undefined) return;
      owners.delete(oldestSettledId);
    }
    const token = Symbol();
    tool.mcpInvocationToken = token;
    owners.set(id, { toolCallId: tool.toolCallId, token, settled: false });
  }

  private rememberSettledToolCall(toolCallId: string): void {
    this.settledToolCalls.add(toolCallId);
  }

  private mountedMcpTool(tool: ToolState): ReturnType<typeof parseAcpMcpToolName> {
    const mounted = this.options.mcpServerNames;
    if (!mounted?.length) return null;
    for (const candidate of [tool.name, tool.title]) {
      if (!candidate) continue;
      const parsed = parseAcpMcpToolName(candidate, mounted);
      if (parsed && mounted.includes(parsed.serverName)) return parsed;
    }
    return null;
  }

  private emitToolUse(tool: ToolState, events: AgentEvent[], inputPatch = false): void {
    const input = tool.rawInput !== null && typeof tool.rawInput === 'object'
      ? tool.rawInput
      : tool.rawInput === undefined ? {} : { value: tool.rawInput };
    const mcp = this.mountedMcpTool(tool);
    const toolName = acpToolDisplayName(tool);
    const acpKind = tool.kind ?? (
      !mcp && tool.locations === undefined && isClaudeSubagentToolName(toolName) ? 'other' : undefined
    );
    events.push({
      type: 'tool_use',
      data: {
        ...parseMessageToolUse({
          role: 'tool_use',
          content: { toolName, input },
          toolUseId: tool.toolCallId,
        }),
        toolUseId: tool.toolCallId,
        ...(mcp ? { mcpToolName: `mcp:${mcp.serverName}:${mcp.toolName}` } : {}),
        ...(tool.mcpInvocationId ? { mcpInvocationId: tool.mcpInvocationId } : {}),
        ...(acpKind ? { acpKind } : {}),
        ...(tool.locations !== undefined ? { acpLocations: tool.locations } : {}),
        ...(inputPatch ? { acpInputPatch: true } : {}),
      },
    });
  }

  private settleTool(tool: ToolState, events: AgentEvent[], result: 'done' | 'failed' | 'interrupted'): void {
    tool.settled = true;
    let isError = result !== 'done';
    let rendered = renderAcpToolContent(tool.content, tool.rawOutput);
    let processMedia = collectAcpToolProcessMedia(tool.content, tool.rawOutput);
    const invocationId = tool.mcpInvocationId;
    const canTakeReceipt = invocationId === undefined
      || (invocationId !== null && tool.mcpInvocationToken !== undefined
        && this.options.mcpInvocationOwners?.get(invocationId)?.token === tool.mcpInvocationToken);
    if (this.options.takeMcpToolResult && canTakeReceipt) {
      const parsed = (tool.name ? parseAcpMcpToolName(tool.name, this.options.mcpServerNames) : null)
        ?? (tool.title ? parseAcpMcpToolName(tool.title, this.options.mcpServerNames) : null);
      if (parsed) {
        const receipt = this.options.takeMcpToolResult({
          serverName: parsed.serverName,
          toolName: parsed.toolName,
          input: tool.rawInput,
          ...(invocationId ? { invocationId } : {}),
          requireExactInput: result !== 'done' || rendered.length > 0,
        });
        if (receipt) {
          const { useText, recoveredFailure } = resolveHostMcpReceipt(rendered, receipt, result);
          if (recoveredFailure) isError = true;
          if (useText) rendered = clip(receipt.fullText);
          if (shouldAttachHostMcpProcessMedia(processMedia.length, receipt, result)) {
            processMedia = receipt.processMedia!;
          }
        }
      }
    }
    const fullText = result === 'interrupted' && !rendered ? 'Interrupted before the tool finished.' : rendered;
    events.push({
      type: 'tool_result_full',
      data: {
        toolUseId: tool.toolCallId,
        fullText,
        isError,
        ...(processMedia.length ? { processMedia } : {}),
      },
    });
    events.push({ type: 'tool_result', data: { summary: isError ? 'failed' : 'done', toolUseIds: [tool.toolCallId] } });
    this.releaseMcpInvocation(tool);
    releaseOutput(tool);
  }

  private releaseMcpInvocation(tool: ToolState): void {
    const invocationId = tool.mcpInvocationId;
    const owners = this.options.mcpInvocationOwners;
    const owner = invocationId && tool.mcpInvocationToken ? owners?.get(invocationId) : undefined;
    if (owner && owner.token === tool.mcpInvocationToken) owner.settled = true;
  }

  private flushUserMessage(events: AgentEvent[]): void {
    if (!this.userMessage) return;
    const { text, receivedAt } = this.userMessage;
    this.userMessage = null;
    const sourcePlugin = this.options.userMessageSource;
    if (!text.trim() || !sourcePlugin || this.pendingEchoes.some((echo) => echo.turnsLeft > 0 && takeEchoedBlocks(echo.blocks, text))) return;
    this.flushText(events, true);
    this.closeThinking(events);
    events.push({ type: 'user_message', data: { text: clip(text), receivedAt, sourcePlugin } satisfies UserMessageEventData });
  }

  private flushText(events: AgentEvent[], endsMessage = false): void {
    const tail = endsMessage ? this.taskNotices?.finish() : this.taskNotices?.release();
    if (tail) {
      if (tail.trim()) this.releasedAfterDenial = true;
      this.segmentText += tail;
      if (!this.checkingServiceNotice) events.push({ type: 'text', data: { text: tail, isFinal: false } });
    }
    if (this.checkingServiceNotice && this.segmentText) {
      events.push({ type: 'text', data: { text: this.segmentText, isFinal: false } });
      this.checkingServiceNotice = false;
    }
    const replyText = this.idleFlushedText + this.emitTextSegment(events);
    this.idleFlushedText = '';
    if (!this.taskNotices?.isHiding) this.segmentMessageId = undefined;
    if (replyText.trim().length > 0) {
      this.lastText = replyText;
      this.flushedAnswerSegments += 1;
    }
  }

  private emitTextSegment(events: AgentEvent[]): string {
    const text = this.segmentText;
    this.segmentText = '';
    if (text.length > 0) events.push({ type: 'text', data: { text, isFinal: true, isFullText: true } });
    return text;
  }

  private closeThinking(events: AgentEvent[]): void {
    if (!this.thinking) return;
    const block = this.thinking;
    this.thinking = null;
    events.push({
      type: 'thinking',
      data: { stage: 'final', blockId: block.blockId, text: block.text, durationMs: Math.max(0, this.now() - block.startedAt) },
    });
  }
}

function diffTargetsOnly(content: unknown[]): unknown[] | undefined {
  const diffs = content.flatMap((entry) => {
    const item = asRecord(entry);
    return item.type === 'diff' ? [{ type: 'diff', path: item.path, oldText: item.oldText === null ? null : '' }] : [];
  });
  return diffs.length ? diffs : undefined;
}

function releaseOutput(tool: { content?: unknown[]; rawOutput?: unknown }): void {
  if (tool.content) tool.content = diffTargetsOnly(tool.content);
  delete tool.rawOutput;
}

/**
 * ACP `session/update` → Cindy `AgentEvent`, one instance per session.
 *
 * The instance outlives turns so a tool call that starts during autonomous
 * background work and finishes inside a later prompt keeps a single card.
 * `finish()` closes the current turn; whether events belong to a turn or to
 * background work is decided by the session when it emits them.
 *
 * Event payloads follow the shapes the other engines already emit (see
 * `agents/pi/translator.ts`), so the renderer, persistence and IM channels need
 * no ACP-specific branch:
 *  - text:      `{ text, isFinal: false }` deltas, then `{ text, isFinal: true, isFullText: true }` per segment
 *  - thinking:  `stage: 'start' | 'delta' | 'final'` with a stable `blockId`
 *  - tools:     `tool_use` (including input patches), then paired results when the call settles
 *  - turn end:  `done` with `result` = last non-empty assistant segment, and the
 *               turn's tokens in `usage` when the agent reported them
 *
 * Usage, configuration and session-info updates are session state and are
 * handled by `AcpSession`, not here.
 */

import { randomUUID } from 'node:crypto';
import { isDeepStrictEqual } from 'node:util';
import { createTwoFilesPatch } from 'diff';
import {
  extractProviderSafetyRefusalCategory,
  isProviderSafetyRefusalError,
  PROVIDER_SAFETY_REFUSAL_REASON,
} from '@cindy/maker-shared/error-redaction';
import { parseMessageToolUse } from '@cindy/maker-shared/message-normalize';
import {
  collectNativeToolMedia,
  type NativeToolMedia,
} from '@cindy/maker-shared/tool-process-media';
import type { AgentEvent } from '../../types/events.js';
import type { TakeMcpToolResult } from '../base-agent.js';
import {
  clipMcpToolResultText,
  isPortableAcpToolMedia,
  parseAcpMcpToolName,
  shouldAttachHostMcpProcessMedia,
  shouldUseHostMcpReceipt,
} from './mcp-tool-result.js';
import {
  asNonEmptyString,
  asRecord,
  normalizeToolCallFields,
  type AcpPlanEntry,
  type AcpRecord,
  type AcpPromptUsageReceipt,
  type AcpStopReason,
  type AcpToolCallFields,
  type AcpTurnTiming,
} from './protocol.js';

const MAX_TOOL_OUTPUT_CHARS = 200_000;
const MAX_RECENT_PERMISSION_REJECTIONS = 256;

interface ToolState extends AcpToolCallFields {
  settled: boolean;
}

interface ThinkingBlock {
  blockId: string;
  startedAt: number;
  text: string;
}

export interface AcpUpdateTranslatorOptions {
  /** Unique per session; keeps thinking block ids distinct. */
  blockIdPrefix: string;
  now?: () => number;
  /** Host MCP result fallback for engines that omit MCP tool outputs on `tool_call_update`. */
  takeMcpToolResult?: TakeMcpToolResult;
  /** Accepted Host MCP server names for disambiguating server names that contain underscores. */
  mcpServerNames?: readonly string[];
}

export type AcpTurnOutcome =
  | { stopReason: AcpStopReason; denialSummary?: string }
  /** `signals`: structured failure fields (usage limit, sign-in, overload) the agent classified. */
  | { error: string; reason?: string; signals?: Record<string, unknown> };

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

/** Extracts native image/video attachments from ACP `tool_call_update` content or `rawOutput`. */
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

/** Renders ACP tool call content (text, diffs, terminal refs) as the detail-panel text. */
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

/** Display name for a tool card / permission prompt: the agent's human title first. */
export function acpToolDisplayName(fields: Pick<AcpToolCallFields, 'title' | 'name' | 'kind'>): string {
  return fields.title ?? fields.name ?? fields.kind ?? 'tool';
}

/** Maps ACP plan entry statuses to Cindy's `update_plan` status enum. */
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

export class AcpUpdateTranslator {
  private segmentText = '';
  private segmentMessageId: string | undefined;
  private idleFlushedText = '';
  private lastText = '';
  private flushedAnswerSegments = 0;
  private thinking: ThinkingBlock | null = null;
  private thinkingSeq = 0;
  private planTurnId: string | undefined;
  private readonly tools = new Map<string, ToolState>();
  // A peer may acknowledge a host denial after finish() or settleOpenTools() discards its tool state.
  private readonly recentPermissionRejections = new Set<string>();
  private plan: AcpPlanEntry[] | null = null;
  private readonly now: () => number;

  constructor(private readonly options: AcpUpdateTranslatorOptions) {
    this.now = options.now ?? Date.now;
  }

  beginPrompt(): void {
    this.flushedAnswerSegments = 0;
  }

  verificationWarning(): boolean {
    const replyText = this.idleFlushedText + this.segmentText;
    return /^⚠\uFE0F?\s+Verification Required$/.test((replyText || this.lastText).trim());
  }

  /** Antigravity answers a Google account without a product license with this lone warning (Google #3501). */
  licenseWarning(): boolean {
    const pendingText = (this.idleFlushedText + this.segmentText).trim();
    if (this.flushedAnswerSegments + Number(pendingText.length > 0) !== 1) return false;
    const text = pendingText || this.lastText.trim();
    return text.length <= 1000 && /^⚠\uFE0F?\s+You do not have a valid license\b[\s\S]*\(#3501\)$/.test(text);
  }

  finishVerificationWarning(): AgentEvent[] {
    const events = this.flushPending();
    this.lastText = '';
    return events;
  }

  /** Latest plan published in this turn. */
  getPlan(): AcpPlanEntry[] | null {
    return this.plan;
  }

  /** Returns the merged fields of a tracked tool call in the current session, if any. */
  getToolCall(toolCallId: string): AcpToolCallFields | undefined {
    return this.tools.get(toolCallId);
  }

  isRejectedToolUpdate(update: AcpRecord): boolean {
    if (update.sessionUpdate !== 'tool_call' && update.sessionUpdate !== 'tool_call_update') return false;
    const id = asNonEmptyString(update.toolCallId);
    return id !== undefined && this.recentPermissionRejections.has(id);
  }

  handleUpdate(update: AcpRecord, ownsTurnPlan = true): AgentEvent[] {
    const events: AgentEvent[] = [];
    switch (update.sessionUpdate) {
      case 'agent_message_chunk': {
        const block = asRecord(update.content);
        if (block.type !== 'text' || typeof block.text !== 'string' || block.text.length === 0) return events;
        this.closeThinking(events);
        const messageId = asNonEmptyString(update.messageId);
        if (messageId && this.segmentMessageId && messageId !== this.segmentMessageId) this.flushText(events);
        if (messageId) this.segmentMessageId = messageId;
        this.segmentText += block.text;
        events.push({ type: 'text', data: { text: block.text, isFinal: false } });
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
        // Agents use the two interchangeably (ACP v2 RFD "tool-call-updates"):
        // treat both as an upsert keyed by toolCallId.
        if (this.isRejectedToolUpdate(update)) return events;
        const fields = normalizeToolCallFields(update);
        if (fields) this.upsertTool(fields, events);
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
        // A provider can reuse its planId after a new prompt or session/load.
        // Cindy stores one top-level plan per prompt, with a durable ownership key.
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

  /**
   * Registers a tool call seen outside `session/update` (the permission request
   * carries one) so its card exists before the user is asked about it.
   */
  noteToolCall(fields: AcpToolCallFields): { events: AgentEvent[]; toolCall: AcpToolCallFields } {
    const events: AgentEvent[] = [];
    const tool = this.upsertTool(fields, events);
    return { events, toolCall: { ...tool, ...fields } };
  }

  /**
   * Settles a tracked tool call as failed when Cindy rejects its permission request,
   * preserving an explainable failure even when the ACP agent ends the turn without
   * emitting a `tool_call_update(failed)` or flattens `reject_once` into "user denied".
   */
  rejectToolCall(toolCallId: string, message: string): AgentEvent[] {
    const tool = this.tools.get(toolCallId);
    if (!tool || tool.settled) return [];
    tool.settled = true;
    tool.status = 'failed';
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

  /** Closes open text / thinking segments without ending the turn (used before a new turn starts). */
  flushPending(): AgentEvent[] {
    const events: AgentEvent[] = [];
    this.flushText(events);
    this.closeThinking(events);
    return events;
  }

  /** Closes only the open assistant text segment without disturbing an active thinking block or turn. */
  flushPendingText(): AgentEvent[] {
    const events: AgentEvent[] = [];
    this.idleFlushedText += this.emitTextSegment(events);
    return events;
  }

  /**
   * Ends the current turn: closes segments, emits `done` or a terminal `error`.
   *
   * A normal end (`end_turn`) keeps tool calls the agent has not finished open:
   * some agents answer the prompt and keep working, then report the result
   * outside any turn. Marking those calls done here would show work as finished
   * while it still runs. The session settles whatever stays open
   * (`settleOpenTools`) when the agent goes quiet or its process ends. A cancelled
   * or failed turn marks unfinished calls as interrupted; other stop reasons keep
   * the earlier rule and treat them as done.
   */
  finish(
    outcome: AcpTurnOutcome,
    receipt?: AcpPromptUsageReceipt & { usageParts?: AcpPromptUsageReceipt[] },
    timing?: AcpTurnTiming,
  ): AgentEvent[] {
    const events = this.flushPending();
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
        },
      });
      return events;
    }
    if (isRefusalStop) {
      events.push({
        type: 'error',
        data: {
          ...(receipt && { type: 'acp/prompt_end', ...receipt, ...timing }),
          message: 'The model provider blocked this response under its safety policy.',
          isTerminal: true,
          reason: PROVIDER_SAFETY_REFUSAL_REASON,
          ...planOwner,
          stopReason: outcome.stopReason,
        },
      });
      return events;
    }
    const denialSummary = result ? undefined : outcome.denialSummary;
    if (denialSummary) {
      events.push({ type: 'text', data: { text: denialSummary, isFinal: true, isFullText: true } });
    }
    events.push({
      type: 'done',
      data: {
        type: 'acp/prompt_end',
        status: outcome.stopReason === 'cancelled' ? 'cancelled' : 'completed',
        result: denialSummary ?? (outcome.stopReason === 'cancelled' ? '' : result),
        stopReason: outcome.stopReason,
        ...receipt,
        ...timing,
        ...planOwner,
      },
    });
    return events;
  }

  /** Tool calls the agent started and has not reported finished. */
  openToolCount(): number {
    let count = 0;
    for (const tool of this.tools.values()) if (!tool.settled) count += 1;
    return count;
  }

  /** Settles every open tool call (the agent went quiet or its process ended) and forgets settled ones. */
  settleOpenTools(result: 'done' | 'interrupted'): AgentEvent[] {
    const events: AgentEvent[] = [];
    for (const tool of this.tools.values()) {
      if (!tool.settled) this.settleTool(tool, events, result);
    }
    this.tools.clear();
    return events;
  }

  private upsertTool(fields: AcpToolCallFields, events: AgentEvent[]): ToolState {
    this.flushText(events);
    this.closeThinking(events);
    let tool = this.tools.get(fields.toolCallId);
    if (!tool) {
      tool = { ...fields, settled: false };
      this.tools.set(fields.toolCallId, tool);
      this.emitToolUse(tool, events);
    } else {
      // Later updates replace only the fields they carry.
      const namingChanged = !tool.settled && (
        (fields.name !== undefined && fields.name !== tool.name)
        || (fields.title !== undefined && fields.title !== tool.title)
      );
      const wasMountedMcp = namingChanged && this.mountedMcpTool(tool) !== null;
      const metadataChanged = (fields.kind !== undefined && fields.kind !== tool.kind)
        || (fields.locations !== undefined && !isDeepStrictEqual(fields.locations, tool.locations));
      if (fields.title !== undefined) tool.title = fields.title;
      if (fields.name !== undefined) tool.name = fields.name;
      if (fields.kind !== undefined) tool.kind = fields.kind;
      if (fields.status !== undefined) tool.status = fields.status;
      if (fields.content !== undefined) tool.content = fields.content;
      if (fields.locations !== undefined) tool.locations = fields.locations;
      if (fields.rawOutput !== undefined) tool.rawOutput = fields.rawOutput;
      const inputChanged = fields.rawInput !== undefined && !isDeepStrictEqual(fields.rawInput, tool.rawInput);
      if (!tool.settled && (inputChanged || metadataChanged || (namingChanged && (wasMountedMcp || this.mountedMcpTool(tool))))) {
        if (inputChanged) tool.rawInput = fields.rawInput;
        this.emitToolUse(tool, events, true);
      }
    }
    if (!tool.settled && (tool.status === 'completed' || tool.status === 'failed')) {
      this.settleTool(tool, events, tool.status === 'failed' ? 'failed' : 'done');
    }
    return tool;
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
        ...(tool.kind ? { acpKind: tool.kind } : {}),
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
    if (this.options.takeMcpToolResult) {
      const parsed = (tool.name ? parseAcpMcpToolName(tool.name, this.options.mcpServerNames) : null)
        ?? (tool.title ? parseAcpMcpToolName(tool.title, this.options.mcpServerNames) : null);
      if (parsed) {
        // Always retire the matching Host receipt when an MCP call settles so a native-output
        // or interrupted call cannot leave a stale receipt for a later identical call.
        const receipt = this.options.takeMcpToolResult({
          serverName: parsed.serverName,
          toolName: parsed.toolName,
          input: tool.rawInput,
          requireExactInput: result !== 'done' || rendered.length > 0,
        });
        if (receipt) {
          if (shouldUseHostMcpReceipt(rendered, receipt, result)) {
            rendered = clip(receipt.fullText);
            if (receipt.isError) isError = true;
          }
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
  }

  private flushText(events: AgentEvent[]): void {
    const replyText = this.idleFlushedText + this.emitTextSegment(events);
    this.idleFlushedText = '';
    this.segmentMessageId = undefined;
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

import type { ReportedSubagentActivity } from '@cindy/maker-shared/agent-task';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentEvent } from '../../types/events.js';
import type { SubagentRunStatus, SubagentTranscriptEntry } from '@cindy/maker-shared/subagent-workspace';
import type { AcpUpdateTranslator } from './translator.js';
import { asNonEmptyString, asRecord, normalizeConfigOptions, type AcpRecord } from './protocol.js';
import { currentEffort, findEffortOption, findModelOption } from './capabilities.js';

type Entry = Omit<SubagentTranscriptEntry, 'sequence'>;
type Message = { id: string; content: string; occurredAt: number; role: 'parent' | 'subagent' | 'peer' };
interface Child {
  id: string;
  parent: string;
  taskId: string;
  title?: string;
  description?: string;
  summary?: string;
  model?: string;
  reasoningEffort?: string;
  activeSince?: number;
  activeMs?: number;
  metricEpoch: string;
  toolUseIds: Set<string>;
  toolUseKeys: Set<string>;
  cwd?: string;
  directories?: string[];
  confirmedRunning?: boolean;
  reportedActivity: ReportedSubagentActivity;
  status: SubagentRunStatus;
  translator: AcpUpdateTranslator;
  messages: Map<string, Message>;
  dirty: Set<string>;
  segment?: { id: string; kind: string };
  timer?: ReturnType<typeof setTimeout>;
}
function identity(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
function textOf(value: unknown): string {
  if (Array.isArray(value)) return value.map(textOf).join('');
  const block = asRecord(value);
  return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
}
const MAX_SUMMARY_CHARS = 8 * 1024;
const MAX_ACP_TOOL_KEYS = 512;
function toolUseKey(taskId: string, toolUseId: string): string {
  return createHash('sha256').update(JSON.stringify([taskId, toolUseId])).digest('hex').slice(0, 16);
}

export class AcpSubagents {
  private readonly children = new Map<string, Child>();
  constructor(
    private readonly emit: (events: AgentEvent[]) => void,
    private readonly createTranslator: (blockIdPrefix: string) => AcpUpdateTranslator,
  ) {}

  get(id: unknown) {
    return typeof id === 'string' ? this.children.get(id) : undefined;
  }

  effectiveCwd(id: string, rootCwd: string): string {
    let child = this.children.get(id);
    while (child && !child.cwd) child = this.children.get(child.parent);
    return child?.cwd ?? rootCwd;
  }

  usesDifferentDirectories(id: string, granted: readonly string[]): boolean {
    let child = this.children.get(id);
    while (child && !child.directories) child = this.children.get(child.parent);
    const reported = child?.directories;
    return Boolean(
      reported && (reported.length !== granted.length || reported.some((dir) => !granted.includes(dir))),
    );
  }

  get hasRunningChild(): boolean {
    return Array.from(this.children.values()).some((child) => child.confirmedRunning);
  }

  private update(child: Child, kind: 'spawn' | 'progress' | 'terminal', transcript?: Entry[]) {
    const activeMs = child.activeSince === undefined
      ? child.activeMs
      : (child.activeMs ?? 0) + (performance.now() - child.activeSince);
    this.emit([
      {
        type: 'agent_task_update',
        data: {
          provider: 'acp',
          taskId: child.taskId,
          parentToolUseId: child.taskId,
          status: child.status,
          reportedActivity: child.reportedActivity,
          title: child.title,
          description: child.description,
          acpMetricEpoch: child.metricEpoch,
          ...(child.toolUseKeys.size ? { acpToolUseKeys: [...child.toolUseKeys] } : {}),
          model: child.model,
          reasoningEffort: child.reasoningEffort,
          usage: {
            ...(activeMs !== undefined ? { durationMs: Math.round(activeMs) } : {}),
            ...(activeMs !== undefined || child.toolUseIds.size ? { toolUses: child.toolUseIds.size } : {}),
          },
          ...(child.summary !== undefined ? { summary: child.summary } : {}),
          subagentObservation: {
            kind,
            logicalSubagentId: child.taskId,
            parentToolUseId: child.taskId,
            ...(kind === 'spawn' ? { providerRunIds: [child.id] } : {}),
          },
          ...(transcript?.length ? { subagentTranscript: transcript } : {}),
        },
      },
    ]);
  }

  private finishActiveInterval(child: Child) {
    if (child.activeSince === undefined) return;
    child.activeMs = (child.activeMs ?? 0) + (performance.now() - child.activeSince);
    child.activeSince = undefined;
  }

  private write(child: Child, entries: Entry[]) {
    if (entries.length) this.update(child, child.status === 'running' ? 'progress' : 'terminal', entries);
  }

  private finalReply(child: Child): string | undefined {
    let reply: string | undefined;
    for (const message of child.messages.values()) {
      if (message.role !== 'subagent') continue;
      const text = message.content.trim();
      if (text) reply = text;
    }
    if (!reply) return undefined;
    return reply.length <= MAX_SUMMARY_CHARS
      ? reply
      : `${reply.slice(0, MAX_SUMMARY_CHARS - 1)}…`;
  }

  private flush(child: Child) {
    clearTimeout(child.timer);
    child.timer = undefined;
    const entries: Entry[] = [];
    for (const key of child.dirty) {
      const message = child.messages.get(key);
      if (message) entries.push({ ...message, childId: child.id });
    }
    child.dirty.clear();
    this.write(child, entries);
  }

  announce(root: string, parentId: string, update: AcpRecord, replay = false) {
    const id = asNonEmptyString(update.sessionId);
    if (!id || id.length > 512 || id === root || (parentId !== root && !this.children.has(parentId))) return;
    let child = this.children.get(id);
    if (child && child.parent !== parentId) return;
    const first = !child;
    if (!child) {
      if (this.children.size >= 1024) return;
      const taskId = 'acp-subagent-' + identity(root, id);
      child = {
        id,
        parent: parentId,
        taskId,
        status: 'running',
        reportedActivity: 'unknown',
        messages: new Map(),
        dirty: new Set(),
        metricEpoch: randomUUID(),
        toolUseIds: new Set(),
        toolUseKeys: new Set(),
        translator: this.createTranslator(taskId),
      };
      this.children.set(id, child);
    }
    const state = asRecord(update.state);
    const resumed =
      !replay &&
      !first &&
      child.status !== 'running' &&
      (state.state === 'running' || state.state === 'requires_action');
    if (resumed) {
      this.flush(child);
      child.messages.clear();
      child.dirty.clear();
      child.segment = undefined;
      child.summary = '';
    }
    const previousTitle = child.title;
    const previousDescription = child.description;
    if ('title' in update) child.title = asNonEmptyString(update.title);
    if ('description' in update) child.description = asNonEmptyString(update.description);
    if ('cwd' in update) child.cwd = asNonEmptyString(update.cwd);
    if ('additionalDirectories' in update)
      child.directories = Array.isArray(update.additionalDirectories)
        ? update.additionalDirectories.filter((value): value is string => typeof value === 'string')
        : undefined;
    if (replay) return;
    if (first)
      this.emit([
        {
          type: 'tool_use',
          data: {
            toolUseId: child.taskId,
            toolName: 'acp:subagent',
            input: {
              ...(child.title ? { name: child.title } : {}),
              ...(child.description ? { description: child.description } : {}),
            },
          },
        },
      ]);
    else if (
      (child.title !== previousTitle || child.description !== previousDescription) &&
      (child.title || child.description)
    )
      this.emit([
        {
          type: 'tool_use',
          data: {
            toolUseId: child.taskId,
            toolName: 'acp:subagent',
            input: {
              ...(child.title ? { name: child.title } : {}),
              ...(child.description ? { description: child.description } : {}),
            },
            acpInputPatch: true,
          },
        },
      ]);
    if ('state' in update) {
      child.confirmedRunning = state.state === 'running' || state.state === 'requires_action';
      if (child.confirmedRunning) child.activeSince ??= performance.now();
      else if (state.state === 'idle') this.finishActiveInterval(child);
      if (state.state === 'requires_action') child.reportedActivity = 'requires_action';
      else if (state.state === 'idle' && !state.stopReason) child.reportedActivity = 'idle';
      else if (state.state === 'idle' || state.state === 'running') child.reportedActivity = 'observed';
      else child.reportedActivity = 'unknown';
    }
    if (resumed) {
      this.emit([{ type: 'tool_result_full', data: { toolUseId: child.taskId, fullText: '', isError: false } }]);
    }
    if (state.state === 'idle') {
      this.flush(child);
      child.segment = undefined;
      child.status =
        state.stopReason === 'error' ? 'failed' : state.stopReason === 'cancelled' ? 'stopped' : 'completed';
      child.summary = this.finalReply(child) ?? '';
    } else if (state.state === 'running' || state.state === 'requires_action') child.status = 'running';
    this.update(child, first || child.status === 'running' ? 'spawn' : 'terminal');
    if (state.state === 'idle')
      this.emit([
        {
          type: 'tool_result_full',
          data: {
            toolUseId: child.taskId,
            fullText: child.summary ?? '',
            isError: child.status === 'failed',
          },
        },
      ]);
  }

  handle(root: string, owner: string, update: AcpRecord, replay = false) {
    if (update.sessionUpdate === 'subagent_update') {
      this.announce(root, owner, update, replay);
      return true;
    }
    const child = this.children.get(owner);
    if (!child) return false;
    const kind = update.sessionUpdate;
    if (kind === 'config_option_update') {
      if (!Array.isArray(update.configOptions)) return true;
      const options = normalizeConfigOptions(update.configOptions);
      const model = asNonEmptyString(findModelOption(options)?.currentValue) ?? child.model;
      const reasoningEffort = currentEffort(findEffortOption(options)) ?? '';
      if (model !== child.model || reasoningEffort !== child.reasoningEffort) {
        child.model = model;
        child.reasoningEffort = reasoningEffort;
        if (!replay) this.update(child, child.status === 'running' ? 'progress' : 'terminal');
      }
      return true;
    }
    if (
      kind === 'agent_message_chunk' ||
      kind === 'user_message_chunk' ||
      kind === 'session_message' ||
      kind === 'session_message_chunk'
    ) {
      const directed = kind === 'session_message' || kind === 'session_message_chunk';
      const messageId = asNonEmptyString(update.messageId);
      if (directed && !messageId) return true;
      const key = messageId ?? (child.segment?.kind === kind ? child.segment.id : randomUUID());
      child.segment = { id: key, kind };
      const current = child.messages.get(key) ?? {
        id: 'msg-' + identity(key),
        content: '',
        occurredAt: Date.now(),
        role: kind === 'user_message_chunk' ? 'parent' : directed ? 'peer' : 'subagent',
      };
      if (kind === 'session_message' && 'senderSessionId' in update) {
        current.role =
          update.senderSessionId === child.id
            ? 'subagent'
            : update.senderSessionId === child.parent
              ? 'parent'
              : 'peer';
      }
      if (kind === 'session_message') {
        if ('content' in update) current.content = textOf(update.content);
      } else current.content += textOf(update.content);
      if (current.content.length > 131072) current.content = current.content.slice(0, 131071) + '…';
      if (!child.messages.has(key) && child.messages.size >= 32) {
        this.flush(child);
        child.messages.delete(child.messages.keys().next().value!);
      }
      child.messages.set(key, current);
      child.dirty.add(key);
      if (!child.timer) {
        const timer = setTimeout(() => {
          if (child.timer === timer) this.flush(child);
        }, 350);
        child.timer = timer;
        timer.unref?.();
      }
      return true;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan' || kind === 'plan_update') {
      if (child.translator.shouldIgnoreToolUpdate(update)) return true;
      this.flush(child);
      child.segment = undefined;
      this.tools(child, child.translator.handleUpdate(update));
    }
    return true;
  }

  tools(child: Child, events: AgentEvent[]) {
    const entries: Entry[] = [];
    for (const event of events) {
      const data = asRecord(event.data);
      if (typeof data.toolUseId !== 'string') continue;
      if ((event.type === 'tool_use' || event.type === 'tool_result_full') && data.runtimeActivity !== 'snapshot') {
        child.toolUseIds.add(data.toolUseId);
        if (child.toolUseKeys.size < MAX_ACP_TOOL_KEYS) {
          child.toolUseKeys.add(toolUseKey(child.taskId, data.toolUseId));
        }
      }
      const base = {
        childId: child.id,
        occurredAt: Date.now(),
        toolCallId: data.toolUseId,
        role: 'tool' as const,
      };
      if (event.type === 'tool_use')
        entries.push({
          ...base,
          id: 'start-' + identity(data.toolUseId),
          toolPhase: 'start',
          toolName: String(data.mcpToolName ?? data.toolName ?? ''),
          content: String(data.toolName ?? ''),
          toolInputJson: JSON.stringify(data.input),
          ...(typeof data.mcpInvocationId === 'string' ? { mcpInvocationId: data.mcpInvocationId } : {}),
        });
      else if (event.type === 'tool_result_full')
        entries.push({
          ...base,
          id: 'end-' + identity(data.toolUseId),
          toolPhase: 'end',
          content: String(data.fullText ?? ''),
          isError: data.isError === true,
        });
    }
    this.write(child, entries);
  }

  close() {
    for (const child of this.children.values()) {
      const wasActive = child.activeSince !== undefined;
      this.finishActiveInterval(child);
      this.flush(child);
      if (child.confirmedRunning || wasActive) {
        child.confirmedRunning = false;
        child.reportedActivity = 'unknown';
        this.update(child, 'progress');
      }
    }
    this.children.clear();
  }
}

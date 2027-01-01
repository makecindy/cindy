import type { ReportedSubagentActivity, SubagentRecentActivity } from '@cindy/maker-shared/agent-task';
import { extractTurnFiles } from '@cindy/maker-shared/payload-summary';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentEvent } from '../../types/events.js';
import type { SubagentRunStatus, SubagentTranscriptEntry } from '@cindy/maker-shared/subagent-workspace';
import { hasHostPresentationTokens, parseAcpMcpToolName } from './mcp-tool-result.js';
import type { AcpUpdateTranslator } from './translator.js';
import { asNonEmptyString, asRecord, type AcpRecord } from './protocol.js';

type Entry = Omit<SubagentTranscriptEntry, 'sequence'>;
type Message = { id: string; content: string; occurredAt: number; role: 'parent' | 'subagent' | 'peer' };
interface PendingWireSpawn {
  callerId: string;
  toolCallId: string;
  title?: string;
  description?: string;
  model?: string;
  completed?: boolean;
}
interface Child {
  id: string;
  parent: string;
  taskId: string;
  title?: string;
  description?: string;
  model?: string;
  summary?: string;
  explicitSummary?: boolean;
  totalTokens?: number;
  reportedToolUses?: number;
  observedToolUses: number;
  seenToolIds: Set<string>;
  reportedDurationMs?: number;
  startedAt: number;
  lastToolName?: string;
  lastToolSummary?: string;
  recentActivities: SubagentRecentActivity[];
  lastSubagentMessage?: string;
  wireBridged?: boolean;
  wireMetadataUncorrelated?: boolean;
  finishPendingAfterTurn?: boolean;
  inferredCompletion?: boolean;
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

const MAX_PENDING_WIRE_SPAWNS = 128;
const MAX_RECENT_ACTIVITIES = 6;
const MAX_SEEN_TOOL_IDS = 1024;
const MAX_SUMMARY_CHARS = 8 * 1024;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const LABELED_SPAWN_UUID_RE =
  /\b(?:conversation[_\s-]?id|child(?:[_\s-]?session)?[_\s-]?id|subagent(?:[_\s-]?session)?[_\s-]?id|session[_\s-]?id)["'`*]*\s*[:=]\s*["'`*]*([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12})\b/gi;
const WIRE_CHILD_TOOL_ID_RE = /^([0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}):(.+)$/i;
const SPAWN_ID_KEYS = [
  'conversationId',
  'conversation_id',
  'childSessionId',
  'child_session_id',
  'subagentSessionId',
  'subagent_session_id',
  'subagentId',
  'subagent_id',
  'childId',
  'child_id',
  'sessionId',
  'session_id',
] as const;
const SPAWN_WRAPPER_KEYS = ['data', 'result', 'output', 'payload', 'subagent', 'cindy'] as const;

function identity(...parts: string[]) {
  return createHash('sha256').update(JSON.stringify(parts)).digest('hex');
}
function textOf(value: unknown): string {
  if (Array.isArray(value)) return value.map(textOf).join('');
  const block = asRecord(value);
  return block.type === 'text' && typeof block.text === 'string' ? block.text : '';
}
function nonNegativeNumber(value: unknown): number | undefined {
  return typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : undefined;
}
function clipText(value: string | undefined, max: number): string | undefined {
  if (!value) return undefined;
  const trimmed = value.trim();
  if (!trimmed) return undefined;
  return trimmed.length <= max ? trimmed : trimmed.slice(0, max - 1) + '…';
}
function summarizeToolInput(input: unknown): string | undefined {
  const record = asRecord(input);
  for (const key of ['command', 'CommandLine', 'file_path', 'path', 'Path', 'pattern', 'query', 'url', 'description', 'Prompt']) {
    const raw = record[key];
    if (typeof raw === 'string' && raw.trim()) {
      return clipText(raw.replace(/\s+/g, ' '), 140);
    }
  }
  return undefined;
}
function isInvokeSubagentTool(update: AcpRecord): boolean {
  const name = asNonEmptyString(update.name);
  if (name === 'invoke_subagent') return true;
  const title = asNonEmptyString(update.title);
  return title === 'Run invoke_subagent' || title === 'invoke_subagent';
}
function isManageSubagentsTool(update: AcpRecord): boolean {
  const name = asNonEmptyString(update.name);
  if (name === 'manage_subagents') return true;
  const title = asNonEmptyString(update.title);
  return title === 'Run manage_subagents' || title === 'manage_subagents';
}
function extractWireChildId(toolCallId: unknown, root: string): string | undefined {
  if (typeof toolCallId !== 'string') return undefined;
  const match = WIRE_CHILD_TOOL_ID_RE.exec(toolCallId);
  if (!match) return undefined;
  const childId = match[1];
  return childId && childId !== root ? childId : undefined;
}
function normalizeUuid(value: unknown, root: string): string | undefined {
  if (typeof value !== 'string') return undefined;
  const trimmed = value.trim();
  if (!UUID_RE.test(trimmed)) return undefined;
  return trimmed.toLowerCase() !== root.toLowerCase() ? trimmed : undefined;
}
function extractSpawnedChildIdFromValue(
  value: unknown,
  root: string,
  allowFreeText: boolean,
  depth = 0,
): string | undefined {
  if (depth > 4 || value == null) return undefined;
  if (typeof value === 'string') {
    const trimmed = value.trim();
    if (trimmed.startsWith('{') || trimmed.startsWith('[')) {
      try {
        const parsed: unknown = JSON.parse(trimmed);
        const fromJson = extractSpawnedChildIdFromValue(parsed, root, allowFreeText, depth + 1);
        if (fromJson) return fromJson;
      } catch {
      }
    }
    if (!allowFreeText) return undefined;
    const distinct = new Map<string, string>();
    const rootLower = root.toLowerCase();
    for (const match of value.matchAll(LABELED_SPAWN_UUID_RE)) {
      const candidate = match[1];
      if (!candidate) continue;
      const lower = candidate.toLowerCase();
      if (lower !== rootLower && !distinct.has(lower)) {
        distinct.set(lower, candidate);
      }
    }
    return distinct.size === 1 ? distinct.values().next().value : undefined;
  }
  if (Array.isArray(value)) {
    const distinct = new Map<string, string>();
    for (const item of value) {
      const candidate = extractSpawnedChildIdFromValue(item, root, allowFreeText, depth + 1);
      if (candidate) {
        const lower = candidate.toLowerCase();
        if (!distinct.has(lower)) distinct.set(lower, candidate);
      }
    }
    return distinct.size === 1 ? distinct.values().next().value : undefined;
  }
  if (typeof value === 'object') {
    const record = value as AcpRecord;
    for (const key of SPAWN_ID_KEYS) {
      const direct = normalizeUuid(record[key], root);
      if (direct) return direct;
    }
    if (record.type === 'content' && 'content' in record) {
      const nested = extractSpawnedChildIdFromValue(record.content, root, allowFreeText, depth + 1);
      if (nested) return nested;
    }
    if (record.type === 'text' && typeof record.text === 'string') {
      const fromText = extractSpawnedChildIdFromValue(record.text, root, allowFreeText, depth + 1);
      if (fromText) return fromText;
    }
    for (const key of SPAWN_WRAPPER_KEYS) {
      if (key in record) {
        const wrapped = extractSpawnedChildIdFromValue(record[key], root, allowFreeText, depth + 1);
        if (wrapped) return wrapped;
      }
    }
  }
  return undefined;
}
function extractSpawnedChildId(update: AcpRecord, root: string): string | undefined {
  return (
    extractSpawnedChildIdFromValue(update.rawOutput, root, true)
    ?? extractSpawnedChildIdFromValue(update.content, root, true)
    ?? extractSpawnedChildIdFromValue(update._meta, root, false)
  );
}

export class AcpSubagents {
  private readonly children = new Map<string, Child>();
  private readonly pendingSpawns = new Map<string, PendingWireSpawn>();
  private readonly consumedSpawns = new Set<string>();
  private readonly claimedSpawnChildren = new Map<string, string>();
  private readonly settledSpawns = new Map<string, 'completed' | 'failed'>();
  private readonly observedManageKills = new Map<string, { callerId: string; action: 'kill' | 'kill_all'; ids: string[] }>();
  private readonly appliedManageKills = new Set<string>();
  private inTurn = false;
  constructor(
    private readonly emit: (events: AgentEvent[]) => void,
    private readonly createTranslator: (blockIdPrefix: string) => AcpUpdateTranslator,
  ) {}

  get(id: unknown) {
    return typeof id === 'string' ? this.children.get(id) : undefined;
  }

  private findChildById(id: string): Child | undefined {
    const direct = this.children.get(id);
    if (direct) return direct;
    const lowered = id.toLowerCase();
    for (const child of this.children.values()) {
      if (child.id.toLowerCase() === lowered) return child;
    }
    return undefined;
  }

  resolveChild(sessionId: unknown, toolCallId?: unknown) {
    const direct = this.get(sessionId);
    if (direct) return direct;
    if (typeof toolCallId !== 'string') return undefined;
    const match = WIRE_CHILD_TOOL_ID_RE.exec(toolCallId);
    return match?.[1] ? this.findChildById(match[1]) : undefined;
  }

  resolveOrCreateWireChild(root: string, sessionId: unknown, toolCallId?: unknown): Child | undefined {
    const direct = this.resolveChild(sessionId, toolCallId);
    if (direct) {
      if (
        direct.wireBridged
        && !direct.confirmedRunning
        && typeof toolCallId === 'string'
        && !direct.translator.isKnownToolCall(toolCallId)
      ) {
        this.announce(root, direct.parent, {
          sessionUpdate: 'subagent_update',
          sessionId: direct.id,
          state: { state: 'running' },
        });
        direct.finishPendingAfterTurn = !this.inTurn;
      }
      return direct;
    }
    if (sessionId !== root) return undefined;
    const childId = extractWireChildId(toolCallId, root);
    if (!childId) return undefined;
    return this.ensureWireChild(root, childId, false);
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

  get hasOpenWireWork(): boolean {
    for (const child of this.children.values()) {
      if (child.wireBridged && child.confirmedRunning) return true;
    }
    return false;
  }

  private terminateWireChild(
    root: string,
    child: Child | undefined,
    stopReason: 'end_turn' | 'cancelled' | 'error',
    requireZeroOpenTools = false,
  ): boolean {
    if (!child?.wireBridged) return false;
    const correctCompletion = stopReason === 'error' && child.inferredCompletion && child.status === 'completed';
    if (!child.confirmedRunning && !correctCompletion) return false;
    const hasOpenTools = child.translator.openToolCount() > 0;
    if (requireZeroOpenTools && hasOpenTools) return false;
    child.finishPendingAfterTurn = false;
    if (hasOpenTools) {
      this.tools(
        root,
        child,
        child.translator.settleOpenTools(stopReason === 'end_turn' ? 'done' : 'interrupted'),
      );
    }
    if (child.confirmedRunning || correctCompletion) {
      this.announce(root, child.parent, {
        sessionUpdate: 'subagent_update',
        sessionId: child.id,
        state: { state: 'idle', stopReason },
      });
      child.inferredCompletion = stopReason === 'end_turn';
    }
    return true;
  }

  settleWireChildren(root: string, stopReason: 'end_turn' | 'cancelled' | 'error') {
    for (const child of this.children.values()) {
      this.terminateWireChild(root, child, stopReason);
    }
    this.claimedSpawnChildren.clear();
  }

  beginTurn() {
    this.inTurn = true;
    for (const child of this.children.values()) {
      child.finishPendingAfterTurn = false;
    }
  }

  private buildUsage(child: Child, kind: 'spawn' | 'progress' | 'terminal') {
    const toolUses = Math.max(child.reportedToolUses ?? 0, child.observedToolUses);
    const durationMs =
      child.reportedDurationMs ??
      (kind === 'terminal' || child.status !== 'running'
        ? Math.max(0, Date.now() - child.startedAt)
        : undefined);
    const usage: { totalTokens?: number; toolUses?: number; durationMs?: number } = {};
    if (child.totalTokens !== undefined) usage.totalTokens = child.totalTokens;
    if (toolUses > 0) usage.toolUses = toolUses;
    if (durationMs !== undefined) usage.durationMs = durationMs;
    return Object.keys(usage).length > 0 ? usage : undefined;
  }

  private update(child: Child, kind: 'spawn' | 'progress' | 'terminal', transcript?: Entry[]) {
    const usage = this.buildUsage(child, kind);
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
          ...(child.model ? { model: child.model } : {}),
          ...(child.summary !== undefined ? { summary: child.summary } : {}),
          ...(usage ? { usage } : {}),
          ...(child.lastToolName ? { lastToolName: child.lastToolName } : {}),
          ...(child.lastToolSummary ? { lastToolSummary: child.lastToolSummary } : {}),
          ...(child.recentActivities.length > 0 ? { recentActivities: child.recentActivities.slice() } : {}),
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

  private write(child: Child, entries: Entry[]) {
    if (entries.length) this.update(child, child.status === 'running' ? 'progress' : 'terminal', entries);
  }

  private flush(child: Child, refreshTerminal = true) {
    clearTimeout(child.timer);
    child.timer = undefined;
    const entries: Entry[] = [];
    for (const key of child.dirty) {
      const message = child.messages.get(key);
      if (message) entries.push({ ...message, childId: child.id });
    }
    child.dirty.clear();
    if (
      refreshTerminal
      && child.wireBridged
      && child.status !== 'running'
      && !child.explicitSummary
      && child.lastSubagentMessage
    ) {
      const nextSummary = clipText(child.lastSubagentMessage, MAX_SUMMARY_CHARS);
      if (nextSummary && nextSummary !== child.summary) {
        child.summary = nextSummary;
        this.update(child, 'terminal', entries.length ? entries : undefined);
        this.emit([
          {
            type: 'tool_result_full',
            data: {
              toolUseId: child.taskId,
              fullText: child.summary,
              isError: child.status === 'failed',
            },
          },
        ]);
        return;
      }
    }
    this.write(child, entries);
  }

  private applyMetadata(child: Child, update: AcpRecord) {
    const cindyMeta = asRecord(asRecord(update._meta).cindy);
    const rawModel = asNonEmptyString(update.model) ?? asNonEmptyString(cindyMeta.model);
    if (rawModel && rawModel.toLowerCase() !== 'inherit') child.model = rawModel;
    const rawSummary = asNonEmptyString(update.summary) ?? asNonEmptyString(cindyMeta.summary);
    if (rawSummary) {
      child.summary = clipText(rawSummary, MAX_SUMMARY_CHARS);
      child.explicitSummary = true;
    }
    const usage = Object.keys(asRecord(update.usage)).length > 0
      ? asRecord(update.usage)
      : asRecord(cindyMeta.usage);
    const totalTokens = nonNegativeNumber(usage.totalTokens);
    if (totalTokens !== undefined) child.totalTokens = totalTokens;
    const toolUses = nonNegativeNumber(usage.toolUses);
    if (toolUses !== undefined) child.reportedToolUses = Math.floor(toolUses);
    const durationMs = nonNegativeNumber(usage.durationMs);
    if (durationMs !== undefined) child.reportedDurationMs = durationMs;
  }

  announce(root: string, parentId: string, update: AcpRecord, replay = false) {
    const id = asNonEmptyString(update.sessionId);
    if (!id || id.length > 512 || id === root || (parentId !== root && !this.children.has(parentId))) return;
    let child = this.children.get(id);
    if (child && child.parent !== parentId) return;
    const first = !child;
    const wasTerminal = child ? child.status !== 'running' : false;
    if (!child) {
      if (this.children.size >= 1024) return;
      const taskId = 'acp-subagent-' + identity(root, id);
      child = {
        id,
        parent: parentId,
        taskId,
        status: 'running',
        reportedActivity: 'unknown',
        startedAt: Date.now(),
        observedToolUses: 0,
        seenToolIds: new Set(),
        recentActivities: [],
        messages: new Map(),
        dirty: new Set(),
        translator: this.createTranslator(taskId),
      };
      this.children.set(id, child);
    }
    const state = asRecord(update.state);
    const resumed = !replay && wasTerminal && (state.state === 'running' || state.state === 'requires_action');
    if (resumed) {
      this.flush(child, false);
      child.messages.clear();
      child.dirty.clear();
      child.segment = undefined;
      child.summary = '';
      child.explicitSummary = undefined;
      child.lastSubagentMessage = undefined;
      child.startedAt = Date.now();
      child.reportedDurationMs = undefined;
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
    this.applyMetadata(child, update);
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
              ...(child.model ? { model: child.model } : {}),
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
      child.inferredCompletion = false;
      child.confirmedRunning = state.state === 'running' || state.state === 'requires_action';
      if (state.state === 'requires_action') child.reportedActivity = 'requires_action';
      else if (state.state === 'idle' && !state.stopReason) child.reportedActivity = 'idle';
      else if (state.state === 'idle' || state.state === 'running') child.reportedActivity = 'observed';
      else child.reportedActivity = 'unknown';
    }
    if (resumed) {
      this.emit([{ type: 'tool_result_full', data: { toolUseId: child.taskId, fullText: '', isError: false } }]);
    }
    if (state.state === 'idle') {
      this.flush(child, false);
      child.segment = undefined;
      child.status =
        state.stopReason === 'error' ? 'failed' : state.stopReason === 'cancelled' ? 'stopped' : 'completed';
      if (!child.explicitSummary) child.summary = clipText(child.lastSubagentMessage, MAX_SUMMARY_CHARS) ?? '';
      child.translator.pruneSettledTools();
    } else if (state.state === 'running' || state.state === 'requires_action') {
      child.status = 'running';
    }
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

  private backfillChildMetadata(root: string, child: Child, spawn: PendingWireSpawn, authoritative = false) {
    const patch: AcpRecord = {
      sessionUpdate: 'subagent_update',
      sessionId: child.id,
    };
    let changed = false;
    if (
      spawn.title
      && (authoritative ? child.title !== spawn.title : (!child.title || child.title === 'Subagent' || child.wireMetadataUncorrelated))
    ) {
      patch.title = spawn.title;
      changed = true;
    }
    if (
      spawn.description
      && (authoritative ? child.description !== spawn.description : (!child.description || child.wireMetadataUncorrelated))
    ) {
      patch.description = spawn.description;
      changed = true;
    }
    if (
      spawn.model
      && (authoritative ? child.model !== spawn.model : (!child.model || child.wireMetadataUncorrelated))
    ) {
      patch.model = spawn.model;
      changed = true;
    }
    child.wireMetadataUncorrelated = false;
    if (changed) {
      this.announce(root, child.parent, patch);
    }
  }

  private hasOpenCorrelatedInvocation(childId: string): boolean {
    const lowered = childId.toLowerCase();
    for (const claimedId of this.claimedSpawnChildren.values()) {
      if (claimedId.toLowerCase() === lowered) return true;
    }
    return false;
  }

  private rememberConsumedSpawn(key: string) {
    if (this.consumedSpawns.size >= MAX_PENDING_WIRE_SPAWNS && !this.consumedSpawns.has(key)) {
      const oldest = this.consumedSpawns.values().next().value;
      if (oldest !== undefined) this.consumedSpawns.delete(oldest);
    }
    this.consumedSpawns.add(key);
  }

  private rememberClaimedSpawn(spawnKey: string, childId: string) {
    if (!this.claimedSpawnChildren.has(spawnKey) && this.claimedSpawnChildren.size >= MAX_PENDING_WIRE_SPAWNS) {
      const oldest = this.claimedSpawnChildren.keys().next().value;
      if (oldest !== undefined) this.claimedSpawnChildren.delete(oldest);
    }
    this.claimedSpawnChildren.set(spawnKey, childId);
  }

  private claimPendingSpawn(childId: string): PendingWireSpawn | undefined {
    if (this.pendingSpawns.size !== 1) return undefined;
    const [key, spawn] = this.pendingSpawns.entries().next().value!;
    this.pendingSpawns.delete(key);
    this.rememberConsumedSpawn(key);
    if (!spawn.completed) {
      this.rememberClaimedSpawn(key, childId);
    }
    return spawn;
  }

  private ensureWireChild(
    root: string,
    childId: string,
    replay = false,
    metadata?: PendingWireSpawn,
    parentId = root,
  ): Child | undefined {
    const existing = this.findChildById(childId);
    if (existing) {
      if (
        existing.wireBridged
        && existing.parent === root
        && parentId !== root
        && this.children.has(parentId)
        && !this.isAncestor(existing.id, parentId)
      ) {
        existing.parent = parentId;
      }
      if (!replay && metadata && existing.wireBridged) {
        this.backfillChildMetadata(root, existing, metadata, true);
      }
      return existing;
    }
    const claimed = metadata ?? (replay ? undefined : this.claimPendingSpawn(childId));
    const candidateParent = parentId !== root ? parentId : (claimed?.callerId ?? root);
    const effectiveParent =
      candidateParent !== root && this.children.has(candidateParent) && !this.isAncestor(childId, candidateParent)
        ? candidateParent
        : root;
    this.announce(
      root,
      effectiveParent,
      {
        sessionUpdate: 'subagent_update',
        sessionId: childId,
        title: claimed?.title ?? 'Subagent',
        ...(claimed?.description ? { description: claimed.description } : {}),
        ...(claimed?.model ? { model: claimed.model } : {}),
        state: { state: 'running' },
      },
      replay,
    );
    const created = this.children.get(childId);
    if (created) {
      created.wireBridged = true;
      created.wireMetadataUncorrelated = !replay && !claimed;
      created.finishPendingAfterTurn = !replay && !this.inTurn;
    }
    return created;
  }

  private rememberSettledSpawn(spawnKey: string, status: 'completed' | 'failed') {
    if (!this.settledSpawns.has(spawnKey) && this.settledSpawns.size >= MAX_PENDING_WIRE_SPAWNS) {
      const oldest = this.settledSpawns.keys().next().value;
      if (oldest !== undefined) this.settledSpawns.delete(oldest);
    }
    this.settledSpawns.set(spawnKey, status);
  }

  private rememberAppliedManageKill(killKey: string) {
    if (!this.appliedManageKills.has(killKey) && this.appliedManageKills.size >= MAX_PENDING_WIRE_SPAWNS) {
      const oldest = this.appliedManageKills.values().next().value;
      if (oldest !== undefined) this.appliedManageKills.delete(oldest);
    }
    this.appliedManageKills.add(killKey);
  }

  private observeInvokeSubagent(root: string, callerId: string, update: AcpRecord, replay: boolean): void {
    const toolCallId = asNonEmptyString(update.toolCallId);
    if (!toolCallId) return;
    const spawnKey = `${callerId}:${toolCallId}`;
    if (
      !isInvokeSubagentTool(update)
      && !this.pendingSpawns.has(spawnKey)
      && !this.claimedSpawnChildren.has(spawnKey)
      && !this.settledSpawns.has(spawnKey)
    ) {
      return;
    }
    const rawStatus = asNonEmptyString(update.status);
    const status = this.settledSpawns.get(spawnKey) ?? rawStatus;
    if (status === 'failed') {
      if (!replay) this.rememberSettledSpawn(spawnKey, 'failed');
      this.pendingSpawns.delete(spawnKey);
      const claimedId = this.claimedSpawnChildren.get(spawnKey);
      this.claimedSpawnChildren.delete(spawnKey);
      const targetId = extractSpawnedChildId(update, root) ?? claimedId;
      if (!replay && targetId) {
        this.terminateWireChild(root, this.findChildById(targetId), 'error');
      }
      return;
    }
    if (!replay && status === 'completed') {
      this.rememberSettledSpawn(spawnKey, 'completed');
    }
    const existing = this.pendingSpawns.get(spawnKey);
    const rawInput = asRecord(update.rawInput);
    const role = asNonEmptyString(rawInput.Role) ?? asNonEmptyString(rawInput.role);
    const typeName = asNonEmptyString(rawInput.TypeName) ?? asNonEmptyString(rawInput.typeName);
    const prompt = asNonEmptyString(rawInput.Prompt) ?? asNonEmptyString(rawInput.prompt);
    const rawModel = asNonEmptyString(rawInput.Model) ?? asNonEmptyString(rawInput.model);
    const model = rawModel && rawModel.toLowerCase() !== 'inherit' ? rawModel : undefined;
    const entry: PendingWireSpawn = {
      callerId,
      toolCallId,
      title: role ?? typeName ?? existing?.title,
      description: prompt ?? existing?.description,
      model: model ?? existing?.model,
      completed: status === 'completed' || existing?.completed,
    };
    const spawnedChildId = extractSpawnedChildId(update, root);
    if (spawnedChildId) {
      if (!replay) this.rememberConsumedSpawn(spawnKey);
      this.pendingSpawns.delete(spawnKey);
      const parentForChild = callerId === root || this.children.has(callerId) ? callerId : root;
      const child = this.ensureWireChild(root, spawnedChildId, replay, entry, parentForChild);
      if (entry.completed) {
        this.claimedSpawnChildren.delete(spawnKey);
        if (!replay && !this.inTurn && child && !this.hasOpenCorrelatedInvocation(child.id)) {
          this.terminateWireChild(root, child, 'end_turn', true);
        }
      } else if (!replay && child?.confirmedRunning) {
        this.rememberClaimedSpawn(spawnKey, child.id);
      }
      return;
    }
    const claimedId = this.claimedSpawnChildren.get(spawnKey);
    if (claimedId) {
      const claimedChild = this.findChildById(claimedId);
      if (!replay && claimedChild?.wireBridged) {
        this.backfillChildMetadata(root, claimedChild, entry, true);
      }
      if (entry.completed) {
        this.claimedSpawnChildren.delete(spawnKey);
        if (!replay && !this.inTurn && claimedChild && !this.hasOpenCorrelatedInvocation(claimedChild.id)) {
          this.terminateWireChild(root, claimedChild, 'end_turn', true);
        }
      }
      return;
    }
    if (!replay && !this.consumedSpawns.has(spawnKey)) {
      if (!existing && this.pendingSpawns.size >= MAX_PENDING_WIRE_SPAWNS) {
        const oldest = this.pendingSpawns.keys().next().value;
        if (oldest !== undefined) this.pendingSpawns.delete(oldest);
      }
      this.pendingSpawns.set(spawnKey, entry);
    }
  }

  private observeManageSubagents(root: string, callerId: string, update: AcpRecord, replay: boolean): void {
    if (replay) return;
    const toolCallId = asNonEmptyString(update.toolCallId);
    if (!toolCallId) return;
    const killKey = `${callerId}:${toolCallId}`;
    if (this.appliedManageKills.has(killKey)) return;
    if (!isManageSubagentsTool(update) && !this.observedManageKills.has(killKey)) return;
    const status = asNonEmptyString(update.status);
    const rawInput = asRecord(update.rawInput);
    const action = asNonEmptyString(rawInput.Action) ?? asNonEmptyString(rawInput.action);
    if (action === 'kill' || action === 'kill_all') {
      const ids = Array.isArray(rawInput.ConversationIds)
        ? rawInput.ConversationIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
        : [];
      if (!this.observedManageKills.has(killKey) && this.observedManageKills.size >= MAX_PENDING_WIRE_SPAWNS) {
        const oldest = this.observedManageKills.keys().next().value;
        if (oldest !== undefined) this.observedManageKills.delete(oldest);
      }
      this.observedManageKills.set(killKey, { callerId, action, ids });
    }
    const pendingKill = this.observedManageKills.get(killKey);
    if (pendingKill && (status === 'completed' || status === 'failed')) {
      this.observedManageKills.delete(killKey);
      this.rememberAppliedManageKill(killKey);
      if (status === 'completed') {
        for (const child of this.children.values()) {
          if (!child.wireBridged || child.status !== 'running' || child.id === pendingKill.callerId) continue;
          const matched =
            pendingKill.action === 'kill_all'
              ? pendingKill.callerId === root
                || child.parent === pendingKill.callerId
                || this.isAncestor(pendingKill.callerId, child.id)
              : pendingKill.ids.some((id) => id.toLowerCase() === child.id.toLowerCase());
          if (matched) {
            this.terminateWireChild(root, child, 'cancelled');
          }
        }
      }
    }
  }

  private handleParentToolUpdate(root: string, update: AcpRecord, replay: boolean): boolean {
    const kind = update.sessionUpdate;
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return false;
    const toolCallId = asNonEmptyString(update.toolCallId);
    const status = asNonEmptyString(update.status);

    const childId = extractWireChildId(toolCallId, root);
    if (childId) {
      let child = this.findChildById(childId);
      if (!child) {
        child = this.ensureWireChild(root, childId, replay);
      } else if (child.wireBridged && !child.confirmedRunning && !replay) {
        const isExistingTool = Boolean(toolCallId && child.translator.isKnownToolCall(toolCallId));
        const isTerminalStatus = status === 'completed' || status === 'failed';
        if (!isExistingTool && !isTerminalStatus) {
          this.announce(root, child.parent, {
            sessionUpdate: 'subagent_update',
            sessionId: child.id,
            state: { state: 'running' },
          });
          child.finishPendingAfterTurn = !this.inTurn;
        }
      }
      if (!child) return false;
      if (replay) return true;
      return this.handle(root, child.id, update, false);
    }

    this.observeInvokeSubagent(root, root, update, replay);
    this.observeManageSubagents(root, root, update, replay);
    return false;
  }

  private isAncestor(candidateAncestorId: string, nodeId: string): boolean {
    let current = this.children.get(nodeId);
    while (current) {
      if (current.id === candidateAncestorId) return true;
      current = this.children.get(current.parent);
    }
    return false;
  }

  handle(root: string, owner: string, update: AcpRecord, replay = false) {
    if (update.sessionUpdate === 'subagent_update') {
      const targetId = asNonEmptyString(update.sessionId);
      const existing = targetId ? this.children.get(targetId) : undefined;
      if (existing) {
        const validOwner = owner === root || this.children.has(owner);
        if (
          validOwner
          && existing.wireBridged
          && existing.parent !== owner
          && !this.isAncestor(existing.id, owner)
        ) {
          existing.parent = owner;
        }
        if (existing.parent === owner) {
          existing.wireBridged = false;
          existing.finishPendingAfterTurn = false;
          existing.wireMetadataUncorrelated = false;
        }
      }
      this.announce(root, owner, update, replay);
      return true;
    }
    if (owner === root) {
      return this.handleParentToolUpdate(root, update, replay);
    }
    const child = this.children.get(owner);
    if (!child) return false;
    if (replay) return true;
    const kind = update.sessionUpdate;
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
      if (current.role === 'subagent' && current.content.trim()) {
        child.lastSubagentMessage = current.content;
      }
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
      const translated = child.translator.handleUpdate(update);
      const toolCallId =
        kind === 'tool_call' || kind === 'tool_call_update'
          ? asNonEmptyString(update.toolCallId)
          : undefined;
      const tracked = toolCallId ? child.translator.getToolCall(toolCallId) : undefined;
      this.tools(root, child, translated);
      if (kind === 'tool_call' || kind === 'tool_call_update') {
        const observedUpdate = tracked
          ? {
              ...update,
              ...(update.name === undefined && tracked.name !== undefined ? { name: tracked.name } : {}),
              ...(update.title === undefined && tracked.title !== undefined ? { title: tracked.title } : {}),
              ...(update.rawInput === undefined && tracked.rawInput !== undefined ? { rawInput: tracked.rawInput } : {}),
              ...(update.status === undefined && (tracked.status === 'completed' || tracked.status === 'failed')
                ? { status: tracked.status }
                : {}),
            }
          : update;
        this.observeInvokeSubagent(root, child.id, observedUpdate, replay);
        this.observeManageSubagents(root, child.id, observedUpdate, replay);
      }
    }
    return true;
  }

  tools(root: string, child: Child, events: AgentEvent[]) {
    const entries: Entry[] = [];
    const mediaEvents: AgentEvent[] = [];
    for (const event of events) {
      const data = asRecord(event.data);
      if (typeof data.toolUseId !== 'string') continue;
      const base = {
        childId: child.id,
        occurredAt: Date.now(),
        toolCallId: data.toolUseId,
        role: 'tool' as const,
      };
      if (event.type === 'tool_use') {
        const toolName = String(data.mcpToolName ?? data.toolName ?? '');
        const detail = summarizeToolInput(data.input);
        if (!child.seenToolIds.has(data.toolUseId)) {
          if (child.seenToolIds.size >= MAX_SEEN_TOOL_IDS) {
            const oldest = child.seenToolIds.values().next().value;
            if (oldest !== undefined) child.seenToolIds.delete(oldest);
          }
          child.seenToolIds.add(data.toolUseId);
          child.observedToolUses += 1;
        }
        if (toolName) child.lastToolName = toolName;
        child.lastToolSummary = detail;
        const activityId = data.toolUseId.slice(0, 120);
        const existingIdx = child.recentActivities.findIndex((item) => item.id === activityId);
        const activity: SubagentRecentActivity = {
          id: activityId,
          toolName: toolName.slice(0, 80) || 'tool',
          ...(detail ? { detail } : {}),
          status: 'running',
        };
        if (existingIdx >= 0) child.recentActivities[existingIdx] = activity;
        else {
          child.recentActivities.push(activity);
          if (child.recentActivities.length > MAX_RECENT_ACTIVITIES) {
            child.recentActivities.shift();
          }
        }
        entries.push({
          ...base,
          id: 'start-' + identity(data.toolUseId),
          toolPhase: 'start',
          toolName,
          content: String(data.toolName ?? ''),
          toolInputJson: JSON.stringify(data.input),
          ...(typeof data.mcpInvocationId === 'string' ? { mcpInvocationId: data.mcpInvocationId } : {}),
        });
      } else if (event.type === 'tool_result_full') {
        const activityId = data.toolUseId.slice(0, 120);
        const existingIdx = child.recentActivities.findIndex((item) => item.id === activityId);
        if (existingIdx >= 0) {
          const prev = child.recentActivities[existingIdx]!;
          child.recentActivities[existingIdx] = {
            ...prev,
            status: data.isError === true ? 'failed' : 'completed',
            ...(data.isError === true ? { error: clipText(String(data.fullText ?? ''), 160) } : {}),
          };
        }
        entries.push({
          ...base,
          id: 'end-' + identity(data.toolUseId),
          toolPhase: 'end',
          content: String(data.fullText ?? ''),
          isError: data.isError === true,
        });
        const fullText = String(data.fullText ?? '');
        const isError = data.isError === true;
        const hasMedia = Array.isArray(data.processMedia) && data.processMedia.length > 0;
        const call = child.translator.getToolCall(data.toolUseId);
        const mcpToolName = child.translator.getMcpToolName(data.toolUseId);
        const toolName = asNonEmptyString(call?.name) ?? asNonEmptyString(call?.title) ?? child.lastToolName ?? 'tool';
        const effectiveToolName = mcpToolName ?? toolName;
        const isMcpPresentationCandidate =
          Boolean(mcpToolName) || parseAcpMcpToolName(toolName) !== null;
        const hasDeliveredOutput =
          !isError
          && (
            extractTurnFiles(effectiveToolName, fullText).length > 0
            || (isMcpPresentationCandidate && hasHostPresentationTokens(fullText))
          );
        if (hasMedia || hasDeliveredOutput) {
          const mediaToolUseId = `${child.taskId}:media:${identity(data.toolUseId)}`;
          const parentMeta = { parentToolUseId: child.taskId, parentUuid: child.taskId };
          mediaEvents.push(
            {
              type: 'tool_use',
              agentMeta: parentMeta,
              data: {
                toolUseId: mediaToolUseId,
                toolName,
                ...(mcpToolName ? { mcpToolName } : {}),
                input: call?.rawInput ?? {},
              },
            },
            {
              type: 'tool_result_full',
              agentMeta: parentMeta,
              data: {
                toolUseId: mediaToolUseId,
                fullText,
                isError,
                ...(hasMedia ? { processMedia: data.processMedia } : {}),
              },
            },
            {
              type: 'tool_result',
              agentMeta: parentMeta,
              data: {
                summary: isError ? 'failed' : 'done',
                toolUseIds: [mediaToolUseId],
              },
            },
          );
        }
      }
    }
    this.write(child, entries);
    if (mediaEvents.length > 0) {
      this.emit(mediaEvents);
    }
    if (
      child.wireBridged
      && child.finishPendingAfterTurn
      && child.confirmedRunning
      && !this.hasOpenCorrelatedInvocation(child.id)
      && events.some((event) => event.type === 'tool_result_full')
    ) {
      this.terminateWireChild(root, child, 'end_turn', true);
    }
  }

  finishTurn(root: string, stopReason: 'end_turn' | 'cancelled' | 'error', carryOpen = stopReason === 'end_turn') {
    this.inTurn = false;
    const uncorrelatedWireChildren: Child[] = [];
    for (const child of this.children.values()) {
      if (child.wireBridged && child.wireMetadataUncorrelated) {
        uncorrelatedWireChildren.push(child);
      }
      if (!child.wireBridged || !child.confirmedRunning) {
        child.translator.pruneSettledTools();
        continue;
      }
      if (carryOpen && (child.translator.openToolCount() > 0 || this.hasOpenCorrelatedInvocation(child.id))) {
        child.finishPendingAfterTurn = true;
        child.translator.pruneSettledTools();
        continue;
      }
      this.terminateWireChild(root, child, stopReason);
    }
    if (!carryOpen) {
      this.pendingSpawns.clear();
      this.claimedSpawnChildren.clear();
      this.observedManageKills.clear();
    } else {
      for (const child of uncorrelatedWireChildren) {
        const oldest = this.pendingSpawns.keys().next().value;
        if (oldest === undefined) break;
        this.pendingSpawns.delete(oldest);
        child.wireMetadataUncorrelated = false;
      }
    }
  }

  close() {
    this.inTurn = false;
    for (const child of this.children.values()) {
      this.flush(child);
      if (child.confirmedRunning) {
        child.confirmedRunning = false;
        child.reportedActivity = 'unknown';
        this.update(child, 'progress');
      }
    }
    this.children.clear();
    this.pendingSpawns.clear();
    this.claimedSpawnChildren.clear();
    this.settledSpawns.clear();
    this.consumedSpawns.clear();
    this.observedManageKills.clear();
    this.appliedManageKills.clear();
  }
}

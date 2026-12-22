import type { ReportedSubagentActivity, SubagentRecentActivity } from '@cindy/maker-shared/agent-task';
import { createHash, randomUUID } from 'node:crypto';
import type { AgentEvent } from '../../types/events.js';
import type { SubagentRunStatus, SubagentTranscriptEntry } from '@cindy/maker-shared/subagent-workspace';
import type { AcpUpdateTranslator } from './translator.js';
import { asNonEmptyString, asRecord, type AcpRecord } from './protocol.js';

type Entry = Omit<SubagentTranscriptEntry, 'sequence'>;
type Message = { id: string; content: string; occurredAt: number; role: 'parent' | 'subagent' | 'peer' };
interface PendingWireSpawn {
  toolCallId: string;
  childId?: string;
  claimedByChildId?: string;
  title?: string;
  description?: string;
  model?: string;
  settled: boolean;
  claimed: boolean;
  createdAt: number;
}
interface Child {
  id: string;
  parent: string;
  taskId: string;
  title?: string;
  description?: string;
  model?: string;
  summary?: string;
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
const MAX_SUMMARY_CHARS = 2000;
const UUID_RE = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/i;
const UUID_GLOBAL_RE = /[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}/gi;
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
    const exact = normalizeUuid(value, root);
    if (exact) return exact;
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
    for (const match of value.matchAll(UUID_GLOBAL_RE)) {
      const candidate = match[0];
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
  private readonly observedManageKills = new Map<string, { action: 'kill' | 'kill_all'; ids: string[] }>();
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
        && !direct.translator.getToolCall(toolCallId)
      ) {
        this.announce(root, root, {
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
          ...(child.summary ? { summary: child.summary } : {}),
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

  private applyMetadata(child: Child, update: AcpRecord) {
    const cindyMeta = asRecord(asRecord(update._meta).cindy);
    const rawModel = asNonEmptyString(update.model) ?? asNonEmptyString(cindyMeta.model);
    if (rawModel && rawModel.toLowerCase() !== 'inherit') child.model = rawModel;
    const rawSummary = asNonEmptyString(update.summary) ?? asNonEmptyString(cindyMeta.summary);
    if (rawSummary) child.summary = clipText(rawSummary, MAX_SUMMARY_CHARS);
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
    if ('title' in update) child.title = asNonEmptyString(update.title);
    if ('description' in update) child.description = asNonEmptyString(update.description);
    if ('cwd' in update) child.cwd = asNonEmptyString(update.cwd);
    if ('additionalDirectories' in update)
      child.directories = Array.isArray(update.additionalDirectories)
        ? update.additionalDirectories.filter((value): value is string => typeof value === 'string')
        : undefined;
    const state = asRecord(update.state);
    if (!replay && wasTerminal && (state.state === 'running' || state.state === 'requires_action')) {
      child.summary = undefined;
      child.lastSubagentMessage = undefined;
      child.startedAt = Date.now();
      child.reportedDurationMs = undefined;
    }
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
              name: child.title ?? id,
              description: child.description,
              ...(child.model ? { model: child.model } : {}),
            },
          },
        },
      ]);
    if ('state' in update) {
      child.confirmedRunning = state.state === 'running' || state.state === 'requires_action';
      if (state.state === 'requires_action') child.reportedActivity = 'requires_action';
      else if (state.state === 'idle' && !state.stopReason) child.reportedActivity = 'idle';
      else if (state.state === 'idle' || state.state === 'running') child.reportedActivity = 'observed';
      else child.reportedActivity = 'unknown';
    }
    if (state.state === 'idle') {
      this.flush(child);
      child.segment = undefined;
      child.status =
        state.stopReason === 'error' ? 'failed' : state.stopReason === 'cancelled' ? 'stopped' : 'completed';
      if (!child.summary && child.lastSubagentMessage) {
        child.summary = clipText(child.lastSubagentMessage, MAX_SUMMARY_CHARS);
      }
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

  private backfillChildMetadata(root: string, child: Child, spawn: PendingWireSpawn) {
    const patch: AcpRecord = {
      sessionUpdate: 'subagent_update',
      sessionId: child.id,
    };
    let changed = false;
    if (spawn.title && (!child.title || child.title === 'Subagent' || child.wireMetadataUncorrelated)) {
      patch.title = spawn.title;
      changed = true;
    }
    if (spawn.description && (!child.description || child.wireMetadataUncorrelated)) {
      patch.description = spawn.description;
      changed = true;
    }
    if (spawn.model && (!child.model || child.wireMetadataUncorrelated)) {
      patch.model = spawn.model;
      changed = true;
    }
    child.wireMetadataUncorrelated = false;
    if (changed) {
      this.announce(root, root, patch);
    }
  }

  private claimPendingSpawn(childId: string): PendingWireSpawn | undefined {
    const lowered = childId.toLowerCase();
    for (const [key, spawn] of this.pendingSpawns) {
      if (spawn.claimed) continue;
      if (spawn.childId?.toLowerCase() === lowered) {
        spawn.claimed = true;
        spawn.claimedByChildId = childId;
        if (spawn.settled) this.pendingSpawns.delete(key);
        return spawn;
      }
    }
    let candidateKey: string | undefined;
    let candidate: PendingWireSpawn | undefined;
    let uncorrelatedCount = 0;
    for (const [key, spawn] of this.pendingSpawns) {
      if (spawn.claimed || spawn.childId) continue;
      uncorrelatedCount += 1;
      candidateKey = key;
      candidate = spawn;
      if (uncorrelatedCount > 1) return undefined;
    }
    if (uncorrelatedCount === 1 && candidate && candidateKey !== undefined) {
      candidate.claimed = true;
      candidate.claimedByChildId = childId;
      if (candidate.settled) this.pendingSpawns.delete(candidateKey);
      return candidate;
    }
    return undefined;
  }

  private ensureWireChild(root: string, childId: string, replay = false): Child | undefined {
    const existing = this.findChildById(childId);
    if (existing) return existing;
    const claimed = replay ? undefined : this.claimPendingSpawn(childId);
    this.announce(
      root,
      root,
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

  private handleParentToolUpdate(root: string, update: AcpRecord, replay: boolean): boolean {
    const kind = update.sessionUpdate;
    if (kind !== 'tool_call' && kind !== 'tool_call_update') return false;
    const toolCallId = asNonEmptyString(update.toolCallId);
    const status = asNonEmptyString(update.status);

    if (isInvokeSubagentTool(update) || (toolCallId && this.pendingSpawns.has(toolCallId))) {
      if (!toolCallId) return false;
      if (status === 'failed') {
        this.pendingSpawns.delete(toolCallId);
        return false;
      }
      const existing = this.pendingSpawns.get(toolCallId);
      const rawInput = asRecord(update.rawInput);
      const role = asNonEmptyString(rawInput.Role) ?? asNonEmptyString(rawInput.role);
      const typeName = asNonEmptyString(rawInput.TypeName) ?? asNonEmptyString(rawInput.typeName);
      const prompt = asNonEmptyString(rawInput.Prompt) ?? asNonEmptyString(rawInput.prompt);
      const rawModel = asNonEmptyString(rawInput.Model) ?? asNonEmptyString(rawInput.model);
      const model = rawModel && rawModel.toLowerCase() !== 'inherit' ? rawModel : undefined;
      const spawnedChildId = extractSpawnedChildId(update, root);
      if (!replay) {
        const entry: PendingWireSpawn = existing ?? {
          toolCallId,
          settled: false,
          claimed: false,
          createdAt: Date.now(),
        };
        if (role || typeName) entry.title = role ?? typeName;
        if (prompt) entry.description = prompt;
        if (model) entry.model = model;
        if (spawnedChildId) entry.childId = spawnedChildId;
        if (status === 'completed') entry.settled = true;
        if (!entry.claimed && entry.childId) {
          const existingChild = this.findChildById(entry.childId);
          if (existingChild) {
            this.backfillChildMetadata(root, existingChild, entry);
            entry.claimed = true;
            entry.claimedByChildId = existingChild.id;
          }
        } else if (entry.claimed && entry.claimedByChildId) {
          const claimedChild = this.findChildById(entry.claimedByChildId);
          if (claimedChild && (!entry.childId || entry.childId.toLowerCase() === claimedChild.id.toLowerCase())) {
            this.backfillChildMetadata(root, claimedChild, entry);
          }
        }
        if (entry.claimed && entry.settled) {
          this.pendingSpawns.delete(toolCallId);
        } else {
          if (!existing && this.pendingSpawns.size >= MAX_PENDING_WIRE_SPAWNS) {
            const oldest = this.pendingSpawns.keys().next().value;
            if (oldest !== undefined) this.pendingSpawns.delete(oldest);
          }
          this.pendingSpawns.set(toolCallId, entry);
        }
      }
      return true;
    }

    if (!replay && (isManageSubagentsTool(update) || (toolCallId && this.observedManageKills.has(toolCallId)))) {
      if (toolCallId) {
        const rawInput = asRecord(update.rawInput);
        const action = asNonEmptyString(rawInput.Action) ?? asNonEmptyString(rawInput.action);
        if (action === 'kill' || action === 'kill_all') {
          const ids = Array.isArray(rawInput.ConversationIds)
            ? rawInput.ConversationIds.filter((v): v is string => typeof v === 'string' && v.length > 0)
            : [];
          this.observedManageKills.set(toolCallId, { action, ids });
        }
        const pendingKill = this.observedManageKills.get(toolCallId);
        if (pendingKill && (status === 'completed' || status === 'failed')) {
          this.observedManageKills.delete(toolCallId);
          if (status === 'completed') {
            for (const child of this.children.values()) {
              if (!child.wireBridged || child.status !== 'running') continue;
              if (pendingKill.action === 'kill_all' || pendingKill.ids.includes(child.id)) {
                child.finishPendingAfterTurn = false;
                this.announce(root, root, {
                  sessionUpdate: 'subagent_update',
                  sessionId: child.id,
                  state: { state: 'idle', stopReason: 'cancelled' },
                });
              }
            }
          }
        }
      }
      return false;
    }

    const childId = extractWireChildId(toolCallId, root);
    if (!childId) return false;
    let child = this.findChildById(childId);
    if (!child) {
      child = this.ensureWireChild(root, childId, replay);
    } else if (child.wireBridged && !child.confirmedRunning && !replay) {
      const isExistingTool = Boolean(toolCallId && child.translator.getToolCall(toolCallId));
      const isTerminalStatus = status === 'completed' || status === 'failed';
      if (!isExistingTool && !isTerminalStatus) {
        this.announce(root, root, {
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

  handle(root: string, owner: string, update: AcpRecord, replay = false) {
    if (update.sessionUpdate === 'subagent_update') {
      const targetId = asNonEmptyString(update.sessionId);
      const existing = targetId ? this.findChildById(targetId) : undefined;
      if (existing) {
        existing.wireBridged = false;
        existing.finishPendingAfterTurn = false;
        existing.wireMetadataUncorrelated = false;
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
        child.timer = setTimeout(() => this.flush(child), 350);
        child.timer.unref?.();
      }
      return true;
    }
    if (kind === 'tool_call' || kind === 'tool_call_update' || kind === 'plan' || kind === 'plan_update') {
      if (child.translator.isRejectedToolUpdate(update)) return true;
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
      }
    }
    this.write(child, entries);
    if (
      child.wireBridged
      && child.finishPendingAfterTurn
      && child.confirmedRunning
      && child.translator.openToolCount() === 0
      && events.some((event) => event.type === 'tool_result_full')
    ) {
      this.announce(child.parent, child.parent, {
        sessionUpdate: 'subagent_update',
        sessionId: child.id,
        state: { state: 'idle', stopReason: 'end_turn' },
      });
    }
  }

  finishTurn(root: string, stopReason: 'end_turn' | 'cancelled' | 'error') {
    this.inTurn = false;
    const uncorrelatedWireChildren: Child[] = [];
    for (const child of this.children.values()) {
      if (child.wireBridged && child.wireMetadataUncorrelated) {
        uncorrelatedWireChildren.push(child);
      }
      if (!child.wireBridged || !child.confirmedRunning) continue;
      if (stopReason === 'end_turn' && child.translator.openToolCount() > 0) {
        child.finishPendingAfterTurn = true;
        continue;
      }
      child.finishPendingAfterTurn = false;
      if (stopReason !== 'end_turn' && child.translator.openToolCount() > 0) {
        this.tools(child, child.translator.settleOpenTools('interrupted'));
      }
      this.announce(root, root, {
        sessionUpdate: 'subagent_update',
        sessionId: child.id,
        state: { state: 'idle', stopReason },
      });
    }
    for (const [key, spawn] of Array.from(this.pendingSpawns.entries())) {
      if (spawn.claimed) {
        if (spawn.settled || stopReason !== 'end_turn') this.pendingSpawns.delete(key);
        continue;
      }
      if (!spawn.settled && stopReason === 'end_turn') continue;
      if (spawn.childId) {
        this.pendingSpawns.delete(key);
        const existing = this.findChildById(spawn.childId);
        if (existing) {
          this.backfillChildMetadata(root, existing, spawn);
          continue;
        }
        this.announce(root, root, {
          sessionUpdate: 'subagent_update',
          sessionId: spawn.childId,
          title: spawn.title ?? 'Subagent',
          ...(spawn.description ? { description: spawn.description } : {}),
          ...(spawn.model ? { model: spawn.model } : {}),
          state: { state: 'idle', stopReason },
        });
        const created = this.children.get(spawn.childId);
        if (created) created.wireBridged = true;
        continue;
      }
      if (uncorrelatedWireChildren.length > 0) {
        const matched = uncorrelatedWireChildren.shift()!;
        matched.wireMetadataUncorrelated = false;
        this.pendingSpawns.delete(key);
        continue;
      }
      if (stopReason !== 'end_turn') {
        this.pendingSpawns.delete(key);
      }
    }
    this.observedManageKills.clear();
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
    this.observedManageKills.clear();
  }
}

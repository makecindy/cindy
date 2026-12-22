import type { WorkflowProgressEntry } from '@cindy/maker-shared/agent-task';

import type { AgentTaskStatus } from '@/lib/makerChatStore';

import type {
  WorkflowAgentProgress,
  WorkflowProgress,
} from '../../../../../shared/workflow-progress';

export interface WorkflowTreeAgentRow {
  key: string;
  label: string;
  state: string;
  model?: string;
  attempt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  resultPreview?: string;
  durationMs?: number;
  error?: string;
}

export interface WorkflowTreeGroup {
  title: string | null;
  detail?: string;
  agents: WorkflowTreeAgentRow[];
}

export interface WorkflowTreeModel {
  aggregate: {
    agentCount?: number;
    status: string;
    totalTokens?: number;
    totalToolCalls?: number;
    durationMs?: number;
  };
  logs: string[];
  groups: WorkflowTreeGroup[];
}

const TERMINAL_TASK_STATUSES: ReadonlySet<AgentTaskStatus> = new Set([
  'completed',
  'failed',
  'stopped',
]);

const CORRECTABLE_AGENT_STATES: ReadonlySet<string> = new Set([
  'start',
  'progress',
  'running',
  'queued',
  'pending',
]);

const TERMINAL_FILE_STATUSES: ReadonlySet<string> = new Set([
  'completed',
  'failed',
  'stopped',
  'killed',
  'done',
  'error',
]);

export function isTerminalWorkflowFileStatus(status: string | undefined): boolean {
  return status !== undefined && TERMINAL_FILE_STATUSES.has(status);
}

export function fileStatusToTaskStatus(
  status: string | undefined,
): 'completed' | 'failed' | 'stopped' | null {
  if (status === 'done' || status === 'completed') return 'completed';
  if (status === 'failed' || status === 'error') return 'failed';
  if (status === 'stopped' || status === 'killed') return 'stopped';
  return null;
}

export function buildWorkflowTreeModel(input: {
  entries?: readonly WorkflowProgressEntry[];
  fileProgress?: WorkflowProgress | null;
  taskStatus: AgentTaskStatus;
  usage?: { totalTokens?: number; toolUses?: number; durationMs?: number };
}): WorkflowTreeModel | null {
  const { entries, fileProgress, taskStatus, usage } = input;
  const hasEntries = Array.isArray(entries) && entries.length > 0;
  const file = fileProgress ?? null;
  if (!hasEntries && !file) return null;

  const isTerminal =
    TERMINAL_TASK_STATUSES.has(taskStatus) || isTerminalWorkflowFileStatus(file?.status);
  const groups = hasEntries
    ? groupsFromEntries(entries, file, isTerminal)
    : groupsFromFile(file!);

  if (isTerminal) {
    for (const group of groups) {
      for (const row of group.agents) {
        if (CORRECTABLE_AGENT_STATES.has(row.state)) {
          row.state = 'error';
        }
      }
    }
  }

  const agentRowCount = groups.reduce((n, g) => n + g.agents.length, 0);
  const fileStatus = file?.status;
  return {
    aggregate: {
      agentCount:
        file?.agentCount !== undefined
          ? Math.max(file.agentCount, agentRowCount)
          : agentRowCount,
      status:
        fileStatus !== undefined && TERMINAL_FILE_STATUSES.has(fileStatus)
          ? fileStatus
          : taskStatus,
      totalTokens: file?.totalTokens ?? usage?.totalTokens,
      totalToolCalls: file?.totalToolCalls ?? usage?.toolUses,
      durationMs: file?.durationMs ?? usage?.durationMs,
    },
    logs: file?.logs ?? [],
    groups,
  };
}

function groupsFromEntries(
  entries: readonly WorkflowProgressEntry[],
  file: WorkflowProgress | null,
  backfillTerminal: boolean,
): WorkflowTreeGroup[] {
  const detailByTitle = collectPhaseDetails(file);
  const byPhase = new Map<string, WorkflowTreeAgentRow[]>();
  const titleByPhaseIndex = new Map<number, string>();
  for (const entry of entries) {
    if (entry.type !== 'workflow_phase' || !entry.title) continue;
    if (!byPhase.has(entry.title)) byPhase.set(entry.title, []);
    if (typeof entry.index === 'number' && !titleByPhaseIndex.has(entry.index)) {
      titleByPhaseIndex.set(entry.index, entry.title);
    }
  }
  const orphans: WorkflowTreeAgentRow[] = [];
  const fileAgentIndex = backfillTerminal && file ? indexFileAgents(file) : null;
  let agentOrdinal = 0;
  for (const entry of entries) {
    if (entry.type !== 'workflow_agent') continue;
    const row = rowFromEntry(entry, agentOrdinal);
    agentOrdinal += 1;
    const phaseTitle =
      entry.phaseTitle ??
      (typeof entry.phaseIndex === 'number' ? titleByPhaseIndex.get(entry.phaseIndex) : undefined);
    if (fileAgentIndex) backfillRowFromFile(row, entry.agentId, phaseTitle, fileAgentIndex);
    if (phaseTitle && byPhase.has(phaseTitle)) {
      byPhase.get(phaseTitle)!.push(row);
    } else {
      orphans.push(row);
    }
  }
  return assembleGroups(byPhase, orphans, detailByTitle);
}

function resolveFilePhaseTitle(
  agent: WorkflowAgentProgress,
  titleByIndex: ReadonlyMap<number, string>,
): string | undefined {
  return (
    agent.phaseTitle ??
    (typeof agent.phaseIndex === 'number' ? titleByIndex.get(agent.phaseIndex) : undefined)
  );
}

function collectFilePhaseTitlesByIndex(file: WorkflowProgress): Map<number, string> {
  const titleByIndex = new Map<number, string>();
  for (const phase of file.phases) {
    if (!titleByIndex.has(phase.index)) titleByIndex.set(phase.index, phase.title);
  }
  return titleByIndex;
}

function groupsFromFile(file: WorkflowProgress): WorkflowTreeGroup[] {
  const detailByTitle = collectPhaseDetails(file);
  const titleByIndex = collectFilePhaseTitlesByIndex(file);
  const byPhase = new Map<string, WorkflowTreeAgentRow[]>();
  for (const phase of file.phases) {
    if (!byPhase.has(phase.title)) byPhase.set(phase.title, []);
  }
  const orphans: WorkflowTreeAgentRow[] = [];
  file.agents.forEach((agent, index) => {
    const row = rowFromFileAgent(agent, index);
    const phaseTitle = resolveFilePhaseTitle(agent, titleByIndex);
    if (phaseTitle && byPhase.has(phaseTitle)) {
      byPhase.get(phaseTitle)!.push(row);
    } else {
      orphans.push(row);
    }
  });
  return assembleGroups(byPhase, orphans, detailByTitle);
}

function collectPhaseDetails(file: WorkflowProgress | null): Map<string, string> {
  const detailByTitle = new Map<string, string>();
  if (!file) return detailByTitle;
  for (const phase of file.phases) {
    if (phase.detail && !detailByTitle.has(phase.title)) {
      detailByTitle.set(phase.title, phase.detail);
    }
  }
  return detailByTitle;
}

function assembleGroups(
  byPhase: ReadonlyMap<string, WorkflowTreeAgentRow[]>,
  orphans: WorkflowTreeAgentRow[],
  detailByTitle: ReadonlyMap<string, string>,
): WorkflowTreeGroup[] {
  const out: WorkflowTreeGroup[] = [];
  for (const [title, agents] of byPhase) {
    if (agents.length === 0) continue;
    const detail = detailByTitle.get(title);
    out.push({ title, ...(detail !== undefined ? { detail } : {}), agents });
  }
  if (orphans.length > 0) out.push({ title: null, agents: orphans });
  return out;
}

function rowFromEntry(entry: WorkflowProgressEntry, ordinal: number): WorkflowTreeAgentRow {
  return {
    key: entry.agentId ?? `entry-${ordinal}`,
    label: entry.label ?? entry.agentId ?? `#${entry.index}`,
    state: entry.state ?? 'queued',
    ...(entry.model !== undefined ? { model: entry.model } : {}),
    ...(entry.attempt !== undefined ? { attempt: entry.attempt } : {}),
    ...(entry.lastToolName !== undefined ? { lastToolName: entry.lastToolName } : {}),
    ...(entry.lastToolSummary !== undefined ? { lastToolSummary: entry.lastToolSummary } : {}),
    ...(entry.resultPreview !== undefined ? { resultPreview: entry.resultPreview } : {}),
    ...(entry.error !== undefined ? { error: entry.error } : {}),
  };
}

function rowFromFileAgent(agent: WorkflowAgentProgress, index: number): WorkflowTreeAgentRow {
  return {
    key: agent.agentId || `file-${index}`,
    label: agent.label,
    state: agent.state,
    ...(agent.model !== undefined ? { model: agent.model } : {}),
    ...(agent.attempt !== undefined ? { attempt: agent.attempt } : {}),
    ...(agent.lastToolName !== undefined ? { lastToolName: agent.lastToolName } : {}),
    ...(agent.lastToolSummary !== undefined ? { lastToolSummary: agent.lastToolSummary } : {}),
    ...(agent.resultPreview !== undefined ? { resultPreview: agent.resultPreview } : {}),
    ...(agent.durationMs !== undefined ? { durationMs: agent.durationMs } : {}),
    ...(agent.error !== undefined ? { error: agent.error } : {}),
  };
}

function fileAgentKey(label: string, phaseTitle: string | undefined): string {
  return `${label}\u0000${phaseTitle ?? ''}`;
}

interface FileAgentIndex {
  byAgentId: Map<string, WorkflowAgentProgress>;
  byLabelPhase: Map<string, WorkflowAgentProgress>;
}

function indexFileAgents(file: WorkflowProgress): FileAgentIndex {
  const byAgentId = new Map<string, WorkflowAgentProgress>();
  const byLabelPhase = new Map<string, WorkflowAgentProgress>();
  const titleByIndex = collectFilePhaseTitlesByIndex(file);
  for (const agent of file.agents) {
    if (agent.agentId && !byAgentId.has(agent.agentId)) byAgentId.set(agent.agentId, agent);
    const key = fileAgentKey(agent.label, resolveFilePhaseTitle(agent, titleByIndex));
    if (!byLabelPhase.has(key)) byLabelPhase.set(key, agent);
  }
  return { byAgentId, byLabelPhase };
}

function backfillRowFromFile(
  row: WorkflowTreeAgentRow,
  agentId: string | undefined,
  phaseTitle: string | undefined,
  fileAgentIndex: FileAgentIndex,
): void {
  const match =
    (agentId ? fileAgentIndex.byAgentId.get(agentId) : undefined) ??
    fileAgentIndex.byLabelPhase.get(fileAgentKey(row.label, phaseTitle));
  if (!match) return;
  if (
    CORRECTABLE_AGENT_STATES.has(row.state) &&
    typeof match.state === 'string' &&
    match.state.length > 0 &&
    !CORRECTABLE_AGENT_STATES.has(match.state)
  ) {
    row.state = match.state;
  }
  if (row.resultPreview === undefined && match.resultPreview !== undefined) {
    row.resultPreview = match.resultPreview;
  }
  if (row.durationMs === undefined && match.durationMs !== undefined) {
    row.durationMs = match.durationMs;
  }
  if (row.error === undefined && match.error !== undefined) {
    row.error = match.error;
  }
}

export type WorkflowAgentVisualState = 'done' | 'running' | 'failed' | 'queued';

export function workflowAgentVisualState(state: string | undefined): WorkflowAgentVisualState {
  switch (state) {
    case 'done':
    case 'completed':
      return 'done';
    case 'running':
    case 'progress':
      return 'running';
    case 'error':
    case 'failed':
    case 'stopped':
    case 'killed':
      return 'failed';
    default:
      return 'queued';
  }
}

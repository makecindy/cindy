import { promises as fs } from 'node:fs';
import path from 'node:path';

import type {
  WorkflowAgentProgress,
  WorkflowPhaseProgress,
  WorkflowProgress,
} from '../../shared/workflow-progress.js';

export type {
  WorkflowAgentProgress,
  WorkflowPhaseProgress,
  WorkflowProgress,
} from '../../shared/workflow-progress.js';

export function deriveWorkflowsDir(
  homeDir: string,
  workingDir: string,
  sdkSessionId: string,
  configDir?: string,
): string {
  return homePathModule(homeDir).join(
    deriveProjectDir(homeDir, workingDir, configDir),
    sdkSessionId,
    'workflows',
  );
}

function deriveProjectDir(homeDir: string, workingDir: string, configDir?: string): string {
  const slug = workingDir.replace(/[^a-zA-Z0-9]/g, '-');
  const homePath = homePathModule(homeDir);
  return homePath.join(configDir ?? homePath.join(homeDir, '.claude'), 'projects', slug);
}

function homePathModule(homeDir: string): typeof path.posix {
  return /^[A-Za-z]:[\\/]/.test(homeDir) || homeDir.startsWith('\\\\') ? path.win32 : path.posix;
}

function asString(v: unknown): string | undefined {
  return typeof v === 'string' && v.length > 0 ? v : undefined;
}

function asNumber(v: unknown): number | undefined {
  return typeof v === 'number' && Number.isFinite(v) ? v : undefined;
}

function asTruncated(v: unknown, max: number): string | undefined {
  const s = asString(v);
  if (s === undefined) return undefined;
  return s.length > max ? `${s.slice(0, max - 1)}…` : s;
}

export function extractWorkflowProgress(record: unknown): WorkflowProgress | null {
  if (!record || typeof record !== 'object') return null;
  const r = record as Record<string, unknown>;
  const runId = asString(r.runId);
  if (!runId) return null;

  const phases: WorkflowPhaseProgress[] = [];
  const agents: WorkflowAgentProgress[] = [];
  const progress = Array.isArray(r.workflowProgress) ? r.workflowProgress : [];
  for (const rawEntry of progress) {
    if (!rawEntry || typeof rawEntry !== 'object') continue;
    const e = rawEntry as Record<string, unknown>;
    if (e.type === 'workflow_phase') {
      const title = asString(e.title);
      const index = asNumber(e.index);
      if (title && index != null) phases.push({ index, title });
    } else if (e.type === 'workflow_agent') {
      const agentId = asString(e.agentId);
      const state = asString(e.state);
      const label = asString(e.label) ?? agentId;
      if (!label || !state) continue;
      const model = asString(e.model);
      const phaseTitle = asString(e.phaseTitle);
      const phaseIndex = asNumber(e.phaseIndex);
      const attempt = asNumber(e.attempt);
      const lastToolName = asTruncated(e.lastToolName, 200);
      const lastToolSummary = asTruncated(e.lastToolSummary, 160);
      const resultPreview = asTruncated(e.resultPreview, 300);
      const durationMs = asNumber(e.durationMs);
      const error = asTruncated(e.error, 300);
      agents.push({
        label,
        ...(agentId ? { agentId } : {}),
        state,
        ...(model ? { model } : {}),
        ...(phaseTitle ? { phaseTitle } : {}),
        ...(phaseIndex != null ? { phaseIndex } : {}),
        ...(attempt != null ? { attempt } : {}),
        ...(lastToolName ? { lastToolName } : {}),
        ...(lastToolSummary ? { lastToolSummary } : {}),
        ...(resultPreview ? { resultPreview } : {}),
        ...(durationMs != null ? { durationMs } : {}),
        ...(error ? { error } : {}),
      });
    }
  }

  if (phases.length === 0 && Array.isArray(r.phases)) {
    r.phases.forEach((p, i) => {
      if (p && typeof p === 'object') {
        const title = asString((p as Record<string, unknown>).title);
        if (title) phases.push({ index: i + 1, title });
      }
    });
  }

  if (phases.length > 0 && Array.isArray(r.phases)) {
    const detailByTitle = new Map<string, string>();
    for (const raw of r.phases) {
      if (!raw || typeof raw !== 'object') continue;
      const p = raw as Record<string, unknown>;
      const title = asString(p.title);
      const detail = asTruncated(p.detail, 200);
      if (title && detail && !detailByTitle.has(title)) detailByTitle.set(title, detail);
    }
    for (const phase of phases) {
      const detail = detailByTitle.get(phase.title);
      if (detail) phase.detail = detail;
    }
  }

  const logs = Array.isArray(r.logs)
    ? r.logs
        .filter((l): l is string => typeof l === 'string' && l.length > 0)
        .slice(-50)
        .map((l) => asTruncated(l, 300)!)
    : [];

  return {
    runId,
    ...(asString(r.workflowName) ? { workflowName: asString(r.workflowName) } : {}),
    status: asString(r.status) ?? 'running',
    ...(asNumber(r.agentCount) != null ? { agentCount: asNumber(r.agentCount) } : {}),
    ...(asNumber(r.totalTokens) != null ? { totalTokens: asNumber(r.totalTokens) } : {}),
    ...(asNumber(r.totalToolCalls) != null ? { totalToolCalls: asNumber(r.totalToolCalls) } : {}),
    ...(asNumber(r.durationMs) != null ? { durationMs: asNumber(r.durationMs) } : {}),
    ...(logs.length > 0 ? { logs } : {}),
    phases,
    agents,
  };
}

export async function readWorkflowProgressByTaskId(
  workflowsDir: string,
  taskId: string,
): Promise<WorkflowProgress | null> {
  if (!taskId) return null;
  let entries: string[];
  try {
    entries = await fs.readdir(workflowsDir);
  } catch {
    return null;
  }
  const files = entries.filter((f) => f.startsWith('wf_') && f.endsWith('.json'));
  for (const file of files) {
    try {
      const raw = await fs.readFile(path.join(workflowsDir, file), 'utf8');
      const record = JSON.parse(raw) as Record<string, unknown>;
      if (record?.taskId !== taskId) continue;
      return extractWorkflowProgress(record);
    } catch {
      continue;
    }
  }
  return null;
}

const CROSS_SESSION_SCAN_MAX_DIRS = 200;

export async function readWorkflowProgressForSession(
  homeDir: string,
  workingDir: string,
  sdkSessionId: string | null,
  taskId: string,
  configDir?: string,
): Promise<WorkflowProgress | null> {
  if (sdkSessionId) {
    const exact = await readWorkflowProgressByTaskId(
      deriveWorkflowsDir(homeDir, workingDir, sdkSessionId, configDir),
      taskId,
    );
    if (exact) return exact;
  }
  const projectDir = deriveProjectDir(homeDir, workingDir, configDir);
  const homePath = homePathModule(homeDir);
  let projectEntries: import('node:fs').Dirent[];
  try {
    projectEntries = await fs.readdir(projectDir, { withFileTypes: true });
  } catch {
    return null;
  }
  let scanned = 0;
  for (const ent of projectEntries) {
    if (!ent.isDirectory()) continue;
    if (ent.name === sdkSessionId) continue;
    if (scanned >= CROSS_SESSION_SCAN_MAX_DIRS) break;
    scanned += 1;
    const progress = await readWorkflowProgressByTaskId(
      homePath.join(projectDir, ent.name, 'workflows'),
      taskId,
    );
    if (progress) return progress;
  }
  return null;
}

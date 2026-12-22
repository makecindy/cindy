export interface WorkflowAgentProgress {
  label: string;
  agentId?: string;
  model?: string;
  state: string;
  phaseTitle?: string;
  phaseIndex?: number;
  attempt?: number;
  lastToolName?: string;
  lastToolSummary?: string;
  resultPreview?: string;
  durationMs?: number;
  error?: string;
}

export interface WorkflowPhaseProgress {
  index: number;
  title: string;
  detail?: string;
}

export interface WorkflowProgress {
  runId: string;
  workflowName?: string;
  status: string;
  agentCount?: number;
  totalTokens?: number;
  totalToolCalls?: number;
  durationMs?: number;
  logs?: string[];
  phases: WorkflowPhaseProgress[];
  agents: WorkflowAgentProgress[];
}

export const PROCESS_MONITOR_SUBSCRIBE_CHANNEL = 'process-monitor:subscribe';
export const PROCESS_MONITOR_UNSUBSCRIBE_CHANNEL = 'process-monitor:unsubscribe';
export const PROCESS_MONITOR_SAMPLE_CHANNEL = 'process-monitor:sample';
export const PROCESS_MONITOR_TERMINATE_CHANNEL = 'process-monitor:terminate-agent';

export type ProcessUsageKind =
  | 'main'
  | 'renderer'
  | 'gpu'
  | 'utility'
  | 'agent-claude'
  | 'agent-codex'
  | 'agent-pi'
  | 'agent-acp'
  | 'agent-script';

export type AgentProcessRole = 'task-host' | 'control-plane-service';

export interface ProcessUsageEntry {
  pid: number;
  kind: ProcessUsageKind;
  label: string | null;
  cpuPercent: number;
  memoryKb: number;
  processCount: number;
  terminable: boolean;
  processInstanceId?: string;
  agentRole?: AgentProcessRole;
  sessionLabel?: string;
}

export interface ProcessMonitorSample {
  capturedAtMs: number;
  entries: ProcessUsageEntry[];
}

export interface TerminateAgentProcessRequest {
  pid: number;
  processInstanceId: string;
}

export interface TerminateAgentProcessResult {
  pid: number;
  kind: 'claude' | 'codex' | 'pi' | 'acp' | 'script';
}

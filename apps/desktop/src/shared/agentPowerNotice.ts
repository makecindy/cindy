export const AGENT_POWER_NOTICE_CHANNEL = 'agent-power-notice:request';
export const AGENT_POWER_NOTICE_CHANGED = 'agent-power-notice:changed';

export type AgentPowerNoticeReason = 'low-power-mode' | 'low-battery' | 'losing-charge';

export interface AgentPowerNotice {
  reason: AgentPowerNoticeReason;
}

export interface AgentPowerNoticeApi {
  read(): Promise<AgentPowerNotice | null>;
  resumeSpeed(): Promise<AgentPowerNotice | null>;
  onChanged(callback: (notice: AgentPowerNotice | null) => void): () => void;
}

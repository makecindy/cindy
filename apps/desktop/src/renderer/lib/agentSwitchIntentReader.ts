export interface AgentSwitchIntentSnapshot {
  target: 'claude-code' | 'codex' | 'pi';
  model: string;
  providerId: string | null;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
  agentDeviceId?: string | null;
}

type AgentSwitchIntentReader = (sessionId: string) => AgentSwitchIntentSnapshot | null;

let reader: AgentSwitchIntentReader | null = null;

export function registerAgentSwitchIntentReader(next: AgentSwitchIntentReader | null): void {
  reader = next;
}

export function readAgentSwitchIntent(sessionId: string): AgentSwitchIntentSnapshot | null {
  return reader?.(sessionId) ?? null;
}

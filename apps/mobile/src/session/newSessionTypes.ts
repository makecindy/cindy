export type NewSessionAgentKind = 'claude-code' | 'codex' | 'pi';

export interface RecentWorkspaceOption {
  workingDir: string;
  title: string;
  sessionCount: number;
  lastActivityAt: string;
}

export interface NewSessionRuntime {
  agentKind: NewSessionAgentKind;
  model: string;
  effort: string;
  providerId: string | null;
}

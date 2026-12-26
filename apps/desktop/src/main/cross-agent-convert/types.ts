export type MigrationItemKind =
  | 'agents-md'
  | 'agents'
  | 'hooks'
  | 'mcp';

export type MigrationDirection = 'to-claude' | 'to-codex';

export type MigrationStepStatus = 'pending' | 'running' | 'success' | 'skipped' | 'failed';

export type AgentKind = 'claude-code' | 'codex';

export interface MigrationItem {
  id: string;
  kind: MigrationItemKind;
  direction: MigrationDirection;
  label: string;
  source: string;
  target: string;
  subItems?: { name: string; sourcePath: string; targetPath: string }[];
}

export interface MigrationStepEvent {
  itemId: string;
  status: MigrationStepStatus;
  detail?: string;
  manualHeaders?: string[];
  target?: string;
}

export interface DetectResult {
  items: MigrationItem[];
}

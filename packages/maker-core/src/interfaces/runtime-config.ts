import type { SubagentModelDiagnostic } from '../agents/claude-code/subagent-model-default.js';
import type { AgentCredentialMode } from './auth-adapter.js';

export interface BehaviorFlagsContext {
  credentialMode?: AgentCredentialMode;
  sessionProviderId?: string | null;
  spawnMode?: 'local' | 'remote';
  claudeConfigDir?: string;
}

export interface AgentRuntimeConfig {
  endpoint?: string;

  resolveLocalEndpoint?: () => Promise<string>;

  remoteEndpoint?: string;

  behaviorFlags?: Record<string, string> | ((ctx: BehaviorFlagsContext) => Record<string, string>);
  resolveClaudeToolSearch?: (ctx: BehaviorFlagsContext) => Promise<string>;
  resolveClaudeArtifact?: (ctx: BehaviorFlagsContext) => Promise<string>;

  needsClaudeMidConversationSystemFallback?: (opts: {
    sessionId?: string;
    providerId?: string | null;
    wireModel: string;
  }) => boolean | Promise<boolean>;

  taskShellEnv?: (ctx: { sessionId: string }) => Record<string, string>;

  subagentModel?: string;

  subagentModelForRoute?: (
    providerId: string | null,
    credentialMode?: string,
  ) => string | undefined;

  autoCompactThresholdPct?: number;

  piAutoCompactThresholdPct?: number;

  shouldHandoffAfterContextAssessment?: (
    contextTokens: number,
    contextWindow: number,
  ) => boolean;

  pathPrepends?: string[];

  managedExecutablePaths?: Readonly<{
    ripgrep?: string;
  }>;

  systemPrompt?: string;
  answerDeliveryPrompt?: string;

  readNativeMemoryEnabled?(): boolean;
  memoryEnabled?: boolean;

  makerMemoryEnabled?: boolean;

  onSubagentModelDiagnostics?: (diagnostics: readonly SubagentModelDiagnostic[]) => void;

  userDataPath?: string;
}

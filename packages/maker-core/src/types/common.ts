export type AgentKind = 'claude-code' | 'codex' | 'pi';

export type EngineKind = AgentKind | 'acp';

export const BUILTIN_AGENT_KINDS_LIST: readonly AgentKind[] = ['claude-code', 'codex', 'pi'];
export const ALL_ENGINE_KINDS: readonly EngineKind[] = ['claude-code', 'codex', 'pi', 'acp'];

const BUILTIN_AGENT_KINDS: ReadonlySet<string> = new Set<AgentKind>(BUILTIN_AGENT_KINDS_LIST);
const ALL_ENGINE_KINDS_SET: ReadonlySet<string> = new Set<EngineKind>(ALL_ENGINE_KINDS);

export function isBuiltinAgentKind(kind: unknown): kind is AgentKind {
  return typeof kind === 'string' && BUILTIN_AGENT_KINDS.has(kind);
}

export function isEngineKind(kind: unknown): kind is EngineKind {
  return typeof kind === 'string' && ALL_ENGINE_KINDS_SET.has(kind);
}

export function isAcpEngineKind(kind: unknown): kind is 'acp' {
  return kind === 'acp';
}

export function assertNeverEngineKind(kind: never, context?: string): never {
  const suffix = context ? ` (${context})` : '';
  throw new Error(`Unhandled EngineKind${suffix}: ${String(kind)}`);
}

export function matchEngineKind<T>(kind: EngineKind, handlers: Readonly<Record<EngineKind, () => T>>): T {
  switch (kind) {
    case 'claude-code':
      return handlers['claude-code']();
    case 'codex':
      return handlers.codex();
    case 'pi':
      return handlers.pi();
    case 'acp':
      return handlers.acp();
    default:
      return assertNeverEngineKind(kind, 'matchEngineKind');
  }
}

export type WorkspaceKind = 'project' | 'dialogue';

export type Effort = 'minimal' | 'low' | 'medium' | 'high' | 'xhigh' | 'max' | 'ultra' | 'persistent';

export type PermissionMode =
  | 'ask'
  | 'default'
  | 'acceptEdits'
  | 'plan'
  | 'auto'
  | 'bypassPermissions';

export type ReasoningDisplay = 'off' | 'summarized' | 'full';

export type UserContentBlock =
  | { type: 'text'; text: string }
  | {
      type: 'image';
      path: string;
      managedUrl?: string;
      mimeType?: string;
      pathOrigin?: 'desktop-host';
    }
  | { type: 'file'; path: string; mimeType?: string; manualMergeAttachment?: true }
  | { type: 'mention'; name: string; path: string; kind?: 'file' | 'dir' | 'agent' };

export interface UserMessage {
  type: 'user';
  content: string | UserContentBlock[];
}

export interface AuthState {
  authenticated: boolean;
  identity?: string;
  expiresAt?: number;
  errorReason?: string;
  authSource?: 'oauth' | 'api-key';
  oauthWritesBlocked?: boolean;
  credentialScope?: 'system-shared' | 'instance-isolated' | 'unknown';
  credentialDiagnostics?: {
    linkType: 'symlink' | 'hardlink' | 'file' | 'missing' | 'dangling-symlink' | 'unknown';
    healthy: boolean;
    devReadOnly: boolean;
    systemAuthMtimeMs?: number;
    systemAuthLinkCount?: number;
    orphanRepair?: 'none' | 'relinked' | 'failed';
  };
  recoveryRequiredReason?: string;
}

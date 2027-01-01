export type LocalAppToolPolicy = 'native' | 'client-only';

export interface LocalAgentConnection {
  id: string;
  name: string;
  clientId?: string;
  createVisibleSessions?: boolean;
}

export type LocalAgentAuthorizationDecision = {
  decision: 'deny' | 'once' | 'always';
};

export type LocalAgentConfirmationAnswer = boolean | LocalAgentAuthorizationDecision;

export function isLocalAgentAuthorizationDecision(
  value: unknown,
): value is LocalAgentAuthorizationDecision {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const record = value as Record<string, unknown>;
  const keys = Object.keys(record);
  return (
    keys.length === 1 &&
    keys[0] === 'decision' &&
    (record.decision === 'deny' || record.decision === 'once' || record.decision === 'always')
  );
}

export function isLocalAgentConfirmationAnswer(
  value: unknown,
): value is LocalAgentConfirmationAnswer {
  return typeof value === 'boolean' || isLocalAgentAuthorizationDecision(value);
}

export function isLocalAgentConfirmationApproved(answer: LocalAgentConfirmationAnswer): boolean {
  return answer === true || (typeof answer === 'object' && answer.decision !== 'deny');
}

export interface LocalAgentSettingsApi {
  developerConnection(): Promise<LocalAgentDeveloperConnection | null>;
  connections(): Promise<LocalAgentConnection[]>;
  revoke(connectionId?: string): Promise<boolean>;
  setCreateVisibleSessions(connectionId: string, enabled: boolean): Promise<boolean>;
  onConnectionsChanged(listener: () => void): () => void;
  onConfirmation(listener: (request: LocalAgentConfirmation) => void): () => void;
  onConfirmationDismissed(listener: (requestId: string) => void): () => void;
  answerConfirmation(requestId: string, answer: LocalAgentConfirmationAnswer): Promise<boolean>;
  notifyConfirmationReady?(ready: boolean): void;
}

export interface LocalAgentConfirmation {
  requestId: string;
  title: string;
  message: string;
  detail: string;
  confirmText: string;
  cancelText: string;
  tertiaryText?: string;
}

export interface LocalAgentInstanceInfo {
  kind: 'installed' | 'development';
  region: 'global' | 'cn' | 'dev';
}

export type LocalAgentDeveloperConnection =
  | { state: 'ready'; code: string }
  | { state: 'starting' | 'owner-unavailable' | 'host-in-use' | 'failed' | 'stopped' };

export function formatLocalAgentConnectionCode(rpc: { port: number; instance: string }): string {
  if (
    !Number.isInteger(rpc.port) ||
    rpc.port < 1 ||
    rpc.port > 65535 ||
    !/^[A-Za-z0-9_-]{43}$/.test(rpc.instance)
  )
    throw new Error('Invalid local endpoint');
  return `cindy-local:v1:${rpc.port}:${rpc.instance}`;
}

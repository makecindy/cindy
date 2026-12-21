export type RemoteStatus =
  | 'disconnected'
  | 'connecting'
  | 'authenticating'
  | 'ready'
  | 'reconnecting'
  | 'failed';

export type AuthMethod = 'agent' | 'key' | 'openssh';

export type HostSource = 'ssh-config' | 'manual';

export interface SshAuthenticationMetadata {
  marker?: AuthMethod;
  identitiesOnly: boolean;
  identityAgent?: string;
  configuredIdentityFiles: string[];
  identityFileDirectiveSeen: boolean;
  identityFileNoneSeen: boolean;
  allowedAgentFingerprints?: string[];
  unsupportedReason?: string;
}

export interface HostConfig {
  id: string;
  displayName?: string;
  hostname: string;
  port: number;
  user: string;
  authMethod: AuthMethod;
  identityFile?: string;
  sshAuthentication?: SshAuthenticationMetadata;
  source: HostSource;
  managedByCindy: boolean;
  managedAliasConflict?: boolean;
  hostKeyAlias?: string;
  strictHostKeyChecking?: boolean;
  userKnownHostsFile?: string;
}

export interface HostKeyMismatch {
  host: string;
  trusted: string;
  presented: string;
}

export type AuthFailureKind =
  | 'agent-not-loaded'
  | 'agent-sign-failed'
  | 'agent-signed-not-accepted'
  | 'agent-pinned'
  | 'agent-unpinned'
  | 'key-rejected'
  | 'generic';

export interface AuthFailureDetail {
  kind: AuthFailureKind;
  user: string;
  hostname: string;
  identities: string[];
  command?: string;
  cause?: string;
}

export interface HostSnapshot {
  config: HostConfig;
  status: RemoteStatus;
  lastError?: string;
  authFailure?: AuthFailureDetail;
  hostKeyMismatch?: HostKeyMismatch;
  lastAuthLabel?: string;
  statusChangedAt: number;
}

export interface AddHostInput {
  id: string;
  hostname: string;
  port?: number;
  user: string;
  authMethod?: AuthMethod;
  identityFile?: string;
}

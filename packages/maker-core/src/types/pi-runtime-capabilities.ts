export type PiRuntimeCapabilityStatus =
  | 'discovered'
  | 'approved'
  | 'loaded'
  | 'failed'
  | 'unknown';

export type PiRuntimeCapabilitySource = 'pi:get_commands';

export type PiRuntimeCapabilityErrorStage = 'ready' | 'switch_session' | 'fork';

export interface PiRuntimeCapabilityError {
  stage: PiRuntimeCapabilityErrorStage;
  code:
    | 'unsupported'
    | 'timeout'
    | 'process_unavailable'
    | 'rpc_failed'
    | 'malformed_response';
  message: string;
}

export interface PiRuntimeCommandSourceInfo {
  path?: string;
  scope?: string;
  baseDir?: string;
  source?: string;
  origin?: string;
}

export interface PiRuntimeCommand {
  name: string;
  description?: string;
  source: string;
  sourceInfo: PiRuntimeCommandSourceInfo;
}

export interface PiManagedPackageSkillRuntimeSnapshot {
  sourcePath: string;
  name: string;
  description?: string;
  runtimeCommandName?: string;
}

export interface PiProjectResourceRuntimeDiagnostic {
  status: import('./pi-project-trust.js').PiProjectTrustStatus;
  reason: string;
  approvalRevision: string | null;
  requestedSkillCount: number;
  loadedSkillCount?: number;
  loadedSkills?: readonly {
    sourcePath: string;
    runtimePath: string;
    commandName: string;
    snapshotDigest?: string;
    sourceFingerprint?: string;
    canonicalRepoRoot?: string;
  }[];
}

export interface PiRuntimeCapabilityManifest {
  sessionId?: string;
  sdkSessionId?: string;
  capturedAt: string;
  generation: number;
  status: PiRuntimeCapabilityStatus;
  source: PiRuntimeCapabilitySource;
  commands: readonly PiRuntimeCommand[];
  managedPackageCommandNames?: readonly string[];
  authorizedSlashCommandNames?: readonly string[];
  managedPackageSkills?: readonly PiManagedPackageSkillRuntimeSnapshot[];
  error?: PiRuntimeCapabilityError;
  projectResources?: PiProjectResourceRuntimeDiagnostic;
}

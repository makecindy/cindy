export type PiProjectTrustStatus =
  | 'approved'
  | 'unapproved'
  | 'revoked'
  | 'stale'
  | 'unavailable';

export type PiProjectTrustScope = 'working-dir' | 'repo-root';

export type PiProjectWindowsCaseComparison = 'ordinal-insensitive' | 'case-sensitive' | 'unavailable';

export type PiProjectResourceKind = 'skills' | 'settings' | 'packages' | 'extensions';

export type PiProjectResourceDisposition = 'eligible' | 'discovered' | 'blocked';

export interface PiProjectIdentityResolution {
  workingDir: string;
  canonicalWorkingDir: string | null;
  canonicalRepoRoot: string | null;
  repoRootStatus: 'resolved' | 'unavailable';
  platform: 'posix' | 'win32';
  canonicalPathEncoding: 'utf8-lossless' | 'utf16-lossless' | 'unavailable';
  windowsCaseComparison?: PiProjectWindowsCaseComparison;
}
export type PiProjectApprovalSnapshot =
  | {
      status: 'approved';
      scope: PiProjectTrustScope;
      scopeKey: string;
      revision: string;
      approvedAt?: string;
    }
  | {
      status: 'revoked' | 'stale';
      scope?: PiProjectTrustScope;
      scopeKey?: string;
      revision?: string;
      reason?: string;
    }
  | {
      status: 'unapproved';
      revision?: string;
      reason?: string;
    }
  | {
      status: 'unavailable';
      revision?: string;
      reason: string;
    };

export interface PiProjectDiscoveredResources {
  skills: readonly string[];
  canonicalSkills?: readonly string[];
  canonicalSkillEvidence?: readonly PiProjectCanonicalPathEvidence[];
  settings: readonly string[];
  canonicalSettings?: readonly PiProjectCanonicalPathEvidence[];
  packages: readonly string[];
  extensions: readonly string[];
}

export interface PiProjectCanonicalPathEvidence {
  readonly discoveredPath: string;
  readonly canonicalPath: string;
}

export interface PiProjectTrustCapabilities {
  explicitSkills: boolean;
  projectedSettings: boolean;
  packagesDisabled: boolean;
  extensionsDisabled: boolean;
}

export interface PiProjectSettingsValues {
  readonly compaction?: {
    readonly reserveTokens?: number;
    readonly keepRecentTokens?: number;
  };
}

export interface PiProjectSettingsProjection {
  readonly sourcePath: string;
  readonly values: Readonly<PiProjectSettingsValues>;
  readonly revision?: string;
}

export interface PiProjectTrustInputSnapshot {
  readonly identity: PiProjectIdentityResolution;
  readonly approval: PiProjectApprovalSnapshot | null;
  readonly discovered: PiProjectDiscoveredResources;
}

export interface PiProjectTrustDecision {
  status: PiProjectTrustStatus;
  projectKey: string | null;
  canonicalWorkingDir: string | null;
  canonicalRepoRoot: string | null;
  approvalRevision: string | null;
  reason: string;
  eligibleSkillPaths: readonly string[];
  eligibleSettingsPaths: readonly string[];
  settingsProjection: PiProjectSettingsProjection | null;
  resources: Record<PiProjectResourceKind, PiProjectResourceDisposition>;
  launch: {
    approve: false;
    writeTrustJson: false;
    inheritUserPiHome: false;
    allowPackages: false;
    allowExtensions: false;
  };
  requiresNewSession: boolean;
}

export const SCHEMA_VERSION = 1;

export type KnowledgeType = 'module' | 'concern';

export interface KnowledgeFrontmatter {
  id: string;
  type: KnowledgeType;
  covers: string[];
  depends_on?: string[];
  last_synced_commit: string;
  last_synced_at: string;
  stale: boolean;
  stale_reason?: string | null;
  auto_update?: boolean;
  schema_version: number;
}

export interface ManifestEntry {
  id: string;
  path: string;
  type: KnowledgeType;
  covers: string[];
  stale: boolean;
  last_synced_commit: string;
}

export interface Manifest {
  schema_version: number;
  generated_at: string;
  entries: ManifestEntry[];
}

export interface SmallDiffThreshold {
  files: number;
  lines: number;
}

export interface ConfigFile {
  module_roots?: string[];
  ignore?: string[];
  module_ignore?: string[];
  small_diff_threshold: SmallDiffThreshold;
  agent: 'claude-code' | 'codex' | 'custom';
  agent_options?: {
    model?: string;
    timeout?: number;
    refreshTimeout?: number;
    command?: string;
  };
}

export interface DiscoveredModule {
  id: string;
  path: string;
}

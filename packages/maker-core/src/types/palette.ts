import type { PiRuntimeCapabilityStatus } from './pi-runtime-capabilities.js';

export type SlashCommandSource = 'user' | 'skill';

export interface AgentSlashCommand {
  name: string;
  description?: string;
  source: SlashCommandSource;
  path?: string;
  scope?: 'global' | 'project' | 'user' | 'repo' | 'system' | 'admin';
  enabled?: boolean;
  runtimeStatus?: PiRuntimeCapabilityStatus;
  runtimeCommandName?: string;
}

export type CommandKind = 'desktop' | 'agent-builtin' | 'agent-skill';

export interface DesktopCommandMeta {
  kind: 'desktop';
  name: string;
  description: string;
  label?: string;
  meta?: string;
}

export interface AgentBuiltinCommand {
  kind: 'agent-builtin';
  name: string;
  description: string;
}

export interface AgentSkillCommand {
  kind: 'agent-skill';
  name: string;
  description?: string;
  builtIn?: boolean;
  cindyOfficial?: boolean;
  source: SlashCommandSource;
  path?: string;
  origin?: 'package';
  scope?: 'global' | 'project' | 'user' | 'repo' | 'system' | 'admin';
  enabled?: boolean;
  runtimeStatus?: PiRuntimeCapabilityStatus;
  runtimeCommandName?: string;
}

export type UnifiedCommand = DesktopCommandMeta | AgentBuiltinCommand | AgentSkillCommand;

export interface ListAgentSkillsOptions {
  workingDir?: string;
  remoteHostId?: string;
  forceReload?: boolean;
  includeManagedPiPackages?: boolean;
  /**
   * Host-owned preview marker: this read only renders an ephemeral catalog, so
   * it may reuse a warm package inspection. A read whose result is kept —
   * session startup, Bot hydration — must leave it unset and stay on the short
   * window, or it freezes a package list that is already stale.
   */
  palettePreview?: boolean;
}

export interface ListRuntimeSkillsOptions extends ListAgentSkillsOptions {
  runtimeConfigDir?: string;
  /** A runtime read is never a preview, so it never reuses a warm package inspection. */
  palettePreview?: never;
}

export interface ListAgentSkillsResult {
  skills: AgentSkillCommand[];
  errors?: Array<{ path?: string; message: string }>;
  /**
   * A source that can recover on retry was left out of this roster — a managed
   * package whose inspection hit its budget, for instance. It is not an error, but
   * a caller that caches rosters must rescan instead of storing this one.
   */
  incomplete?: boolean;
  /**
   * When the warm package inspection this roster merged was computed, if any.
   * A caller that caches rosters must not keep this one past that inspection's
   * own reuse window — it is the only bound on an install made outside Cindy.
   */
  managedInspectionComputedAt?: number;
}

export type AtResourceType = 'file' | 'dir' | 'agent';

export interface AtResourceItem {
  type: AtResourceType;
  name: string;
  relPath: string;
  description?: string;
}

export interface ScanAtResourcesOptions {
  workingDir: string;
  cap?: number;
  query?: string;
}

export interface ScanAtResourcesResult {
  items: AtResourceItem[];
  truncated: boolean;
}

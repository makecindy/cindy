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
  disabledSkillPaths?: readonly string[];
  workingDir?: string;
  remoteHostId?: string;
  forceReload?: boolean;
  includeManagedPiPackages?: boolean;
  palettePreview?: boolean;
  paletteRefreshId?: string;
}

export interface ListRuntimeSkillsOptions extends ListAgentSkillsOptions {
  runtimeConfigDir?: string;
  palettePreview?: never;
}

export interface ListAgentSkillsResult {
  skills: AgentSkillCommand[];
  errors?: Array<{ path?: string; message: string }>;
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
  signal?: AbortSignal;
}

export interface ScanAtResourcesResult {
  items: AtResourceItem[];
  truncated: boolean;
}

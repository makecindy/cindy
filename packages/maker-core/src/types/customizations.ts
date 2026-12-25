import type { PiRuntimeCapabilityStatus } from './pi-runtime-capabilities.js';

export interface AgentCustomizationFile {
  name: string;
  kind: 'file' | 'dir';
}

export interface AgentCustomization {
  engine: 'claude-code' | 'codex' | 'pi';

  kind: string;

  scope: string;

  name: string;

  description?: string;

  absolutePath: string;

  mdPath?: string;

  workingDir?: string;

  enabled?: boolean;

  runtimeStatus?: PiRuntimeCapabilityStatus;

  files?: AgentCustomizationFile[];

  frontmatter?: Record<string, unknown>;

  parseError?: string;

  engineExtras?: Record<string, unknown>;
}

export interface ListCustomizationsOptions {
  workingDirs?: string[];

  forceReload?: boolean;

  kinds?: string[];
}

export interface ListCustomizationsResult {
  items: AgentCustomization[];
  errors: Array<{ path?: string; message: string }>;
}

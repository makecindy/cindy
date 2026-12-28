import type { ModelSpeed } from '@cindy/maker-shared/agent-capabilities';
import type { Effort, PermissionMode, ReasoningDisplay } from './common.js';

export type CapabilityStatus =
  | { supported: true }
  | {
      supported: false;
      reason: 'sdk-missing' | 'not-implemented' | 'platform-limited';
      upstreamRef?: string;
      message?: string;
    };

export interface MultimodalCapability {
  text: CapabilityStatus;
  image: CapabilityStatus;
  file: CapabilityStatus;
}

export interface Capabilities {
  switchModel: CapabilityStatus;
  availableModels: ModelDescriptor[];
  availableModelsOmitted?: true;

  hasFastMode: boolean;

  effort: CapabilityStatus;
  effortLevels: EffortDescriptor[];

  reasoningDisplay: ReasoningDisplay[];

  permissionModes: PermissionModeDescriptor[];
  setPermissionModeMidSession: CapabilityStatus;
  turnPermissionPolicy?: {
    supported: CapabilityStatus;
    unsupportedPermissionModes: PermissionMode[];
  };

  planMode?: CapabilityStatus;

  multimodal: MultimodalCapability;

  runtimeCapabilities?: CapabilityStatus;
  fork: CapabilityStatus;
  rewind: CapabilityStatus;
  sessionTree?: CapabilityStatus;

  abort: CapabilityStatus;

  sameTurnSteer: CapabilityStatus;

  memory: MemoryCapability;

  extraDirs: CapabilityStatus;
  writableDirs?: CapabilityStatus;
  sessionHtmlExport?: CapabilityStatus;
  manualCompact?: CapabilityStatus;
}

export interface ManualCompactResult {
  tokensBefore?: number;
  estimatedTokensAfter?: number;
  noop?: boolean;
}

export interface ManualCompactReading {
  contextTokens?: number;
  contextWindow?: number;
}

export type SessionTreeEntryKind =
  | 'message'
  | 'compaction'
  | 'branch_summary'
  | 'model_change'
  | 'thinking_level_change'
  | 'label'
  | 'custom'
  | 'other';

export interface SessionTreeNode {
  id: string;
  parentId: string | null;
  kind: SessionTreeEntryKind;
  role?: 'user' | 'assistant' | 'tool' | 'summary' | 'system';
  preview: string;
  timestamp?: string;
  label?: string;
  labelTimestamp?: string;
  children: SessionTreeNode[];
}

export interface ActiveNativeTurn {
  id: string;
  startedAt?: number | null;
}

export interface SessionTreeSnapshot {
  roots: SessionTreeNode[];
  leafId: string | null;
  activePathIds: string[];
}

export interface SessionTreeHistoryMessage {
  clientId: string;
  role: 'user' | 'assistant' | 'tool_use' | 'tool_result' | 'thinking';
  content: unknown;
  toolUseId?: string;
  createdAt: number;
  agentMeta?: Record<string, unknown> | null;
}

export interface NavigateSessionTreeOptions {
  summarize?: boolean;
  customInstructions?: string;
  label?: string;
}

export interface NavigateSessionTreeResult {
  tree: SessionTreeSnapshot;
  messages: SessionTreeHistoryMessage[];
  contextTokens: number;
  contextWindow: number;
  draftText?: string;
  cancelled?: boolean;
}

export interface MemoryCapability {
  supported: CapabilityStatus;
  displayName?: string;
  description?: string;
  stage?: 'stable' | 'experimental';
  defaultEnabled?: boolean;
  resettable?: boolean;
  setEnabledMidSession?: CapabilityStatus;
}

export interface ModelDescriptor {
  id: string;
  displayName: string;
  description?: string;
  contextWindow: number;
  contextWindowMax?: number;
  efforts: readonly Effort[];
  effortDisplayNames?: Partial<Record<Effort, string>>;
  defaultEffort: Effort | null;
  effortsUnknown?: boolean;
  defaultEffortUnknown?: boolean;
  supportsFastMode?: boolean;
  supportsUltrafastMode?: boolean;
  speeds?: readonly ModelSpeed[];
  speedsUnknown?: boolean;
  group?: string;
  sortOrder?: number;
  mode?: string;
  defaultEnabled?: boolean;
  newSessionDefault?: ('claude-code' | 'codex' | 'pi')[];
  cost?: { input?: number; output?: number; cacheRead?: number; cacheWrite?: number };
  maxOutputTokens?: number;
  supportsImageInput?: boolean;
  supportsAudioInput?: boolean;
}

export interface EffortDescriptor {
  id: Effort;
  displayName: string;
  description?: string;
}

export interface PermissionModeDescriptor {
  id: PermissionMode;
  displayName: string;
  description?: string;
}

export class NotSupportedError extends Error {
  constructor(
    public readonly capability: string,
    public readonly status: Extract<CapabilityStatus, { supported: false }>,
  ) {
    super(
      `Capability '${capability}' not supported (reason: ${status.reason}${
        status.upstreamRef ? `, upstream: ${status.upstreamRef}` : ''
      })`,
    );
    this.name = 'NotSupportedError';
  }
}

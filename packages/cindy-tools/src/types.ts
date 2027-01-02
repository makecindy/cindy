import type { NavIconResult, NavIconWarning } from '@cindy/plugin-protocol/nav-icon';
import type { PluginAgentSource } from '@cindy/plugin-protocol';
import type { z } from 'zod';
import type { ForgeSimulationScenario } from './ghost/forgeSimulationSchema.js';

export type GhostRosterItem = Pick<CindyGhostInfo, 'id' | 'name' | 'command' | 'recall' | 'namespace'> & {
  instanceKey?: string;
};

export interface GhostRosterRank {
  score: number;
  lastUsedAt?: number;
  installedAt?: number;
}

export interface GhostRosterOptions {
  now?: number;
  ranking?: ReadonlyMap<string, GhostRosterRank>;
  readBrief?(item: GhostRosterItem): string | undefined;
}

export interface GhostRosterFormatResult {
  readonly text: string;
  readonly fullCount: number;
  readonly shortCount: number;
  readonly omittedCount: number;
}

export interface CindyGhostToolInfo {
  name: string;
  description: string;
  parameters?: Record<string, unknown>;
}

export type CindyGhostSetupRequirementKind =
  | 'oauth'
  | 'secret'
  | 'connection'
  | 'plugin_config'
  | 'client_config';

export type CindyGhostSetupRequirementState = 'missing' | 'expired' | 'satisfied';

export type CindyGhostSetupAllowedAction =
  | {
      id: string;
      kind:
        | 'oauth_connect'
        | 'open_plugin_settings'
        | 'manage_connection'
        | 'open_client_settings';
    }
  | {
      id: string;
      kind: 'inline_form';
      form: {
        fields: [
          {
            id: 'value';
            type: 'secret';
            label: string;
            description?: string;
            placeholder?: string;
            required: true;
            maxLength: number;
          },
        ];
      };
    };

export interface CindyGhostSetupAssessment {
  state: 'ready' | 'required';
  revision: number;
  groups: Array<{
    id: string;
    mode: 'any_of';
    items: Array<{
      ref: string;
      kind: CindyGhostSetupRequirementKind;
      label: string;
      description?: string;
      state: CindyGhostSetupRequirementState;
      actions: CindyGhostSetupAllowedAction[];
    }>;
  }>;
  reauthSuggest?: {
    ghostId: string;
    secretKey: string;
    missingScopes: string[];
    missingScopeCount: number;
    requirement: {
      ref: string;
      kind: 'oauth';
      label: string;
      action: {
        id: string;
        kind: 'oauth_connect';
      };
    };
  };
}

export interface CindyGhostSetupPlan {
  assessmentRevision: number;
  intro?: string;
  steps: Array<{
    id: string;
    requirementRefs: string[];
    title: string;
    description: string;
    actionId: string;
  }>;
}

export interface CindyGhostInfo {
  id: string;
  version?: string;
  pendingUpdate?: { version: string; reason: "plugin-busy" };
  namespace?: string | null;
  name: string;
  command?: string;
  recall?: string;
  manual?: CindyGhostManualIndexItem[];
  tools: CindyGhostToolInfo[];
  setup?: CindyGhostSetupAssessment;
}

export interface CindyRemoteGhostSummary {
  device: string;
  device_name?: string;
  ghost_id: string;
  namespace?: string | null;
  name: string;
  when_to_use?: string;
  description?: string;
  account_hint?: string;
  execution_note: string;
}

export type CindyGhostCallErrorCode =
  | 'GHOST_NOT_FOUND'
  | 'GHOST_AMBIGUOUS'
  | 'GHOST_NAMESPACE_MISMATCH'
  | 'GHOST_ASLEEP'
  | 'GHOST_RETIRED'
  | 'GHOST_DISABLED_IN_WORKDIR'
  | 'TOOL_NOT_FOUND'
  | 'GHOST_CRASHED'
  | 'TIMEOUT'
  | 'SETUP_REQUIRED'
  | 'SETUP_CANCELLED'
  | 'ATTACHMENT_INVALID'
  | 'DIR_INVALID'
  | 'PLUGIN_TOOL_ERROR'
  | 'PERMISSION_DENIED'
  | 'CANCELLED'
  | 'RATE_LIMITED'
  | 'PAYLOAD_TOO_LARGE'
  | 'REMOTE_UNSUPPORTED'
  | 'REMOTE_UNAVAILABLE'
  | 'REMOTE_SETUP_REQUIRED'
  | 'REMOTE_SETUP_UNSUPPORTED'
  | 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED'
  | 'REMOTE_HOP_LIMIT_EXCEEDED'
  | 'REMOTE_RESULT_UNKNOWN'
  | 'INTERNAL';

export type CindyGhostInfoErrorCode = Extract<
  CindyGhostCallErrorCode,
  | 'GHOST_NOT_FOUND'
  | 'GHOST_AMBIGUOUS'
  | 'GHOST_NAMESPACE_MISMATCH'
  | 'GHOST_ASLEEP'
  | 'GHOST_DISABLED_IN_WORKDIR'
  | 'GHOST_RETIRED'
  | 'PERMISSION_DENIED'
  | 'REMOTE_UNSUPPORTED'
  | 'REMOTE_UNAVAILABLE'
>;

export type CindyGhostInfoHostResult =
  | { ok: true; ghost: CindyGhostInfo; device?: string; deviceName?: string }
  | {
    ok: false;
    errorCode: CindyGhostInfoErrorCode;
    message: string;
    candidates?: Array<{ ghostId: string; namespace: string | null }>;
    remoteHints?: CindyRemoteGhostSummary[];
  };

export type CindyGhostInfoResult =
  | CindyGhostInfoHostResult
  | { ok: false; errorCode: 'INTERNAL'; message: string; errorType?: string };

export interface CindyGhostManualIndexItem {
  name: string;
  description: string;
}

export type CindyGhostManualErrorCode =
  | CindyGhostInfoErrorCode
  | "MANUAL_INVALID_ARGUMENT"
  | "MANUAL_PATH_NOT_FOUND"
  | "MANUAL_UNAVAILABLE"
  | "REMOTE_SETUP_REQUIRED"
  | "INTERNAL";

export interface CindyGhostManualRequest {
  device?: string;
  ghostId?: string;
  namespace?: string | null;
  path?: string;
  query?: string;
  section?: string;
  toc?: boolean;
  offset?: number;
  limit?: number;
}

export interface CindyGhostManualHit {
  ghost_id: string;
  namespace?: string | null;
  path: string;
  section: string | null;
  line: number;
  snippet: string;
}

export interface CindyGhostManualResult {
  ok: boolean;
  manual: CindyGhostManualIndexItem[];
  content: string;
  errorCode?: CindyGhostManualErrorCode;
  message?: string;
  toc?: Array<{ section: string; line: number; depth: number }>;
  hits?: CindyGhostManualHit[];
  totalHits?: number;
  truncated?: boolean;
  totalChars?: number;
  remainingChars?: number;
  nextOffset?: number;
}

export type CindyGhostCallResult =
  | {
      ok: true;
      result: unknown;
      setup?: CindyGhostSetupAssessment;
      producedMedia?: string[];
      xdt_saved_files?: { url: string; size: number }[];
      images?: Array<{ data: string; mimeType: string }>;
      imagesOmitted?: number;
    }
  | {
      ok: false;
      errorCode: CindyGhostCallErrorCode | (string & {});
      message: string;
      setup?: CindyGhostSetupAssessment;
    };

export type CindyForgePackErrorCode =
  | 'DIR_NOT_FOUND'
  | 'SOURCE_OUTSIDE_WORKDIR'
  | 'PERMISSION_DENIED'
  | 'WORKDIR_NOT_LOCAL'
  | 'WORKDIR_READ_ONLY'
  | 'SOURCE_IS_INSTALLED_PLUGIN'
  | 'MANIFEST_INVALID'
  | 'ENTRY_MISSING'
  | 'TOO_LARGE'
  | 'INTERNAL';

export interface CindyForgeAuthoringReview {
  pluginIcon: { source: 'default' | 'bundled' | 'generated'; file?: string };
  composerButtons?: Array<{
    id: string;
    placement: 'toolbar-start' | 'toolbar-middle' | 'above-composer';
    label: 'icon' | 'text' | 'dynamic';
    opens: 'inline' | 'popover' | 'sidebar' | 'tool';
    initiallyVisible?: boolean;
  }>;
  omittedComposerButtons?: number;
  notes?: string[];
}

export type CindyForgePackResult =
  | {
      ok: true;
      cindyPath: string;
      id: string;
      name: string;
      version: string;
      navIcon?: { changes: string[]; warnings: NavIconWarning[] };
      publishToken?: string;
      publishTargets?: Array<'organization' | 'public'> | null;
      authoring?: CindyForgeAuthoringReview;
      note: string;
    }
  | {
      ok: true;
      checked: true;
      id: string;
      name: string;
      version: string;
      authoring: CindyForgeAuthoringReview;
      note: string;
    }
  | { ok: false; errorCode: CindyForgePackErrorCode; message: string; navIcon?: Extract<NavIconResult, { ok: false }> & { file: string } };

export type CindyForgeInstallResult =
  | {
      ok: true;
      action: 'installed' | 'updated';
      id: string;
      name: string;
      version: string;
      enabled: boolean;
      instanceId?: string;
      namespace?: string | null;
      publishTargets?: Array<'organization' | 'public'> | null;
      authoring?: CindyForgeAuthoringReview;
      note: string;
    }
  | {
      ok: false;
      errorCode: CindyForgePackErrorCode | (string & {});
      message: string;
      targets?: Array<{ instanceId: string; name: string; namespace: string | null; version: string; enabled: boolean }>;
      copyNamespace?: string | null;
    };

export interface CindyForgeAudienceRequest {
  ghost_id: string;
  action: 'inspect' | 'preview' | 'apply';
  mode?: 'current' | 'all' | 'append' | 'remove' | 'replace_emails' | 'replace';
  email_file?: string;
  emails?: string[];
  members?: string[];
  departments?: string[];
  preview_token?: string;
}

export type CindyForgeAudienceResult =
  | { ok: true; previewToken?: string; [key: string]: unknown }
  | { ok: false; errorCode: string; message: string };

export interface CindyForgePublishAudienceHint {
  mode?: 'all' | 'edit';
  departments?: string[];
  members?: string[];
  emails?: string[];
}

export type CindyForgePublishErrorCode =
  | 'NOT_ORG_MEMBER'
  | 'PUBLISHER_IDENTITY_UNAVAILABLE'
  | 'SESSION_BOUNDARY_PENDING'
  | 'PUBLISH_TOKEN_INVALID'
  | 'PUBLISH_TOKEN_OWNER_MISMATCH'
  | 'AUDIENCE_PREVIEW_INVALID'
  | 'INTERNAL';

export type CindyForgePublishResult =
  | {
      ok: true;
      transferId: string;
      uploadId: string | null;
      note: string;
    }
  | { ok: false; errorCode: CindyForgePublishErrorCode; message: string };

export type CindyForgePublishStatusResult =
  | {
      ok: true;
      transferId: string;
      uploadId: string | null;
      stage: string;
      status?: string | null;
      reviewStatus?: string | null;
      ghostId?: string | null;
      version?: string | null;
      bytesHashed?: number;
      bytesSent?: number;
      totalBytes?: number;
      errorCode?: string | null;
      message?: string | null;
    }
  | { ok: false; errorCode: 'NOT_FOUND' | 'INTERNAL'; message: string };

export type CindyForgeScaffoldTemplate =
  | 'plain'
  | 'agent-action'
  | 'node-json-rpc'
  | 'node-mcp';

export type CindyForgeScaffoldResult =
  | {
      ok: true;
      dir: string;
      template: CindyForgeScaffoldTemplate;
      files: string[];
      nextSteps: string[];
    }
  | {
      ok: false;
      errorCode: 'INVALID_INPUT' | 'TARGET_EXISTS' | 'WORKDIR_NOT_LOCAL' | 'WORKDIR_READ_ONLY' | 'PERMISSION_DENIED' | 'INTERNAL';
      message: string;
    };

export type CindyMediaCapability =
  | 'image.generate'
  | 'image.edit'
  | 'video.generate'
  | 'video.image_to_video'
  | 'video.draft_to_video'
  | 'audio.generate';

export type CindyMediaToolRequest =
  | { action: 'list_models'; capability?: CindyMediaCapability }
  | { action: 'resolve_local_path'; url: string }
  | { action: 'import_image'; path: string }
  | {
      action: 'prepare';
      providerId?: string;
      sourceAgent?: 'claude-code' | 'codex' | 'pi';
      guideSource?: 'auto' | 'official';
      sourceInvocationId?: string;
      modelId: string;
      capability: CindyMediaCapability;
    }
  | { action: 'request'; invocationId: string; body: Record<string, unknown> }
  | { action: 'poll'; invocationId: string };

export interface CindyEvaluateToolRequest {
  action: 'list_models' | 'decisions' | 'rerank';
  api?: 'decisions' | 'rerank';
  include_remote?: boolean;
  model_id?: string;
  provider_id?: string;
  agent_device_id?: string;
  questions?: Record<string, unknown>;
  state?: unknown;
  query?: string;
  documents?: string[];
  top_n?: number;
}

export type CindyHostConnectionId = 'grok' | 'im-telegram' | 'im-feishu' | 'im-wecom' | 'im-dingtalk' | 'im-discord' | 'im-imessage';

export type PluginManagementTarget = { ghostId: string; namespace: string | null; device?: string };
export type PluginUninstallTarget = Omit<PluginManagementTarget, 'namespace'> & {
  namespace?: string | null;
  instanceId?: string;
};

export type PluginSettingsAction =
  | { action: 'list' }
  | { action: 'get'; key: string }
  | { action: 'update'; key: string; value: unknown; revision: string };

export type PluginAutomationHostAction = { action: 'read' } | { action: 'select'; revision: number };

export interface CindyGhostsMcpDeps {
  readonly progressiveDisclosure?: boolean;
  searchMarket?(query: string, device?: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  installMarket?(request: { pluginId: string; releaseId: string; source?: PluginAgentSource }, signal?: AbortSignal): Promise<Record<string, unknown>>;
  updateMarket?(request: {
    pluginId: string; releaseId: string; ghostId: string; namespace: string | null; device?: string;
  }, signal?: AbortSignal): Promise<Record<string, unknown>>;
  uninstallPlugin?(target: PluginUninstallTarget, signal?: AbortSignal): Promise<Record<string, unknown>>;
  pluginSettings?(target: PluginManagementTarget, operation: PluginSettingsAction, signal?: AbortSignal): Promise<Record<string, unknown>>;
  pluginOperationReceipt?(device: string, operationId: string, signal?: AbortSignal): Promise<Record<string, unknown>>;
  pluginAutomationHost?(target: PluginManagementTarget, operation: PluginAutomationHostAction, signal?: AbortSignal): Promise<Record<string, unknown>>;
  connectAccount?(target: { kind: 'plugin'; id: string; namespace?: string | null; reauthorize?: boolean; organization?: string } | { kind: 'host'; id: CindyHostConnectionId; reauthorize?: boolean }, signal?: AbortSignal): Promise<Record<string, unknown>>;
  callEvaluate?(request: CindyEvaluateToolRequest, signal?: AbortSignal): Promise<Record<string, unknown>>;
  deliverFiles?(files: { path: string; title?: string }[]): Promise<Record<string, unknown>>;
  callMedia?(request: CindyMediaToolRequest, transfer?: {
    signal?: AbortSignal;
    progress?(bytes: number, total: number): void;
  }): Promise<Record<string, unknown>>;
  onGhostToolResult?(receipt: {
    ghostId: string;
    namespace?: string | null;
    tool: string;
    toolUseId?: string;
    input: Record<string, unknown>;
    fullText: string;
    isError: boolean;
  }): void;
  listAwakeGhosts(device?: string): Promise<CindyGhostInfo[]>;
  listRemoteGhosts?(device?: string): Promise<{ plugins: CindyRemoteGhostSummary[]; partial?: boolean }>;
  getAwakeGhost(ghostId: string, namespace?: string | null, device?: string): Promise<CindyGhostInfoHostResult>;
  readGhostManual(request: CindyGhostManualRequest): Promise<CindyGhostManualResult>;
  callGhostTool(request: {
    device?: string;
    ghostId: string;
    namespace?: string | null;
    tool: string;
    args: Record<string, unknown>;
    startupToolName?: string;
    signal?: AbortSignal;
    attachments?: string[];
    grantOnly?: boolean;
    dir?: string;
    saveDir?: string;
    setupPlan?: CindyGhostSetupPlan;
    agentToolUseId?: string;
  }): Promise<CindyGhostCallResult>;
  getRosterItems?(): GhostRosterItem[];
  getRosterOptions?(): GhostRosterOptions | undefined;
  startupTools?: readonly {
    name: string;
    ghostId: string;
    namespace: string | null;
    tool: string;
    description: string;
    inputSchema: z.ZodType<{ args: Record<string, unknown> }>;
  }[];
  forgeGuide(): Promise<string>;
  forgePageManual?(): Promise<string>;
  forgeScaffold(request: {
    dir: string;
    template: CindyForgeScaffoldTemplate;
    withUi?: boolean;
    id: string;
    name: string;
    description?: string;
    whenToUse?: string;
    minCindyVersion?: string;
  }): Promise<CindyForgeScaffoldResult>;
  forgePack(request: {
    dir: string;
    intent?: 'check' | 'publish';
    iconSource?: string;
  }): Promise<CindyForgePackResult>;
  forgeInstall(request: { dir: string; iconSource?: string; targetInstanceId?: string; installCopy?: boolean; namespace?: string | null }): Promise<CindyForgeInstallResult>;
  forgeSimulate?(request: { instanceId: string; scenario: ForgeSimulationScenario }, signal: AbortSignal): Promise<Record<string, unknown>>;
  forgeAudience?(request: CindyForgeAudienceRequest, signal?: AbortSignal): Promise<CindyForgeAudienceResult>;
  forgePublish(request: { token: string; audienceHint?: CindyForgePublishAudienceHint; audienceToken?: string }): Promise<CindyForgePublishResult>;
  forgePublishStatus(request: { transferId: string }): Promise<CindyForgePublishStatusResult>;
  communityContribution?(request:
    | { action: 'read-reviews'; query:
        | { action: 'inbox'; watch?: string }
        | { action: 'list'; pluginId: string; cursor?: string; textOnly?: boolean; unreplied?: boolean; sort?: 'latest' | 'activity'; limit?: number; includeThreads?: boolean }
        | { action: 'mine'; pluginId: string }
        | { action: 'thread'; pluginId: string; reviewId: string; before?: string; after?: string; recent?: boolean } }
    | { action: 'mark-review-read'; pluginId: string; kind: 'review' | 'reply' }
    | { action: 'reply-to-review'; reviewRef: string; text: string; anonymous?: boolean }
    | { action: 'prepare'; ghostId: string; namespace?: string | null }
    | { action: 'submit' | 'status' | 'cancel'; id: string }
    | { action: 'list'; query?: string; filter?: 'all' | 'pending' | 'needs_action' | 'published'; cursor?: string }
    | { action: 'detail'; pluginId: string; cursor?: string }
    | { action: 'submission'; pluginId: string; submissionId: string }
    | { action: 'delist'; pluginId: string; expectedListingRevision: string; reason: string }
    | { action: 'cancel-review'; pluginId: string; release: { releaseId: string; sha256: string; revision: string } }
  ): Promise<unknown>;
  logger?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

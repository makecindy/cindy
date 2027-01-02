import type { ChildProcess } from 'node:child_process';
import type { ExecutionActor } from '@cindy/maker-shared/execution-policy';
import { TURN_OUTCOME_UNKNOWN_MESSAGE } from '@cindy/maker-shared/error-redaction';
import type { NativeToolMedia } from '@cindy/maker-shared/tool-process-media';
import type { AutoReviewUserIntent, AutoReviewUserReferences } from './shared/auto-review-decision.js';
import { LIBRARY_READ_ROOT } from './shared/library-native-read.js';
import { filterDisabledSkillEntries } from './shared/skill-activation.js';

import type {
  AgentEvent,
  InteractionDecision,
  InteractionResolver,
  UsageSnapshot,
  RewindFilesResult,
  RewindCommitOptions,
  RewindCommitResult,
  ForkSdkSessionOptions,
  ForkSdkSessionResult,
  SendOrigin,
} from '../types/events.js';
import type { ContextUsageData } from '../types/context-usage.js';
import {
  coerceSessionPermissionUpdates,
  createSessionPermissionUpdate,
  hasSessionPermissionUpdates,
  type SessionPermissionUpdate,
} from '../types/permissions.js';
import type { AgentKind, EngineKind, Effort, PermissionMode, ReasoningDisplay, UserMessage, WorkspaceKind } from '../types/common.js';
import type {
  Capabilities,
  EffortDescriptor,
  ManualCompactReading,
  ManualCompactResult,
  ModelDescriptor,
  NavigateSessionTreeOptions,
  NavigateSessionTreeResult,
  ActiveNativeTurn,
  SessionTreeSnapshot,
} from '../types/capabilities.js';
import type { CapabilityRoutingPolicy } from '../types/capability-routing.js';
import { NotSupportedError } from '../types/capabilities.js';
import type { AgentCredentialMode, AuthAdapterOptions, AuthLoginOptions, CodexAccountReadRetryIdentity } from '../interfaces/auth-adapter.js';
import { NATIVE_SUBSCRIPTION_ACCOUNT, type NativeSubscriptionAccount } from '../interfaces/auth-adapter.js';
import type {
  MemoryStatus,
  MemorySetResult,
  MemoryResetResult,
} from '../types/memory.js';
import type {
  AccountRateLimitsResponse,
  ConsumeAccountRateLimitResetCreditParams,
  ConsumeAccountRateLimitResetCreditResponse,
} from '../types/account-rate-limits.js';
import type { HookEvent, HookCallbackMatcher, Query } from '@anthropic-ai/claude-agent-sdk';

import type { AuthAdapter } from '../interfaces/auth-adapter.js';
import type { AgentRuntimeConfig } from '../interfaces/runtime-config.js';
import type { Logger } from '../interfaces/logger.js';
import type { McpProvider } from '../interfaces/mcp-provider.js';
import type { MakerMemoryManager } from '../memory/manager.js';
import type {
  CodexModelListItem,
  ReasoningEffort,
} from './codex/app-server/protocol.js';
import type {
  ScanAtResourcesOptions,
  ScanAtResourcesResult,
  AgentBuiltinCommand,
  AgentSkillCommand,
  ListAgentSkillsOptions,
  ListAgentSkillsResult,
  ListRuntimeSkillsOptions,
} from '../types/palette.js';
import type {
  ListCustomizationsOptions,
  ListCustomizationsResult,
} from '../types/customizations.js';
import type { PiRuntimeCapabilityManifest } from '../types/pi-runtime-capabilities.js';
import type { PiProjectTrustInputSnapshot } from '../types/pi-project-trust.js';
import { scanWorkspaceFileResources } from './shared/palette-scanner.js';
import type { AutoReviewDelegate, AutoReviewDecision, AutoReviewRequest } from './shared/auto-review-decision.js';
import type { ReviewableAction } from './shared/auto-review.js';
import type { ClaudeSubagentModelAccessResult } from './claude-code/subagent-model-access.js';
import type { AcpAttachedNativeSession, AcpNativeSessionList, AttachNativeSessionInput, ListNativeSessionsInput } from './acp/native-sessions.js';

export type CodexLocalAuthPolicyResolution = 'isolated' | 'legacy-shared' | {
  policy: 'isolated' | 'legacy-shared';
  isCurrent: () => boolean;
};

export interface AgentCapabilityAdditions {
  availableModels?: readonly ModelDescriptor[];
  effortLevels?: readonly EffortDescriptor[];
}

export interface CodexMcpThreadContextArgs {
  threadId: string;
  sessionId: string;
  mcpCallerKind: 'root' | 'descendant' | 'unknown';
  mcpCallerAttested: boolean;
  sessionInstanceId?: string;
  workingDir: string;
  memoryScopeKey?: string;
  memoryEnabled?: boolean;
  remoteHostId?: string;
  vendorOptions: Record<string, unknown>;
  refreshDisabledPolicy?: boolean;
}

export interface McpToolApprovalContext {
  serverName: string;
  toolName?: string;
  toolParams?: unknown;
  sessionId?: string;
  toolUseId?: string;
}

export type McpToolApprovalPolicy =
  | 'auto-approve'
  | 'prompt'
  | 'prompt-each-time';

export interface PiMcpServerRef {
  name: string;
  displayName?: string;
  url: string;
  remote?: {
    headerEnvVars: Record<string, string>;
    startupTimeoutMs: number;
    requestTimeoutMs: number;
  };
}

export interface McpToolResultReceipt {
  fullText: string;
  isError: boolean;
  processMedia?: NativeToolMedia[];
}

export interface McpToolResultQuery {
  serverName: string;
  toolName: string;
  invocationId?: string;
  input?: unknown;
  requireExactInput?: boolean;
  discard?: boolean;
}

export type TakeMcpToolResult = (query: McpToolResultQuery) => McpToolResultReceipt | null;

export type ReadMcpCatalogFootprint = (serverNames: readonly string[]) => { bytes: number; trimmed: boolean } | undefined;

export interface PiExtraSpawnConfig {
  readMcpCatalogFootprint?: ReadMcpCatalogFootprint;
  mcpBridge?: {
    token: string;
    servers: PiMcpServerRef[];
    botMemoryFacade?: boolean;
    directGhostCall?: boolean;
  } | null;
  mcpEnv?: Record<string, string>;
  disposeSessionCtx?: () => void;
  closeSessionInstance?: () => void;
  takeMcpToolResult?: TakeMcpToolResult;
}

export type PiNativeApi =
  | 'anthropic-messages'
  | 'openai-responses'
  | 'openai-completions'
  | 'google-generative-ai'
  | 'bedrock-converse-stream'
  | 'azure-openai-responses'
  | 'google-vertex'
  | 'mistral-conversations'
  | 'openai-codex-responses';

export type PiNativeThinkingLevel = 'off' | Exclude<Effort, 'ultra' | 'persistent'>;

export interface PiNativeModelCost {
  input: number;
  output: number;
  cacheRead: number;
  cacheWrite: number;
  tiers?: Array<{
    inputTokensAbove: number;
    input: number;
    output: number;
    cacheRead: number;
    cacheWrite: number;
  }>;
}

export interface PiNativeModelSpec {
  supportsFastMode?: boolean;
  id: string;
  wireId?: string;
  api?: PiNativeApi;
  baseUrl?: string;
  cacheIdentityBaseUrl?: string;
  catalogAddition?: boolean;
  name?: string;
  headers?: Record<string, string>;
  reasoning?: boolean;
  thinkingLevelMap?: Partial<Record<PiNativeThinkingLevel, string | null>>;
  requiredThinkingDefault?: Exclude<PiNativeThinkingLevel, 'off'>;
  contextWindow?: number;
  maxTokens?: number;
  input?: Array<'text' | 'image'>;
  cost?: PiNativeModelCost;
  compat?: Record<string, unknown>;
  samplingParams?: Record<string, unknown>;
}

export interface RemoteAgentFileOps {
  stat(file: string): Promise<{ isFile: boolean } | null>;
  lstat?(file: string): Promise<{ isSymbolicLink: boolean } | null>;
  listDir(dir: string): Promise<string[]>;
  readFile(file: string, maxBytes?: number): Promise<string>;
  readFileTail?(file: string, maxBytes: number): Promise<string>;
  sha256File(file: string): Promise<string>;
}

export interface PiRemoteFileOps extends RemoteAgentFileOps {
  mkdirp(dir: string): Promise<void>;
  writeFile(file: string, content: string, mode?: number): Promise<void>;
  writeFileAtomic?(
    file: string,
    content: string,
    opts?: { mode?: number; expectedWriter?: string },
  ): Promise<boolean>;
  rmFileIfWriterMatches?(
    file: string,
    expectedWriter: string,
  ): Promise<boolean>;
  rm(fileOrDir: string, opts?: { recursive?: boolean }): Promise<void>;
}

export type PiGatewayModelSpec = Pick<
  PiNativeModelSpec,
  'api' | 'compat' | 'samplingParams' | 'thinkingLevelMap'
>;

export interface PiNativeProviderSpec {
  nativeAuth?: { file: string; assertCurrent(): void; persistSessionAuth?(sessionFile: string): void };
  adapterProvider?: string;
  id: string;
  sourceProviderId?: string;
  name: string;
  baseUrl: string;
  cacheIdentityBaseUrl?: string;
  api?: PiNativeApi;
  inheritModels?: boolean;
  apiKeyEnvVar?: string;
  headers?: Record<string, string>;
  models: PiNativeModelSpec[];
  modelIdAliases?: Record<string, string>;
  hostProxyForward?: {
    localUrl: string;
    remotePort: number;
  };
}

export interface PiNativeProvidersResult {
  providers: PiNativeProviderSpec[];
  env: Record<string, string>;
}

export class PiByomRouteAbsentError extends Error {
  constructor(readonly providerId: string, message: string) {
    super(message);
    this.name = 'PiByomRouteAbsentError';
  }
}

export class PiByomModelAbsentError extends Error {
  constructor(readonly providerId: string, readonly modelId: string, message: string) {
    super(message);
    this.name = 'PiByomModelAbsentError';
  }
}

export class PiLocalSignInRequiredError extends Error {
  constructor() {
    super('[REMOTE_PROVIDER_UNSUPPORTED] This Pi provider requires a local sign-in. Choose another provider or start a local task.');
    this.name = 'PiLocalSignInRequiredError';
  }
}

export class PiNativeProviderProxyNotReadyError extends Error {
  readonly code = 'PI_NATIVE_PROVIDER_PROXY_NOT_READY';

  constructor(message = 'SuperGrok Pi provider unavailable: local compatibility proxy is not ready') {
    super(message);
    this.name = 'PiNativeProviderProxyNotReadyError';
  }
}

export interface PiExtraSpawnConfigContext {
  agentKind?: AgentKind;
  providerId?: string;
  sessionId?: string;
  sessionInstanceId?: string;
  workingDir: string;
  memoryScopeKey?: string;
  memoryEnabled?: boolean;
  memoryProjectOnly?: boolean;
  isMemoryAccessAllowed?: () => boolean;
  botMcpPolicy?: BotRuntimeMcpPolicy;
  vendorOptions?: Record<string, unknown>;
  mcpCallerKind?: 'root' | 'descendant' | 'unknown';
  mcpCallerAttested?: boolean;
  recordMcpToolResults?: boolean;
  remoteHostId?: string | null;
  previewOnly?: boolean;
}

export type CodexSubagentRoutingProfile = 'default' | 'configured' | 'oauth-default' | 'smart';

export interface CodexSessionMcpConfigInput {
  vendorOptions?: Record<string, unknown>;
  workingDir?: string;
}

export interface CodexDownshiftModelRejection {
  model: string;
  transport: 'http' | 'bridge';
}

export interface CodexUpstreamCapacitySignal {
  code: 'server_is_overloaded' | 'server_overloaded' | 'slow_down' | 'at_capacity';
  status?: number;
  retryAfterMs?: number;
  observedAt: number;
}

export interface CodexExtraSpawnConfig {
  contextProviderModels?: readonly string[];
  extraArgs: string[];
  extraEnv: Record<string, string>;
  requiredSpawnCredentialMode?: 'oauth-bearer';
  subagentModelFallback?: string;
  subagentRoute?: {
    providerId: string;
    catalogModel: string;
    reasoningEffort?: ReasoningEffort | null;
  };
  smartSubagentRoutes?: Array<{
    providerId: string;
    catalogModel: string;
    reasoningEffort?: ReasoningEffort | null;
  }>;
  codexSubagentRoutingSignature?: string;
  codexBrowserUseAvailable?: boolean;
  codexOpenAiWebSocketsEnabled?: boolean;
  codexSubagentRoutingProfile?: CodexSubagentRoutingProfile;
  codexBrowserUseVersion?: string;
  codexBrowserUseStartupTimeoutMs?: number;
  buildSessionMcpConfig?: (
    sessionInstanceId: string,
    session?: CodexSessionMcpConfigInput,
  ) => Record<string, unknown>;
  codexProxyActive?: boolean;
  codexDefaultModelProviderId?: string;
  codexRemoteCompactionProviderId?: string;
  codexCindyRemoteCompactionProviderId?: string;
  codexLocalCompactionProviderId?: string;
  codexCustomProviderRoutes?: Array<{
    providerId: string;
    modelProviderId: string;
    capabilities: Readonly<Record<string, boolean | undefined>>;
    responseModels: readonly string[];
  }>;
  onHostRetired?: () => void | Promise<void>;
}

export type CodexAppServerProcessRole = 'task-host' | 'control-plane-service';

export interface CodexAppServerProcessRegistration {
  pid: number;
  child?: ChildProcess;
  role: CodexAppServerProcessRole;
  sessionId?: string;
}

export interface LocalAgentProcessRegistration {
  pid: number;
  kind: 'claude' | 'pi';
  role: 'task-host' | 'control-plane-service';
  sessionId?: string | null;
}

export interface CodexLocalCredentialModeSwitchContext {
  hostKey?: string;
  fromMode?: AgentCredentialMode;
  fromModeEffective?: AgentCredentialMode;
  toMode?: AgentCredentialMode;
  activeSubscriptions: number;
}

export type LocalModelRefreshPhase =
  | 'codex-host-acquire'
  | 'codex-host-start'
  | 'codex-model-list'
  | 'codex-models-apply';

export type LocalModelRefreshPhaseObserver = <T>(
  phase: LocalModelRefreshPhase,
  work: () => T | Promise<T>,
) => T | Promise<T>;

export type LocalModelRefreshPhaseSource = () => LocalModelRefreshPhaseObserver;

export interface RefreshLocalModelsOptions {
  observePhases?: LocalModelRefreshPhaseSource;
  assertCurrent?: () => void;
  assertDeliveryCurrent?: () => void;
  signal?: AbortSignal;
  [NATIVE_SUBSCRIPTION_ACCOUNT]?: NativeSubscriptionAccount;
  providerId?: string;
  credentialMode?: AgentCredentialMode;
  onSupportedModels?: (models: unknown[]) => void;
  throwOnError?: boolean;
  onModelsListed?: (models: readonly CodexModelListItem[]) => void | Promise<void>;
}

export function assertModelRefreshCurrent(options?: RefreshLocalModelsOptions): void {
  options?.signal?.throwIfAborted();
  options?.assertCurrent?.();
}

export function assertModelRefreshDeliveryCurrent(options?: RefreshLocalModelsOptions): void {
  options?.signal?.throwIfAborted();
  (options?.assertDeliveryCurrent ?? options?.assertCurrent)?.();
}

export interface ClaudeSubagentTaskRegistration {
  taskId: string;
  parentToolUseId: string;
  prompt: string;
  model?: string;
}

export interface ClaudeSubagentTaskUsage {
  billing?: {
    sdkSessionId: string;
    requestCount?: number;
    segments: readonly (import('./shared/usage-tracker.js').UsageSegment & {
      reservedAt: number;
      parentToolUseId?: string;
    })[];
  };
  totalTokens: number;
}

export class CodexResumePreparationBlockedError extends Error {
  constructor(message: string) {
    super(message);
    this.name = 'CodexResumePreparationBlockedError';
  }
}

export interface TurnChangeCaptureHooks {
  beforeKnownFileWrite(input: {
    sessionId: string;
    provider: 'claude-code' | 'pi' | 'acp';
    cwd: string;
    targetPath: string;
    remote?: boolean;
  }): Promise<void>;
  recordKnownFilePreimage?(input: {
    sessionId: string;
    provider: 'claude-code' | 'pi' | 'acp';
    cwd: string;
    targetPath: string;
    beforeExists: boolean;
    beforeText: string;
    remote?: boolean;
  }): Promise<void>;
  noteOpaqueWrite(input: {
    sessionId: string;
    provider: 'claude-code' | 'pi' | 'acp';
    cwd: string;
    remote?: boolean;
  }): void;
}

export type PiNativePackageEntry = string | ({ source: string } & Record<string, unknown>);

export type PiManagedPackageMutationRequest = import('./pi/managed-command.js').PiManagementCommand & {
  authorization:
    | 'local-desktop-command'
    | 'authenticated-im-command'
    | 'confirmed-tool-call';
}

export class PiManagedPackageMutationCancelledError extends Error {
  readonly code = 'PI_PACKAGE_MUTATION_CANCELLED';

  constructor() {
    super('Pi extension mutation cancelled');
    this.name = 'PiManagedPackageMutationCancelledError';
  }
}

export type PiManagedPackageMutationFailureCode =
  | 'source-unavailable'
  | 'package-not-found'
  | 'version-not-found'
  | 'state-unavailable'
  | 'native-command-failed';

export interface PiPackageCommandDiagnostic {
  phase: 'prepare' | 'native-command' | 'cindy-analysis';
  outcome: 'failed' | 'timed-out' | 'unknown';
  command?: 'install' | 'update' | 'remove' | 'list' | 'version' | 'dependency-install' | 'build';
  exitCode?: number | null;
  nativeCode?: 'E401' | 'E403' | 'EACCES' | 'EPERM' | 'ETARGET' | 'E404' | 'ENOTFOUND'
    | 'EAI_AGAIN' | 'ECONNREFUSED' | 'ETIMEDOUT' | 'ENOSPC' | 'ENOENT' | 'ELIFECYCLE';
  signal?: 'SIGTERM' | 'SIGKILL' | 'SIGINT' | 'other';
  reason: 'authentication' | 'permission' | 'network' | 'package-not-found'
    | 'version-not-found' | 'missing-executable' | 'disk-full' | 'build-failed'
    | 'state-unavailable' | 'missing-file' | 'unknown';
  recovery: 'check-credentials' | 'check-permissions' | 'check-network'
    | 'check-source' | 'check-version' | 'check-runtime' | 'free-disk-space'
    | 'check-build-dependencies' | 'refresh-package-state' | 'inspect-state-before-retry';
}

export function projectPiPackageCommandDiagnostic(value: unknown): PiPackageCommandDiagnostic | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  const choices = {
    phase: ['prepare', 'native-command', 'cindy-analysis'],
    outcome: ['failed', 'timed-out', 'unknown'],
    reason: ['authentication', 'permission', 'network', 'package-not-found', 'version-not-found',
      'missing-executable', 'disk-full', 'build-failed', 'state-unavailable', 'missing-file', 'unknown'],
    recovery: ['check-credentials', 'check-permissions', 'check-network', 'check-source', 'check-version',
      'check-runtime', 'free-disk-space', 'check-build-dependencies', 'refresh-package-state', 'inspect-state-before-retry'],
  };
  for (const [key, values] of Object.entries(choices)) {
    if (typeof data[key] !== 'string' || !values.includes(data[key] as string)) return undefined;
  }
  return {
    phase: data.phase as PiPackageCommandDiagnostic['phase'],
    outcome: data.outcome as PiPackageCommandDiagnostic['outcome'],
    reason: data.reason as PiPackageCommandDiagnostic['reason'],
    recovery: data.recovery as PiPackageCommandDiagnostic['recovery'],
    ...(data.exitCode === null || (Number.isSafeInteger(data.exitCode) && Math.abs(data.exitCode as number) <= 0xffffffff)
      ? { exitCode: data.exitCode as number | null } : {}),
    ...(typeof data.command === 'string' && ['install', 'update', 'remove', 'list', 'version', 'dependency-install', 'build'].includes(data.command)
      ? { command: data.command as PiPackageCommandDiagnostic['command'] } : {}),
    ...(typeof data.nativeCode === 'string' && ['E401', 'E403', 'EACCES', 'EPERM', 'ETARGET', 'E404', 'ENOTFOUND',
      'EAI_AGAIN', 'ECONNREFUSED', 'ETIMEDOUT', 'ENOSPC', 'ENOENT', 'ELIFECYCLE'].includes(data.nativeCode)
      ? { nativeCode: data.nativeCode as PiPackageCommandDiagnostic['nativeCode'] } : {}),
    ...(typeof data.signal === 'string' && ['SIGTERM', 'SIGKILL', 'SIGINT', 'other'].includes(data.signal)
      ? { signal: data.signal as PiPackageCommandDiagnostic['signal'] } : {}),
  };
}

export function projectPiManagedCommandFailure(value: unknown): import('./pi/managed-command.js').PiManagedCommandFailure | undefined {
  if (!value || typeof value !== 'object') return undefined;
  const data = value as Record<string, unknown>;
  if (typeof data.phase !== 'string' || !['native-packages', 'native-core', 'native-query', 'host-binary-update'].includes(data.phase)
    || typeof data.packagesUpdated !== 'boolean'
    || typeof data.recovery !== 'string' || !['retry-core-only', 'check-host-update-and-retry-core', 'inspect-state-before-retry'].includes(data.recovery)) return undefined;
  return {
    phase: data.phase as import('./pi/managed-command.js').PiManagedCommandFailure['phase'],
    packagesUpdated: data.packagesUpdated,
    recovery: data.recovery as import('./pi/managed-command.js').PiManagedCommandFailure['recovery'],
    ...(typeof data.hostStage === 'string' && ['release-lookup', 'asset-validation', 'prepare', 'download', 'extract', 'version-verification', 'publish', 'unsupported'].includes(data.hostStage)
      ? { hostStage: data.hostStage as import('./pi/managed-command.js').PiBinaryUpdateFailureStage } : {}),
  };
}

export class PiManagedPackageMutationFailedError extends Error {
  readonly code = 'PI_PACKAGE_MUTATION_FAILED';
  readonly diagnostic?: PiPackageCommandDiagnostic;
  readonly commandFailure?: import('./pi/managed-command.js').PiManagedCommandFailure;

  constructor(
    readonly mayHaveChangedState: boolean,
    readonly failureCode: PiManagedPackageMutationFailureCode,
    details?: PiPackageCommandDiagnostic | import('./pi/managed-command.js').PiManagedCommandFailure,
    diagnostic?: PiPackageCommandDiagnostic,
  ) {
    super('Pi extension mutation failed');
    this.name = 'PiManagedPackageMutationFailedError';
    this.diagnostic = projectPiPackageCommandDiagnostic(diagnostic ?? details);
    this.commandFailure = projectPiManagedCommandFailure(details);
  }
}

export interface PiExtensionUiStrings {
  confirm: string;
  cancel: string;
  mutationFailed: string;
  mutationFailure?: Partial<Record<PiManagedPackageMutationFailureCode, string>>;
  mutationSuccess: Record<'install' | 'update' | 'remove', string> & {
    installEnabled?: string;
  };
}

export interface PiManagedPackageRuntimeConvergence {
  runtimeConvergence: 'complete' | 'partial' | 'deferred';
  recoveryAction?: 'restart-cindy-to-refresh-packages';
}

export interface PiSubagentRunnerProcess {
  readonly pid?: number;
  readonly killed: boolean;
  once(event: 'spawn', listener: () => void): this;
  once(event: 'error', listener: (error: Error) => void): this;
  once(
    event: 'exit' | 'close',
    listener: (code: number | null, signal: NodeJS.Signals | null) => void,
  ): this;
  kill(signal?: NodeJS.Signals): boolean;
}

export interface PiSubagentRunnerLaunchRequest {
  runId: string;
  runDir: string;
  runnerFile: string;
  configFile: string;
  cwd: string;
  env: NodeJS.ProcessEnv;
}

export type CodexNativeRequestCatalog =
  | { kind: 'default' }
  | { kind: 'pinned'; catalogPath: string; extraArgs: string[] }
  | { kind: 'unconfirmed' };

export interface AgentDeps {
  codexReconnectSleepGate?: (options: StartSessionOptions) => {
    now(): number;
    hold(): boolean;
    subscribeAwake(listener: () => void): () => void;
  } | undefined;
  resolveSessionEnvironment?: (sessionId: string) => Promise<{ identity: string; assertCurrent?(): void } | undefined>;
  getDisabledSkillPaths?: () => readonly string[] | Promise<readonly string[]>;
  scanLocalCustomizations?: (
    engine: 'claude-code' | 'codex' | 'pi',
    options: ListCustomizationsOptions,
  ) => Promise<ListCustomizationsResult>;
  getManagedSkills?: () => Promise<Array<AgentSkillCommand & {
    claudeCommandName: string;
  }>>;
  prepareCodexSkills?: (codexHome: string, sourceCodexHome?: string) => Promise<void>;
  turnChangeCapture?: TurnChangeCaptureHooks;
  auth: AuthAdapter;
  runtimeConfig: AgentRuntimeConfig;
  binaryPath: string;
  logger: Logger;

  resolveClaudeSubagentModelAccess?: (context: {
    providerId?: string | null;
    parentModel: string;
    credentialMode?: AgentCredentialMode;
    model: string;
  }) => ClaudeSubagentModelAccessResult | Promise<ClaudeSubagentModelAccessResult>;

  resolveCcDebugFile?: (sessionId?: string) => string | undefined;
  trackCcDebugFile?: (filePath: string, sessionId?: string) => () => void;

  mcpProviders?: McpProvider[];

  resolveLocalMcpDuplicateChoices?: (input: { workingDir: string; env: NodeJS.ProcessEnv }) => Promise<{
    skipHostServers: string[];
    denyNativeServers: string[];
    nativeServersToKeep?: string[];
  }>;

  resolvePiAgentHome?: (remoteHostId?: string | null) => string | undefined;
  resolvePiGlobalContextHome?: (remoteHostId?: string | null) => string | undefined;

  resolvePiManagedPackageResources?: (options?: {
    snapshotRoot?: string;
    startupTraceId?: string;
    palettePreview?: boolean;
    paletteRefreshId?: string;
    forceReload?: boolean;
  }) => Promise<{
    extensions: string[];
    skills: Array<{ path: string; name: string; description?: string }>;
    promptTemplates: string[];
    packageRoots: string[];
  }>;

  resolvePiNativePackagePaths?: () => Promise<PiNativePackageEntry[]>;

  mutatePiManagedPackage?: (request: PiManagedPackageMutationRequest) => Promise<unknown>;

  onPiManagedPackageMutationSettled?: (
    callerSessionId: string | undefined,
    publishOutcome: (outcome: PiManagedPackageRuntimeConvergence) => AgentEvent,
    createRetirementFailureEvent: () => AgentEvent,
  ) => Promise<void>;

  getPiExtensionUiStrings?: () => PiExtensionUiStrings;
  formatPiStartupCloudFileHint?: (displayPath: string) => string;

  spawnPiSubagentRunner?: (
    request: PiSubagentRunnerLaunchRequest,
  ) => PiSubagentRunnerProcess;

  resolvePiProjectTrustInput?: (ctx: {
    sessionId?: string;
    workingDir: string;
    remoteHostId?: string;
  }) => Promise<PiProjectTrustInputSnapshot | null>;

  preparePiExtraSpawnConfig?: (
    providers: McpProvider[],
    ctx?: PiExtraSpawnConfigContext,
  ) => Promise<PiExtraSpawnConfig | null>;

  registerPiProxySession?: (
    sessionId: string,
    token: string,
    resolveProviderId: () => string | null,
    options?: { scope?: 'session' | 'subagent-route'; nativeSubscriptionAccount?: NativeSubscriptionAccount },
  ) => (() => void) | void;

  derivePiProxySessionToken?: (sessionId: string) => string;

  derivePiModelRequestRetentionSecret?: (sessionId: string) => string | undefined;

  resolvePiNativeProviders?: (
    ctx: {
      workingDir: string;
      remoteHostId?: string | null;
      providerId?: string | null;
      model: string;
      runtimeBinaryPath?: string;
      resumeSessionId?: string;
      purpose?: 'startup' | 'preview' | 'live-refresh';
      sessionId?: string;
    },
  ) => Promise<PiNativeProvidersResult | null>;

  isNativeProviderSourceConnected?: (sourceProviderId: string) => boolean;

  resolvePiRuntimeModelDescriptor?: (
    providerId: string | null | undefined,
    modelId: string,
  ) => ModelDescriptor | null;
  resolvePiRuntimeModels?: () => ModelDescriptor[];

  resolvePiGatewayModelDescriptor?: (
    providerId: string | null | undefined,
    modelId: string,
  ) => ModelDescriptor | null;

  resolvePiGatewayModelApi?: (
    providerId: string | null | undefined,
    modelId: string,
    context?: { remote: boolean; runtimeBinaryPath?: string },
  ) => PiNativeApi | null | undefined;

  resolvePiGatewayModelSpec?: (
    providerId: string | null | undefined,
    modelId: string,
    context?: { remote: boolean; runtimeBinaryPath?: string },
  ) => PiGatewayModelSpec | null | undefined;

  resolvePiNativeCompatStorePath?: (remoteHostId?: string | null) => string;

  resolvePiNativeCompatOverride?: (
    providerId: string,
    modelId: string,
    routeKey?: string,
  ) => Record<string, unknown> | undefined;

  capabilityAdditions?: AgentCapabilityAdditions;


  capabilityRouting?: CapabilityRoutingPolicy;

  resolveCapabilityRouting?: (ctx: {
    workingDir: string;
    remoteHostId?: string | null;
    vendorOptions: Readonly<Record<string, unknown>>;
    codexBrowserUseProvisioned: boolean;
    codexBrowserUseVersion: string | null;
    ensureCodexBrowserUseReady: () => Promise<boolean>;
  }) => CapabilityRoutingPolicy | undefined | Promise<CapabilityRoutingPolicy | undefined>;

  resolveModelContextLimit?: (
    providerId: string | null | undefined,
    modelId: string,
    options?: { hostedGuest: true },
  ) => number | null;

  resolveModelMaxOutputTokens?: (
    providerId: string | null | undefined,
    modelId: string,
  ) => number | null;

  resolveModelCompactionPct?: (
    providerId: string | null | undefined,
    modelId: string,
  ) => number | null;

  resolveCodexContextWindowInfo?: (
    modelId: string,
    config: Record<string, unknown>,
    reportedUsableWindow: number | null,
    codexHome?: string,
  ) => Promise<CodexContextWindowInfo | null>;

  prepareCodexNativeRequestCatalog?: (
    codexHome: string, extraArgs: string[],
  ) => Promise<CodexNativeRequestCatalog>;

  supportsCodexNativeRequestTier?: (route: {
    codexHome: string;
    model: string;
    pinnedCatalogPath?: string;
    tier: 'priority' | 'ultrafast';
  }) => Promise<boolean>;

  prepareCodexHostToolCatalog?: (modelId: string, contextWindow: number | null) => Promise<string>;

  resolveVerifiedContextWindow?: (
    providerId: string | null | undefined,
    modelId: string,
    workingBudget?: number,
  ) => number | null;

  resolveModelEfforts?: (
    providerId: string | null | undefined,
    modelId: string,
  ) => readonly Effort[] | null;

  resolveCodexLocalAuthPolicy?: (
    providerId: string | null | undefined,
    modelId: string,
    signal?: AbortSignal,
  ) => CodexLocalAuthPolicyResolution | Promise<CodexLocalAuthPolicyResolution>;

  needsCodexFastCatalog?: (providerId: string | null | undefined, modelId: string) => boolean;

  resolveCodexModelSupportsAudioInput?: (
    providerId: string | null | undefined,
    modelId: string,
  ) => boolean | null;

  resolveCodexThreadContextWindow?: (
    providerId: string | null | undefined,
    modelId: string,
  ) => number | null | Promise<number | null>;

  prepareCodexExtraSpawnConfig?: (
    providers: McpProvider[],
    ctx: {
      providerId?: string;
      codexHome?: string;
      runtimeCodexHome?: string;
      accountHostKey?: string;
      remoteHostId?: string;
      credentialMode?: AgentCredentialMode;
      localAuthPolicy?: 'isolated' | 'legacy-shared';
      hostScopeKey?: string;
      requestedCredentialMode?: AgentCredentialMode;
      hostPurpose?: 'control-plane' | 'review' | 'custom-context';
      nativeStorageOnly?: boolean;
      customContextModel?: string;
      customContextWindow?: number;
      customContextProviderId?: string | null;
      customContextHostKey?: string;
      deviceHostedGuestProviderId?: string;
      deviceHostedGuestSessionId?: string;
      deviceHostedGuestModelIds?: readonly string[];
    },
  ) => Promise<CodexExtraSpawnConfig>;

  resolveCodexSubagentRoutingSignature?: (
    providers: McpProvider[],
    ctx: {
      providerId?: string;
      credentialMode?: AgentCredentialMode;
      hostPurpose?: 'control-plane' | 'review' | 'custom-context';
      deviceHostedGuestProviderId?: string;
    },
  ) => Promise<string>;

  disableCodexPluginRuntime?: boolean;

  registerLocalCodexAppServerProcess?: (
    info: CodexAppServerProcessRegistration,
  ) => void | (() => void);

  registerLocalAgentProcess?: (
    info: LocalAgentProcessRegistration,
  ) => void | (() => void);

  trackClaudeRequestSession?: (sdkSessionId: string) => () => void;

  prepareCodexLocalCredentialModeSwitch?: (
    ctx: CodexLocalCredentialModeSwitchContext,
  ) => Promise<void>;

  onCodexLocalModelsListed?: (
    models: readonly CodexModelListItem[],
    providerId?: string,
  ) => void | Promise<void>;

  isCodexAccountProvider?: (providerId?: string | null) => boolean;
  isolateCodexAccountSessions?: boolean;

  reviewAutoPermissionAction?: AutoReviewDelegate;

  toolLoopReviewer?: import('./shared/tool-loop-review.js').ToolLoopReviewer;

  withCodexMcpDiscoveryContext?: <T>(
    args: Pick<CodexMcpThreadContextArgs, 'sessionId' | 'sessionInstanceId' | 'workingDir' | 'vendorOptions' | 'remoteHostId'>,
    run: () => Promise<T>,
  ) => Promise<T>;
  registerCodexTextOnlyPolicy?: (threadId: string, disabled: () => boolean) => () => void;
  registerCodexMcpThreadContext?: (args: CodexMcpThreadContextArgs) => void;
  registerCodexDescendantMcpProbe?: (args: { threadId: string; sessionInstanceId: string; workingDir: string; probe: () => Promise<boolean> }) => void;
  resolveDisabledBuiltinPluginIds?: (workingDir: string) => string[];
  prepareCodexMcpToolCancellation?: (
    args: Pick<CodexMcpThreadContextArgs, 'sessionId' | 'threadId'> & { sessionInstanceId: string },
  ) => () => void;
  unregisterCodexMcpThreadContext?: (
    threadId: string,
    expectedSessionInstanceId?: string,
  ) => void;
  closeCodexMcpSessionInstance?: (sessionInstanceId: string) => void;

  getRemoteCodexTransport?: (remoteHostId: string) => import('./codex/app-server/transport.js').Transport;

  probeRemotePiProviderEndpoint?: (remoteHostId: string, baseUrl: string) => Promise<boolean>;

  getRemotePiTransport?: (
    remoteHostId: string,
    opts: {
      binaryPath: string;
      remoteBinaryPath: string;
      args: string[];
      cwd: string;
      env: Record<string, string | undefined>;
      logger: AgentDeps['logger'];
      sessionId?: string | null;
      hostProxyForwards?: ReadonlyArray<{
        localUrl: string;
        remotePort: number;
      }>;
    },
  ) => import('./pi/transport.js').PiTransport | Promise<import('./pi/transport.js').PiTransport>;

  resolveRemotePiBinaryPath?: (remoteHostId: string) => Promise<string>;

  remotePiSkipMcpBridge?: (remoteHostId: string) => boolean;

  getRemotePiAgentProxyEnv?: (remoteHostId: string) => Promise<Record<string, string> | null>;

  getLocalPiHttpsProxy?: (env: NodeJS.ProcessEnv) => Promise<string | undefined>;

  getRemotePiFileOps?: (
    remoteHostId: string,
  ) => PiRemoteFileOps;

  getRemoteAgentFileOps?: (
    remoteHostId: string,
  ) => RemoteAgentFileOps;


  getOutboundPathFact?: (
    ctx: { threadId?: string },
  ) => import('./codex/retry-escalation.js').OutboundPathFact | null;

  makerMemory?: MakerMemoryManager;

  getGhostRosterPrompt?: (ctx: { workingDir?: string }) => string;
  getGhostRosterSnapshot?: (ctx: { workingDir?: string }) => { prompt: string; visibleCount: number | null };

  getMcpToolApprovalPolicy?: (context: McpToolApprovalContext) => McpToolApprovalPolicy;
  getMcpToolApprovalEvidence?: (context: McpToolApprovalContext) => unknown;

  prepareCodexResumeSession?: (threadId: string, context?: { codexHome: string; providerId?: string; sourceCodexHome?: string }) => Promise<string | void>;
  isCurrentCodexImport?: (input: {
    sessionId: string; threadId: string; providerId: string; rolloutPath: string;
  }) => Promise<boolean>;
  getCodexServerCompactionPreference?: () => boolean | null;
  recordCodexThreadLocation?: (threadId: string, codexHome: string, rolloutPath?: string) => Promise<void>;
  resolveCodexThreadStorage?: (threadId: string, options?: { readOnly?: boolean; skipLegacyDiscovery?: boolean }) => Promise<{ historyHome: string; sqliteHome: string; rolloutPath?: string } | undefined>;
  createCodexAuthTokenReader?: (providerId?: string) => () => Promise<import('./codex/app-server/external-auth.js').CodexChatgptTokens>;

  registerCodexSystemPromptForThread?: (args: {
    sessionId: string;
    threadId: string;
    text: string;
    subagentRoute?: {
      providerId: string;
      catalogModel: string;
      reasoningEffort?: ReasoningEffort | null;
    };
    smartSubagentRoutes?: Array<{
      providerId: string;
      catalogModel: string;
      reasoningEffort?: ReasoningEffort | null;
    }>;
    reasoningEffort?: Effort | '';
  }) => void;

  getCodexBudgetResponse?: (sessionId: string, threadId: string, turnId: string) => { requestId?: string | null; normalized?: true; usageResetAt?: number } | undefined;
  getCodexLocalRequestBodyLimit?: (
    sessionId: string, threadId: string, turnId: string, receipt: string,
  ) => import('@cindy/maker-shared/context-overflow-error').LocalRequestBodyLimit | undefined;
  hasCodexUpstreamServerError?: (sessionId: string, threadId: string, turnId: string) => boolean;
  getRejectedCodexDownshiftModel?: (sessionId: string, threadId: string, turnId: string) => CodexDownshiftModelRejection | undefined;

  getObservedCodexUpstreamCapacity?: (sessionId: string, threadId: string) => CodexUpstreamCapacitySignal | undefined;

  subscribeCodexUpstreamCapacity?: (
    sessionId: string,
    listener: (event: { threadId: string; signal: CodexUpstreamCapacitySignal }) => void,
  ) => () => void;

  registerCodexReviewerRouteContext?: (args: {
    sessionId: string;
    threadId: string;
    model: string;
  }) => void;

  getCodexSubagentIdentity?: (args: { childThreadId: string }) => {
    model: string;
    reasoningEffort?: string;
  } | undefined;

  armCodexHttpRecovery?: (args: {
    sessionId: string;
    threadId: string;
    message: string;
    additionalDetails?: string | null;
  }) => string | null;

  registerCodexChildThreadForParent?: (args: {
     parentThreadId: string;
     childThreadId: string;
   }) => void;

  claudeAllowedTools?: readonly string[];

  claudeHooks?: Partial<Record<HookEvent, HookCallbackMatcher[]>>;

  claudeCommandGate?: ClaudeCommandGateAdapter;

  codexCommandGate?: CodexCommandGateAdapter;

  toolLifecycleControl?: import('./shared/tool-lifecycle.js').ToolLifecycleControl;
  nativeRecoveryObserver?: import('./shared/native-recovery-observer.js').NativeRecoveryObserver;

  registerClaudeSubagentTask?: (task: ClaudeSubagentTaskRegistration) => void;
  getClaudeSubagentTaskUsage?: (taskId: string, sdkSessionId?: string) => ClaudeSubagentTaskUsage | undefined;

  remoteCcQueryFactory?: (opts: {
    remoteHostId: string;
    botSession?: boolean;
    sessionId: string;
    sessionInstanceId?: string;
    startParams: Record<string, unknown>;
    vendorOptions?: Record<string, unknown>;
    onApprovalRequest?: (params: unknown) => Promise<unknown>;
    onSubagentModelAccessRequest?: (params: unknown) => Promise<unknown>;
    makerMemoryEnabled?: boolean;
    makerMemoryScopeKey?: string;
    onOAuthRefresh?: (params: unknown) => Promise<unknown>;
  }) => Promise<Query>;

  resolveRemoteClaudeRoute?: (opts: {
    sessionId?: string;
    providerId?: string | null;
    model: string;
  }) => Promise<RemoteClaudeRoute | null>;
}

export interface ClaudeQueryCommandGateBinding {
  readonly hooks: Partial<Record<HookEvent, HookCallbackMatcher[]>>;
  releaseTool(toolUseId: string, reason: string): void;
  releaseLaunchedTool(toolUseId: string, reason: string): void;
  moveToolToBackground(toolUseId: string, reason: string): void;
  releaseScope(
    reason: string,
    options?: { mainThreadOnly?: boolean; subagentId?: string; foregroundOnly?: boolean },
  ): void;
}

export interface ClaudeCommandGateAdapter {
  bindQuery(scope: {
    readonly scopeId: string;
    readonly signal: AbortSignal;
  }): ClaudeQueryCommandGateBinding;
}

export interface CodexCommandGateBinding {
  readonly extraArgs: readonly string[];
  readonly env: Readonly<Record<string, string>>;
  commandStarted(itemId: string): void;
  commandEnded(itemId: string): void;
  releaseAll(reason: string): void;
  dispose(): void;
}

export interface CodexCommandGateAdapter {
  bindAppServer(): Promise<CodexCommandGateBinding | undefined>;
}

export interface RemoteClaudeRoute {
  endpoint: string;
  env: Record<string, string>;
}

export interface OneShotUsage {
  model?: string;
  inputTokens?: number;
  outputTokens?: number;
  cacheReadTokens?: number;
  cacheCreateTokens?: number;
}

export type OneShotPart = { type: 'text'; text: string } | { type: 'image'; url: string };

export interface OneShotOptions {
  parts?: OneShotPart[];
  source?: string;
  sessionId?: string;
  providerId?: string;
  onUsage?: (usage: OneShotUsage) => void | Promise<void>;

  maxTokens?: number;
  model?: string;
  timeoutMs?: number;
  signal?: AbortSignal;
  systemPrompt?: string;
  responseInstructions?: string;
  beforeDispatch?: (route?: { model?: string }) => boolean | Promise<boolean>;
  dispatchAdmitted?: () => boolean;
  admitDefaultSubscription?: () => AbortSignal | undefined;
}

export type OneShotErrorReason = 'timeout' | 'auth' | 'network' | 'malformed';

export class OneShotError extends Error {
  constructor(
    public readonly reason: OneShotErrorReason,
    msg?: string,
    options?: ErrorOptions,
  ) {
    super(msg ?? `oneshot-failed:${reason}`, options);
    this.name = 'OneShotError';
  }
}

export class AgentNotAuthenticatedError extends Error {
  constructor(public readonly agentKind: string, msg?: string) {
    super(msg ?? `agent-not-authenticated:${agentKind}`);
    this.name = 'AgentNotAuthenticatedError';
  }
}

export class AgentStartupStoppedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'AgentStartupStoppedError';
  }
}

export class AgentStartupResourcesReleasedError extends Error {
  constructor(cause: unknown) {
    super(cause instanceof Error ? cause.message : String(cause), { cause });
    this.name = 'AgentStartupResourcesReleasedError';
  }
}

export class AgentStartupCleanupPendingError extends Error {
  readonly whenStopped: Promise<void>;
  readonly retryCleanup?: () => Promise<void>;

  constructor(message: string, options: { cause: unknown; whenStopped: Promise<void>; retryCleanup?: () => Promise<void> }) {
    super(message, { cause: options.cause });
    this.name = 'AgentStartupCleanupPendingError';
    this.whenStopped = options.whenStopped;
    this.retryCleanup = options.retryCleanup;
  }
}

export interface BotRuntimeSkillEntry {
  name: string;
  runtimeCommandName?: string;
  path?: string;
  enabled?: boolean;
  runtimeStatus?: 'discovered' | 'approved' | 'loaded' | 'failed' | 'unknown';
  scope?: string;
}

export interface BotRuntimeOwnSkillEntry {
  name: string;
  description?: string;
  path: string;
  filePath?: string;
}

export interface BotRuntimeSkillPolicy {
  mode: 'inherit' | 'allowlist';
  configured: string[];
  catalog: BotRuntimeSkillEntry[];
  ownSkills?: BotRuntimeOwnSkillEntry[];
  ownSkillPluginRoots?: string[];
}

export interface BotRuntimeMcpEntry {
  name: string;
  source: 'builtin' | 'custom' | 'harness';
  available?: boolean;
}

export interface BotRuntimeMcpPolicy {
  mode: 'inherit' | 'allowlist';
  configured: string[];
  catalog: BotRuntimeMcpEntry[];
}

export interface BotRuntimeToolsetEntry {
  id: string;
  name: string;
  essential?: boolean;
  available?: boolean;
}

export interface BotRuntimeToolsetPolicy {
  mode: 'inherit' | 'allowlist';
  configured: string[];
  catalog: BotRuntimeToolsetEntry[];
}

export interface BotRuntimeProfile {
  botId: string;
  profileVersion: number;
  skillPolicy: BotRuntimeSkillPolicy;
  mcpPolicy: BotRuntimeMcpPolicy;
  toolsetPolicy: BotRuntimeToolsetPolicy;
  projectContext?: boolean;
}

export function isolatedBotProfile(profile: BotRuntimeProfile | undefined): BotRuntimeProfile | undefined {
  return profile && !profile.projectContext ? profile : undefined;
}

export function botRuntimeSkillPolicy(profile: BotRuntimeProfile | undefined): BotRuntimeSkillPolicy | undefined {
  if (!profile) return undefined;
  if (!profile.projectContext) return profile.skillPolicy;
  const { ownSkills, ownSkillPluginRoots } = profile.skillPolicy;
  return {
    mode: 'inherit', configured: [], catalog: [],
    ...(ownSkills ? { ownSkills } : {}),
    ...(ownSkillPluginRoots ? { ownSkillPluginRoots } : {}),
  };
}

export class TurnDispatchUnconfirmedError extends Error {
  readonly code = 'TURN_DISPATCH_UNCONFIRMED';

  constructor(msg: string, options?: ErrorOptions) {
    super(msg, options);
    this.name = 'TurnDispatchUnconfirmedError';
  }
}

export class TurnOutcomeUnknownError extends Error {
  readonly code = 'TURN_OUTCOME_UNKNOWN';

  constructor() {
    super(TURN_OUTCOME_UNKNOWN_MESSAGE);
    this.name = 'TurnOutcomeUnknownError';
  }
}

export const PI_REQUEST_BODY_RECOVERY_EXHAUSTED = 'PI_REQUEST_BODY_RECOVERY_EXHAUSTED';

export class TurnDispatchRejectedError extends Error {
  readonly code = 'TURN_DISPATCH_REJECTED';
  readonly diagnostic?:
    | 'pi-retry-history-frame-too-large'
    | 'pi-retry-history-unavailable'
    | 'pi-retry-context-unavailable'
    | 'pi-retry-context-compaction-noop'
    | 'acp-image-prompt-too-large'
    | 'shared-turn-busy'
    | 'shared-turn-stopped';
  readonly upstreamStatus?: number;

  constructor(
    msg: string,
    options?: ErrorOptions & {
      diagnostic?: TurnDispatchRejectedError['diagnostic'];
      upstreamStatus?: number;
    },
  ) {
    super(msg, options);
    this.diagnostic = options?.diagnostic;
    this.upstreamStatus =
      typeof options?.upstreamStatus === 'number' &&
      Number.isInteger(options.upstreamStatus) &&
      options.upstreamStatus >= 400 &&
      options.upstreamStatus <= 599
        ? options.upstreamStatus
        : undefined;
    this.name = 'TurnDispatchRejectedError';
  }
}

export class TurnDispatchCancelledError extends TurnDispatchRejectedError {
  readonly terminalEvent?: AgentEvent;

  constructor(
    msg: string,
    options?: ErrorOptions & {
      diagnostic?: TurnDispatchRejectedError['diagnostic'];
      upstreamStatus?: number;
      terminalEvent?: AgentEvent;
    },
  ) {
    super(msg, options);
    this.terminalEvent = options?.terminalEvent;
    this.name = 'TurnDispatchCancelledError';
  }
}

export interface DeviceHostedSession {
  acpSkillsAllowed?: true;
  piReadRanges?: true;
  workingDir: string;
  extraDirs: string[];
  writableDirs: string[];
  platform: NodeJS.Platform;
  pathPlatform?: NodeJS.Platform;
  shell: string;
  osVersion?: string;
  homeDir?: string;
  isGitRepo: boolean;
  tunnelUrl: string;
  tunnelToken: string;
  mcpServers: string[];
  mirrorRoot?: string;
  personalInstructions?: string;
  projectContext?: string;
  guest?: boolean;
  guestHome?: string;
  guestProvider?: DeviceHostedGuestProvider;
  controllerManagedSkills?: { claudePluginRoots: string[]; hostedManagedSkillDirs?: string[] };
  linkActivity?: () => DeviceHostedLinkActivity;
  onClaudeConfigDir?: (configDir: string) => void;
}

export interface DeviceHostedLinkActivity {
  lastActivityAt: number | null;
  lastWalkApprovalAt?: number;
  execRequests: number;
  execResponses: number;
  execMaxInFlight: number;
  execOldestPending?: { method: string; waitedMs: number };
  execRoundTripAvgMs?: number;
  execRoundTripMaxMs?: number;
  httpInFlight: number;
  wsConnectionsOpen?: number;
}

export interface DeviceHostedGuestProvider {
  providerId: string;
  modelIds: readonly string[];
  routeToken: string;
}

export const DEVICE_HOSTED_GUEST_ROUTE_HEADER = 'x-cindy-guest-route';

export const LOCAL_AGENT_CLIENT = Symbol('local-agent-client');

export interface LocalAgentClient {
  agentDeviceId?: string;
  groupAssigned?: boolean;
  url: string;
  token: string;
  hostToolsOnly: boolean;
  sharedWorkspace?: Pick<DeviceHostedSession, 'workingDir' | 'platform' | 'shell' | 'projectContext'> & { isGitRepo?: boolean };
  mcpName?: string;
  storageDirectory?: string;
}

export const TASK_SYSTEM_PROMPT = Symbol('cindy.task-system-prompt');
export interface HostSessionSkill { name: string; description: string; path: string; filePath: string; pluginRoot: string }

export interface RemoteRuntimeAxes {
  effort: Effort | null;
  fastMode: boolean | 'ultrafast';
}

export interface AppliedRemoteRuntimeSelection extends RemoteRuntimeAxes {
  model: string;
}

export type ModelCompactionPolicy =
  | { mode: 'native' }
  | { mode: 'pct'; pct: number };

export interface StartSessionOptions {
  confirmHostedRuntimeSelection?: true;
  requireRemoteRuntimeSelection?: true;
  remoteRuntimeWireModelId?: string;
  readonly [TASK_SYSTEM_PROMPT]?: string;
  [NATIVE_SUBSCRIPTION_ACCOUNT]?: NativeSubscriptionAccount;
  [LOCAL_AGENT_CLIENT]?: LocalAgentClient;
  sessionId?: string;
  sessionInstanceId?: string;
  isNewMakerTask?: () => Promise<boolean>;
  startupSignal?: AbortSignal;
  workingDir: string;
  workspaceKind?: WorkspaceKind;
  projectDir?: string | null;
  remoteHostId?: string;
  deviceHosted?: DeviceHostedSession;
  model: string;
  contextWindowBudget?: number;
  compactionPolicy?: ModelCompactionPolicy;
  subscriptionReservePercent?: number;
  providerId?: string | null;
  effort?: Effort;
  fastMode?: boolean | 'ultrafast';
  fastModePolicy?: import('./shared/fast-mode-policy.js').FastModePolicy;
  getPriceVariant?: () => 'standard' | 'priority';
  resolveUsagePriceVariant?: (usage: {
    threadId?: string;
    inputTokens: number;
    outputTokens: number;
    cacheReadTokens: number;
  }) =>
    | 'standard'
    | 'priority'
    | { priceVariant?: 'standard' | 'priority'; model?: string; requestedAt?: number }
    | undefined;
  resolveRequestStartedAt?: (messageId: string) => number | undefined;
  thinkingEnabled?: boolean;
  userPrompt?: string;
  pluginEngineBriefing?: string;
  bindPluginEngineOrcaDiscoveryBriefing?: (
    opened: { nativeId: string; fresh: boolean; hasOrca: boolean },
  ) => (() => { text: string; onSent: () => void } | undefined) | undefined;
  readPluginEngineRoleBriefing?: () => { text: string; onSent: () => void } | undefined;
  pluginEngineTrustedCaller?: boolean;
  botProfilePrompt?: string;
  botProfileContextPrompt?: string;
  botUserProfilePrompt?: string;
  botRuntimeProfile?: BotRuntimeProfile;
  hostSkills?: HostSessionSkill[];
  makerMemoryEnabled?: boolean;
  makerMemoryScopeKey?: string;
  makerMemorySwitchOwned?: boolean;
  makerMemoryIndexSnapshot?: string;
  makerMemoryProjectDir?: string;
  ghostRosterSnapshot?: string;
  reviewMode?: true;
  readOnlyTools?: true;
  restoreWorktreeTools?: true;
  imProjectQuery?: {
    requested: boolean;
    allowGroupHistory?: boolean;
    imLazyWorktree?: boolean;
    snapshot?: {
      commit: string;
      activated?: boolean;
      isOwnerTurn?(): boolean;
      captureFullAccess?(sessionId: string, sessionInstanceId: string): (() => boolean) | undefined;
      read(operation: string, args: Record<string, unknown>): Promise<string>;
      document?(args: Record<string, unknown>, current: () => boolean): Promise<string>;
      acquireCheckoutLock?(signal: AbortSignal): Promise<() => void>;
      activate(signal: AbortSignal): Promise<void>;
    };
    invoke?: (config: unknown, tool: string, input: Record<string, unknown>, isCurrent: () => boolean) => Promise<string>;
  };
  reviewReadPaths?: string[];
  permissionMode?: PermissionMode;
  planMode?: boolean;
  displayReasoning?: ReasoningDisplay;
  resumeSessionId?: string;
  onInvalidResumeSession?: (expectedSdkSessionId: string) => Promise<boolean>;
  codexHistoryHasProductPrompt?: boolean;
  extraDirs?: string[];
  [LIBRARY_READ_ROOT]?: string | null;
  writableDirs?: string[];
  vendorOptions?: Record<string, unknown>;
}

export const MAIN_OWNED_SEND_CONTEXT = Symbol('cindy.main-owned-send-context');
export const ASYNC_QUESTION_ANSWER = Symbol('cindy.async-question-answer');
export const SUPERSEDE_ASYNC_QUESTIONS = Symbol('cindy.supersede-async-questions');

export const AUTO_REVIEW_SOURCE_CONTENT = Symbol('cindy.auto-review-source-content');

export const AUTO_REVIEW_USER_INTENT = Symbol('cindy.auto-review-user-intent');
export const REPORT_UNKNOWN_TURN_OUTCOME = Symbol.for('cindy.report-unknown-turn-outcome');

export const AUTO_REVIEW_DELEGATED_CONTINUATION = Symbol('autoReviewDelegatedContinuation');

export const INHERITED_CAPABILITY_SELECTION = Symbol('cindy.inherited-capability-selection');

export const PINNED_SKILL_INVOCATION = Symbol('cindy.pinned-skill-invocation');

export interface PinnedSkillInvocation {
  readonly name: string;
  readonly path: string;
}

export interface MainOwnedSendContext {
  readonly origin: TurnPermissionOrigin;
  readonly rawChannelText?: string;
  readonly autoReviewReferences?: AutoReviewUserReferences;
}

export const PI_CACHE_RECOVERY_EXPECTATION = Symbol('pi-cache-recovery-expectation');

export { assembleSystemPromptSections, type SystemPromptSection } from './shared/system-prompt-sections.js';
export const MODEL_REQUEST_CONTROL = Symbol('cindy.model-request-control');
export interface ModelRequestRoute {
  model: string;
  providerId: string;
  effort?: string;
  fastMode?: boolean | 'ultrafast';
}
export interface ModelRequestInput extends ModelRequestRoute {
  phase: 'select' | 'payload';
  requestIdentity?: import('./shared/tool-lifecycle.js').ModelRequestIdentity;
  request?: Record<string, unknown>;
  retained?: Array<{ token: string; chars: number; preview: string; file?: string }>;
  failure?: 'request-too-large';
}
export type ModelRequestControl = (input: ModelRequestInput) => Promise<{
  skip?: true;
  degraded?: true;
  route?: ModelRequestRoute;
  request?: Record<string, unknown>;
}>;

export const REVIEW_LIVE_DELIVERY = Symbol('reviewLiveDelivery');

export interface SendOptions {
  readonly [REVIEW_LIVE_DELIVERY]?: {
    readonly threadId: string;
    check(): void;
    received(turnId: string): void;
  };
  readonly [MODEL_REQUEST_CONTROL]?: ModelRequestControl;
  readonly [PI_CACHE_RECOVERY_EXPECTATION]?: import('./pi/cache-compatibility.js').PiCacheCompatibility;
  readonly [ASYNC_QUESTION_ANSWER]?: true;
  readonly [SUPERSEDE_ASYNC_QUESTIONS]?: true;
  readonly [AUTO_REVIEW_SOURCE_CONTENT]?: UserMessage['content'];
  readonly [AUTO_REVIEW_USER_INTENT]?: AutoReviewUserIntent;
  readonly [REPORT_UNKNOWN_TURN_OUTCOME]?: true;
  readonly [AUTO_REVIEW_DELEGATED_CONTINUATION]?: true;
  readonly [INHERITED_CAPABILITY_SELECTION]?: string;
  readonly [PINNED_SKILL_INVOCATION]?: PinnedSkillInvocation;
  readonly [MAIN_OWNED_SEND_CONTEXT]?: MainOwnedSendContext;
  logTitle?: string;
  messageUuid?: string;
  onTranscriptUserEntry?: (entryId: string) => void | Promise<void>;
  retryTranscriptUserEntryId?: string;
  userName?: string;
  planMode?: boolean;
  preservePlanMode?: boolean;
  throwOnStartFailure?: boolean;
  signal?: AbortSignal;
  origin?: SendOrigin;
  turnAttemptToken?: number;
  turnPermissionPolicy?: TurnPermissionPolicy;
  toolsDisabled?: boolean;
  executionActor?: ExecutionActor;
}

export type TurnPermissionOrigin =
  | { kind: 'desktop' }
  | {
      kind: 'im';
      channel: 'feishu' | 'discord' | 'slack' | 'wechat' | 'telegram' | 'dingtalk' | 'wecom' | 'imessage' | 'cindy';
      taskId?: string;
    }
  | { kind: 'scheduler' }
  | { kind: 'hook'; source: string };

export interface TurnPermissionPolicy {
  readonly autoReviewContext?: AutoReviewRequest['authorizationContext'];
  readonly origin: TurnPermissionOrigin;
  readonly confirmationSurface: 'desktop' | 'channel';
  readonly confirmationTimeoutMs?: number;
  readonly onInteractionStateChange?: (
    state: 'waiting' | 'resolved' | 'cancelled',
  ) => void;
  forceConfirmToolCall(toolName: string, input: unknown): boolean;
}

export class TurnPermissionPolicyUnsupportedError extends Error {
  readonly code = 'TURN_PERMISSION_POLICY_UNSUPPORTED';

  constructor(
    readonly agentKind: EngineKind,
    readonly permissionMode: PermissionMode,
  ) {
    super(
      `Turn permission policy is not supported by ${agentKind} in permission mode ${permissionMode}`,
    );
    this.name = 'TurnPermissionPolicyUnsupportedError';
  }
}

export interface BackgroundTaskSnapshot {
  taskId: string;
  taskType?: string;
  backgroundCommandKind?: 'work' | 'service';
  toolUseId?: string;
  title?: string;
  provider?: 'pi' | 'claude-code';
  outputFile?: string;
}

export type TurnContinuationState = 'awaiting' | 'active' | 'cancelled';

export type TurnContinuationCancellationReason =
  | 'all_wake_tasks_stopped'
  | 'bridge_aborted'
  | 'graceful_stop'
  | 'user_stop'
  | 'wake_contract_unfulfilled';

export function safeTurnContinuationCancellationReason(
  reason: unknown,
): TurnContinuationCancellationReason | undefined {
  switch (reason) {
    case 'all_wake_tasks_stopped':
    case 'bridge_aborted':
    case 'graceful_stop':
    case 'user_stop':
    case 'wake_contract_unfulfilled':
      return reason;
    default:
      return undefined;
  }
}

export type AgentSessionTeardownReason = 'navigation' | 'account-boundary' | 'app-quit';

export interface AgentSessionTeardownOptions {
  readonly reason: AgentSessionTeardownReason;
}

export interface CodexContextWindowInfo {
  contextWindow: number;
  usableContextWindow: number;
  autoCompactTokenLimit: number;
  modelMaxContextWindow: number | null;
  source: 'runtime' | 'config';
  fallbackModel: boolean;
  pendingApply?: boolean;
}

export interface PiModelSwitchPreview {
  action: 'hot' | 'refresh' | 'rebuild' | 'unavailable';
  targetContextWindow: number | null;
  windowVerified: boolean;
  modelNotOffered?: true;
  reason?: string;
}

export type AgentMcpServerToolsState =
  | 'connected'
  | 'no-tools'
  | 'not-mounted'
  | 'failed'
  | 'needs-auth'
  | 'pending'
  | 'disabled';

export interface AgentMcpServerToolsReport {
  state: AgentMcpServerToolsState;
  tools: Array<{ name: string; description?: string; inputSchema?: Record<string, unknown> }>;
}

export interface ExtraDirsUpdateOptions {
  rollback?: true;
  assertCurrent?(): void;
}

export type AgentMcpSyncResult =
  | { status: 'unchanged' }
  | { status: 'synced'; added: readonly string[]; removed: readonly string[]; updated?: readonly string[] }
  | { status: 'requires-recycle' }
  | { status: 'unsupported' };

export interface AgentSessionHandle {
  revalidateCodexAccountReadRetry?(identity: CodexAccountReadRetryIdentity): Promise<() => void>;
  setSubscriptionTurnGuard?(admit: () => AbortSignal | undefined): void;
  guardRemoteRunForArchive?(runId: string, phase: 'check' | 'seal'): boolean;
  readonly appliedHostedStartupSelection?: AppliedRemoteRuntimeSelection;
  applyHostedRuntimeSelection?(
    model: string, options: RemoteRuntimeAxes & { providerId: string },
  ): Promise<AppliedRemoteRuntimeSelection>;
  hasReclaimedSharedRun?(): boolean;
  readonly disabledSkillPaths?: readonly string[];
  getCodexContextWindowInfo?(): Promise<CodexContextWindowInfo | null>;
  readMcpServerTools?(serverName: string): Promise<AgentMcpServerToolsReport | null>;
  callNativeToolCatalog?(method: string, args: unknown[]): Promise<unknown>;
  syncMcpServers?(opts?: { signal?: AbortSignal }): Promise<AgentMcpSyncResult>;
  readonly id: string;
  readonly requestSessionId?: string;
  readonly agentKind: EngineKind;
  readonly negotiatedCapabilities?: Capabilities;
  onCapabilitiesChange?(listener: (capabilities: Capabilities) => void): () => void;
  readonly model: string;
  getProviderId?(): string | null;
  onModelRouteReconciled?(
    listener: (route: { model: string; providerId: string | null }) => void,
  ): () => void;
  getRuntimeCapabilities?(): PiRuntimeCapabilityManifest | undefined;
  getPluginEngineCommandNames?(): readonly string[];
  hasAcceptedMcpServer?(name: string): boolean;
  retryFailedRuntimeCapabilityCapture?(): void;
  onRuntimeCapabilitiesChange?(
    listener: (manifest: PiRuntimeCapabilityManifest | undefined) => void,
  ): () => void;
  readonly codexProxyActive?: boolean;
  readonly appliedClaudeToolSearch?: string;
  readonly codexHostKey?: string;
  readonly codexThreadModelProviderId?: string;
  readonly codexThreadMayHaveRollout?: boolean;
  readonly codexCindyRemoteCompactionCompatible?: boolean;
  readonly codexProductPromptDelivery?: {
    readonly threadId: string;
    readonly historyHasProductPrompt: boolean;
  };

  send(message: UserMessage, opts?: SendOptions): Promise<void>;

  validateSendOptions?(opts: SendOptions): void;

  steer(message: UserMessage, opts?: SendOptions): Promise<void>;

  abort(): Promise<void>;

  wasStopRejected?(): boolean;

  requestGracefulStop?(opts?: { signal?: AbortSignal }): Promise<void>;

  getCurrentTurnId?(): string | null;

  stopBackgroundTask?(taskId: string): Promise<void>;

  resumeBackgroundTask?(taskId: string, message: string, childId?: string,
    assertWriteAuthority?: () => void): Promise<void>;

  listBackgroundTasks?(): BackgroundTaskSnapshot[];

  findBackgroundTaskOutputFile?(taskId: string): string | undefined;

  countPendingWakeContinuations?(): number;

  isAwaitingBackgroundTasks?(): boolean;

  hasPendingHostOperation?(): boolean;

  hasLiveBackgroundWork?(): Promise<boolean>;

  hasActiveBackgroundWork?(): boolean;

  canResumeAfterClose?(): boolean;

  isRuntimeRefreshRequested?(): boolean;

  onRuntimeRefreshRequest?(listener: () => void): () => void;

  beginTurnContinuationWait?(continuationId?: number): TurnContinuationState | null;

  onTurnContinuationChange?(
    listener: (continuationId: number, state: TurnContinuationState, reason?: TurnContinuationCancellationReason) => void,
  ): () => void;

  getTurnContinuationCancellationReason?(continuationId: number): TurnContinuationCancellationReason | undefined;

  close(opts?: AgentSessionTeardownOptions): Promise<void>;

  detach?(opts?: AgentSessionTeardownOptions): Promise<void>;

  events(): AsyncIterable<AgentEvent>;

  getCloseDiagnostics?(): Record<string, string | number | boolean | null> | undefined;

  readCurrentContext?(): {
    routeGeneration: string;
    sample?: { usedTokens: number; sampledAt: number; contextWindow?: number };
  };
  getUsageSnapshot(): UsageSnapshot;
  getPendingTurnUsage?(): Record<string, unknown> | undefined;
  isCompactingDeliveredReply?(): boolean;

  isCompacting?(): boolean;

  getContextUsage?(): Promise<ContextUsageData>;

  setInteractionResolver(resolver: InteractionResolver): void;

  reviewAutoPermissionAction?(action: ReviewableAction): Promise<AutoReviewDecision>;

  getAutoReviewOwner?(): 'native' | 'cindy';

  setModel?(
    model: string,
    opts?: {
      providerId?: string | null;
      effort?: Effort;
      remoteRuntimeAxes?: RemoteRuntimeAxes;
      remoteRuntimeWireModelId?: string;
      assertScheduledModelCurrent?: () => void;
      thinkingEnabled?: boolean;
      contextWindowBudget?: number | null;
      compactionPolicy?: ModelCompactionPolicy | null;
    },
  ): Promise<void>;

  previewModelSwitch?(
    model: string,
    opts?: { providerId?: string | null; contextWindowBudget?: number | null; compactionPolicy?: ModelCompactionPolicy | null },
  ): Promise<PiModelSwitchPreview>;

  requiresModelSwitchRebuild?(
    model: string,
    opts?: { providerId?: string | null; remoteRuntimeAxes?: RemoteRuntimeAxes; contextWindowBudget?: number | null; compactionPolicy?: ModelCompactionPolicy | null },
  ): boolean | Promise<boolean>;

  setEffort?(effort: Effort): Promise<void>;

  setPermissionMode?(mode: PermissionMode): Promise<void>;

  useCindyAutoReviewFallback?(): Promise<void>;

  setPlanMode?(enabled: boolean): Promise<void>;

  getPlanMode?(): boolean | null;

  getExecutionPlanMode?(): boolean | null;

  exportSessionHtml?(outputPath?: string): Promise<string>;

  compactSession?(instructions?: string, beforeDispatch?: () => Promise<void>, reading?: ManualCompactReading): Promise<ManualCompactResult>;

  getActiveBranchUserEntryIds?(): Promise<string[]>;
  getActiveNativeTurns?(): Promise<ActiveNativeTurn[]>;

  getSessionTree?(): Promise<SessionTreeSnapshot>;
  readonly navigationDispatchGuard?: boolean;
  navigateSessionTree?(
    entryId: string,
    options?: NavigateSessionTreeOptions,
    beforeDispatch?: () => void,
  ): Promise<NavigateSessionTreeResult>;

  setFastMode?(enabled: boolean | 'ultrafast'): Promise<void>;
  setThinkingEnabled?(enabled: boolean): Promise<void>;

  setExtraDirs?(
    dirs: string[],
    libraryRoot?: string | null,
    remote?: { hostId: string; directories: string[] },
    options?: ExtraDirsUpdateOptions,
  ): Promise<void>;

  requiresRuntimeRecycleForExtraDirs?(): boolean;

  setWritableDirs?(dirs: string[], remote?: { hostId: string; directories: string[] }): Promise<void>;

  setVendorOptions?(patch: Record<string, unknown>): Promise<void>;

  getFastMode?(): boolean | 'ultrafast';
  getEffort?(): Effort | null;
  getEffectiveEffort?(): Effort | null;

  previewRewindFiles?(userUuid: string): Promise<RewindFilesResult>;

  readonly finalDispatchGuard?: boolean;
  commitRewindFiles?(
    userUuid: string,
    priorAssistantUuid: string,
    opts?: RewindCommitOptions,
    beforeDispatch?: () => void,
  ): Promise<undefined | RewindCommitResult>;

  isTurnRunning?(): boolean;
  hasProjectResourceDrift?(): boolean;
  isPreparingUserTurn?(): boolean;
}

export abstract class BaseAgent {
  abstract readonly kind: EngineKind;
  abstract readonly capabilities: Capabilities;

  private savedMemoryOverride: boolean | undefined;
  protected get memoryOverride(): boolean | undefined {
    return this.deps.runtimeConfig.readNativeMemoryEnabled?.() ?? this.savedMemoryOverride;
  }
  protected set memoryOverride(enabled: boolean | undefined) {
    this.savedMemoryOverride = enabled;
  }

  constructor(protected deps: AgentDeps) {
    if (!Object.getOwnPropertyDescriptor(deps, 'binaryPath')?.get && !deps.binaryPath) {
      throw new Error(
        `${this.constructor.name}: binaryPath is required at construction (host must provision binary before instantiating agent)`,
      );
    }
    this.memoryOverride = deps.runtimeConfig.memoryEnabled;
  }

  protected buildCapabilities(base: Capabilities): Capabilities {
    const additions = this.deps.capabilityAdditions;
    return {
      ...base,
      availableModels: this.mergeCapabilityList(
        'availableModels',
        base.availableModels,
        additions?.availableModels,
      ),
      effortLevels: this.mergeCapabilityList(
        'effortLevels',
        base.effortLevels,
        additions?.effortLevels,
      ),
    };
  }

  private mergeCapabilityList<T extends { id: string }>(
    listName: 'availableModels' | 'effortLevels',
    builtIn: readonly T[],
    additions: readonly T[] | undefined,
  ): T[] {
    const merged = [...builtIn];
    if (!additions || additions.length === 0) return merged;

    const ids = new Set(merged.map((item) => item.id));
    for (const item of additions) {
      if (ids.has(item.id)) {
        this.deps.logger.warn('capability addition ignored duplicate id', {
          agentKind: this.kind,
          listName,
          id: item.id,
        });
        continue;
      }
      ids.add(item.id);
      merged.push(item);
    }
    return merged;
  }

  protected createSessionPermissionUpdates(
    fields: Record<string, unknown> = {},
  ): SessionPermissionUpdate[] {
    return [createSessionPermissionUpdate(fields)];
  }

  protected normalizeSessionPermissionSuggestions(
    suggestions?: readonly unknown[] | null,
  ): SessionPermissionUpdate[] | undefined {
    const updates = coerceSessionPermissionUpdates(suggestions);
    return updates.length > 0 ? updates : undefined;
  }

  protected permissionDecisionRequestsSessionApproval(
    decision: Extract<InteractionDecision, { kind: 'permission' }>,
  ): boolean {
    return hasSessionPermissionUpdates(decision);
  }

  abstract startSession(opts: StartSessionOptions): Promise<AgentSessionHandle>;

  listAgentCommands(): AgentBuiltinCommand[] {
    return [];
  }

  async filterActiveSkillCommands(result: ListAgentSkillsResult, remoteHostId?: string, snapshot?: readonly string[], current?: readonly string[]): Promise<ListAgentSkillsResult> {
    const disabled = remoteHostId ? [] : snapshot ?? current ?? await this.deps.getDisabledSkillPaths?.() ?? [];
    if (disabled.length === 0) return result;
    return { ...result, skills: await filterDisabledSkillEntries(result.skills, disabled, snapshot) };
  }

  listNativeSessions?(input: ListNativeSessionsInput): Promise<AcpNativeSessionList>;
  attachNativeSession?(input: AttachNativeSessionInput): Promise<AcpAttachedNativeSession>;

  async listAgentSkills(opts: ListAgentSkillsOptions): Promise<ListAgentSkillsResult> {
    void opts;
    return { skills: [] };
  }

  async listRuntimeSkills(opts: ListRuntimeSkillsOptions): Promise<ListAgentSkillsResult> {
    return this.listAgentSkills(opts);
  }

  async scanAtResources(opts: ScanAtResourcesOptions): Promise<ScanAtResourcesResult> {
    return scanWorkspaceFileResources(opts.workingDir, opts.cap, { query: opts.query, signal: opts.signal });
  }

  async listCustomizations(opts: ListCustomizationsOptions): Promise<ListCustomizationsResult> {
    void opts;
    return { items: [], errors: [] };
  }

  async oneShot(prompt: string, opts?: OneShotOptions): Promise<string> {
    void prompt; void opts;
    return this.throwNotSupported('oneShot', 'not-implemented');
  }

  async forkSdkSession(opts: ForkSdkSessionOptions): Promise<ForkSdkSessionResult> {
    void opts;
    return this.throwNotSupported('forkSdkSession', 'sdk-missing');
  }

  async requiresCodexThreadHostTransfer(
    opts: Pick<StartSessionOptions, 'sessionId' | 'model' | 'providerId' | 'reviewMode' | 'remoteHostId' | typeof NATIVE_SUBSCRIPTION_ACCOUNT>
      & { threadId: string },
  ): Promise<boolean> {
    void opts;
    return false;
  }

  getAuthState(options?: AuthAdapterOptions) {
    const { auth } = this.deps;
    return auth.peekState ? auth.peekState(options) : auth.getState(options);
  }

  triggerLogin(opts?: AuthLoginOptions) {
    return this.deps.auth.triggerLogin(opts);
  }

  logout() {
    return this.deps.auth.logout();
  }

  async refreshLocalModels(_options?: RefreshLocalModelsOptions): Promise<boolean> {
    return false;
  }

  async readAccountRateLimits(_providerId?: string): Promise<AccountRateLimitsResponse> {
    return this.throwNotSupported('account:rate-limits:read', 'not-implemented');
  }

  async consumeAccountRateLimitResetCredit(
    params: ConsumeAccountRateLimitResetCreditParams,
    _providerId?: string,
  ): Promise<ConsumeAccountRateLimitResetCreditResponse> {
    void params;
    return this.throwNotSupported('account:rate-limit-reset:consume', 'not-implemented');
  }

  cancelLogin(): void {
    this.deps.auth.cancelLogin?.();
  }

  getBinaryPath(): string {
    return this.deps.binaryPath;
  }

  async getMemoryStatus(): Promise<MemoryStatus> {
    return this.throwNotSupported('memory:get', 'not-implemented');
  }

  async setMemory(enabled: boolean): Promise<MemorySetResult> {
    void enabled;
    return this.throwNotSupported('memory:set', 'not-implemented');
  }

  async resetMemory(_assertCurrent?: () => void): Promise<MemoryResetResult> {
    return this.throwNotSupported('memory:reset', 'not-implemented');
  }

  async dispose(): Promise<void> {
  }

  protected throwNotSupported(capability: string, reason: 'sdk-missing' | 'not-implemented' | 'platform-limited' = 'sdk-missing', upstreamRef?: string): never {
    throw new NotSupportedError(capability, { supported: false, reason, upstreamRef });
  }
}

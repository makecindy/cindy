import { closingCommandHandoff, retryHeldCommands, type SharedCommandHandoff } from './sharedBackgroundHandoff.js';
import { isOrcaWorkerVendorOptions } from '@cindy/maker-shared/session-identity';
import { readModelGroupReserveForDispatch } from '../../model-groups/sessionBindings.js';
import type { ProviderGroupBinding } from '../../provider-group/bindings.js';
import type { RemoteRunEndedClaim, RemoteRunReadPosition } from './readRecovery';
import type { RemoteEventProjection } from './eventProjection';
import { claudeSubscriptionUnavailableReason, isClaudeSubscriptionStartupRejection } from '../subscriptionAccountRejection';
import { PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE } from '../../plugin-engine-accounts/accountSelectionFailure.js';
import { PluginGroupStartNotDispatchedError } from '../../provider-group/pluginGroupStartFailure.js';
import { createCompanyReportingRenewal } from './companyReportingRenewal.js';
import { companyExecutionReporting } from '../../usage/companyTokenFacts.js';
import { createAttachmentPreservationReceiver } from '../attachmentPreservation.js';
import type { PreserveAttachmentBatch } from '../../maker-host/attachmentPreservation.js';
import { localCommandThreadCapEnv } from '../../maker-host/toolchain-thread-cap.js';
import type { AdmitCommand } from '../../maker-host/command-admission.js';
import { admitThroughSharedGate } from '../../maker-host/shared-command-gate.js';
import { currentSessionCreationSignal } from '../../localDb/sessionRuntimeCleanup.js';
import { readRemoteProviderGroupUsageLimit, REMOTE_AGENT_CLOSED_REASON } from '../../provider-group/failurePolicy.js';
import { trackTaskExecutionProcess } from '../../process-monitor/codex-process-registry.js';
import type { ChildProcess } from 'node:child_process';
import os from 'node:os';
import path from 'node:path';
import { AsyncLocalStorage } from 'node:async_hooks';
import { isRecoveryArchiveRunId } from '../archiveIdentity.js';

import {
  REMOTE_AGENT_GROUP_SWITCH_STATE_KEY,
  REMOTE_AGENT_PLUGIN_ENGINE_KIND,
  REMOTE_AGENT_RELAY_KEY_PATTERN,
  remoteAgentErrorCode,
  type RemoteAgentCaps,
  type RemoteAgentEngineKind,
  type RemoteAgentKind,
  type RemoteAgentMethod,
  type RemoteAgentReply,
  type RemoteAgentReverseRequest,
  type RemoteAgentStreamItem,
} from '@cindy/device-link';
import type { AgentEvent, AgentSessionHandle, Effort, PluginEngineBriefingSkill, StartSessionOptions } from '@cindy/maker-core';
import {
  AgentStartupCleanupPendingError,
  AgentStartupResourcesReleasedError,
  AgentStartupStoppedError,
  createAcpMcpResultBackfiller,
  expandPluginEngineSkillInvocation,
  isolatedBotProfile,
  LOCAL_AGENT_CLIENT,
} from '@cindy/maker-core';
import { ANTIGRAVITY_MCP_CLIENT_NAME, isAntigravityProviderId } from '@cindy/maker-shared/branding';
import { LATEST_PROTOCOL_VERSION, SUPPORTED_PROTOCOL_VERSIONS } from '@modelcontextprotocol/sdk/types.js';
import { withTransientRemoteRetry } from '@cindy/maker-shared/device-link-contract';
import { ACP_SIGN_IN_REQUIRED_MESSAGE } from '@cindy/maker-shared/error-redaction';

import {
  PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL,
  PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE,
  type SharedProviderCredentialTrustInfo,
} from '../../../shared/providerShareCredentialConsent';
import { credentialGrantPermission, type CredentialGrantRecord } from '../executor/credentialGrants';
import { applyPersonalFileCache } from '../personalFileCache';
import { RemoteExecutor, type ExecutorCaptureHooks, type ExecutorTaskMedia } from '../executor/executor';
import type { PdfTextExtractor } from '../executor/files';
import { ExecutorGate, executorGateModeFor, type ExecutorAction } from '../executor/gate';
import { GitCredentialHistory } from '../executor/gitCredentials';
import { resolveExecutorShell, type LocalBackgroundJobReconnectSummary } from '../executor/shell';
import type { GuardedFetch } from '../executor/webFetch';
import { ExecutorWorkspace, projectPathText, realPathOrAncestor, type ExecutorPathAlias } from '../executor/workspace';
import {
  createMcpHandshakeTracker,
  mcpHandshakeOutcome,
  isRemoteExecMcpUnreadyError,
  parseMcpHandshakeRequest,
  describeStartupMcpError,
  normalizedStartupMcpError,
  startupMcpErrorMessage,
  startupMcpFailureFields,
  unreadyStartupMcpServers,
} from '../execMcpHandshake';
import { MCP_PREWARM_PATH, prewarmedHandshakes, prewarmStartupMcp } from '../mcpStartupPrewarm';
import { CINDY_EXEC_MCP_SERVER, PROTOCOL_VERSIONS as EXEC_MCP_PROTOCOL_VERSIONS } from '../executor/ccMcp';
import { remoteAgentStartupTiming, type StartupPersonalCacheStats } from '../startupTiming';
import { RelaySwitchTrace, relaySwitchReason, type RelaySwitchLog } from '../relaySwitchLogging';
import { PROVIDER_GROUP_SWITCH_OFFER_TTL_MS } from '../../provider-group/guestSwitch';
import { isUnexpectedRelayClose, relayRunFailureOf } from '../host/groupRelay';
import type {
  RemoteAgentOpenPayload,
  RemoteAgentWireAncestorFile,
  RemoteAgentWireAncestorMarkers,
  RemoteAgentWireFile,
  RemoteAgentWireImportFile,
  RemoteAgentWirePersonal,
} from '../wire';
import { assertRemoteRuntimeSelectionReceipt, encodeStartOptions, MAX_ANCESTOR_LEVELS } from '../wire';
import { twinWorkspaceDir } from '../workspaceNames';
import { isRemoteRunLimitError, type PooledRemoteConnection, type RemoteConnectionPool } from './connectionPool';
import { ControllerPersonalFileCache } from './personalFileCache.js';
import { RemoteExecBackgroundNotifier, type RemoteExecBackgroundContinuation } from './backgroundJobWakeup';
import {
  createRemoteAgentHandle,
  localizeRemoteError,
  parseStartedInfo,
  type LocalConfirmation,
  type RemoteAgentHandleController,
  type RemoteAgentLink,
  type RemoteStartedInfo,
  type SharedReconnectSendEvidence,
} from './proxyHandle';
import type { ConfiguredHttpServer } from './execServerDiscovery';
import { httpServersForTask } from './execServerHttpServers';
import { ExecServerRelay } from './execServerRelay';
import type { ManagedSkillOverlay } from './managedSkillOverlay';
import { sharedModelRouter } from '../host/deviceShareTunnelCore.js';
import { createReverseHttpRouter, type LocalMcpTarget } from './router';
import { RemoteAgentPoller, RemoteAgentRemoteError, RemoteAgentRunClient, type RemoteAgentInvoke } from './runClient';
import type { RemoteSendHop } from '../sendDiagnostics';
import { isSharedTaskAuthorizationDenied } from './poller';

const stoppedReconnectOffers = new WeakMap<RemoteAgentRemoteError, () => void>();
const reconnectOfferCapture = new AsyncLocalStorage<{
  sessionId: string;
  evidence?: SharedReconnectSendEvidence;
  replacement?: boolean;
}>();

export function withSharedReconnectOfferCapture<T>(
  sessionId: string,
  send: () => Promise<T>,
  evidence?: SharedReconnectSendEvidence,
  replacement?: boolean,
): Promise<T> {
  return reconnectOfferCapture.run({ sessionId, evidence, replacement }, send);
}

const sharedReconnectQuotaProbe = new AsyncLocalStorage<{
  sessionId: string;
  rejected?: { offer?: () => void };
  assertCurrent?: () => void;
}>();

export async function probeSharedReconnectQuota(
  sessionId: string,
  start: () => Promise<unknown>,
  assertCurrent?: () => void,
): Promise<{ offer?: () => void } | undefined> {
  const probe: NonNullable<ReturnType<typeof sharedReconnectQuotaProbe.getStore>> = { sessionId, assertCurrent };
  assertCurrent?.();
  await sharedReconnectQuotaProbe.run(probe, start).catch(() => undefined);
  assertCurrent?.();
  return probe.rejected;
}

interface SharedReconnectHandoff {
  commands?: SharedCommandHandoff;
  signal?: AbortSignal;
  onOpened(nativeId: string | null): void;
  assertCurrent(): void;
  assertQuotaReopenOffer?(token: string | undefined): void;
}

const QUOTA_REOPEN_OPEN_MARGIN_MS = 15_000;

const reconnectHandoff = new AsyncLocalStorage<SharedReconnectHandoff & { sessionId: string }>();

export function withSharedReconnectHandoff<T>(
  sessionId: string,
  handoff: SharedReconnectHandoff,
  start: () => Promise<T>,
): Promise<T> {
  return reconnectHandoff.run({ sessionId, ...handoff }, start);
}

export function takeStoppedSharedReconnectOffer(error: unknown): (() => void) | undefined {
  if (!(error instanceof RemoteAgentRemoteError)) return undefined;
  const offer = stoppedReconnectOffers.get(error);
  stoppedReconnectOffers.delete(error);
  return offer;
}

export interface PreparedRemoteMcp {
  servers: Map<string, LocalMcpTarget>;
  customMcpServerNames?: ReadonlySet<string>;
  dispose(): void;
  closeSessionInstance?(): void;
  takeMcpToolResult?: import('@cindy/maker-core').TakeMcpToolResult;
}

export interface StartRemoteAgentDeps {
  commandShareId?: string;
  runtimeSelectionDeviceId?: string;
  readProviderGroupBinding?(sessionId: string): ProviderGroupBinding | null;
  attachmentPreservation?(sessionId: string): PreserveAttachmentBatch;
  attachmentStorageRoots?(sessionId: string): Record<string, string>;
  nativeHistoryBackup?: boolean;
  remoteRunRecovery?: boolean;
  requiredNativeSessionId?: string;
  onReadInterrupted?(runId: string, position: RemoteRunReadPosition, nativeId: string, projection: RemoteEventProjection): boolean;
  onRunEnded?(runId: string, nativeId: string): RemoteRunEndedClaim;
  onReadRestored?(runId: string): void;
  recoverSharedReconnect?: boolean;
  sendDiagnosticHop?: RemoteSendHop;
  startupSignal?: AbortSignal;
  assertStartupCurrent?(): void;
  onStartupOpenRequest?(): void;
  reconnectAuthorization?(isCurrent: () => boolean, options?: { force?: boolean }): Promise<void>;
  canRecoverAuthorization?(): boolean;
  onTaskGrantRenewable?(renewable: boolean): void;
  registerActiveTurnCheck?(check: () => boolean): void;
  readImageDeliveryEpoch?(sessionId: string): Promise<number>;
  invoke: RemoteAgentInvoke;
  poller?: RemoteAgentPoller;
  pool?: RemoteConnectionPool;
  personalFileCache?: ControllerPersonalFileCache;
  rgPath: string;
  commandLimits?(localEnv: NodeJS.ProcessEnv): Record<string, string>;
  admitCommand?: AdmitCommand;
  prepareMcp(input: { kind: RemoteAgentKind; opts: StartSessionOptions; vendorOptions: Record<string, unknown> }): Promise<PreparedRemoteMcp>;
  fetchMcp?: typeof fetch;
  capture?(input: { kind: RemoteAgentEngineKind; opts: StartSessionOptions }): ExecutorCaptureHooks | undefined;
  collectProjectFiles(workingDir: string): Promise<RemoteAgentWireFile[]>;
  collectAncestorFiles?(workingDir: string): Promise<RemoteAgentWireAncestorFile[]>;
  collectAncestorMarkers?(workingDir: string): Promise<RemoteAgentWireAncestorMarkers>;
  listPluginEngineSkills?: (ctx: { workingDir?: string }) => Promise<readonly PluginEngineBriefingSkill[]>;
  collectPersonal?(kind: RemoteAgentKind, projectFiles: readonly RemoteAgentWireFile[], agent?: {
    managedSkillDigests?: Readonly<Record<string, string>>;
  }): Promise<{
    personal: RemoteAgentWirePersonal;
    roots: Array<{ relative: string; local: string; managed?: true }>;
  }>;
  collectImports?(input: {
    workingDir: string;
    projectFiles: RemoteAgentWireFile[];
    ancestorFiles: RemoteAgentWireAncestorFile[];
    personal: RemoteAgentWirePersonal;
  }): Promise<RemoteAgentWireImportFile[]>;
  isGitRepo(workingDir: string): Promise<boolean>;
  extractPdfText?: PdfTextExtractor;
  readTaskMedia?(sessionId: string, url: string, signal?: AbortSignal): Promise<ExecutorTaskMedia>;
  ensureWorktreeReady?(sessionId: string, signal?: AbortSignal): Promise<void>;
  backgroundContinuation?: RemoteExecBackgroundContinuation;
  backgroundCommandWork?(sessionId: string, reporterId: string, working: boolean): void;
  onRemotePluginEngineReset?(sessionId: string): void;
  webFetch?: GuardedFetch;
  credentialConsent?: {
    description: string | ((ownerName?: string) => string);
    grant?: CredentialGrantRecord;
    skip?: () => boolean;
    trustInfo?: () => SharedProviderCredentialTrustInfo | null;
    trust?: () => Promise<void>;
  };
  mapEvent?: (kind: RemoteAgentKind) => ((event: AgentEvent) => AgentEvent) | undefined;
  codexPath?: () => string | undefined;
  groupAssigned?: boolean;
  groupSwitch?: { token?: string; trace?: RelaySwitchTrace; requireToken?: true; offer(token: string, trace?: RelaySwitchTrace): void; takeNewRound?(): boolean };
  relaySwitchLog?: RelaySwitchLog;
  newId(): string;
  log?: {
    debug?(message: string, meta?: Record<string, unknown>): void;
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

function isRemoteCacheMissError(error: unknown): boolean {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'REMOTE_AGENT_CACHE_MISS') return true;
  const message = error instanceof Error ? error.message : String(error ?? '');
  return message.includes('[REMOTE_AGENT_CACHE_MISS]');
}

function parentOf(value: string): string | null {
  const normalized = value.replace(/\\/g, '/').replace(/\/+$/, '');
  const index = normalized.lastIndexOf('/');
  if (index <= 0) return null;
  const parent = normalized.slice(0, index);
  return /^[A-Za-z]:$/.test(parent) ? null : parent;
}

export function takeGroupSwitchState(
  state: Record<string, unknown>,
  offer: ((token: string) => void) | undefined,
): Record<string, unknown> | null {
  if (!(REMOTE_AGENT_GROUP_SWITCH_STATE_KEY in state)) return state;
  const { [REMOTE_AGENT_GROUP_SWITCH_STATE_KEY]: token, ...rest } = state;
  if (typeof token === 'string' && REMOTE_AGENT_RELAY_KEY_PATTERN.test(token)) offer?.(token);
  return Object.keys(rest).length ? rest : null;
}

export function managedAliasSources(
  shadowDir: string,
  personalRoots: ReadonlyArray<{ relative: string; managed?: true }>,
): Set<string> {
  const shadow = shadowDir.replace(/[\\/]+$/, '');
  return new Set(personalRoots.filter((root) => root.managed).map((root) => `${shadow}/${root.relative}`));
}

function normalizedAliasKey(target: string, realPath: typeof path.posix | typeof path.win32): string {
  const resolved = realPath.resolve(target);
  const trimmed = resolved.replace(/[\\/]+$/, '');
  const normalized = trimmed || resolved;
  return realPath === path.win32 ? normalized.toLowerCase() : normalized;
}

function localAliasKeys(target: string, realPath: typeof path.posix | typeof path.win32): Set<string> {
  const keys = new Set<string>([normalizedAliasKey(target, realPath)]);
  if ((realPath === path.win32) === (process.platform === 'win32')) {
    keys.add(normalizedAliasKey(realPathOrAncestor(target), realPath));
  }
  return keys;
}

export function shadowAliases(
  started: { shadowDir: string; mirrorRoot?: string; previousMirrorRoots?: string[]; extraDirs?: string[]; writableDirs?: string[]; virtualWorkspace?: boolean },
  workingDir: string,
  personalRoots: ReadonlyArray<{ relative: string; local: string; managed?: true }>,
  directories?: { extraDirs: readonly string[]; writableDirs: readonly string[] },
): ExecutorPathAlias[] {
  if (!started.shadowDir) return [];
  const twin = started.virtualWorkspace && started.mirrorRoot ? twinWorkspaceDir(started.shadowDir, started.mirrorRoot) : null;
  const workspaces = [{ dir: started.shadowDir }, ...(twin ? [{ dir: twin, inbound: true as const }] : [])];
  const aliases: ExecutorPathAlias[] = workspaces.flatMap(({ dir, ...direction }) => personalRoots.map((root) => ({
    from: `${dir.replace(/[\\/]+$/, '')}/${root.relative}`,
    to: root.local,
    ...direction,
  })));
  if (started.virtualWorkspace && directories) {
    for (const key of ['extraDirs', 'writableDirs'] as const) {
      for (const [index, from] of (started[key] ?? []).entries()) {
        const to = directories[key][index];
        if (to) aliases.push({ from, to });
      }
    }
  }
  const realPath = /^[A-Za-z]:|^\\\\/.test(workingDir) ? path.win32 : path.posix;
  const sameLocalPlatform = (realPath === path.win32) === (process.platform === 'win32');
  const dedicatedAncestorKeys = new Set<string>();
  let dedicatedRootIsWorkspaceRoot = false;
  if (started.virtualWorkspace && started.mirrorRoot) {
    const native = /^[A-Za-z]:|^\\\\/.test(started.mirrorRoot) ? path.win32 : path.posix;
    for (const [name, target] of [['home', os.homedir()], ['tmp', os.tmpdir()]] as const) {
      const shortRoot = native.join(started.mirrorRoot, name);
      const targetKeys = sameLocalPlatform ? localAliasKeys(target, realPath) : new Set<string>();
      let workspaceAncestor: string | undefined;
      if (targetKeys.size > 0) {
        for (let ancestor = realPath.resolve(workingDir); ; ancestor = realPath.dirname(ancestor)) {
          if ([...localAliasKeys(ancestor, realPath)].some((key) => targetKeys.has(key))) {
            workspaceAncestor = ancestor;
            break;
          }
          const parent = realPath.dirname(ancestor);
          if (parent === ancestor) break;
        }
      }
      const isWorkspaceRoot = workspaceAncestor !== undefined && realPath.resolve(workspaceAncestor) === realPath.resolve(workingDir);
      if (isWorkspaceRoot) dedicatedRootIsWorkspaceRoot = true;
      const canonicalTarget = realPathOrAncestor(target);
      const canonicalKey = normalizedAliasKey(canonicalTarget, realPath);
      const targetKey = normalizedAliasKey(target, realPath);
      const workspaceAncestorKey = workspaceAncestor ? normalizedAliasKey(workspaceAncestor, realPath) : undefined;
      const linkedTarget = targetKey !== canonicalKey;
      const linkedAncestor = workspaceAncestorKey !== undefined && workspaceAncestorKey !== canonicalKey;
      const additional = native.join(started.mirrorRoot, 'additional');
      const addDirectoryEntry = (suffix: string, to: string) => {
        aliases.push({ from: native.join(additional, `${name}-${suffix}`), to, exact: true, inboundPrefix: true });
      };
      if (linkedTarget || linkedAncestor) aliases.push({ from: shortRoot, to: target, exact: true, inbound: true });
      if (workspaceAncestor && linkedAncestor) aliases.push({ from: shortRoot, to: workspaceAncestor });
      aliases.push({ from: shortRoot, to: canonicalTarget });
      if (linkedTarget) {
        if (targetKey !== workspaceAncestorKey) aliases.push({ from: shortRoot, to: target });
        addDirectoryEntry('real', canonicalTarget);
        addDirectoryEntry('entry', target);
      }
      if (workspaceAncestor && linkedAncestor && workspaceAncestorKey !== targetKey) {
        addDirectoryEntry(linkedTarget ? 'workspace-entry' : 'entry', workspaceAncestor);
      }
      for (const key of targetKeys) dedicatedAncestorKeys.add(key);
    }
  }
  const mirrorRoot = started.mirrorRoot?.replace(/\\/g, '/').replace(/\/+$/, '');
  if (!mirrorRoot) return [...aliases, { from: started.shadowDir, to: workingDir }];
  const workspaceContainer = started.virtualWorkspace ? `${mirrorRoot}/workspace` : null;
  for (const { dir, ...direction } of workspaces) {
    let shadow = dir;
    let real = workingDir;
    aliases.push({
      from: shadow,
      to: real,
      ...direction,
      ...(dedicatedRootIsWorkspaceRoot && realPath.resolve(real) === realPath.resolve(workingDir) ? { inbound: true as const } : {}),
    });
    for (;;) {
      const nextShadow = parentOf(shadow);
      const nextReal = realPath.dirname(real);
      if (!nextShadow || nextReal === real || realPath.dirname(nextReal) === nextReal
        || !nextShadow.startsWith(`${mirrorRoot}/`) || nextShadow === workspaceContainer) break;
      shadow = nextShadow;
      real = nextReal;
      const shadowedByDedicatedRoot = dedicatedAncestorKeys.size > 0
        && [...localAliasKeys(real, realPath)].some((key) => dedicatedAncestorKeys.has(key));
      aliases.push({ from: shadow, to: real, ...direction, ...(shadowedByDedicatedRoot ? { inbound: true as const } : {}) });
    }
  }
  if (started.virtualWorkspace && Array.isArray(started.previousMirrorRoots)) {
    const current = [...aliases];
    for (const previous of started.previousMirrorRoots) {
      if (typeof previous !== 'string') continue;
      const root = previous.replace(/\\/g, '/').replace(/\/+$/, '');
      if (!root || root === mirrorRoot) continue;
      for (const alias of current) {
        const from = alias.from.replace(/\\/g, '/');
        if (from.startsWith(`${mirrorRoot}/`)) aliases.push({ ...alias, from: root + from.slice(mirrorRoot.length), inbound: true });
      }
    }
  }
  return aliases;
}

const sharedGitCredentials = new GitCredentialHistory();

export function credentialConfirmation(
  action: ExecutorAction,
  description: string,
  trust?: { info: SharedProviderCredentialTrustInfo; onTrustShare: () => Promise<void> },
): LocalConfirmation {
  return confirmationFor(action, {
    description,
    metadata: {
      hostOwnedConfirmation: 'shared_provider_credential',
      ...(trust
        ? {
            sharedProviderOwnerName: trust.info.ownerName,
            ...(trust.info.providerLabel ? { sharedProviderLabel: trust.info.providerLabel } : {}),
          }
        : {}),
    },
    suggestions: trust
      ? [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL, PROVIDER_SHARE_CREDENTIAL_TRUST_SHARE]
      : [PROVIDER_SHARE_CREDENTIAL_SESSION_APPROVAL],
    ...(trust ? { onTrustShare: trust.onTrustShare } : {}),
  });
}

export function approvalConfirmation(action: ExecutorAction): LocalConfirmation {
  return confirmationFor(action, {
    metadata: { permissionScope: 'once' },
  });
}

export function catastrophicDeleteConfirmation(action: ExecutorAction, description: string): LocalConfirmation {
  return confirmationFor(action, {
    description,
    metadata: {
      permissionScope: 'once',
      hostOwnedConfirmation: 'catastrophic_delete',
    },
  });
}

function confirmationFor(
  action: ExecutorAction,
  base: Omit<LocalConfirmation, 'toolName' | 'input'>,
): LocalConfirmation {
  switch (action.kind) {
    case 'exec':
      return { ...base, toolName: 'Bash', input: { command: action.command, cwd: action.cwd } };
    case 'write':
      return { ...base, toolName: 'Write', input: { file_path: action.path } };
    case 'fetch':
      return { ...base, toolName: 'WebFetch', input: { url: action.url } };
    default:
      return action.scope === 'tree'
        ? { ...base, toolName: 'Grep', input: { path: action.path } }
        : { ...base, toolName: 'Read', input: { file_path: action.path } };
  }
}

function shellName(): string {
  if (process.platform === 'win32') return resolveExecutorShell().dialect;
  return (process.env.SHELL ?? '/bin/bash').split('/').pop() || 'bash';
}

export function hostRewritesResumeId(
  id: string,
  workspace: { workingDir: string; homeDir?: string; extraDirs: readonly string[]; writableDirs: readonly string[] },
): boolean {
  if (!path.posix.isAbsolute(id) && !path.win32.isAbsolute(id)) return false;
  const local = /^[A-Za-z]:|^\\\\/.test(workspace.workingDir) ? path.win32 : path.posix;
  const marker = '\u0000';
  const aliases: Array<{ from: string; to: string }> = [{ from: workspace.workingDir, to: marker }];
  if (workspace.homeDir) aliases.push({ from: workspace.homeDir, to: marker });
  let parent = workspace.workingDir;
  for (let up = 1; up <= MAX_ANCESTOR_LEVELS; up += 1) {
    const next = local.dirname(parent);
    if (next === parent) break;
    parent = next;
    aliases.push({ from: parent, to: marker });
  }
  for (const dir of [...workspace.extraDirs, ...workspace.writableDirs]) aliases.push({ from: dir, to: marker });
  return projectPathText(id, aliases) !== id;
}

function isNativeSessionId(id: unknown): id is string {
  return typeof id === 'string' && id.length > 0 && id !== '<pending>' && id !== '<failed>';
}

export function formatReconnectLocalBackgroundJobsNote(
  jobs: readonly LocalBackgroundJobReconnectSummary[],
): string | undefined {
  if (jobs.length === 0) return undefined;
  const items = jobs.map((job) => {
    if (job.status === 'running') return `${job.id} (running)`;
    if (job.status === 'timed_out') return `${job.id} (timed out)`;
    if (job.status === 'failed') return `${job.id} (failed to run)`;
    return job.exitCode !== null
      ? `${job.id} (completed, exit code ${job.exitCode})`
      : `${job.id} (completed)`;
  });
  return `[Note: The remote agent reconnected, but these controller-local cindy_exec background commands were not stopped: ${items.join(', ')}. Disregard any remote "server restart" notice for them and use BashOutput to inspect them.]`;
}

function isConfirmedRunEnd(reason: string, idleReclaimed?: boolean): boolean {
  return idleReclaimed === true || reason === 'ended' || reason === 'closed';
}

type LinkState = 'connecting' | 'connected' | 'releasing' | 'released' | 'closed';

const pendingStarts = new Map<string, Set<(reason?: Error) => void>>();

export function hasPendingRemoteStart(sessionId: string): boolean {
  return pendingStarts.has(sessionId);
}

export function cancelPendingRemoteStart(sessionId: string, reason?: Error): void {
  for (const cancel of [...pendingStarts.get(sessionId) ?? []]) cancel(reason);
}

export function registerPendingRemoteStart(sessionId: string, parent = currentSessionCreationSignal(sessionId)) {
  const controller = new AbortController();
  const abort = (reason = new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.')) => controller.abort(reason);
  const cancel = (reason?: Error) => abort(reason);
  const cancelParent = () => abort(parent?.reason);
  const cancels = pendingStarts.get(sessionId) ?? new Set<(reason?: Error) => void>();
  pendingStarts.set(sessionId, cancels);
  cancels.add(cancel);
  parent?.addEventListener('abort', cancelParent, { once: true });
  if (parent?.aborted) cancelParent();
  return {
    signal: controller.signal, abort,
    cancellationError(startup: Promise<AgentSessionHandle>): AgentStartupCleanupPendingError {
      const reason: unknown = controller.signal.reason;
      const whenStopped = startup.then(handle => handle.close({ reason: 'account-boundary' }), error => {
        if (error instanceof AgentStartupCleanupPendingError) return error.whenStopped;
        if (error instanceof AgentStartupResourcesReleasedError || error instanceof AgentStartupStoppedError) return;
        throw error;
      });
      void whenStopped.catch(() => undefined);
      return new AgentStartupCleanupPendingError(reason instanceof Error ? reason.message : String(reason), {
        cause: reason, whenStopped,
      });
    },
    dispose() {
      parent?.removeEventListener('abort', cancelParent);
      cancels.delete(cancel);
      if (!cancels.size && pendingStarts.get(sessionId) === cancels) pendingStarts.delete(sessionId);
    },
  };
}

export async function startRemoteAgentSession(
  kind: RemoteAgentEngineKind,
  opts: StartSessionOptions,
  deps: StartRemoteAgentDeps,
): Promise<AgentSessionHandle> {
  if (!opts.sessionId) throw new Error('remote agent sessions require a session id');
  const sessionId = opts.sessionId;
  const scopedHandoff = reconnectHandoff.getStore();
  const handoff = scopedHandoff?.sessionId === sessionId ? scopedHandoff : undefined;
  handoff?.assertCurrent();
  if (handoff && (!deps.recoverSharedReconnect || !deps.groupSwitch?.token || opts.resumeSessionId)) {
    throw new Error('The confirmed shared reconnect is no longer authorized');
  }
  const startupSignal = handoff?.signal && deps.startupSignal
    ? AbortSignal.any([handoff.signal, deps.startupSignal]) : handoff?.signal ?? deps.startupSignal;
  const abort = registerPendingRemoteStart(sessionId, startupSignal);
  const expired = () => new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
  let rejectCancelled!: (error: unknown) => void;
  const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
  let startup!: Promise<AgentSessionHandle>;
  const onCancelled = () => {
    rejectCancelled(abort.cancellationError(Promise.resolve().then(() => startup)));
  };
  abort.signal.addEventListener('abort', onCancelled, { once: true });
  const timing = remoteAgentStartupTiming(deps.log, { side: 'controller', kind, sessionId });
  let status: 'ok' | 'failed' = 'failed';
  try {
    if (abort.signal.aborted) throw new AgentStartupResourcesReleasedError(abort.signal.reason ?? expired());
    startup = prepareAndStartRemoteAgentSession(kind, opts, deps, abort.signal, timing).then(async handle => {
      if (abort.signal.aborted) {
        await handle.close({ reason: 'account-boundary' });
        throw new AgentStartupResourcesReleasedError(abort.signal.reason ?? expired());
      }
      return handle;
    });
    const handle = await Promise.race([startup, cancelled]);
    if (handoff) {
      try {
        abort.signal.throwIfAborted();
        deps.assertStartupCurrent?.();
        handoff.assertCurrent();
        handoff.onOpened(isNativeSessionId(handle.id) ? handle.id : null);
      } catch (error) {
        await handle.close({ reason: 'navigation' });
        throw error;
      }
    }
    status = 'ok';
    return handle;
  } finally {
    abort.signal.removeEventListener('abort', onCancelled);
    abort.dispose();
    timing.finish(status);
  }
}

async function prepareAndStartRemoteAgentSession(
  kind: RemoteAgentEngineKind,
  opts: StartSessionOptions,
  deps: StartRemoteAgentDeps,
  signal: AbortSignal,
  startupTiming: ReturnType<typeof remoteAgentStartupTiming>,
): Promise<AgentSessionHandle> {
  const applicationClient = opts[LOCAL_AGENT_CLIENT];
  const startupHandoff = reconnectHandoff.getStore();
  const assertQuotaReopenOffer = startupHandoff?.sessionId === opts.sessionId ? startupHandoff?.assertQuotaReopenOffer : undefined;
  const shared = opts.deviceHosted;
  if (shared && (applicationClient || deps.groupAssigned || deps.commandShareId || kind !== 'pi' && kind !== 'claude-code')) {
    throw Error('DEVICE_SHARE_CONFLICTING_EXECUTOR');
  }
  const forward = shared ? sharedModelRouter(shared, deps.runtimeSelectionDeviceId) : undefined;
  const hostToolsOnly = !!shared || applicationClient?.hostToolsOnly === true;
  const pluginEngine = kind === REMOTE_AGENT_PLUGIN_ENGINE_KIND;
  const builtinKind: RemoteAgentKind = pluginEngine ? 'pi' : kind;
  if (pluginEngine && applicationClient && (!hostToolsOnly || applicationClient.groupAssigned || deps.groupAssigned)) {
    throw new Error('[REMOTE_AGENT_UNSUPPORTED] Plugin engines require application tools only and a direct connection.');
  }
  let extraDirs = [...new Set(opts.extraDirs ?? [])];
  let writableDirs = [...new Set(opts.writableDirs ?? [])];
  const openedDirs = { extraDirs: [...(opts.extraDirs ?? [])], writableDirs: [...(opts.writableDirs ?? [])] };
  const workspace = new ExecutorWorkspace({ workingDir: opts.workingDir, extraDirs: [...extraDirs, ...writableDirs] });
  const applyDirs = () => workspace.setExtraDirs([...new Set([...extraDirs, ...writableDirs])]);
  let permissionMode = opts.permissionMode;
  let planMode = opts.planMode === true;
  let executionPlanMode = planMode;
  const readOnlyQuery = opts.readOnlyTools === true && !!opts.imProjectQuery
    && !opts.imProjectQuery.snapshot && !pluginEngine;
  const credentialConsent = deps.credentialConsent;
  const gate = new ExecutorGate(workspace, readOnlyQuery ? 'readonly' : executorGateModeFor(permissionMode, executionPlanMode), Date.now, {
    confirmCredentials: credentialConsent ? () => credentialConsent.skip?.() !== true : false,
  });
  const grant = credentialConsent?.grant;
  const grantPermission = () => credentialGrantPermission(permissionMode, executionPlanMode);
  if (grant?.restore(grantPermission())) gate.restoreCredentialsForSession();
  let controller: RemoteAgentHandleController | null = null;
  let providerId = opts.providerId;
  let backgroundNotifier = !hostToolsOnly && opts.sessionId && deps.backgroundContinuation
    ? new RemoteExecBackgroundNotifier({
        sessionId: opts.sessionId,
        continuation: deps.backgroundContinuation,
        newId: deps.newId,
        log: deps.log,
      })
    : undefined;
  const backgroundWorkReporterId = backgroundNotifier && deps.backgroundCommandWork ? deps.newId() : undefined;
  const reportBackgroundWork = backgroundWorkReporterId
    ? (workingCount: number) =>
        deps.backgroundCommandWork?.(opts.sessionId!, backgroundWorkReporterId, workingCount > 0)
    : undefined;
  const onLocalProcess = (child: ChildProcess) =>
    trackTaskExecutionProcess(child, kind === 'claude-code' ? 'claude' : kind, opts.sessionId!);
  const commandLimits = deps.commandLimits ?? localCommandThreadCapEnv;
  const admitCommand = deps.admitCommand ?? admitThroughSharedGate(`remote-${deps.newId()}`);
  const executor = new RemoteExecutor({
    onLocalProcess,
    get compactToolCatalog() { return pluginEngine && isAntigravityProviderId(providerId); },
    get allowVideoRead() { return pluginEngine && isAntigravityProviderId(providerId); },
    workspace,
    gate,
    rgPath: deps.rgPath,
    commandLimits,
    admitCommand,
    ...(readOnlyQuery ? { imProjectQuery: opts.imProjectQuery } : {}),
    capture: deps.capture?.({ kind, opts }),
    ...(opts.sessionId && deps.ensureWorktreeReady
      ? { beforeWorktreeAccess: (execSignal) => deps.ensureWorktreeReady!(opts.sessionId!, execSignal) }
      : {}),
    ...(backgroundNotifier
      ? {
          backgroundNotificationEpoch: () => backgroundNotifier!.currentEpoch(),
          onBackgroundJobExit: (event, startedEpoch) => backgroundNotifier!.onJobExited(event, startedEpoch),
          onBackgroundJobObserved: (id) => backgroundNotifier!.onJobObserved(id),
          ...(reportBackgroundWork ? { onBackgroundWorkChanged: reportBackgroundWork } : {}),
        }
      : {}),
    onBackgroundTaskUpdate: (update) => {
      const event: AgentEvent = {
        type: 'agent_task_update',
        ...(pluginEngine ? {} : { source: builtinKind }),
        data: {
          provider: 'claude-code',
          taskId: update.taskId,
          taskType: 'local_bash',
          backgroundCommandKind: update.backgroundCommandKind,
          status: update.status,
          title: update.title,
          description: update.command,
          ...(update.summary ? { summary: update.summary } : {}),
          outputFile: update.outputFile,
        },
      };
      if (!pendingCommands?.publishHeldUpdate(executor, event)) controller?.emitLocalEvent(event);
    },
    ...(deps.extractPdfText ? { extractPdfText: deps.extractPdfText } : {}),
    ...(pluginEngine && opts.sessionId && deps.readTaskMedia
      ? { readTaskMedia: (url, mediaSignal) => deps.readTaskMedia!(opts.sessionId!, url, mediaSignal) }
      : {}),
    ...(kind === 'claude-code' && deps.webFetch ? { webFetch: deps.webFetch } : {}),
    confirm: async (action, signal, credential, catastrophic) => {
      if (credentialConsent && credential) {
        const trustInfo = credentialConsent.trustInfo?.() ?? null;
        const description = typeof credentialConsent.description === 'function'
          ? credentialConsent.description(trustInfo?.ownerName)
          : credentialConsent.description;
        return controller?.confirm(
          credentialConfirmation(
            action,
            description,
            trustInfo && credentialConsent.trust
              ? { info: trustInfo, onTrustShare: credentialConsent.trust }
              : undefined,
          ),
          signal,
        ) ?? false;
      }
      if (catastrophic) {
        return controller?.confirm(
          catastrophicDeleteConfirmation(
            action,
            `Dangerous recursive delete targets protected path "${catastrophic.resolvedPath}" on this computer. Confirm before running.`,
          ),
          signal,
        ) ?? false;
      }
      return controller?.confirm(approvalConfirmation(action), signal) ?? false;
    },
    ...(credentialConsent
      ? {
          gitCredentials: sharedGitCredentials,
          ...(grant
            ? {
                credentialGrant: {
                  remember: () => grant.remember(grantPermission()),
                  forget: () => grant.forget(),
                  watch: (revoke: () => void) => grant.watch(revoke),
                },
              }
            : {}),
        }
      : {}),
  });
  const attachmentRoots = !hostToolsOnly ? deps.attachmentStorageRoots?.(opts.sessionId!) : undefined;
  const attachments = attachmentRoots && deps.attachmentPreservation
    ? createAttachmentPreservationReceiver(deps.attachmentPreservation(opts.sessionId!), async file => {
      const projected = workspace.toAgentPath(file);
      if (projected === file) throw new Error('Attachment path projection unavailable');
      return projected;
    }) : undefined;
  let preparedMcp: PreparedRemoteMcp | undefined;
  let executorDisposal: Promise<void> | undefined;
  let pendingCommands: SharedCommandHandoff | undefined;
  const disposePreparation = async (): Promise<void> => {
    const prepared = preparedMcp;
    preparedMcp = undefined;
    if (!executorDisposal) {
      if (pendingCommands?.hold(executor, opts.workingDir, backgroundNotifier, deps.commandShareId)) {
        executorDisposal = Promise.resolve();
      } else {
        backgroundNotifier?.dispose();
        executorDisposal = Promise.resolve().then(() => executor.close());
      }
    }
    const results = await Promise.allSettled([
      executorDisposal, Promise.resolve().then(() => prepared?.dispose()), Promise.resolve().then(() => attachments?.dispose()),
    ]);
    const failures = results.flatMap(result => result.status === 'rejected' ? [result.reason] : []);
    if (failures.length) throw new AggregateError(failures, 'Remote agent preparation cleanup failed');
  };
  const cancelPreparation = () => { void disposePreparation().catch(error => {
    deps.log?.warn('remote agent: cancelled preparation cleanup failed', { error: String(error) });
  }); };
  signal.addEventListener('abort', cancelPreparation, { once: true });
  const vendorOptions: Record<string, unknown> = { ...(opts.vendorOptions ?? {}) };
  const assertQuotaProbeCurrent = () => {
    const probe = sharedReconnectQuotaProbe.getStore();
    if (probe && probe.sessionId === opts.sessionId) probe.assertCurrent?.();
  };
  const resolveCodexPath = kind === 'codex' && !hostToolsOnly && deps.codexPath
    ? () => {
        try { return deps.codexPath?.(); }
        catch { return undefined; }
      }
    : undefined;
  const initialCodexPath = resolveCodexPath?.();
  const readingHttpServers = resolveCodexPath && initialCodexPath
    ? httpServersForTask(opts, { codexPath: resolveCodexPath, cwd: workspace.workingDir, onLocalProcess, log: deps.log }) : undefined;
  let mcp: PreparedRemoteMcp;
  let httpServers: ConfiguredHttpServer[] | undefined;
  try {
    assertQuotaProbeCurrent();
    if (signal.aborted) throw signal.reason;
    deps.assertStartupCurrent?.();
    mcp = shared ? { servers: new Map(), dispose() {} } : await startupTiming.measure('mcp-prepare', () => deps.prepareMcp({ kind: builtinKind, opts, vendorOptions }));
    preparedMcp = mcp;
    httpServers = await readingHttpServers;
    assertQuotaProbeCurrent();
    if (signal.aborted) throw signal.reason;
    deps.assertStartupCurrent?.();
  } catch (error) {
    await disposePreparation();
    if (signal.aborted) throw new AgentStartupResourcesReleasedError(signal.reason);
    throw error;
  } finally {
    signal.removeEventListener('abort', cancelPreparation);
  }
  const router: ReturnType<typeof createReverseHttpRouter> = forward ? async (request, stop) => {
    const response = await forward.route({ ...request, body: request.body ? Buffer.from(request.body, 'base64') : undefined },
      stop ?? signal);
    return { type: 'http', status: response.status, headers: response.headers, body: response.body?.toString('base64') };
  } : createReverseHttpRouter({
    executor,
    mcpTarget: (name) => mcp.servers.get(name),
    ...(mcp.customMcpServerNames ? { customMcpServerNames: mcp.customMcpServerNames } : {}),
    hostToolsOnly,
    attachments,
    fetch: deps.fetchMcp,
  });

  let model = opts.model;
  let effort = opts.effort;
  let fastMode = opts.fastMode;
  let thinkingEnabled = opts.thinkingEnabled;
  let contextWindowBudget = opts.contextWindowBudget;
  let compactionPolicy = opts.compactionPolicy;
  let libraryRoot: string | null | undefined;
  let autoReviewFallback = false;
  const vendorPatches: Record<string, unknown> = {};
  let firstStarted: RemoteStartedInfo | null = null;
  let oneShotPending = opts.vendorOptions?.resumeSessionAt !== undefined || opts.vendorOptions?.forkSession !== undefined;
  let hasHistory = isNativeSessionId(opts.resumeSessionId);
  let restartResumeRequired = false;
  let endedNativeResumeRequired = false;
  let lastStarted: RemoteStartedInfo | null = null;

  let personalRoots: Array<{ relative: string; local: string; managed?: true }> = [];
  let remoteSupportsHostedSkills = false;
  let managedAliasFroms = new Set<string>();
  let managedSkillOverlays: ManagedSkillOverlay[] = [];
  let active: RemoteAgentRunClient | null = null;
  let latestRunId: string | undefined;
  let archiveRecoveryCheck: { recoveryId: string; runId: string } | undefined;
  let linkState: LinkState = 'connecting';
  let idleReclaimedByHost = false;
  let reconnectLocalBgNoticePending = false;
  let inflight = 0;
  let lastActivity = Date.now();
  let releasing: Promise<void> | null = null;
  let reconnecting: Promise<RemoteAgentRunClient> | null = null;
  let taskGrantReissued = false;
  let updateReportingActivity: (() => void) | undefined;
  const touch = () => {
    lastActivity = Date.now();
    updateReportingActivity?.();
  };
  const stateNow = (): LinkState => linkState;
  const requireOpen = () => {
    assertQuotaProbeCurrent();
    const handoff = reconnectHandoff.getStore();
    if (handoff && handoff.sessionId === opts.sessionId) handoff.assertCurrent();
    signal.throwIfAborted();
    if (!firstStarted) deps.assertStartupCurrent?.();
    if (stateNow() === 'closed') throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
  };
  const activeNow = (): RemoteAgentRunClient | null => active;
  const relay = resolveCodexPath && initialCodexPath
    ? new ExecServerRelay({
        codexPath: resolveCodexPath,
        onLocalProcess,
        cwd: workspace.workingDir,
        workspace,
        commandLimits,
        admitCommand,
        httpServers,
        authorize: (action) => executor.check(action),
        permissionVersion: () => executor.permissionVersion(),
        confirm: (...args) => executor.confirm(...args),
        push: async (frames, timing) => {
          await active?.push(frames, timing);
        },
        log: deps.log,
        onProcessesEnded: () => touch(),
        managedSkillOverlays: () => managedSkillOverlays,
      })
    : null;

  const resumableAfterRelease = () => {
    if (!hasHistory || !controller || !isNativeSessionId(controller.handle.id)) return true;
    return !hostRewritesResumeId(controller.handle.id, { workingDir: opts.workingDir, homeDir: os.homedir(), ...openedDirs });
  };

  const isIdle = () => linkState === 'connected'
    && !!active
    && inflight === 0
    && !active.hasPendingWork
    && !relay?.busy()
    && controller?.isQuiet() === true
    && resumableAfterRelease();

  function closeRunMcpInstance(runId: string): void {
    try { mcp.closeSessionInstance?.(); }
    catch (error) {
      deps.log?.warn('remote agent: closing ended run MCP instance failed', { runId, error: String(error) });
    }
  }

  async function closeStartedRun(client: RemoteAgentRunClient): Promise<void> {
    if (client.isClosed) return;
    await client.close('close', 'navigation');
    closeRunMcpInstance(client.runId);
  }

  const resetPluginEngineBackground = () => {
    if (pluginEngine && opts.sessionId) deps.onRemotePluginEngineReset?.(opts.sessionId);
  };
  const queuePluginEngineBackgroundReset = () => {
    if (!pluginEngine || !opts.sessionId || !deps.onRemotePluginEngineReset) return;
    if (controller) controller.afterQueuedEvents(resetPluginEngineBackground);
    else resetPluginEngineBackground();
  };

  async function closeRun(client: RemoteAgentRunClient): Promise<void> {
    try {
      await closeStartedRun(client);
    } catch (error) {
      deps.log?.warn('remote agent: closing a released connection failed', { runId: client.runId, error: String(error) });
      deps.pool?.holdAfterFailedClose(member, () => poller.invoke([{ op: 'close', runId: client.runId, mode: 'close', reason: 'navigation' }]));
    } finally {
      relay?.reset();
      if (active === client) active = null;
      if (linkState === 'releasing') {
        linkState = 'released';
        queuePluginEngineBackgroundReset();
      }
    }
  }

  async function release(): Promise<boolean> {
    if (!isIdle() || !active) return false;
    const client = active;
    linkState = 'releasing';
    updateReportingActivity?.();
    const done = closeRun(client);
    releasing = done;
    try {
      await done;
    } finally {
      if (releasing === done) releasing = null;
    }
    deps.log?.info('remote agent connection released', { kind, runId: client.runId });
    return true;
  }

  const member: PooledRemoteConnection = {
    occupiesSlot: () => linkState === 'connecting' || linkState === 'connected' || linkState === 'releasing',
    isIdle,
    lastActivityAt: () => lastActivity,
    release,
  };
  const leavePool = deps.pool?.add(member);

  let reportingTimer: ReturnType<typeof setTimeout> | undefined;
  let reportingTimerAt = 0;
  const syncReporting = createCompanyReportingRenewal(deps.invoke);
  let localDisposal: Promise<void> | null = null;
  const disposeLocal = (): Promise<void> => {
    clearTimeout(reportingTimer);
    syncReporting.reset();
    reconnectLocalBgNoticePending = false;
    if (localDisposal) return localDisposal;
    linkState = 'closed';
    localDisposal = Promise.allSettled([
      Promise.resolve().then(() => leavePool?.()),
      Promise.resolve().then(() => relay?.close()),
      Promise.resolve().then(() => disposePreparation()),
    ]).then((results) => {
      const failures = results.flatMap((result) => result.status === 'rejected' ? [result.reason] : []);
      if (failures.length) throw new AggregateError(failures, 'Remote agent local resource cleanup failed');
    });
    return localDisposal;
  };

  const poller = deps.poller ?? new RemoteAgentPoller(deps.invoke, deps.log);
  const personalFileCache = deps.personalFileCache ?? new ControllerPersonalFileCache();
  const isPersonalFileCacheMissError = (error: unknown): boolean => {
    const message = error instanceof Error ? error.message : typeof error === 'string' ? error : '';
    return remoteAgentErrorCode(message) === 'REMOTE_AGENT_PERSONAL_CACHE_MISS';
  };

  async function openRun(
    payload: RemoteAgentOpenPayload,
    reconnect: boolean,
    onOpened: (started: RemoteStartedInfo, runId: string) => void,
    reporting: { supported: boolean; policyReady: boolean },
    runId: string,
    openOptions?: {
      onOpenAccepted?: (reply: unknown) => void;
      personalCacheStats?: StartupPersonalCacheStats;
    },
  ): Promise<RemoteAgentRunClient> {
    let projectionReady = false;
    let opened = false;
    const early: Array<{ type: 'event'; value: unknown } | { type: 'state'; value: Record<string, unknown> }> = [];
    const startupHandshakes = createMcpHandshakeTracker();
    const prewarmForStartup = async (signal: AbortSignal): Promise<RemoteAgentReply> => {
      const antigravity = isAntigravityProviderId(providerId);
      const prewarm = await prewarmStartupMcp({
        servers: [CINDY_EXEC_MCP_SERVER, ...[...mcp.servers]
          .filter(([, target]) => target.localBridge)
          .map(([name]) => name)],
        route: async (request, routeSignal) => {
          const reply = await router({
            method: request.method, path: request.path, headers: request.headers,
            ...(request.body ? { body: request.body.toString('base64') } : {}),
          }, routeSignal);
          return reply.type === 'http'
            ? { status: reply.status, headers: reply.headers, ...(reply.body ? { body: Buffer.from(reply.body, 'base64') } : {}) }
            : { status: 502, headers: [] };
        },
        clientName: antigravity ? ANTIGRAVITY_MCP_CLIENT_NAME : 'cindy-remote-agent',
        ...(antigravity ? {} : { anyClientExcept: ANTIGRAVITY_MCP_CLIENT_NAME }),
        protocolVersion: LATEST_PROTOCOL_VERSION,
        supportedVersions: (server) => server === CINDY_EXEC_MCP_SERVER ? EXEC_MCP_PROTOCOL_VERSIONS : SUPPORTED_PROTOCOL_VERSIONS,
        signal,
      });
      if (signal.aborted || opened) return { type: 'http', status: 409, headers: [] };
      for (const { server, toolsListed } of prewarmedHandshakes(prewarm)) {
        startupHandshakes.begin({ server, hasInitialize: true, hasToolsList: toolsListed }, signal)?.('ok');
      }
      return {
        type: 'http', status: 200, headers: [['content-type', 'application/json']],
        body: Buffer.from(JSON.stringify({ servers: prewarm })).toString('base64'),
      };
    };
    let closedEarly: { reason: string; message?: string } | null = null;
    const expectedResume = payload.options.resumeSessionId;
    const requiredNativeSessionId = deps.requiredNativeSessionId
      ?? (payload.options.requireNativeResume ? expectedResume : undefined);
    const capture = reconnectOfferCapture.getStore();
    const captureReconnectOffer = reconnect && deps.recoverSharedReconnect && !!expectedResume
      && capture && capture.sessionId === opts.sessionId && !capture.replacement
      && payload.acceptsGroupSwitch && (!payload.groupAssigned || kind === 'claude-code');
    const reopenEvidence = reconnect && deps.recoverSharedReconnect && expectedResume && kind === 'claude-code'
      && capture?.sessionId === opts.sessionId && payload.acceptsGroupSwitch
      && capture?.evidence?.captureReopenQuota && capture.evidence.captureLiveQuota !== 'replacement'
      ? capture.evidence : undefined;
    const probeScope = sharedReconnectQuotaProbe.getStore();
    const quotaProbe = !reconnect && probeScope?.sessionId === opts.sessionId ? probeScope : undefined;
    const traceGroupSwitch = kind === 'claude-code' && payload.acceptsGroupSwitch && !payload.groupAssigned;
    let startupSwitchToken: string | undefined;
    let reopenOfferReceivedAt: number | undefined;
    let offeredTrace: RelaySwitchTrace | undefined;
    const { groupSwitchToken } = payload;
    const offerTrace = groupSwitchToken ? deps.groupSwitch?.trace : undefined;
    const replacementTrace = offerTrace?.forOpen(runId);
    let resumeLost = false;
    const isCurrent = () => active === client && linkState !== 'releasing' && linkState !== 'closed';
    let supportsReporting = reporting.supported;
    let localPolicyReady = reporting.policyReady;
    let capsBackoff = reporting.policyReady ? 60_000 : 30_000;
    let nextCapsCheck = Date.now() + 30_000;
    let checkingCaps: Promise<void> | undefined;
    const renewReporting = (): Promise<void> | undefined => {
      if (!isCurrent()) return;
      if (!companyExecutionReporting()?.available()) {
        localPolicyReady = false;
        capsBackoff = 30_000;
        syncReporting.reset();
        return;
      }
      if (!localPolicyReady) nextCapsCheck = Date.now();
      localPolicyReady = true;
      if (supportsReporting) return syncReporting(runId, isCurrent);
      if (checkingCaps || Date.now() < nextCapsCheck) return checkingCaps;
      nextCapsCheck = Date.now() + capsBackoff;
      capsBackoff = Math.min(capsBackoff * 2, 300_000);
      checkingCaps = RemoteAgentRunClient.caps(deps.invoke).then(caps => {
        if (!isCurrent() || !companyExecutionReporting()?.available()) return;
        supportsReporting = caps.companyTokenReporting === true;
        if (supportsReporting) return syncReporting(runId, isCurrent);
      }).catch(() => undefined).finally(() => { checkingCaps = undefined; });
      return checkingCaps;
    };
    const scheduleReporting = () => {
      if (!isCurrent()) {
        if (active === client) {
          clearTimeout(reportingTimer);
          reportingTimer = undefined;
        }
        return;
      }
      if (!opened || isIdle()) {
        clearTimeout(reportingTimer);
        reportingTimer = undefined;
        return;
      }
      const now = Date.now();
      const target = companyExecutionReporting()?.available()
        ? supportsReporting ? syncReporting.nextCheckAt(runId, deps.runtimeSelectionDeviceId ?? '')
          : localPolicyReady ? nextCapsCheck : now
        : now + 30_000;
      if (reportingTimer && reportingTimerAt <= target) return;
      clearTimeout(reportingTimer);
      reportingTimerAt = target;
      reportingTimer = setTimeout(() => {
        reportingTimer = undefined;
        if (!isCurrent() || isIdle()) return;
        void Promise.resolve(renewReporting()).finally(scheduleReporting);
      }, Math.max(25, target - now));
      reportingTimer.unref();
    };
    const applyProjection = (projection: Parameters<typeof shadowAliases>[0], virtualRoot: string | undefined) => {
      const aliases = shadowAliases(projection, workspace.workingDir, personalRoots, openedDirs);
      const twin = projection.mirrorRoot ? twinWorkspaceDir(projection.shadowDir, projection.mirrorRoot) : null;
      forward?.setShadow(projection.shadowDir, twin, virtualRoot ? virtualRoot + '/workspace' : projection.mirrorRoot);
      const managed = new Set([projection.shadowDir, ...(twin ? [twin] : [])]
        .flatMap((workspace) => [...managedAliasSources(workspace, personalRoots)]));
      if (reconnect) {
        workspace.addAliases(aliases, new Set([...managedAliasFroms, ...managed]));
      } else workspace.setAliases(aliases);
      managedAliasFroms = managed;
      const shadow = projection.shadowDir.replace(/[\\/]+$/, '');
      managedSkillOverlays = personalRoots.filter((root) => root.managed).map((root) => ({ agentDir: `${shadow}/${root.relative}`, localDir: root.local }));
      workspace.setVirtualRoot(virtualRoot, projection.previousMirrorRoots);
      if (virtualRoot && attachmentRoots) {
        const native = /^[A-Za-z]:|^\\\\/.test(virtualRoot) ? path.win32 : path.posix;
        workspace.addAliases(Object.entries(attachmentRoots).map(([name, to]) => ({ from: native.join(virtualRoot, 'additional', 'attachments', name), to })));
      }
    };
    const client: RemoteAgentRunClient = new RemoteAgentRunClient(runId, poller, {
      onReadInterrupted: (position) => {
        const nativeId = controller?.handle.id;
        const reason = !opened ? 'run-not-open'
          : !isCurrent() ? 'stale-run'
            : !controller?.hasActiveTurn() ? 'no-active-turn'
              : !isNativeSessionId(nativeId) ? 'missing-native-session'
                : !deps.onReadInterrupted ? 'unwired-recovery' : undefined;
        if (reason) {
          deps.log?.info('remote read recovery declined', {
            sessionRef: opts.sessionId?.slice(0, 8), runRef: runId.slice(0, 8), reason,
          });
          return false;
        }
        return deps.onReadInterrupted?.(runId, position, nativeId!, controller!.forkReadProjection()) === true;
      },
      onReadRestored: () => deps.onReadRestored?.(runId),
      onSend: () => {
        const pending = renewReporting();
        scheduleReporting();
        return pending;
      },
      isSendCurrent: isCurrent,
      onEvent: (event) => {
        if (!isCurrent()) return;
        touch();
        const typed = event as AgentEvent | null;
        if (offeredTrace && typed && typed.turnScope !== 'background' && !typed.agentMeta?.parentUuid) {
          const failure = relayRunFailureOf(typed);
          if (failure) offeredTrace.record('rejection', 'classified', relaySwitchReason(failure, 'run'));
        }
        if (typed?.type === 'done') {
          oneShotPending = false;
          hasHistory = true;
        }
        if (controller && opened) controller.onEvent(event, runId);
        else early.push({ type: 'event', value: event });
        if (opened) scheduleReporting();
      },
      onState: (incoming) => {
        if (!isCurrent()) return;
        const remaining = takeGroupSwitchState(incoming, token => {
          deps.log?.info('remote agent switch credential received', {
            sessionId: opts.sessionId,
            phase: quotaProbe || ((captureReconnectOffer || reopenEvidence) && !opened) ? 'reconnect' : 'run',
          });
          if (traceGroupSwitch) {
            offeredTrace = new RelaySwitchTrace('visitor', runId, 'other', deps.relaySwitchLog);
            offeredTrace.record('credential', 'received');
          }
          if (quotaProbe || ((captureReconnectOffer || reopenEvidence) && !opened)) {
            if (reopenEvidence && startupSwitchToken !== token) reopenOfferReceivedAt = Date.now();
            startupSwitchToken = token;
          } else deps.groupSwitch?.offer(token, offeredTrace);
        });
        if (!remaining) return;
        let state = remaining;
        const projection = state.workspaceProjection as Parameters<typeof shadowAliases>[0] | undefined;
        if (projection?.virtualWorkspace === true && typeof projection.shadowDir === 'string') {
          applyProjection(projection, projection.mirrorRoot);
          projectionReady = true;
          state = { ...state };
          delete state.workspaceProjection;
          if (!Object.keys(state).length) return;
        }
        if (controller && opened) {
          const wasQuiet = controller.isQuiet();
          controller.onState(state);
          if (!wasQuiet && controller.isQuiet()) touch();
        }
        else early.push({ type: 'state', value: state });
        if (opened) scheduleReporting();
      },
      onRequest: async (request: RemoteAgentReverseRequest, signal): Promise<RemoteAgentReply> => {
        if (!isCurrent()) {
          return { type: 'error', error: { code: 'REMOTE_AGENT_EXPIRED', message: 'This connection has been released.' } };
        }
        touch();
        if (request.type === 'http') {
          if (pluginEngine && !opened && request.method.toUpperCase() === 'POST' && request.path === MCP_PREWARM_PATH) {
            return prewarmForStartup(signal);
          }
          if (pluginEngine && !opened) {
            const reqBody = request.body ? Buffer.from(request.body, 'base64') : undefined;
            const handshake = parseMcpHandshakeRequest(request.method, request.path, reqBody);
            if (handshake) {
              const settle = startupHandshakes.begin(handshake, signal);
              try {
                const reply = await router(request, signal);
                settle?.(reply.type !== 'http' ? 'failed'
                  : mcpHandshakeOutcome(reply.status, reply.body ? Buffer.from(reply.body, 'base64') : undefined));
                return reply;
              } finally {
                settle?.('failed');
              }
            }
          }
          return router(request, signal);
        }
        if (request.type === 'callback' && request.name === 'onInvalidResumeSession') {
          const expected = request.args[0];
          if (requiredNativeSessionId || (reconnect && restartResumeRequired && expected === expectedResume)) {
            return { type: 'callback', value: false };
          }
          const value = typeof expected === 'string' && opts.onInvalidResumeSession
            ? await opts.onInvalidResumeSession(expected)
            : false;
          if (reconnect && value && expected === expectedResume && !resumeLost) {
            resumeLost = true;
            controller?.notifyResumeLost();
          }
          return { type: 'callback', value };
        }
        const answered = controller?.onRequest(request);
        if (answered) return answered;
        return { type: 'error', error: { code: 'REMOTE_AGENT_UNAVAILABLE', message: 'This computer is not ready to answer yet.' } };
      },
      onWs: (item: Extract<RemoteAgentStreamItem, { t: 'ws' }>) => {
        if (!isCurrent()) return;
        if (relay) relay.handle(item);
        else if (item.kind === 'open') void client.push([{ connId: item.connId, kind: 'close' }]).catch(() => undefined);
      },
      onRemoteClosed: ({ reason, idleReclaimed }) => {
        if (!traceGroupSwitch || !isCurrent() || !opened || idleReclaimed || !isUnexpectedRelayClose(reason)
          || (!offeredTrace && !controller?.hasActiveTurn())) return;
        const cause = relaySwitchReason({ reason: REMOTE_AGENT_CLOSED_REASON }, 'run');
        const trace = offeredTrace ?? new RelaySwitchTrace('visitor', runId, cause, deps.relaySwitchLog);
        trace.record('rejection', 'classified', cause);
      },
      onClosed: (reason, error, idleReclaimed) => {
        deps.onReadRestored?.(runId);
        if (active !== client || linkState === 'releasing' || linkState === 'closed') return;
        if (isConfirmedRunEnd(reason, idleReclaimed)) closeRunMcpInstance(client.runId);
        if (!opened) {
          closedEarly = { reason, message: error?.message };
          return;
        }
        deps.onTaskGrantRenewable?.(false);
        const accessLost = reason === 'access-revoked' || (reason === 'read-failed' && error?.code !== undefined
          && ['ACCESS_REVOKED', 'REMOTE_AGENT_SHARE_REMOVED', 'REMOTE_AGENT_SHARE_PAUSED', 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
            'REMOTE_AGENT_SHARE_LEGACY_DISABLED', 'REMOTE_AGENT_ACCOUNT_CHANGED'].includes(error.code));
        const endedRun = deps.remoteRunRecovery === true && (reason === 'missing' || reason === 'controller-gone' || accessLost);
        const nativeId = controller?.handle.id;
        const nativeIdKnown = isNativeSessionId(nativeId);
        const manualReason = accessLost ? 'remote-access-denied' : !nativeIdKnown ? 'missing-native-session'
          : !deps.onRunEnded ? 'unwired-recovery' : undefined;
        if (endedRun && manualReason) {
          deps.log?.info('remote run recovery declined', {
            sessionRef: opts.sessionId?.slice(0, 8), runRef: runId.slice(0, 8),
            reason: manualReason, remoteCloseReason: reason, code: error?.code, nativeIdKnown,
          });
        }
        const claim = endedRun && !manualReason && nativeIdKnown ? deps.onRunEnded?.(runId, nativeId) : undefined;
        const nativeRecovery = claim === true;
        const restart = endedRun || reason === 'missing' || reason === 'provider-restarting' || reason === 'aborted';
        if (!restart && idleReclaimed && controller?.hasActiveTurn()) {
          linkState = 'releasing';
          let finishRelease!: () => void;
          const pendingRelease = new Promise<void>(resolve => { finishRelease = resolve; });
          releasing = pendingRelease;
          controller.onIdleReclaimed(unfinished => {
            if (active === client && linkState === 'releasing') {
              active = null;
              relay?.reset();
              linkState = unfinished ? 'closed' : 'released';
              idleReclaimedByHost = !unfinished;
              if (unfinished) controller?.onClosed(reason, error?.message, client.runId, error?.code);
              else {
                resetPluginEngineBackground();
                controller?.onState({ turnRunning: false, preparing: false });
              }
            }
            if (releasing === pendingRelease) releasing = null;
            finishRelease();
          });
          return;
        }
        active = null;
        if ((restart || (idleReclaimed && !controller?.hasActiveTurn())) && controller) {
          relay?.reset();
          linkState = 'released';
          idleReclaimedByHost = !restart;
          if (!restart) controller.onState({ turnRunning: false, preparing: false });
          deps.log?.info('remote agent connection released by the other computer', { kind, runId: client.runId, reason });
          if (restart) {
            controller.onInterrupted({
              reason,
              runId: client.runId,
              ...(endedRun ? { endedRun: nativeRecovery ? 'native' : claim === 'unclaimed' ? 'unclaimed' : 'manual' } : {}),
            }, () => {
              hasHistory = true;
              restartResumeRequired = true;
              endedNativeResumeRequired = nativeRecovery;
            });
          }
          queuePluginEngineBackgroundReset();
          return;
        }
        linkState = 'closed';
        if (controller) controller.onClosed(reason, error?.message, client.runId, error?.code);
        else void disposeLocal();
      },
      walkApproval: () => isCurrent() ? relay?.walkApproval() : undefined,
      holdsRemote: () => isCurrent() && relay?.busy() === true,
      canRecoverAuthorization: () => isCurrent() && opened && (deps.canRecoverAuthorization?.() ?? false),
      recoverAuthorization: async (options) => {
        const current = () => isCurrent() && opened;
        if (current()) await deps.reconnectAuthorization?.(current, options);
      },
    }, deps.newId, deps.log, deps.sendDiagnosticHop);
    if (stateNow() === 'closed') throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
    active = client;
    latestRunId = client.runId;
    let remoteStarted = false;
    try {
      const assertOffer = reconnect ? undefined : assertQuotaReopenOffer;
      const raw = await client.open(kind, payload, reconnect ? undefined : requireOpen,
        reconnect ? undefined : offerTrace && replacementTrace ? () => {
          deps.onStartupOpenRequest?.();
          offerTrace.handoffTo(replacementTrace);
        } : deps.onStartupOpenRequest, !!assertOffer,
        assertOffer ? { signal, assertCurrent: () => assertOffer(groupSwitchToken) } : undefined,
        openOptions);
      remoteStarted = true;
      if (!reconnect) requireOpen();
      if (quotaProbe) throw new Error('Shared quota probe opened without a switch offer');
      if (closedEarly) throw new Error((closedEarly as { message?: string }).message ?? '[REMOTE_AGENT_UNAVAILABLE] The agent stopped right after starting.');
      if (stateNow() === 'closed') {
        await closeStartedRun(client).catch(() => undefined);
        throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
      }
      const started = parseStartedInfo(raw, kind);
      if (payload.requireRuntimeSelection) {
        assertRemoteRuntimeSelectionReceipt(raw.runtimeSelectionReceipt, {
          deviceId: deps.runtimeSelectionDeviceId, providerId: payload.options.providerId,
          requestedModel: payload.options.model, wireModelId: opts.remoteRuntimeWireModelId,
          effort: payload.options.effort ?? null,
          fastMode: payload.options.fastMode ?? false,
        }, started.model);
      }
      const applicationMcp = payload.options.localApplication?.mcpName;
      const handshakes = pluginEngine ? startupHandshakes.finish() : {};
      const unreadyMcp = pluginEngine ? unreadyStartupMcpServers(handshakes, applicationMcp) : [];
      if (unreadyMcp.length) {
        deps.log?.warn('remote agent: rejecting started plugin engine run without its MCP tools connected', {
          runId: client.runId,
          side: 'controller',
          resumeRequested: !!expectedResume,
          ...startupMcpFailureFields(handshakes, unreadyMcp, applicationMcp),
        });
        if (active === client) active = null;
        await closeStartedRun(client).catch(() => undefined);
        throw new Error(startupMcpErrorMessage(unreadyMcp, applicationMcp));
      }
      const wrongThread = (id: unknown) => typeof id === 'string' && id !== requiredNativeSessionId;
      const unconfirmedClaudeResume = kind === 'claude-code' && payload.options.requireNativeResume && raw.nativeResumeConfirmed !== true;
      const historyMismatch = requiredNativeSessionId && (unconfirmedClaudeResume || wrongThread(started.id) || wrongThread(started.state.id)
        || early.some(item => item.type === 'state' && wrongThread(item.value.id)));
      if (historyMismatch
          || (reconnect && restartResumeRequired && (!expectedResume || started.id !== expectedResume))) {
        if (active === client) active = null;
        await closeStartedRun(client).catch(() => undefined);
        const code = requiredNativeSessionId || endedNativeResumeRequired
          ? 'REMOTE_AGENT_HISTORY_UNAVAILABLE' : 'REMOTE_AGENT_UNAVAILABLE';
        throw new Error(`[${code}] The original conversation could not be resumed.`);
      }
      if (!projectionReady) applyProjection(started, started.virtualWorkspace ? started.mirrorRoot : undefined);
      opened = true;
      if (startupSwitchToken) {
        deps.log?.info('remote agent switch credential taken over', { sessionId: opts.sessionId, phase: 'reconnect' });
        deps.groupSwitch?.offer(startupSwitchToken, offeredTrace);
      }
      linkState = 'connected';
      idleReclaimedByHost = false;
      lastStarted = started;
      onOpened(started, runId);
      replacementTrace?.record('startup', 'started');
      clearTimeout(reportingTimer);
      reportingTimer = undefined;
      updateReportingActivity = scheduleReporting;
      for (const item of early.splice(0)) {
        if (item.type === 'event') controller?.onEvent(item.value, runId);
        else controller?.onState(item.value);
      }
      scheduleReporting();
      if (reconnect && expectedResume && isNativeSessionId(started.id) && started.id !== expectedResume && !resumeLost) {
        resumeLost = true;
        controller?.notifyResumeLost();
      }
      return client;
    } catch (error) {
      const token = startupSwitchToken;
      const startupStopped = !remoteStarted && error instanceof RemoteAgentRemoteError && error.phase === 'start'
        && error.info.name === 'AgentStartupStoppedError';
      const accountStartupStopped = !remoteStarted && error instanceof RemoteAgentRemoteError && error.phase === 'start'
        && (kind === 'claude-code' ? isClaudeSubscriptionStartupRejection(error.info)
          : startupStopped && (error.info.code === 'SUBSCRIPTION_ACCOUNT_LIMITED'
            || error.info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'));
      replacementTrace?.record('startup', !remoteStarted && error instanceof RemoteAgentRemoteError
        && error.phase === 'start' ? 'failed' : 'unconfirmed');
      if (traceGroupSwitch && expectedResume && error instanceof RemoteAgentRemoteError) {
        if (accountStartupStopped || claudeSubscriptionUnavailableReason(error.info) === 'member-unavailable') {
          const reason = relaySwitchReason(error.info, 'start');
          const trace = offeredTrace ?? new RelaySwitchTrace('visitor', runId, reason, deps.relaySwitchLog);
          trace.record('rejection', accountStartupStopped ? 'classified' : 'ignored', reason);
          if (!offeredTrace) trace.record('credential', 'abandoned');
        }
      }
      if (quotaProbe && accountStartupStopped && isCurrent()) {
        quotaProbe.rejected = token && deps.groupSwitch ? { offer: () => deps.groupSwitch?.offer(token, offeredTrace) } : {};
      }
      if (reopenEvidence && accountStartupStopped && error instanceof RemoteAgentRemoteError
        && error.info.code === 'SUBSCRIPTION_ACCOUNT_LIMITED' && isCurrent()) {
        const receivedAt = reopenOfferReceivedAt;
        const isOfferFresh = (at: number) => {
          const ageMs = Date.now() - at;
          return ageMs >= 0 && ageMs + QUOTA_REOPEN_OPEN_MARGIN_MS < PROVIDER_GROUP_SWITCH_OFFER_TTL_MS;
        };
        reopenEvidence.reopenQuotaRejection = {
          error,
          ...(token && deps.groupSwitch && receivedAt !== undefined ? { offer: {
            publish: () => deps.groupSwitch?.offer(token, offeredTrace),
            assertBeforeOpen: (candidate: string | undefined) => {
              if (candidate !== token || !isOfferFresh(receivedAt)) {
                throw error;
              }
            },
          } } : {}),
        };
        if (reopenEvidence.reopenQuotaRejection.offer && receivedAt !== undefined && isOfferFresh(receivedAt)
          && !reopenEvidence.handedToTransport && reopenEvidence.failure?.kind !== 'unconfirmed') {
          reopenEvidence.onReopenQuotaOfferCaptured?.();
        }
      } else if (!quotaProbe && !remoteStarted && token && isCurrent()) {
        const pluginAccountStopped = startupStopped && pluginEngine && (
          error.info.code === 'SUBSCRIPTION_ACCOUNT_UNAVAILABLE'
          || error.info.code === 'SUBSCRIPTION_ACCOUNT_LOGIN_REQUIRED'
          || error.info.message === ACP_SIGN_IN_REQUIRED_MESSAGE
        );
        if (captureReconnectOffer && (accountStartupStopped || pluginAccountStopped)) {
          stoppedReconnectOffers.set(error, () => {
            deps.log?.info('remote agent switch credential taken over', { sessionId: opts.sessionId, phase: 'reconnect' });
            deps.groupSwitch?.offer(token, offeredTrace);
          });
        } else {
          deps.log?.info('remote agent switch credential taken over', { sessionId: opts.sessionId, phase: 'reconnect' });
          deps.groupSwitch?.offer(token, offeredTrace);
        }
      }
      if ((startupStopped || isRemoteExecMcpUnreadyError(error)) && isCurrent()) closeRunMcpInstance(client.runId);
      if (active === client) active = null;
      if (remoteStarted && !client.isClosed) {
        await closeStartedRun(client).catch((closeError) => {
          deps.log?.warn('remote agent: closing a failed startup run failed', {
            runId: client.runId, error: String(closeError),
          });
        });
      } else client.abandon('start-failed');
      if (!remoteStarted && (
        (error instanceof Error && 'code' in error && error.code === 'IPC_ERROR')
        || startupStopped
      )) {
        const quota = readRemoteProviderGroupUsageLimit(error);
        if (quota) throw quota;
      }
      if (pluginEngine && deps.groupAssigned && !reconnect && startupStopped
        && error.info.code === PLUGIN_ENGINE_ACCOUNT_MODEL_UNAVAILABLE) {
        throw new PluginGroupStartNotDispatchedError(error, true);
      }
      throw error;
    }
  }

  function openOptions(reconnect: boolean): StartSessionOptions {
    if (!reconnect || !controller) return { ...opts };
    const state = controller.readState();
    const resumeId = hasHistory && isNativeSessionId(controller.handle.id) ? controller.handle.id : undefined;
    const vendor = { ...vendorOptions };
    if (!oneShotPending) {
      delete vendor.resumeSessionAt;
      delete vendor.forkSession;
    }
    const delivery = lastStarted?.codexProductPromptDelivery;
    const historyHasProductPrompt = delivery && delivery.threadId === resumeId
      ? delivery.historyHasProductPrompt
      : resumeId && resumeId === opts.resumeSessionId ? opts.codexHistoryHasProductPrompt : undefined;
    const next: StartSessionOptions = {
      ...opts,
      model,
      providerId,
      effort: typeof state.effort === 'string' ? state.effort as Effort : effort,
      fastMode: (typeof state.fastMode === 'boolean' || state.fastMode === 'ultrafast') ? state.fastMode : fastMode,
      thinkingEnabled,
      contextWindowBudget,
      compactionPolicy,
      permissionMode,
      planMode: typeof state.planMode === 'boolean' ? state.planMode : planMode,
      ...openedDirs,
      vendorOptions: vendor,
      resumeSessionId: resumeId,
      codexHistoryHasProductPrompt: historyHasProductPrompt,
    };
    for (const key of ['resumeSessionId', 'codexHistoryHasProductPrompt', 'effort', 'fastMode', 'thinkingEnabled', 'providerId', 'contextWindowBudget', 'compactionPolicy'] as const) {
      if (next[key] === undefined) delete next[key];
    }
    return next;
  }

  async function buildPayload(
    reconnect: boolean,
    timing: ReturnType<typeof remoteAgentStartupTiming>,
    caps: RemoteAgentCaps,
    skipSkillCache = false,
  ): Promise<RemoteAgentOpenPayload> {
    const imageDeliveryEpoch = await timing.measure('image-epoch', async () =>
      deps.readImageDeliveryEpoch?.(opts.sessionId!),
    );
    requireOpen();
    const startOptions = openOptions(reconnect);
    const group = deps.readProviderGroupBinding?.(opts.sessionId!);
    const reservePercent = await readModelGroupReserveForDispatch(
      opts.sessionId!,
      group?.providerId ?? startOptions.providerId ?? '',
      startOptions.model,
      group ? group.groupDeviceId ?? undefined : deps.runtimeSelectionDeviceId,
    );
    if (reservePercent !== undefined) startOptions.subscriptionReservePercent = reservePercent;
    else delete startOptions.subscriptionReservePercent;
    requireOpen();
    const projectFiles = await timing
      .measure('project-files', () => hostToolsOnly ? Promise.resolve([]) : deps.collectProjectFiles(opts.workingDir))
      .catch(() => []);
    requireOpen();
    const ancestorFiles = await timing
      .measure(
        'ancestor-files',
        () => (!hostToolsOnly && deps.collectAncestorFiles?.(opts.workingDir) || Promise.resolve([])),
      )
      .catch(() => []);
    requireOpen();
    const ancestorMarkers = await timing
      .measure(
        'ancestor-markers',
        () => (!hostToolsOnly && deps.collectAncestorMarkers?.(opts.workingDir) || Promise.resolve(undefined)),
      )
      .catch(() => undefined);
    requireOpen();
    const managedSkillDigests = caps.managedSkills
      ? caps.managedSkills.digests
      : undefined;
    const collectedPersonal = await timing
      .measure(
        'personal-config',
        () => (!hostToolsOnly && deps.collectPersonal?.(builtinKind, projectFiles, managedSkillDigests
          ? { managedSkillDigests } : undefined) || Promise.resolve(null)),
      )
      .catch(() => null);
    requireOpen();
    personalRoots = collectedPersonal?.roots ?? [];
    const personal = collectedPersonal?.personal ?? { files: [] };
    const importFiles =
      !hostToolsOnly && kind === 'claude-code' && deps.collectImports
        ? await timing
            .measure('instruction-imports', () =>
              deps.collectImports!({ workingDir: opts.workingDir, projectFiles, ancestorFiles, personal }),
            )
            .catch(() => [])
        : [];
    requireOpen();
    const cachedPersonal = !skipSkillCache && caps.personalFileCache
      ? applyPersonalFileCache(personal, caps.personalFileCache.digests, caps.personalFileCache.managedDigests)
      : { personal, hitCount: 0 };
    const finalPersonal = cachedPersonal.personal;
    const acceptsCacheMiss = cachedPersonal.hitCount > 0;
    const gitRepo = shared?.isGitRepo ?? await timing.measure('git-probe', () => deps.isGitRepo(opts.workingDir)).catch(() => false);
    requireOpen();
    const homeDir = os.homedir();
    const homePath = process.platform === 'win32' ? path.win32 : path.posix;
    const homeDirRealPath = realPathOrAncestor(homeDir);
    return {
      sessionId: opts.sessionId!,
      acceptsImageDeliveryReceipts: true,
      ...(caps.nativeHistoryBackup && deps.nativeHistoryBackup && kind === 'pi'
        ? { acceptsNativeHistoryBackup: true } : {}),
      ...(attachments ? { acceptsAttachmentPreservation: true } : {}),
      ...(imageDeliveryEpoch !== undefined ? { imageDeliveryEpoch } : {}),
      virtualWorkspace: true,
      acceptsWorkspaceNames: true,
      ...(acceptsCacheMiss ? { acceptsCacheMiss: true as const } : {}),
      ...(!reconnect && opts.requireRemoteRuntimeSelection ? { requireRuntimeSelection: true } : {}),
      options: encodeStartOptions(startOptions, kind),
      workspace: shared ? {
        workingDir: shared.workingDir, extraDirs: [], writableDirs: [], platform: shared.platform,
        shell: shared.shell, isGitRepo: shared.isGitRepo,
        ...(caps.deviceShareWorkspace === true ? {
          ...(shared.projectContext ? { projectContext: shared.projectContext } : {}),
          ...(kind === 'pi' && shared.piReadRanges ? { piReadRanges: true as const } : {}),
        } : {}),
      } : {
        workingDir: opts.workingDir,
        ...openedDirs,
        platform: process.platform,
        shell: shellName(),
        osVersion: `${os.type()} ${os.release()}`,
        homeDir,
        ...(normalizedAliasKey(homeDir, homePath) !== normalizedAliasKey(homeDirRealPath, homePath)
          ? { homeDirRealPath } : {}),
        isGitRepo: gitRepo,
      },
      projectFiles,
      ancestorFiles,
      ...(ancestorMarkers ? { ancestorMarkers } : {}),
      ...(importFiles.length ? { importFiles } : {}),
      personal: finalPersonal,
      mcpServers: [...new Set([
        ...mcp.servers.keys(),
        ...(readOnlyQuery && kind !== 'claude-code' && !hostToolsOnly ? [CINDY_EXEC_MCP_SERVER] : []),
      ])],
      ...(deps.groupAssigned ? { groupAssigned: true } : {}),
      ...(deps.groupSwitch ? { acceptsGroupSwitch: true } : {}),
      ...(!reconnect && deps.groupSwitch?.token ? { groupSwitchToken: deps.groupSwitch.token } : {}),
      ...(!reconnect && deps.groupSwitch?.requireToken ? { requireGroupSwitchToken: true as const } : {}),
    };
  }

  async function connect(
    reconnect: boolean,
    onOpened: (started: RemoteStartedInfo, runId: string) => void,
  ): Promise<RemoteAgentRunClient> {
    const timing = reconnect
      ? remoteAgentStartupTiming(deps.log, {
          side: 'controller',
          kind,
          sessionId: opts.sessionId,
          reconnect,
        })
      : startupTiming;
    let status: 'ok' | 'failed' = 'failed';
    let openDispatched = false;
    try {
      const caps = await timing.measure('capability-handshake', () =>
        withTransientRemoteRetry(() => {
          if (linkState === 'closed') {
            throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
          }
          return RemoteAgentRunClient.caps(!reconnect && assertQuotaReopenOffer
            ? (args, options) => deps.invoke(args, { ...options, cancelBeforeWrite: signal })
            : deps.invoke);
        }),
      );
      requireOpen();
      if (pluginEngine && deps.groupAssigned && caps.pluginEngineGroupAssigned !== true) {
        throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the execution computer before using its plugin engine in a computer group.');
      }
      if (caps.virtualWorkspace !== true) {
        throw new Error('[REMOTE_AGENT_UNSUPPORTED] The other computer does not support the virtual workspace required to protect local paths.');
      }
      if (!reconnect && opts.requireRemoteRuntimeSelection && caps.runtimeSelectionReceipt !== true) {
        throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the execution computer before changing this task’s runtime settings.');
      }
      if (pluginEngine && caps.pluginEngines !== true) {
        throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the computer that has this plugin engine to use it from another computer.');
      }
      if (pluginEngine && isolatedBotProfile(opts.botRuntimeProfile) && caps.pluginEngineHostedSkills && !caps.pluginEngineSkillPolicy) {
        throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the execution computer to run this isolated teammate with a plugin engine.');
      }
      if (applicationClient && caps.localApplication !== true) {
        throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] Update Cindy on the computer providing this supplier to use it from an external application.');
      }
      if (pluginEngine && applicationClient && caps.pluginEngineLocalApplication !== true) {
        throw new Error('[REMOTE_AGENT_UNSUPPORTED] This computer does not offer plugin engines to external applications.');
      }
      if (!reconnect && deps.groupSwitch?.requireToken && !caps.directGuestStandby) {
        throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] The owner does not support confirmed standby task handoff.');
      }
      deps.pool?.noteMaxRuns(caps.maxRuns);
      deps.pool?.noteIdleReclaimMinutes(caps.idleReclaimMinutes);
      remoteSupportsHostedSkills = caps.pluginEngineHostedSkills === true;
      await timing.measure('connection-slot', async () => deps.pool?.beforeOpen(member));
      requireOpen();
      const reporting = { supported: caps.companyTokenReporting === true, policyReady: companyExecutionReporting()?.available() === true };
      let reservedRunId: string;
      const reserveRun = () => {
        const id = deps.newId();
        reservedRunId = id;
        syncReporting.reset();
        if (reporting.supported) {
          syncReporting(id, () => reservedRunId === id && !signal.aborted &&
            (stateNow() === 'connecting' || (stateNow() === 'connected' && active?.runId === id)), true);
        }
        return id;
      };
      const firstRun = reserveRun();
      const fullPayload = await buildPayload(reconnect, timing, caps);
      requireOpen();
      const extraPayloadBytes = Math.max(
        0,
        Buffer.byteLength(JSON.stringify({ ...fullPayload, personal: { files: [] } }), 'utf8') - 12,
      );
      let preparedCache = await personalFileCache.prepare(fullPayload.personal, caps.personalFileDeltaCache, {
        extraPayloadBytes,
      });
      requireOpen();
      let payload: RemoteAgentOpenPayload = preparedCache.personal === fullPayload.personal
        ? fullPayload
        : { ...fullPayload, personal: preparedCache.personal };
      let retriedRunLimit = false;
      let retriedMcpUnready = false;
      let retriedCacheMiss = false;
      let runId = firstRun;
      for (;;) {
        const attemptPayload = payload;
        try {
          openDispatched = true;
          const activeCache = preparedCache;
          const client = await timing.measure('remote-open', () =>
            openRun(attemptPayload, reconnect, onOpened, reporting, runId, {
              onOpenAccepted: (reply) => activeCache.commit(reply),
              ...(activeCache.stats ? { personalCacheStats: activeCache.stats } : {}),
            }),
          );
          status = 'ok';
          return client;
        } catch (error) {
          const fileMiss = preparedCache.usedRefs && isPersonalFileCacheMissError(error);
          const bundleMiss = attemptPayload.acceptsCacheMiss && isRemoteCacheMissError(error);
          if ((fileMiss || bundleMiss) && !retriedCacheMiss && linkState !== 'closed') {
            retriedCacheMiss = true;
            requireOpen();
            personalFileCache.invalidate(caps.personalFileDeltaCache?.bucketId);
            const fallback = await buildPayload(reconnect, timing, caps, true);
            requireOpen();
            preparedCache = await personalFileCache.prepare(fallback.personal, caps.personalFileDeltaCache, {
              fallback: true,
              extraPayloadBytes: Math.max(0, Buffer.byteLength(JSON.stringify({ ...fallback, personal: { files: [] } }), 'utf8') - 12),
            });
            requireOpen();
            payload = { ...fallback, personal: preparedCache.personal };
            deps.log?.info('remote agent: retrying open once with full personal files after cache miss', { kind, reconnect });
            runId = reserveRun();
            continue;
          }
          if (pluginEngine && !retriedMcpUnready && linkState !== 'closed' && isRemoteExecMcpUnreadyError(error)) {
            retriedMcpUnready = true;
            requireOpen();
            deps.log?.warn('remote agent: retrying plugin engine open once after incomplete startup MCP handshake', {
              detail: describeStartupMcpError(error),
              kind,
              reconnect,
            });
            runId = reserveRun();
            continue;
          }
          if (pluginEngine && isRemoteExecMcpUnreadyError(error)) throw normalizedStartupMcpError(error);
          if (retriedRunLimit || !deps.pool || linkState === 'closed' || !isRemoteRunLimitError(error) || !await deps.pool.releaseForRetry(member)) throw error;
          retriedRunLimit = true;
          requireOpen();
          runId = reserveRun();
        }
      }
    } catch (error) {
      if (pluginEngine && deps.groupAssigned && !reconnect && !openDispatched) {
        throw new PluginGroupStartNotDispatchedError(error);
      }
      throw error;
    } finally {
      if (reconnect) timing.finish(status);
    }
  }

  async function reapply(client: RemoteAgentRunClient, started: RemoteStartedInfo | null = firstStarted): Promise<void> {
    const methods = new Set((started ?? firstStarted)?.methods ?? []);
    const steps: Array<[RemoteAgentMethod, unknown[]]> = [];
    const same = (a: readonly string[], b: readonly string[]) => a.length === b.length && a.every((dir, index) => dir === b[index]);
    if (Object.keys(vendorPatches).length && methods.has('setVendorOptions')) steps.push(['setVendorOptions', [vendorPatches]]);
    if ((libraryRoot || !same(extraDirs, openedDirs.extraDirs)) && methods.has('setExtraDirs')) {
      steps.push(['setExtraDirs', [workspace.virtualizeDirs(extraDirs), libraryRoot ? workspace.virtualizeDirs([libraryRoot])[0] : null]]);
    }
    if (!same(writableDirs, openedDirs.writableDirs) && methods.has('setWritableDirs')) {
      steps.push(['setWritableDirs', [workspace.virtualizeDirs(writableDirs)]]);
    }
    if (autoReviewFallback && methods.has('useCindyAutoReviewFallback')) steps.push(['useCindyAutoReviewFallback', []]);
    for (const [method, args] of steps) {
      try {
        await client.call(method, args);
      } catch (error) {
        deps.log?.warn('remote agent: restoring state after reconnect failed', { method, error: String(error) });
        const detail = error instanceof Error ? error.message : String(error);
        throw new Error(`[REMOTE_AGENT_UNAVAILABLE] Reconnected to the other computer but could not restore this task's settings (${method}): ${detail}`);
      }
    }
  }

  async function ensureConnected(): Promise<RemoteAgentRunClient> {
    for (;;) {
      if (linkState === 'closed') throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
      if (reconnecting) return reconnecting;
      if (linkState === 'connected' && active) return active;
      if (!releasing) break;
      await releasing.catch(() => undefined);
    }
    linkState = 'connecting';
    deps.onTaskGrantRenewable?.(false);
    let attempt: Promise<RemoteAgentRunClient> | null = null;
    attempt = (async () => {
      const connectOnce = async (skipAuthorization = false): Promise<RemoteAgentRunClient> => {
        if (!skipAuthorization) await deps.reconnectAuthorization?.(() => stateNow() !== 'closed');
        requireOpen();
        let reconnectedStarted: RemoteStartedInfo | null = null;
        const client = await connect(true, (started, runId) => {
          reconnectedStarted = started;
          controller?.onReconnected(started, runId);
        });
        if (stateNow() === 'connected' && activeNow() === client) {
          taskGrantReissued = false;
          deps.onTaskGrantRenewable?.(true);
        }
        touch();
        deps.log?.info('remote agent reconnected', { kind, runId: client.runId });
        try {
          await reapply(client, reconnectedStarted);
        } catch (error) {
          deps.onTaskGrantRenewable?.(false);
          if (stateNow() === 'connected' && activeNow() === client) {
            linkState = 'releasing';
            await closeRun(client);
          }
          throw error;
        }
        if (stateNow() !== 'connected' || activeNow() !== client) throw new Error('[REMOTE_AGENT_EXPIRED] The task has ended on this computer.');
        return client;
      };
      try {
        const connectWithRecovery = async (): Promise<RemoteAgentRunClient> => {
          try {
            return await connectOnce();
          } catch (error) {
            if (stateNow() === 'closed' || !deps.reconnectAuthorization
              || taskGrantReissued || !isSharedTaskAuthorizationDenied(error)) throw error;
            await deps.reconnectAuthorization(() => stateNow() !== 'closed', { force: true });
            taskGrantReissued = true;
            return await connectOnce(true);
          }
        };
        const client = await connectWithRecovery();
        restartResumeRequired = false;
        endedNativeResumeRequired = false;
        reconnectLocalBgNoticePending = true;
        return client;
      } catch (error) {
        restartResumeRequired = false;
        if (stateNow() === 'connecting') linkState = 'released';
        throw localizeRemoteError(error);
      } finally {
        if (reconnecting === attempt) reconnecting = null;
      }
    })();
    reconnecting = attempt;
    return attempt;
  }

  const link: RemoteAgentLink = {
    guardRunForArchive(runId, phase) {
      if (reconnecting || releasing || inflight || relay?.busy()
        || controller?.hasActiveTurn() || linkState === 'connecting') return false;
      if (isRecoveryArchiveRunId(runId)) {
        if (linkState !== 'released' || active || !latestRunId) return false;
        if (archiveRecoveryCheck?.recoveryId === runId) {
          if (archiveRecoveryCheck.runId !== latestRunId) return false;
        } else {
          if (phase !== 'check') return false;
          archiveRecoveryCheck = { recoveryId: runId, runId: latestRunId };
        }
      } else if (latestRunId !== runId) return false;
      if (phase === 'seal') {
        linkState = 'closed';
        if (active) {
          active.abandon('closed');
          closeRunMcpInstance(active.runId);
          active = null;
        }
      }
      return true;
    },
    live: async () => {
      if (reconnecting) return reconnecting.catch(() => null);
      return linkState === 'connected' ? active : null;
    },
    ensure: ensureConnected,
    begin: () => {
      inflight += 1;
      touch();
      let ended = false;
      return () => {
        if (ended) return;
        ended = true;
        inflight -= 1;
        touch();
      };
    },
    close: async (mode, reason) => {
      if (releasing) await releasing.catch(() => undefined);
      const client = active;
      linkState = 'closed';
      if (client) await client.close(mode, reason);
    },
  };

  const cancelStart = () => {
    if (linkState === 'closed') return;
    linkState = 'closed';
    const client = active;
    deps.log?.info('remote agent: task removed while starting; ending it on the other computer', {
      kind,
      ...(client ? { runId: client.runId } : {}),
    });
    active = null;
    if (client) {
      void client.close('close', 'navigation').catch(() => undefined);
      client.abandon('start-cancelled');
    }
    void disposeLocal().catch(error => {
      deps.log?.warn('remote agent: cancelled startup cleanup failed', { error: String(error) });
    });
  };
  signal.addEventListener('abort', cancelStart, { once: true });
  if (signal.aborted) cancelStart();
  try {
    await connect(false, (started, runId) => {
      firstStarted = started;
      controller = createRemoteAgentHandle({
        link,
        runId,
        sendDiagnosticHop: deps.sendDiagnosticHop,
        started,
        runtimeSelectionDeviceId: deps.runtimeSelectionDeviceId,
        sharedReconnectSendEvidence: () => {
          const capture = reconnectOfferCapture.getStore();
          return capture && capture.sessionId === opts.sessionId ? capture.evidence : undefined;
        },
        workspace,
        getExecutorCwd: () => executor.getCwd(),
        isOrcaWorker: () => isOrcaWorkerVendorOptions(vendorOptions),
        recordApproval: (action) => executor.recordApproval(action),
        cancelPendingConfirmations: () => executor.cancelPendingConfirmations(),
        onAbort: () => {
          executor.cancelQueuedCommands();
          relay?.cancelQueuedStarts();
          reconnectLocalBgNoticePending = false;
          backgroundNotifier?.onAbort();
          executor.syncBackgroundWork();
        },
        listLocalBackgroundTasks: () => {
          const tasks = executor.listActiveBackgroundTasks();
          const closing = closingCommandHandoff(opts.sessionId!);
          if (tasks.length && kind === 'claude-code' && deps.recoverSharedReconnect
            && closing && closing.sessionId === opts.sessionId) {
            pendingCommands = closing;
            return [];
          }
          return tasks;
        },
        stopLocalBackgroundTask: (taskId) => executor.stopBackgroundTask(taskId),
        findLocalBackgroundTaskOutputFile: (taskId) => executor.findBackgroundTaskOutputFile(taskId),
        ...(pluginEngine ? {
          peekReconnectLocalBackgroundJobsNote: () => {
            if (!reconnectLocalBgNoticePending) return undefined;
            const note = formatReconnectLocalBackgroundJobsNote(executor.listLocalBackgroundJobsForReconnectNotice());
            if (!note) {
              reconnectLocalBgNoticePending = false;
              return undefined;
            }
            return {
              note,
              consume: () => {
                reconnectLocalBgNoticePending = false;
              },
            };
          },
          ...(!opts.reviewMode && !hostToolsOnly && !isolatedBotProfile(opts.botRuntimeProfile) && deps.listPluginEngineSkills
            ? {
                expandSlashInvocation: async (text: string) => {
                  if (remoteSupportsHostedSkills) return null;
                  return expandPluginEngineSkillInvocation(
                    text,
                    () => deps.listPluginEngineSkills!({ workingDir: opts.workingDir }),
                    (message) => deps.log?.warn('remote agent: plugin-engine Skill invocation left unexpanded', { message }),
                  );
                },
              }
            : {}),
        } : {}),
        onInvalidResumeSession: opts.onInvalidResumeSession,
        mapEvent: pluginEngine
          ? (mcp.takeMcpToolResult
              ? createAcpMcpResultBackfiller({
                  takeMcpToolResult: mcp.takeMcpToolResult,
                  serverNames: [...mcp.servers.keys()],
                })
              : undefined)
          : deps.mapEvent?.(builtinKind),
        newId: deps.newId,
        ...(deps.groupSwitch?.takeNewRound ? { takeGroupNewRound: deps.groupSwitch.takeNewRound } : {}),
        onPermissionMode: (mode) => {
          if (permissionMode === mode) return;
          permissionMode = mode as typeof permissionMode;
          if (!readOnlyQuery) executor.setGateMode(executorGateModeFor(permissionMode, executionPlanMode));
        },
        onPlanMode: (enabled) => {
          planMode = enabled;
        },
        onExecutionPlanMode: (enabled) => {
          const next = enabled !== false;
          if (executionPlanMode === next) return;
          executionPlanMode = next;
          if (!readOnlyQuery) executor.setGateMode(executorGateModeFor(permissionMode, executionPlanMode));
        },
        onExtraDirs: (dirs, root) => {
          extraDirs = [...new Set(dirs)];
          libraryRoot = root ?? null;
          applyDirs();
        },
        onWritableDirs: (dirs) => {
          writableDirs = [...new Set(dirs)];
          applyDirs();
        },
        onVendorOptions: (patch) => {
          Object.assign(vendorOptions, patch);
          Object.assign(vendorPatches, JSON.parse(JSON.stringify(patch)) as Record<string, unknown>);
        },
        onModel: (next, modelOpts) => {
          model = next;
          if (modelOpts?.providerId !== undefined) providerId = modelOpts.providerId;
          if (modelOpts?.effort) effort = modelOpts.effort;
          if (modelOpts?.contextWindowBudget !== undefined) contextWindowBudget = modelOpts.contextWindowBudget ?? undefined;
          if (modelOpts?.compactionPolicy !== undefined) compactionPolicy = modelOpts.compactionPolicy ?? undefined;
        },
        onEffort: (next) => {
          effort = next;
        },
        onFastMode: (enabled) => {
          fastMode = enabled;
        },
        onThinkingEnabled: (enabled) => {
          thinkingEnabled = enabled;
        },
        onAutoReviewFallback: () => {
          autoReviewFallback = true;
        },
        dispose: disposeLocal,
        log: deps.log,
      });
      deps.registerActiveTurnCheck?.(controller.hasActiveTurn);
      const commands = kind === 'claude-code' && deps.recoverSharedReconnect && opts.sessionId
        ? startupHandoff?.sessionId === opts.sessionId ? startupHandoff.commands
          : !sharedReconnectQuotaProbe.getStore() ? retryHeldCommands(opts.sessionId, opts.workingDir, deps.commandShareId) : undefined
        : undefined;
      if (commands) {
        startupHandoff?.assertCurrent();
        commands.prepare(executor, opts.workingDir, deps.commandShareId, previous => {
          if (!backgroundNotifier) throw new Error('Shared command notifications unavailable');
          backgroundNotifier.dispose();
          backgroundNotifier = previous;
        });
        if (commands.released) commands.commit();
      }
    });
  } catch (error) {
    await disposeLocal();
    if (signal.aborted) throw new AgentStartupResourcesReleasedError(signal.reason);
    throw localizeRemoteError(error);
  } finally {
    signal.removeEventListener('abort', cancelStart);
  }
  touch();
  deps.log?.info('remote agent session started', { kind, runId: activeNow()?.runId });
  const handle = (controller as RemoteAgentHandleController | null)!.handle;
  if (deps.recoverSharedReconnect) {
    handle.hasReclaimedSharedRun = () => linkState === 'released' && idleReclaimedByHost;
  }
  return handle;
}

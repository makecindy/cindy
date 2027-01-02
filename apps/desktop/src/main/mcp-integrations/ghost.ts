import { pendingUpdateForGhost } from '../plugin-market/pendingUpdateCore.js';
import { EvaluationError } from '../cindy-evaluate/errors.js';
import { feedbackId, getPluginToolUi, parseFeedbackWrite, threadCursor } from '@cindy/plugin-protocol';
import type { AuthorReply, AuthorReplyApproval, ReviewMarkReadInput, ReviewReadQuery } from '../plugin-contributions/apiCore.js';

import { pluginToolVisible, compareCindyVersions, PLUGIN_UI_MIN_CINDY_VERSION } from '@cindy/plugin-protocol';

import type { PluginPageCall } from '../mcp-apps/pluginPageCall.js';

import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { HostPermissionRequester } from '../cindy-brain/ghostInstallConsentInteraction.js';

import type { PluginMarketService } from '../plugin-market/service.js';
import type { AgentPluginOperation } from '../cindy-brain/agentPluginManagement.js';
import type { PrepareAgentPluginUninstall } from '../cindy-brain/agentPluginUninstall.js';
import type { PluginUninstallConfirmation } from '../../shared/pluginManagement.js';
import { delistRequest, type DelistRequest } from '../../shared/pluginContributionContract.js';
import type { ContributionReleaseView, MyPluginFilter, MyPluginDetailView } from '../../shared/pluginContributions.js';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming.js';

import { throwIpcError } from '../utils/ipcValidate.js';
import { uiText } from '../uiText.js';
import { recordHostMcpPresentationReceipt } from './hostMcpPresentationStore.js';

import fs from 'node:fs';

import path from 'node:path';

import { createHash, randomUUID } from 'node:crypto';


import { buildGhostRosterPrompt, formatGhostRosterWithMeta, prepareStartupGhostToolInputSchema, type GhostRosterOptions } from 'cindy-tools';
import { installedGhostMatchingMarketPlugin } from '../plugin-market/marketRemovalCore.js';

import type {
  CindyForgeInstallResult,
  CindyForgePackResult,
  CindyForgePublishResult,
  CindyForgePublishStatusResult,
  CindyForgeScaffoldResult,
  CindyGhostInfo,
  CindyGhostsMcpDeps,
} from 'cindy-tools';

import { toolAutoReviewAction, type PermissionMode, type ReviewableAction, type AutoReviewDecision } from '@cindy/maker-core';

import {
  authorizedSessionPathStillBound,
  getLiziMcpSessionContext,
  resolveLiziMcpSessionContext,
  type LiziMcpSessionContext,
  type SessionPathAuthorization,
  type SessionPathAuthorizationRequest,
} from '@cindy/mcps';


import {
  GRANT_AUTHORIZATION_CHANGED_MESSAGE,
  GrantPolicyError,
  grantAttachmentsToGhost,
  MAX_GRANT_ATTACHMENTS,
  MAX_GRANT_ONLY_ATTACHMENTS,
  type ResolvedGrantSource,
} from '../cindy-brain/attachmentGrant.js';

import {
  collectDirFiles,
  getDirDepositVault,
  getSaveDepositVault,
  isDepositExcludedFileName,
  isPathInsideDir,
} from '../cindy-brain/dirDeposit.js';

import { GhostHandoffQuotaError, handoffMimeType } from '../cindy-brain/handoffStore.js';

import {
  getGhostGrantConfirmBridge as desktopGrantBridge,
  type GhostGrantFileItem,
  type GhostGrantLane,
} from '../cindy-brain/ghostGrantConfirmBridge.js';

import { deliverFiles, deliveryReference, type StatDeliveryRemote } from './deliverFilesCore.js';
import { classifyLocalAttachmentPath } from '../cindy-brain/ghostLocalPathGrant.js';

import { toolNotFoundMessage } from '../cindy-brain/pipeDispatcher.js';

import { sharedWorkspaceForGhost } from '../device-link/deviceShareBindingCore.js';
import {
  ownerScopedUserDataPath,
  activeOwnerScopeKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
  type ActiveAppSession,
} from '../appSessionState.js';

import {
  deriveGhostSessionContext,
  toGhostSessionContextSnapshot,
  isValidGhostId,
  GHOST_HANDOFF_FILES_ARG,
  GHOST_HANDOFF_MAX_BATCH_BYTES,
  GHOST_HANDOFF_MAX_BYTES_PER_FILE,
  GHOST_HANDOFF_MAX_FILES,
  GHOST_HANDOFF_QUOTA_BYTES,
  GHOST_HANDOFF_QUOTA_FILES,
  ghostInstallApprovalToken,
  ghostToolDeclaresHandoff,
  type GhostHandoffFile,
  type GhostSessionContextInjected,
  type GhostToolCallResult,
  type GhostSetupAssessment,
  type InstalledGhost,
} from '../../shared/ghost.js';

import {
  findInstalledGhostByInstanceId,
  installedGhostLogicalIdentity,
  deliveryNamespaceFields,
  installedGhostStoragePart,
  pluginStoragePart,
  resolveInstalledGhost,
} from '../../shared/pluginIdentity.js';

import { withCardToken } from '../cindy-brain/cardService.js';

import { fitGhostModelImages } from '../cindy-brain/ghostModelImages.js';

import { compressInlineImage } from './inlineImageCompressor.js';

import { drainGhostCallMedia } from '../cindy-brain/ghostMediaLedger.js';
import { withBlobIngestShared } from '../cindy-media/blobIngestGate.js';

import { GhostInstallTargetRequiredError } from '../cindy-brain/ghostInstallTarget.js';

import { getGhostSetupCoordinator as desktopSetupCoordinator } from '../cindy-brain/ghostSetupCoordinator.js';

import { createGhostVisibility } from '../cindy-brain/ghostVisibility.js';
import {
  buildRemoteGhostToolApprovalSnapshot,
  isRemoteSetupRequiredErrorCode,
  REMOTE_GHOST_MODEL_IMAGE_BUDGET_BYTES,
  RemoteGhostCallTracker,
  sanitizeRemoteGhostCallResult,
  validateRemoteGhostCallInput,
  type RemoteGhostApprovalSnapshot,
} from '../cindy-brain/remoteGhostCallBase.js';
import type { RemotePluginCatalogEntry } from '../device-link/remotePluginCallCore.js';
import type {
  RemotePluginCallerGuard,
  RemotePluginCallService,
} from '../device-link/remotePluginCallService.js';
import type { CindyGhostCallErrorCode, CindyRemoteGhostSummary } from 'cindy-tools';
import { registerStartupGhostToolTarget, STARTUP_GHOST_TOOLS_OWNER_KEY, startupGhostToolName } from '../cindy-brain/startupGhostTool.js';

import { invalidManualArgument, lookupManual, searchManuals } from '../cindy-brain/ghostManualLookup.js';

import { isGhostDisabledForWorkdir } from '../cindy-brain/ghostWorkdirPrefs.js';

import {
  loadForgeGuide, packGhostDir, prepareForgePackage, scaffoldGhostDir,
  type ForgePackOptions, type ForgePackResult, type ForgePreparedResult,
} from '../cindy-brain/forge.js';
import { describeForgeAuthoring } from '../cindy-brain/forgeAuthoringReview.js';
import { readForgeSimulationInstall, simulateForgePlugin } from '../cindy-brain/forgeSimulation.js';

import {
  completeForgePackStaging,
  getForgePackStagingController,
  releaseForgePackStaging,
} from '../cindy-brain/forgePackStaging.js';

import { ForgeAudienceError, ForgeAudiencePreviews } from '../plugin-publisher/forgeAudienceCore.js';
import { consumeForgePackForPublish, sameActiveAppSessionOwner } from '../cindy-brain/forgePackPublishConsume.js';

import { workdirWriteVerdict } from '../cindy-brain/fsSlot.js';

import type { MediaDownloadContext } from '../cindy-media/mediaDownload.js';

import * as ledger from '../cindy-media/ledger.js';

import { createPluginMediaReceipts, PLUGIN_MEDIA_PREFIX, receivePluginMedia, type PluginMediaPorts } from '../cindy-media/remotePluginMediaCore.js';
import { chatAttachmentOrigin } from '../cindy-media/attachmentGrantGate.js';

import { ghostSetupInteractionSessionId } from './ghostSetupInteractionSurface.js';
import { isUnattendedTurn } from './unattendedTurn.js';
import { readChannelToolScope } from '../im/shared/channelToolScope.js';

import { createForgeIconConverter } from './forgeIconConversion.js';

import {
  readAllowedBuiltinPluginIds,
} from './codexBuiltinToolPolicy.js';

import { connectGithubSignInResult } from '../git-context/githubConnection.js';
import { canUseGithubHostCredentials } from '../cindy-brain/GhostManager.js';

import { isSessionSharedTaskActive } from '../device-link/sharedTaskDispatch.js';
import { isSharedGuestTurnActive } from '../maker-host/sharedGuestTurnRegistry.js';
import { createLogger } from '../logger.js';

import { isIpcError } from '../../shared/ipc-errors.js';


export interface GhostGrantLiveSessionState {
  contributionAccountAllowed?: (acceptedOperation?: boolean) => Promise<boolean>;
  permissionMode: PermissionMode | null;
  remoteHostId: string | null;
  isCurrent?: () => boolean;
  reviewAction?: (action: ReviewableAction) => Promise<AutoReviewDecision>;
  autoReviewOwner?: 'native' | 'cindy';
}


export interface CindyGhostsHostDeps {
  pluginMarket?: Pick<PluginMarketService, 'query' | 'detail' | 'install'> & Partial<Pick<PluginMarketService, 'captureInstallationReporter'>>;
  pluginDevices?: {
    getLocalDeviceId(): string;
    deviceLabel(id: string): string;
    captureCaller(context: LiziMcpSessionContext): () => void;
    captureTarget(id: string): () => void;
    invoke: Parameters<typeof import('./remotePluginAgent.js').createRemotePluginAgent>[0]['invoke'];
    withAccountAccess<T>(sessionId: string | undefined, work: () => Promise<T>): Promise<T>;
  };
  createMediaDownloadContext?: (sessionId: string, sessionInstanceId: string) => MediaDownloadContext | undefined;
  getAppVersion?: () => string;
  isStartupToolSessionCurrent?: (sessionId: string, instanceId: string, workdir: string) => boolean;
  getLiveSessionGrantState?: (
    sessionId: string,
    sessionInstanceId: string,
  ) => GhostGrantLiveSessionState | null;
  requestHostPermission?: HostPermissionRequester;

}
type PreparedContributionSummary = ReturnType<typeof import('../plugin-contributions/prepared.js').getPreparedContribution>['summary'];
export interface ContributionConfirmation { preparedId: string; ghostId: string; version: string; sha256: string }
export interface ContributionSessionSource {
  open(caller: { sessionId: string; sessionInstanceId: string; current(): boolean; assert(): Promise<void>; assertAccepted(): Promise<void> }): {
    prepareContribution(storagePart: string): Promise<unknown>;
    preparedSummary(preparedId: string): PreparedContributionSummary;
    submitContribution(preparedId: string, confirmed: ContributionConfirmation): Promise<unknown>;
    contributionTransferStatus(transferId: string): unknown;
    cancelContribution(transferId: string): unknown;
    listMyPlugins(input: { query: string; filter: MyPluginFilter; cursor?: string }): Promise<unknown>;
    myPluginDetail(pluginId: string, cursor?: string): Promise<unknown>;
    myPluginSubmission(pluginId: string, submissionId: string): Promise<unknown>;
    readReviews(query: ReviewReadQuery): Promise<Record<string, unknown>>;
    markReviewRead(input: ReviewMarkReadInput): Promise<boolean>;
    replyToReview(input: AuthorReply, approve: AuthorReplyApproval): Promise<boolean>;
    myPluginReviewTarget(pluginId: string, releaseId: string): Promise<{ name: string; release: ContributionReleaseView }>;
    delistPlugin(input: DelistRequest): Promise<unknown>;
    cancelPluginReview(pluginId: string, release: { releaseId: string; sha256: string; revision: string }, confirmed: ContributionConfirmation): Promise<unknown>;
  };
  mapContributionError(error: unknown): never;
}
export interface GhostGatewayPorts {
  readRosterOptions?(): GhostRosterOptions | undefined;
  callEvaluate: typeof import('../cindy-evaluate/service.js').callEvaluate;
  readEvaluationImageFile: typeof import('../cindy-evaluate/service.js').readEvaluationImageFile;
  resolveEvaluationImage: (url: string) => { absPath: string };
  publishPluginAppResult: typeof import('../mcp-apps/pluginCards.js').publishPluginAppResult;
  pluginModelResult: typeof import('../mcp-apps/pluginCards.js').pluginModelResult;
  community: typeof import('../plugin-contributions/host.js');
  contributionOwnerKey: typeof import('../plugin-contributions/prepared.js').contributionOwnerKey;
  assertContributionOwner: typeof import('../plugin-contributions/prepared.js').assertContributionOwner;
  getPreparedContribution: typeof import('../plugin-contributions/prepared.js').getPreparedContribution;
  contributionSource?: ContributionSessionSource;
  createPluginMarketAgentTools: typeof import('../plugin-market/agentTools.js').createPluginMarketAgentTools;
  createTaskInstallConsentPrompt: typeof import('../cindy-brain/ghostInstallConsentInteraction.js').createTaskInstallConsentPrompt;
  getBotAuthorizationService: typeof import('../maker-ipc/botAuthorizationService.js').getBotAuthorizationService;
  isBotAuthorizationSession: typeof import('../maker-ipc/botAuthorizationHost.js').isBotAuthorizationSession;
  statRemoteDelivery?: StatDeliveryRemote;
  publishImage: typeof import('../cindy-media/publishImage.js').publishImage;
  getSessionFsSnapshot: typeof import('../localDb/ipc/sessions.js').getSessionFsSnapshot;
  getGhostCardService: typeof import('../cindy-brain/index.js').getGhostCardService;
  connectGhostGithubAccount?: typeof import('../cindy-brain/index.js').connectGhostGithubAccount;
  getGhostManager: typeof import('../cindy-brain/index.js').getGhostManager;
  observeLoadedPluginVersion?: typeof import('../cindy-brain/index.js').observeLoadedPluginVersion;
  executeAgentPluginOperation?: typeof import('../cindy-brain/index.js').executeAgentPluginOperation;
  prepareAgentPluginUninstall?: PrepareAgentPluginUninstall;
  createRemotePluginAgent?: typeof import('./remotePluginAgent.js').createRemotePluginAgent;
  listInstalledGhostsAsync: typeof import('../cindy-brain/index.js').listInstalledGhostsAsync;
  onManualRead?(instanceId: string): void;
  getGhostPipeDispatcher: typeof import('../cindy-brain/index.js').getGhostPipeDispatcher;
  getGhostSetupAssessment: typeof import('../cindy-brain/index.js').getGhostSetupAssessment;
  ghostForgeForbiddenRootDirs: typeof import('../cindy-brain/index.js').ghostForgeForbiddenRootDirs;
  captureGhostMutationOwnerForMcp: typeof import('../cindy-brain/index.js').captureGhostMutationOwnerForMcp;
  acquireGhostMutationLeaseForMcp: typeof import('../cindy-brain/index.js').acquireGhostMutationLeaseForMcp;
  installOrUpdateLocalGhostPackageFromForge: typeof import('../cindy-brain/index.js').installOrUpdateLocalGhostPackageFromForge;
  isGhostAvailableForActiveSession: typeof import('../cindy-brain/index.js').isGhostAvailableForActiveSession;
  getGhostHandoffStore: typeof import('../cindy-brain/index.js').getGhostHandoffStore;
  writeForgeScaffoldWithStableParent: typeof import('../cindy-brain/forgeScaffoldCapability.js').writeForgeScaffoldWithStableParent;
  forgeAudienceAccess: () => {
    lease: string;
    current(): boolean;
    api: import('../plugin-author/api.js').PluginAuthorApi;
    confirm: typeof import('../plugin-publisher/host.js').confirmVisibilityChange;
  } | null;
  currentPublisherIdentity: typeof import('../plugin-publisher/host.js').currentPublisherIdentity;
  currentPublishTargets: typeof import('../plugin-publisher/host.js').currentPublishTargets;
  getPluginPublisherOrchestrator: typeof import('../plugin-publisher/host.js').getPluginPublisherOrchestrator;
  startPluginPublish: typeof import('../plugin-publisher/host.js').startPluginPublish;
  blobStore: typeof import('../cindy-media/blobStore.desktop.js');
  commitMessageMediaRefs: typeof import('../cindy-media/chatAttachments.js').commitMessageMediaRefs;
  callCindyMedia: typeof import('../cindy-media/invocationService.js').callCindyMedia;
  resolveGhostAttachmentUrl: typeof import('./ghostAttachmentResolve.js').resolveGhostAttachmentUrl;
  forkForgeIconConversionHost: typeof import('./forgeIconConversionHost.js').forkForgeIconConversionHost;
  t: typeof import('../i18n.desktop.js').t;
  openGithubSignIn: typeof import('../git-context/githubSetupIpc.js').openGithubSignIn;
  readGithubConnection: typeof import('../git-context/githubSetupIpc.js').readGithubConnection;
  startGithubDeviceFlow: typeof import('../git-context/githubSetupIpc.js').startGithubDeviceFlow;
}

interface LocalSettingsToolCall {
  target: InstalledGhost;
  context: LiziMcpSessionContext;
  isCurrent(): boolean;
  timeoutMs?: number;
}

type PlatformService = "callEvaluate" | "readEvaluationImageFile" | "resolveEvaluationImage" | "community" | "contributionOwnerKey" | "assertContributionOwner" | "getPreparedContribution" | "createPluginMarketAgentTools" | "createTaskInstallConsentPrompt" | "publishImage" | "ghostForgeForbiddenRootDirs" | "installOrUpdateLocalGhostPackageFromForge" | "writeForgeScaffoldWithStableParent" | "forgeAudienceAccess" | "currentPublisherIdentity" | "currentPublishTargets" | "getPluginPublisherOrchestrator" | "startPluginPublish" | "callCindyMedia" | "forkForgeIconConversionHost" | "openGithubSignIn" | "readGithubConnection" | "startGithubDeviceFlow";
export type PluginGatewayPorts = Omit<GhostGatewayPorts, PlatformService> & Partial<Pick<GhostGatewayPorts, PlatformService>> & {
  getGhostGrantConfirmBridge?: typeof desktopGrantBridge;
  getGhostSetupCoordinator?: typeof desktopSetupCoordinator;
  getRemoteGhostCallTracker?: () => RemoteGhostCallTracker;
  getRemotePluginCallService?: () => RemotePluginCallService | null;
  captureRemotePluginCaller?: RemotePluginCallerGuard;
  pluginMedia?: PluginMediaPorts;
  setupFollowsToolCancellation?: boolean;
  isSessionGoalActive?: (sessionId: string) => Promise<boolean>;
};

export interface RemoteGhostCallRequest {
  externalCallId: string;
  callerDeviceId: string;
  ghostId: string;
  namespace?: string | null;
  tool: string;
  args?: Record<string, unknown>;
  attachments?: readonly unknown[];
  dir?: unknown;
  saveDir?: unknown;
  grantOnly?: unknown;
  setupPlan?: unknown;
  hop?: number;
  expectedApprovalToken?: string;
  signal?: AbortSignal;
  isCurrent?: () => boolean;
}

export type RemoteGhostCallResponse =
  | {
    ok: true;
    result: unknown;
    images?: Array<{ data: string; mimeType: string }>;
    imagesOmitted?: number;
  }
  | {
    ok: false;
    errorCode: string;
    message: string;
    candidates?: Array<{ ghostId: string; namespace?: string | null }>;
  };

export interface RemoteGhostManualRequest {
  ghostId: string;
  namespace?: string | null;
  path?: string;
  query?: string;
  section?: string;
  toc?: boolean;
  offset?: number;
  limit?: number;
}

export function publishTargetsFromPort(
  port: (() => Array<'organization' | 'public'> | null) | undefined,
): Array<'organization' | 'public'> | null {
  return port?.() ?? null;
}

export const PLUGIN_MARKET_DISCOVERY_POLICY =
  '插件市场发现策略（宿主规则）：当任务需要访问某外部服务的账号数据或执行操作，且上方已装插件中无匹配项时，先用 `ghost_market_search` 查市场再考虑让用户登录浏览器；命中已装但禁用插件时提醒用户在主界面侧边栏「插件」中启用，不要重装或擅自启用。用户明确指定使用浏览器、仅浏览公开页面或已有授权流程时照原路径执行。';

export function appendPluginMarketDiscoveryPolicy(roster: string): string {
  const trimmed = roster.trim();
  return trimmed ? `${trimmed}\n\n${PLUGIN_MARKET_DISCOVERY_POLICY}` : PLUGIN_MARKET_DISCOVERY_POLICY;
}

export function createGhostGateway(ports: PluginGatewayPorts) {
const { classifyGhostVisibility, classifyInstalledGhostVisibility, preferLatestLocalOrPublicGhosts } = createGhostVisibility(ports.t);
const { publishPluginAppResult, pluginModelResult, getBotAuthorizationService, isBotAuthorizationSession, getSessionFsSnapshot, getGhostCardService, connectGhostGithubAccount, getGhostManager, listInstalledGhostsAsync, getGhostPipeDispatcher, getGhostSetupAssessment, captureGhostMutationOwnerForMcp, acquireGhostMutationLeaseForMcp, isGhostAvailableForActiveSession, getGhostHandoffStore, blobStore, commitMessageMediaRefs, resolveGhostAttachmentUrl, t } = ports;
const getGhostGrantConfirmBridge = ports.getGhostGrantConfirmBridge ?? desktopGrantBridge;
const getGhostSetupCoordinator = ports.getGhostSetupCoordinator ?? desktopSetupCoordinator;
const defaultRemoteGhostCallTracker = new RemoteGhostCallTracker();
const pluginMediaReceipts = createPluginMediaReceipts();
const receiptScope = (id?: string, instance?: string) =>
  JSON.stringify([activeOwnerScopeKey(), getActiveAppSession().generation, id, instance]);
const audiencePreviews = new ForgeAudiencePreviews();
const getRemoteGhostCallTracker = () => ports.getRemoteGhostCallTracker?.() ?? defaultRemoteGhostCallTracker;
const getRemotePluginCallService = () => ports.getRemotePluginCallService?.() ?? null;

function toRemoteGhostSummary(entry: RemotePluginCatalogEntry): CindyRemoteGhostSummary {
  const label = entry.deviceName ?? entry.deviceId;
  return {
    device: entry.deviceId,
    ...(entry.deviceName ? { device_name: entry.deviceName } : {}),
    ghost_id: entry.ghostId,
    ...(entry.namespace !== undefined ? { namespace: entry.namespace } : {}),
    name: entry.name,
    ...(entry.whenToUse ? { when_to_use: entry.whenToUse } : {}),
    ...(entry.description ? { description: entry.description } : {}),
    ...(entry.accountHint ? { account_hint: entry.accountHint } : {}),
    execution_note: `运行在「${label}」，可访问该电脑环境，不可访问本机工作区；跨设备仅支持纯工具调用。`,
  };
}
function requireService<K extends PlatformService>(key: K): GhostGatewayPorts[K] {
  const service = ports[key];
  if (!service) throwIpcError('UNSUPPORTED_CAPABILITY', 'The execution Host has not connected this service: ' + key);
  return service as GhostGatewayPorts[K];
}

function forgePublishTargets(): Array<'organization' | 'public'> | null {
  return publishTargetsFromPort(ports.currentPublishTargets);
}


const log = createLogger('mcp/cindy');

const MAX_FORGE_ICON_SOURCE_BYTES = 25 * 1024 * 1024;

const GHOST_NO_AGENT_SURFACE_MESSAGE =
  '该插件未声明可供调用的工具或可供读取的手册;不要重试,改用其它方式完成。';


const convertForgeIconToPng = createForgeIconConverter({
  fork: () => requireService('forkForgeIconConversionHost')(),
});


const CINDY_FORGE_GRANT_ID = 'cindy-forge';

const CINDY_SESSION_FS_GRANT_ID = 'cindy-session-fs';


function classifyForgeSourceRelativeToWorkdir(
  source: string,
  workdir: string,
): 'inside' | 'outside' | 'unknown' {
  try {
    const realWorkdir = fs.realpathSync.native(path.resolve(workdir));
    let cursor = path.resolve(source);
    const { root } = path.parse(cursor);
    while (true) {
      try {
        const realSource = fs.realpathSync.native(cursor);
        return isPathInsideDir(realWorkdir, realSource) ? 'inside' : 'outside';
      } catch {
        if (cursor === root) return 'unknown';
        const parent = path.dirname(cursor);
        if (parent === cursor) return 'unknown';
        cursor = parent;
      }
    }
  } catch {
    return 'unknown';
  }
}


function resolveCanonicalForgeDir(source: string): string {
  let cursor = path.resolve(source);
  const tail: string[] = [];
  const { root } = path.parse(cursor);
  while (true) {
    try {
      const real = fs.realpathSync.native(cursor);
      return path.join(real, ...tail);
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') return path.resolve(source);
      if (cursor === root) return path.resolve(source);
      const parent = path.dirname(cursor);
      if (parent === cursor) return path.resolve(source);
      tail.unshift(path.basename(cursor));
      cursor = parent;
    }
  }
}


type ForgeOutsideAccess =
  | { ok: true; allowOutsideWorkdir: false; isCurrent: () => boolean }
  | {
      ok: true;
      allowOutsideWorkdir: true;
      authorizedDir: string;
      isCurrent?: () => boolean;
    }
  | { ok: false; errorCode: 'PERMISSION_DENIED'; message: string };


function forgeOutsidePackFlags(access: Extract<ForgeOutsideAccess, { ok: true }>): {
  allowOutsideWorkdir?: boolean;
  authorizedDir?: string;
  isCurrent?: () => boolean;
} {
  return {
    ...(access.allowOutsideWorkdir ? {
      allowOutsideWorkdir: true,
      authorizedDir: access.authorizedDir,
    } : {}),
    ...(access.isCurrent ? { isCurrent: access.isCurrent } : {}),
  };
}


function requireLiveSessionInstance(
  sessionId: string | undefined,
  sessionInstanceId: string | undefined,
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'],
): { ok: true; sessionId: string; sessionInstanceId: string } | { ok: false; message: string } {
  if (!sessionId || !sessionInstanceId || !getLiveSessionGrantState) {
    return {
      ok: false,
      message: '当前调用无法确认任务实例，不能读写工作目录外的路径。请在本机已打开的任务里重试。',
    };
  }
  try {
    if (!getLiveSessionGrantState(sessionId, sessionInstanceId)) {
      return {
        ok: false,
        message: '当前任务实例已失效，不能读写工作目录外的路径。请用当前任务重试。',
      };
    }
  } catch {
    return {
      ok: false,
      message: '当前任务权限状态读不到，不能读写工作目录外的路径。请用当前任务重试。',
    };
  }
  return { ok: true, sessionId, sessionInstanceId };
}


async function authorizeForgeOutsideWorkdir(params: {
  dir: string;
  sessionWorkdir: string;
  sessionContext: LiziMcpSessionContext | undefined;
  toolName: 'ghost_forge_scaffold' | 'ghost_forge_pack' | 'ghost_forge_install';
  operation: 'read' | 'write';
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
}): Promise<ForgeOutsideAccess> {
  const location = classifyForgeSourceRelativeToWorkdir(params.dir, params.sessionWorkdir);
  if (location !== 'outside') {
    try {
      const { sessionId, sessionInstanceId } = params.sessionContext ?? {};
      const live = sessionId && sessionInstanceId
        ? params.getLiveSessionGrantState?.(sessionId, sessionInstanceId) : null;
      if (live?.permissionMode && live.permissionMode !== 'plan'
        && !live.remoteHostId && live.isCurrent?.() === true) {
        return { ok: true, allowOutsideWorkdir: false, isCurrent: live.isCurrent };
      }
    } catch { }
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }
  const live = requireLiveSessionInstance(
    params.sessionContext?.sessionId,
    params.sessionContext?.sessionInstanceId,
    params.getLiveSessionGrantState,
  );
  if (!live.ok) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: live.message };
  }
  const authorizedDir = resolveCanonicalForgeDir(params.dir);
  let size = 0;
  let isDirectory = true;
  try {
    const stat = fs.statSync(authorizedDir);
    isDirectory = stat.isDirectory() || stat.isSymbolicLink();
    size = stat.size;
  } catch {
  }
  const granted = await requestGrantConfirm({
    ghostId: CINDY_FORGE_GRANT_ID,
    sessionId: live.sessionId,
    sessionInstanceId: live.sessionInstanceId,
    lane: 'forge_source',
    requiresResolvedPathReview: path.relative(path.resolve(params.dir), authorizedDir) !== '',
    items: [{
      name: path.basename(authorizedDir) || authorizedDir,
      absPath: authorizedDir,
      size,
      isDirectory,
    }],
    toolName: params.toolName,
    operation: params.operation,
    getLiveSessionGrantState: params.getLiveSessionGrantState,
  });
  if (!granted.ok) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: granted.message };
  }
  if (!granted.isCurrent) {
    return {
      ok: false,
      errorCode: 'PERMISSION_DENIED',
      message: '当前任务实例已失效，不能读写工作目录外的路径。请用当前任务重试。',
    };
  }
  if (granted.isCurrent() === false) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }
  return {
    ok: true,
    allowOutsideWorkdir: true,
    authorizedDir,
    isCurrent: granted.isCurrent,
  };
}


function assertForgeGrantCurrent(access: Extract<ForgeOutsideAccess, { ok: true }>): ForgeOutsideAccess {
  if (access.isCurrent?.() !== true) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }
  return access;
}


function denyOutsideSessionPath(reason: string): SessionPathAuthorization {
  return { allowed: false, reason };
}


async function authorizeDesktopSessionPath(
  request: SessionPathAuthorizationRequest,
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'],
): Promise<SessionPathAuthorization> {
  if (request.remoteHostId) {
    return {
      allowed: false,
      reason: '远程会话不能授权控制端本机路径。请改用当前任务工作目录内的路径，或在本机会话中重试。',
    };
  }
  const live = requireLiveSessionInstance(request.sessionId, request.sessionInstanceId, getLiveSessionGrantState);
  if (!live.ok) return denyOutsideSessionPath(live.message);
  let size = 0;
  let isDirectory = false;
  try {
    const stat = fs.statSync(request.path);
    isDirectory = stat.isDirectory();
    size = stat.size;
  } catch {
  }
  const granted = await requestGrantConfirm({
    ghostId: CINDY_SESSION_FS_GRANT_ID,
    sessionId: live.sessionId,
    sessionInstanceId: live.sessionInstanceId,
    lane: 'outside_workdir',
    requiresResolvedPathReview: true,
    items: [{
      name: path.basename(request.path) || request.path,
      absPath: request.path,
      size,
      isDirectory,
    }],
    toolName: request.toolName,
    operation: request.operation,
    getLiveSessionGrantState,
  });
  if (!granted.ok) return denyOutsideSessionPath(granted.message);
  if (!granted.isCurrent) {
    return denyOutsideSessionPath('当前任务实例已失效，不能读写工作目录外的路径。请用当前任务重试。');
  }
  if (granted.isCurrent() === false) {
    return { allowed: false, reason: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }
  return { allowed: true, isCurrent: granted.isCurrent };
}


type ForgeSourceSuccess = Extract<ForgePackResult | ForgePreparedResult, { ok: true }>;

async function packForgeSource<Result extends ForgeSourceSuccess>(
  build: (dir: string, options: ForgePackOptions) => Promise<Result | Extract<ForgePackResult, { ok: false }>>,
  dir: string,
  sessionWorkdir: string,
  iconSource?: string,
  packFlags: {
    allowOutsideWorkdir?: boolean;
    authorizedDir?: string;
    isCurrent?: () => boolean;
  } = {},
) {
  let iconPng: Buffer | undefined;
  if (iconSource !== undefined) {
    try {
      const resolved = blobStore.resolveSafe(iconSource);
      if (!resolved.mimeType.startsWith('image/')) {
        throw new Error('icon_source 不是图片');
      }
      const stat = await fs.promises.stat(resolved.absPath);
      if (!stat.isFile() || stat.size <= 0 || stat.size > MAX_FORGE_ICON_SOURCE_BYTES) {
        throw new Error(`icon_source 体积必须在 1–${MAX_FORGE_ICON_SOURCE_BYTES} 字节之间`);
      }
      iconPng = await convertForgeIconToPng(resolved.absPath);
    } catch (err) {
      log.warn('ghost forge icon fallback', {
        dir,
        error: err instanceof Error ? err.message : String(err),
      });
    }
  }
  if (packFlags.isCurrent?.() === false) {
    return {
      ok: false as const,
      result: { ok: false as const, errorCode: 'PERMISSION_DENIED' as const, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE },
    };
  }
  const packOptions = {
    sessionWorkdir,
    forbiddenRootDirs: requireService('ghostForgeForbiddenRootDirs')(),
    ...(packFlags.allowOutsideWorkdir
      ? {
          allowOutsideWorkdir: true,
          authorizedDir: packFlags.authorizedDir,
        }
      : {}),
    ...(packFlags.isCurrent ? { isCurrent: packFlags.isCurrent } : {}),
  };
  let packed = await build(dir, iconPng ? { ...packOptions, iconPng } : packOptions);
  if (!packed.ok && iconPng) {
    iconPng = undefined;
    packed = await build(dir, packOptions);
  }
  if (!packed.ok) return { ok: false as const, result: packed };
  let iconNote = '';
  if (iconSource !== undefined) {
    iconNote = iconPng ? 'AI 图标已嵌入包内。'
      : packed.manifest.icon ? 'AI 图标处理失败，包内保留源码原图标。' : 'AI 图标处理失败，使用默认符号。';
  }
  return { ok: true as const, packed, iconNote, authoring: describeForgeAuthoring(packed.manifest, iconPng !== undefined) };
}


type GhostGrantApprovalSource = 'user' | 'full-access' | 'auto-review';


type GhostGrantTarget = {
  approvalToken: string;
  isCurrent: () => boolean;
};


const GRANT_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;


const GRANT_PREVIEW_MAX_ITEMS = 8;


const GRANT_BATCH_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;


function grantBatchTooLargeMessage(): string {
  return `本批附件总体积过大(超过 ${Math.floor(GRANT_BATCH_MAX_TOTAL_BYTES / (1024 * 1024))}MB),请拆成多批过户`;
}


function buildGrantPreviewDataUrl(buffer: Uint8Array, mimeType: string): string | undefined {
  if (!mimeType.startsWith('image/') || buffer.byteLength > GRANT_PREVIEW_MAX_BYTES)
    return undefined;
  return `data:${mimeType};base64,${Buffer.from(buffer).toString('base64')}`;
}


const dirGrantMemory = new Set<string>();


function dirGrantMemoryKey(
  sessionId: string,
  ghostId: string,
  approvalToken: string,
  lane: string,
  realPath: string,
): string {
  const folded = process.platform === 'win32' ? realPath.toLowerCase() : realPath;
  return [sessionId, ghostId, approvalToken, lane, folded].join('\u0000');
}


function acceptsSharedWorkspace(manifest: InstalledGhost['manifest']) {
  return manifest.schemaVersion === 3 && manifest.sharedWorkspaceContext === true;
}

async function buildGhostSessionContext(
  sessionId: string | null,
  alsWorkdir: string | null,
  sharedWorkspaceContext: boolean,
  remoteDeviceId?: string,
): Promise<GhostSessionContextInjected> {
  if (remoteDeviceId) return deriveGhostSessionContext(sessionId, null, null, remoteDeviceId);
  const [snapshot, goalActive] = await Promise.all([
    sessionId ? getSessionFsSnapshot(sessionId) : Promise.resolve(null),
    sessionId && sessionGoalActiveProvider
      ? Promise.resolve(sessionGoalActiveProvider(sessionId)).catch(() => false)
      : Promise.resolve(false),
  ]);
  if (sharedWorkspaceContext && sessionId && snapshot?.workingDir && /[\\/]device-share-workspaces[\\/]/i.test(snapshot.workingDir)) {
    const sharedWorkspace = sharedWorkspaceForGhost(ownerScopedUserDataPath(), sessionId, snapshot.workingDir);
    if (sharedWorkspace) {
      return deriveGhostSessionContext(sessionId, null, {
        workingDir: null, remoteHostId: null, workdirIsReadOnly: true, sharedWorkspace,
      });
    }
  }
  return deriveGhostSessionContext(
    sessionId,
    alsWorkdir,
    snapshot
      ? toGhostSessionContextSnapshot(snapshot, {
          workdirIsReadOnly:
            workdirWriteVerdict(snapshot.permissionMode, snapshot.planModeEnabled) === 'deny',
          goalActive,
        })
      : null,
  );
}


type ForgeSessionFsGate =
  | { ok: true; workingDir: string }
  | {
      ok: false;
      errorCode: 'WORKDIR_NOT_LOCAL' | 'WORKDIR_READ_ONLY';
      message: string;
    };


async function withForgeOwnerLease<T>(
  operation: (owner: ActiveAppSession) => Promise<T>,
): Promise<T> {
  const owner = captureGhostMutationOwnerForMcp();
  const release = acquireGhostMutationLeaseForMcp(owner);
  try {
    return await operation(owner);
  } finally {
    release();
  }
}


async function getForgeSessionFsGate(
  sessionContext: LiziMcpSessionContext | undefined,
): Promise<ForgeSessionFsGate> {
  const sessionId = sessionContext?.sessionId ?? null;
  if (!sessionId) {
    return {
      ok: false,
      errorCode: 'WORKDIR_NOT_LOCAL',
      message: 'Forge requires an authoritative local session workdir',
    };
  }
  const snapshot = await getSessionFsSnapshot(sessionId);
  if (!snapshot?.workingDir || snapshot.remoteHostId) {
    return {
      ok: false,
      errorCode: 'WORKDIR_NOT_LOCAL',
      message: 'Forge cannot use a remote or unverified session workdir on the local host',
    };
  }
  if (workdirWriteVerdict(snapshot.permissionMode, snapshot.planModeEnabled) === 'deny') {
    return {
      ok: false,
      errorCode: 'WORKDIR_READ_ONLY',
      message: 'Forge is disabled while the current session workdir is read-only or in plan mode',
    };
  }
  return { ok: true, workingDir: snapshot.workingDir };
}


function ghostDisplayName(ghostId: string): string {
  if (ghostId === CINDY_FORGE_GRANT_ID) return 'Forge';
  if (ghostId === CINDY_SESSION_FS_GRANT_ID) return 'Cindy';
  const g = findInstalledGhostByInstanceId(getGhostManager().list(), ghostId);
  return g?.manifest.name ?? ghostId;
}


function isInsideSessionWorkdir(targetAbs: string, workdirAbs: string | null): boolean {
  if (!workdirAbs) return false;
  try {
    return isPathInsideDir(fs.realpathSync.native(workdirAbs), fs.realpathSync.native(targetAbs));
  } catch {
    return false;
  }
}


const GRANT_CONFIRM_TIMEOUT_FACTS =
  'Cindy 弹出了确认卡，时限内没有人确认，本次调用已取消，那张卡也已撤下。这不是用户拒绝。'
  + '用户可在运行 Cindy 的电脑或已升级的同账号远程桌面控制端确认（手机和 IM 里暂无法确认）。'
  + '不要自动重试；请告诉用户这一步需要由其点击允许，等用户表示可以确认后再重新调用一次（会弹出新的确认卡）';
const GRANT_CONFIRM_TIMEOUT_MESSAGE =
  `文件授权确认超时：${GRANT_CONFIRM_TIMEOUT_FACTS}，或改用不需要这次授权的办法（例如请用户把文件放进当前工作目录，或作为附件发进对话）。`;
const LOCAL_PATH_REVEAL_TIMEOUT_MESSAGE =
  `本机路径确认超时：${GRANT_CONFIRM_TIMEOUT_FACTS}，或改用不需要本机路径的办法（例如直接用受管地址把媒体展示给用户，并说明你没能自己检查）。`;

const SSH_LOCAL_DIR_REQUIRED_MESSAGE =
  'SSH 任务的工作目录在远程主机上，插件只能使用运行 Cindy 的电脑上已有的目录或文件（绝对路径）。请先用已授权的远端文件工具把文件取回本机，再传本机路径；保存结果请传本机已有的目录。';

type GrantConfirmFailure = { ok: false; errorCode?: string; message: string };

async function requestGrantConfirm(params: {
  ghostId: string;
  target?: GhostGrantTarget;
  sessionId: string | null;
  sessionInstanceId: string | null;
  lane: GhostGrantLane;
  items: GhostGrantFileItem[];
  requiresResolvedPathReview?: boolean;
  toolName?: string;
  operation?: 'read' | 'write';
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
}): Promise<
  | { ok: true; approvalSource: GhostGrantApprovalSource; allowDirs?: boolean; isCurrent?: () => boolean }
  | GrantConfirmFailure
> {
  const targetIsCurrent = params.target?.isCurrent;
  let isCurrent = targetIsCurrent;
  const expired = () => isCurrent?.() === false;
  const denied = { ok: false as const, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  if (expired()) return denied;
  if (params.sessionId && params.sessionInstanceId && params.getLiveSessionGrantState) {
    try {
      const live = params.getLiveSessionGrantState(params.sessionId, params.sessionInstanceId);
      const sessionIsCurrent = live?.isCurrent;
      isCurrent = targetIsCurrent
        ? () => targetIsCurrent() && sessionIsCurrent?.() !== false
        : sessionIsCurrent;
      if (expired()) return denied;
      if (live?.permissionMode === 'bypassPermissions' && !live.remoteHostId) {
        log.info('ghost grant: Full Access auto-approved outside-workdir handoff', {
          ghostId: params.ghostId,
          lane: params.lane,
          count: params.items.length,
          grantSource: 'full-access',
        });
        return { ok: true, approvalSource: 'full-access', isCurrent };
      }
      if (live?.permissionMode === 'auto' && live.reviewAction) {
        if (!params.requiresResolvedPathReview && live.autoReviewOwner === 'native' && !live.remoteHostId && live.isCurrent?.() === true && isCurrent?.() === true) {
          log.debug('ghost grant: native reviewer owns handoff', { lane: params.lane });
          return { ok: true, approvalSource: 'auto-review', isCurrent };
        }
        const decision = await live.reviewAction(toolAutoReviewAction('plugin_file_handoff', {
          ghostId: params.ghostId,
          lane: params.lane,
          ...(params.toolName ? { sourceTool: params.toolName } : {}),
          ...(params.operation ? { operation: params.operation } : {}),
          files: params.items.map(({ absPath, size, mimeType, isDirectory }) => ({ absPath, size, mimeType, isDirectory })),
        }, live.remoteHostId ? 'These are files on the controller, NOT the remote task filesystem.' : undefined));
        if (expired()) return denied;
        if (decision.verdict === 'allow' && !live.remoteHostId) {
          log.info('ghost grant: AI approved outside-workdir handoff', { ghostId: params.ghostId, lane: params.lane, grantSource: 'auto-review' });
          return { ok: true, approvalSource: 'auto-review', isCurrent };
        }
        if (decision.verdict === 'block') return { ok: false, message: decision.reason ?? 'Automatic review denied this file handoff.' };
      }
    } catch (error) {
      log.warn('ghost grant: live permission lookup failed; falling back to confirmation', {
        ghostId: params.ghostId,
        lane: params.lane,
        errorType: error instanceof Error ? error.name : typeof error,
      });
    }
  }
  if (expired()) return denied;
  const bridge = getGhostGrantConfirmBridge();
  if (!bridge) {
    return {
      ok: false,
      message:
        '该路径在当前会话工作目录之外,需要用户确认才能过户,但确认通道未就绪;请让用户把文件移入工作目录或作为附件发进聊天',
    };
  }
  if (!params.sessionId) {
    return {
      ok: false,
      message:
        '该路径在当前会话工作目录之外,需要用户确认才能过户,但当前调用没有会话语境无法弹出确认框;请让用户把文件作为附件发进聊天',
    };
  }
  const decision = await bridge.request(params.sessionId, {
    ghostId: params.ghostId,
    ghostName: ghostDisplayName(params.ghostId),
    lane: params.lane,
    items: params.items,
    ...(params.toolName ? { sourceTool: params.toolName } : {}),
    ...(params.operation ? { operation: params.operation } : {}),
  });
  if (!decision.confirmed && decision.reason === 'lifecycle_invalidated') {
    return { ok: false, errorCode: 'PLUGIN_LIFECYCLE_INVALIDATED',
      message: 'Cindy 已因执行生命周期失效结束本次确认（lifecycle_invalidated），并非用户手动拒绝；本次没有授予文件权限。' };
  }
  if (expired()) return denied;
  if (decision.confirmed) {
    return { ok: true, approvalSource: 'user', allowDirs: decision.allowDirs, isCurrent };
  }
  return {
    ok: false,
    message:
      decision.reason === 'timeout'
        ? GRANT_CONFIRM_TIMEOUT_MESSAGE
        : decision.reason === 'session_closed' || decision.reason === 'session_aborted'
          ? `Cindy 已取消本次过户请求（${decision.reason}），并非用户手动拒绝。`
          : '用户拒绝了本次过户请求,不要重试;如确有需要请先与用户沟通',
  };
}


async function requestMediaPathRevealConfirm(params: {
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
  absPath: string;
  mimeType: string;
  remote?: { deviceId: string; size: number };
}): Promise<{ ok: true; isCurrent?: () => boolean } | { ok: false; errorCode: string; message: string }> {
  let isCurrent: (() => boolean) | undefined;
  const expired = () => isCurrent?.() === false;
  const denied = { ok: false as const, errorCode: 'LOCAL_PATH_REVEAL_DENIED',
    message: 'Task or Plan permissions changed; retry with the current scope.' };
  if (!params.sessionId) {
    return {
      ok: false,
      errorCode: 'LOCAL_PATH_REVEAL_CONFIRM_UNAVAILABLE',
      message: '当前调用没有会话语境，无法让用户确认是否把本机路径返回给 Agent',
    };
  }
  if (params.sessionInstanceId && params.getLiveSessionGrantState) {
    try {
      const live = params.getLiveSessionGrantState(params.sessionId, params.sessionInstanceId);
      if (!live) return denied;
      isCurrent = live.isCurrent;
      if (expired()) return denied;
      if (live.permissionMode === 'bypassPermissions' && !live.remoteHostId) {
        return { ok: true, isCurrent };
      }
      if (live.permissionMode === 'auto' && live.reviewAction) {
        if (live.autoReviewOwner === 'native' && !live.remoteHostId && live.isCurrent?.() === true && isCurrent?.() === true) {
          log.debug('ghost media: native reviewer owns path reveal');
          return { ok: true, isCurrent };
        }
        const decision = await live.reviewAction(toolAutoReviewAction('cindy_media.resolve_local_path', {
          path: params.absPath, mimeType: params.mimeType,
          ...(params.remote ? { sourceDeviceId: params.remote.deviceId, size: params.remote.size } : {}),
        }, params.remote ? 'Retrieve this managed media from the source device and return the local path to the agent.'
          : 'Return the controller local path of this managed media to the agent.'));
        if (expired()) return denied;
        if (decision.verdict === 'allow') return { ok: true, isCurrent };
        if (decision.verdict === 'block') return {
          ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED', message: decision.reason ?? 'Automatic review denied revealing this path.',
        };
      }
    } catch {
    }
  }
  if (expired()) return denied;
  const bridge = getGhostGrantConfirmBridge();
  if (!bridge) {
    return {
      ok: false,
      errorCode: 'LOCAL_PATH_REVEAL_CONFIRM_UNAVAILABLE',
      message: '本机路径确认通道未就绪，请稍后重试',
    };
  }
  let size: number;
  try {
    if (params.remote) {
      size = params.remote.size;
    } else {
      const stat = fs.lstatSync(params.absPath);
      if (stat.isSymbolicLink() || !stat.isFile()) throw new Error('not a file');
      size = stat.size;
    }
  } catch {
    return {
      ok: false,
      errorCode: 'MEDIA_FILE_NOT_FOUND',
      message: '该受管媒体文件在确认前已不存在',
    };
  }
  const decision = await bridge.request(params.sessionId, {
    ghostId: 'cindy-media',
    ghostName: params.remote ? 'Cindy Media · 从设备取回 ' + params.remote.deviceId : 'Cindy Media',
    lane: 'reveal_path',
    items: [
      {
        name: path.basename(params.absPath),
        absPath: params.absPath,
        size,
        mimeType: params.mimeType,
      },
    ],
  });
  if (!decision.confirmed && decision.reason === 'lifecycle_invalidated') {
    return { ok: false, errorCode: 'PLUGIN_LIFECYCLE_INVALIDATED',
      message: 'Cindy 已因执行生命周期失效结束本次确认（lifecycle_invalidated），并非用户手动拒绝；本次没有授予文件权限。' };
  }
  if (expired()) return denied;
  if (decision.confirmed) return { ok: true, isCurrent };
  if (decision.reason === 'timeout') {
    return { ok: false, errorCode: 'LOCAL_PATH_REVEAL_TIMEOUT', message: LOCAL_PATH_REVEAL_TIMEOUT_MESSAGE };
  }
  return {
    ok: false,
    errorCode: 'LOCAL_PATH_REVEAL_DENIED',
    message:
      decision.reason === 'session_closed' || decision.reason === 'session_aborted'
        ? `Cindy 已取消本机路径确认（${decision.reason}），并非用户手动拒绝。`
        : '用户未允许把本机路径返回给 Agent，不要重试',
  };
}


async function prepareLocalPathAttachments(params: {
  urls: string[];
  ghostId: string;
  target: GhostGrantTarget;
  workdirAbs: string | null;
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
  maxCount: number;
}): Promise<
  { ok: true; resolved: Map<string, ResolvedGrantSource>; isCurrent?: () => boolean } | GrantConfirmFailure
> {
  const resolved = new Map<string, ResolvedGrantSource>();
  let isCurrent = params.target.isCurrent;
  if (params.urls.length > params.maxCount) return { ok: true, resolved };
  const outside: Array<{
    url: string;
    absPath: string;
    mimeType: string;
    size: number;
    name: string;
  }> = [];
  for (const url of params.urls) {
    let handledByChain = true;
    try {
      resolveGhostAttachmentUrl(url);
    } catch {
      handledByChain = false;
    }
    if (handledByChain) continue;
    const c = classifyLocalAttachmentPath(url, params.workdirAbs, {
      mimeForExt: blobStore.mimeForExt,
    });
    if (c.kind === 'not-local') continue;
    if (c.kind === 'unsupported-type') {
      return {
        ok: false,
        message: `该文件类型不能走 attachments 过户(${c.name}):attachments 仅收媒体文件(图片/视频/音频);其它类型请改用 ghost_call 顶层 dir 参数按单文件过户`,
      };
    }
    if (c.kind === 'inside-workdir') {
      resolved.set(url, { absPath: c.absPath, mimeType: c.mimeType, originKind: 'tool' });
    } else {
      outside.push({ url, absPath: c.absPath, mimeType: c.mimeType, size: c.size, name: c.name });
    }
  }
  if (outside.length > 0) {
    const totalBytes = outside.reduce((sum, o) => sum + o.size, 0);
    if (totalBytes > GRANT_BATCH_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        message: grantBatchTooLargeMessage(),
      };
    }
    const needConfirm: Array<{
      url: string;
      absPath: string;
      mimeType: string;
      size: number;
      name: string;
      buffer: Uint8Array;
    }> = [];
    for (const o of outside) {
      let buffer: Uint8Array;
      try {
        buffer = await fs.promises.readFile(o.absPath);
      } catch {
        return { ok: false, message: `附件读取失败:${o.name}(文件不可读或已被移动)` };
      }
      const hash = createHash('sha256').update(buffer).digest('hex');
      const granted =
        (await ledger.hasRef({
          hash,
          refKind: 'ghost-grant',
          refId: params.ghostId,
          originKind: 'user',
        })) ||
        (params.sessionId !== null &&
          dirGrantMemory.has(
            dirGrantMemoryKey(
              params.sessionId,
              params.ghostId,
              params.target.approvalToken,
              'attachments-dir',
              path.dirname(o.absPath),
            ),
          ));
      if (granted) {
        resolved.set(o.url, {
          absPath: o.absPath,
          mimeType: o.mimeType,
          originKind: 'user',
          buffer,
        });
      } else {
        needConfirm.push({ ...o, buffer });
      }
    }
    if (needConfirm.length > 0) {
      let previewCount = 0;
      const items: GhostGrantFileItem[] = needConfirm.map((o) => {
        const canPreview =
          o.mimeType.startsWith('image/') && previewCount < GRANT_PREVIEW_MAX_ITEMS;
        const previewDataUrl = canPreview
          ? buildGrantPreviewDataUrl(o.buffer, o.mimeType)
          : undefined;
        if (previewDataUrl) previewCount += 1;
        return {
          name: o.name,
          absPath: o.absPath,
          size: o.size,
          mimeType: o.mimeType,
          ...(previewDataUrl ? { previewDataUrl } : {}),
        };
      });
      const confirm = await requestGrantConfirm({
        ghostId: params.ghostId,
        target: params.target,
        sessionId: params.sessionId,
        sessionInstanceId: params.sessionInstanceId,
        lane: 'attachments',
        items,
        requiresResolvedPathReview: needConfirm.some((item) => path.relative(path.resolve(item.url), item.absPath) !== ''),
        getLiveSessionGrantState: params.getLiveSessionGrantState,
      });
      if (!confirm.ok) return confirm;
      isCurrent = confirm.isCurrent ?? params.target.isCurrent;
      if (isCurrent?.() === false) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
      for (const o of needConfirm) {
        resolved.set(o.url, {
          absPath: o.absPath,
          mimeType: o.mimeType,
          originKind: confirm.approvalSource === 'user' ? 'user' : 'tool',
          buffer: o.buffer,
        });
      }
      if (confirm.approvalSource === 'user' && confirm.allowDirs && params.sessionId) {
        for (const o of needConfirm) {
          dirGrantMemory.add(
            dirGrantMemoryKey(
              params.sessionId,
              params.ghostId,
              params.target.approvalToken,
              'attachments-dir',
              path.dirname(o.absPath),
            ),
          );
        }
      }
      if (confirm.approvalSource === 'user') {
        log.info('ghost grant confirm: user approved outside-workdir attachments', {
          ghostId: params.ghostId,
          count: needConfirm.length,
          grantSource: 'user-confirmation',
        });
      }
    }
  }
  return { ok: true, resolved, isCurrent };
}


function toolDeclaresHandoff(ghost: InstalledGhost, tool: string): boolean {
  return ghostToolDeclaresHandoff(ghost.manifest.tools?.find((candidate) => candidate.name === tool));
}


function withoutHandoffArg(args: Record<string, unknown>): Record<string, unknown> {
  if (!(GHOST_HANDOFF_FILES_ARG in args)) return args;
  const { [GHOST_HANDOFF_FILES_ARG]: _forged, ...rest } = args;
  void _forged;
  return rest;
}


async function readClassifiedFile(realPath: string): Promise<Uint8Array | 'too-large' | null> {
  let handle: fs.promises.FileHandle;
  try {
    handle = await fs.promises.open(realPath, fs.constants.O_RDONLY | (fs.constants.O_NOFOLLOW ?? 0));
  } catch {
    return null;
  }
  try {
    const opened = await handle.stat({ bigint: true });
    const current = await fs.promises.lstat(realPath, { bigint: true });
    if (!opened.isFile() || opened.dev !== current.dev || opened.ino !== current.ino ||
        (await fs.promises.realpath(realPath)) !== realPath) return null;
    if (opened.size > BigInt(GHOST_HANDOFF_MAX_BYTES_PER_FILE)) return 'too-large';
    const bytes = Buffer.alloc(Number(opened.size));
    let offset = 0;
    while (offset < bytes.byteLength) {
      const { bytesRead } = await handle.read(bytes, offset, bytes.byteLength - offset, offset);
      if (bytesRead === 0) return null;
      offset += bytesRead;
    }
    return bytes;
  } catch {
    return null;
  } finally {
    await handle.close().catch(() => {});
  }
}


function handoffQuotaMessage(): string {
  return `该插件保存的对话文件已达上限(${GHOST_HANDOFF_QUOTA_BYTES / 1024 / 1024} MB 或 ${GHOST_HANDOFF_QUOTA_FILES} 个);请让用户在插件详情里删除旧文件后重试`;
}


function isHandoffCandidate(url: string, workdirAbs: string | null): boolean {
  try {
    resolveGhostAttachmentUrl(url);
    return false;
  } catch {
    return classifyLocalAttachmentPath(url, workdirAbs, { mimeForExt: blobStore.mimeForExt }).kind === 'unsupported-type';
  }
}


async function prepareHandoffAttachments(params: {
  urls: string[];
  ghostId: string;
  target: GhostGrantTarget;
  workdirAbs: string | null;
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
}): Promise<
  | { ok: true; files: Array<{ name: string; bytes: Uint8Array }>; isCurrent?: () => boolean }
  | GrantConfirmFailure
> {
  const candidates: Array<Extract<ReturnType<typeof classifyLocalAttachmentPath>, { absPath: string }> & { url: string }> = [];
  let total = 0;
  for (const url of params.urls) {
    const c = classifyLocalAttachmentPath(url, params.workdirAbs, { mimeForExt: (ext) => handoffMimeType(`file${ext}`) });
    if (c.kind !== 'inside-workdir' && c.kind !== 'outside-workdir') {
      return { ok: false, message: '附件读取失败(文件不可读或已被移动)' };
    }
    if (isDepositExcludedFileName(c.name)) {
      return { ok: false, message: `该文件不能交给插件(${c.name}):凭证与系统文件不交接` };
    }
    if (c.size > GHOST_HANDOFF_MAX_BYTES_PER_FILE) {
      return { ok: false, message: `文件过大(${c.name}):单个文件上限 ${GHOST_HANDOFF_MAX_BYTES_PER_FILE / 1024 / 1024} MB` };
    }
    total += c.size;
    if (total > GHOST_HANDOFF_MAX_BATCH_BYTES) {
      return { ok: false, message: `附件总量过大:单次合计上限 ${GHOST_HANDOFF_MAX_BATCH_BYTES / 1024 / 1024} MB` };
    }
    candidates.push({ ...c, url });
  }
  try {
    await getGhostHandoffStore().assertQuota(params.ghostId, candidates.map((c) => c.size));
  } catch (error) {
    if (!(error instanceof GhostHandoffQuotaError)) throw error;
    return { ok: false, message: handoffQuotaMessage() };
  }
  const files: Array<{ name: string; bytes: Uint8Array; absPath: string; mimeType: string; outside: boolean; url: string }> = [];
  let read = 0;
  for (const c of candidates) {
    const bytes = await readClassifiedFile(c.absPath);
    if (!bytes) return { ok: false, message: `附件读取失败:${c.name}(文件不可读或已被移动)` };
    if (bytes === 'too-large' || bytes.byteLength > GHOST_HANDOFF_MAX_BYTES_PER_FILE) {
      return { ok: false, message: `文件过大(${c.name}):单个文件上限 ${GHOST_HANDOFF_MAX_BYTES_PER_FILE / 1024 / 1024} MB` };
    }
    read += bytes.byteLength;
    if (read > GHOST_HANDOFF_MAX_BATCH_BYTES) {
      return { ok: false, message: `附件总量过大:单次合计上限 ${GHOST_HANDOFF_MAX_BATCH_BYTES / 1024 / 1024} MB` };
    }
    files.push({ name: c.name, bytes, absPath: c.absPath, mimeType: c.mimeType, outside: c.kind === 'outside-workdir', url: c.url });
  }
  const outside = files.filter((file) => file.outside);
  let isCurrent = params.target.isCurrent;
  if (outside.length > 0) {
    const confirm = await requestGrantConfirm({
      ghostId: params.ghostId,
      target: params.target,
      sessionId: params.sessionId,
      sessionInstanceId: params.sessionInstanceId,
      lane: 'handoff',
      items: outside.map((file) => ({ name: file.name, absPath: file.absPath, size: file.bytes.byteLength, mimeType: file.mimeType })),
      requiresResolvedPathReview: outside.some((file) => path.relative(path.resolve(file.url), file.absPath) !== ''),
      getLiveSessionGrantState: params.getLiveSessionGrantState,
    });
    if (!confirm.ok) return confirm;
    isCurrent = confirm.isCurrent ?? params.target.isCurrent;
  }
  return { ok: true, files: files.map(({ name, bytes }) => ({ name, bytes })), isCurrent };
}


async function confirmDepositOutsideWorkdir(params: {
  ghostId: string;
  target: GhostGrantTarget;
  sessionId: string | null;
  sessionInstanceId: string | null;
  lane: 'dir' | 'save_dir';
  dirAbs: string;
  workdirAbs: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
}): Promise<
  | { ok: true; userGranted: false; isCurrent?: () => boolean }
  | { ok: true; userGranted: true; approvedRealPath: string; isCurrent?: () => boolean }
  | GrantConfirmFailure
> {
  if (!params.target.isCurrent()) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  if (!path.isAbsolute(params.dirAbs)) return { ok: true, userGranted: false };
  let real: string;
  let stat: fs.Stats;
  try {
    real = fs.realpathSync.native(params.dirAbs);
    stat = fs.statSync(real);
  } catch {
    return { ok: true, userGranted: false };
  }
  if (isInsideSessionWorkdir(real, params.workdirAbs)) return { ok: true, userGranted: false };

  if (
    params.sessionId &&
    dirGrantMemory.has(dirGrantMemoryKey(params.sessionId, params.ghostId, params.target.approvalToken, params.lane, real))
  ) {
    return { ok: true, userGranted: true, approvedRealPath: real, isCurrent: params.target.isCurrent };
  }

  let item: GhostGrantFileItem;
  if (stat.isDirectory()) {
    if (params.lane === 'dir') {
      const collected = collectDirFiles(real);
      if (!collected.ok) return { ok: false, message: collected.message };
      item = {
        name: path.basename(real),
        absPath: real,
        size: collected.totalBytes,
        isDirectory: true,
        fileCount: collected.files.length,
      };
    } else {
      item = { name: path.basename(real), absPath: real, size: 0, isDirectory: true };
    }
  } else if (stat.isFile() && params.lane === 'dir') {
    item = { name: path.basename(real), absPath: real, size: stat.size };
  } else {
    return { ok: true, userGranted: false };
  }

  const confirm = await requestGrantConfirm({
    ghostId: params.ghostId,
    target: params.target,
    sessionId: params.sessionId,
    sessionInstanceId: params.sessionInstanceId,
    lane: params.lane,
    items: [item],
    requiresResolvedPathReview: path.relative(path.resolve(params.dirAbs), real) !== '',
    getLiveSessionGrantState: params.getLiveSessionGrantState,
  });
  if (!confirm.ok) return confirm;
  if (confirm.isCurrent?.() === false) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  if (confirm.approvalSource === 'user' && params.sessionId) {
    dirGrantMemory.add(dirGrantMemoryKey(params.sessionId, params.ghostId, params.target.approvalToken, params.lane, real));
  }
  if (confirm.approvalSource === 'user') {
    log.info('ghost grant confirm: user approved outside-workdir deposit', {
      ghostId: params.ghostId,
      lane: params.lane,
      grantSource: 'user-confirmation',
    });
  }
  return { ok: true, userGranted: true, approvedRealPath: real, isCurrent: confirm.isCurrent };
}


type ManagedToolGrantCandidate = {
  hash: string;
  absPath: string;
  mimeType: string;
  buffer: Uint8Array;
  urls: string[];
};


async function prepareManagedToolGrantSources(params: {
  urls: string[];
  ghostId: string;
  target: GhostGrantTarget;
  localResolved: Map<string, ResolvedGrantSource>;
  maxCount: number;
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
}): Promise<
  { ok: true; resolved: Map<string, ResolvedGrantSource>; isCurrent?: () => boolean } | GrantConfirmFailure
> {
  if (params.urls.length > params.maxCount) return { ok: true, resolved: new Map() };

  const candidates = new Map<string, ManagedToolGrantCandidate>();
  let totalBytes = 0;
  for (const source of params.localResolved.values()) {
    if (source.buffer) totalBytes += source.buffer.byteLength;
  }

  for (const url of params.urls) {
    if (params.localResolved.has(url)) continue;
    let resolved: { absPath: string; mimeType: string; blobHash?: string };
    try {
      resolved = resolveGhostAttachmentUrl(url);
    } catch {
      continue;
    }
    if (!resolved.blobHash) continue;

    let origin: 'user' | 'tool' | null;
    let userGranted: boolean;
    let toolGranted: boolean;
    try {
      origin = await chatAttachmentOrigin(resolved.blobHash);
      if (origin) continue;
      userGranted = await ledger.hasRef({
        hash: resolved.blobHash,
        refKind: 'ghost-grant',
        refId: params.ghostId,
        originKind: 'user',
      });
      if (userGranted) continue;
      toolGranted = await ledger.hasGhostToolGrant({
        hash: resolved.blobHash,
        ghostId: params.ghostId,
      });
    } catch {
      return { ok: false, message: '附件授权状态读取失败，请重试' };
    }
    if (!toolGranted) continue;

    let candidate = candidates.get(resolved.blobHash);
    if (!candidate) {
      let stat: fs.Stats;
      try {
        stat = await fs.promises.stat(resolved.absPath);
      } catch {
        return {
          ok: false,
          message: `附件读取失败:${path.basename(resolved.absPath)}(文件不可读或已被移动)`,
        };
      }
      if (!stat.isFile()) {
        return {
          ok: false,
          message: `附件读取失败:${path.basename(resolved.absPath)}(文件不可读或已被移动)`,
        };
      }
      if (totalBytes + stat.size > GRANT_BATCH_MAX_TOTAL_BYTES) {
        return { ok: false, message: grantBatchTooLargeMessage() };
      }
      let buffer: Uint8Array;
      try {
        buffer = await fs.promises.readFile(resolved.absPath);
      } catch {
        return {
          ok: false,
          message: `附件读取失败:${path.basename(resolved.absPath)}(文件不可读或已被移动)`,
        };
      }
      if (totalBytes + buffer.byteLength > GRANT_BATCH_MAX_TOTAL_BYTES) {
        return { ok: false, message: grantBatchTooLargeMessage() };
      }
      totalBytes += buffer.byteLength;
      candidate = {
        hash: resolved.blobHash,
        absPath: resolved.absPath,
        mimeType: resolved.mimeType,
        buffer,
        urls: [],
      };
      candidates.set(resolved.blobHash, candidate);
    }
    candidate.urls.push(url);
  }

  if (candidates.size === 0) return { ok: true, resolved: new Map() };

  let previewCount = 0;
  const items: GhostGrantFileItem[] = [];
  for (const candidate of candidates.values()) {
    const canPreview =
      candidate.mimeType.startsWith('image/') && previewCount < GRANT_PREVIEW_MAX_ITEMS;
    const previewDataUrl = canPreview
      ? buildGrantPreviewDataUrl(candidate.buffer, candidate.mimeType)
      : undefined;
    if (previewDataUrl) previewCount += 1;
    items.push({
      name: path.basename(candidate.absPath),
      absPath: candidate.absPath,
      size: candidate.buffer.byteLength,
      mimeType: candidate.mimeType,
      ...(previewDataUrl ? { previewDataUrl } : {}),
    });
  }

  const confirm = await requestGrantConfirm({
    ghostId: params.ghostId,
    target: params.target,
    sessionId: params.sessionId,
    sessionInstanceId: params.sessionInstanceId,
    lane: 'attachments',
    items,
    getLiveSessionGrantState: params.getLiveSessionGrantState,
  });
  if (!confirm.ok) return confirm;
  if (confirm.isCurrent?.() === false) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };

  const originKind = confirm.approvalSource === 'user' ? 'user' : 'tool';
  const resolved = new Map<string, ResolvedGrantSource>();
  for (const candidate of candidates.values()) {
    const source: ResolvedGrantSource = {
      absPath: candidate.absPath,
      mimeType: candidate.mimeType,
      originKind,
      buffer: candidate.buffer,
    };
    for (const url of candidate.urls) resolved.set(url, source);
  }
  return { ok: true, resolved, isCurrent: confirm.isCurrent };
}


async function grantAttachmentUrls(params: {
  ghostId: string;
  target: GhostGrantTarget;
  urls: string[];
  workdirAbs: string | null;
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
  maxCount: number;
}): Promise<{ ok: true; hashes: string[]; isCurrent: () => boolean } | GrantConfirmFailure> {
  const { ghostId } = params;
  const localGrant = await prepareLocalPathAttachments({
    urls: params.urls,
    ghostId,
    target: params.target,
    workdirAbs: params.workdirAbs,
    sessionId: params.sessionId,
    sessionInstanceId: params.sessionInstanceId,
    getLiveSessionGrantState: params.getLiveSessionGrantState,
    maxCount: params.maxCount,
  });
  if (!localGrant.ok) return localGrant;
  if (localGrant.isCurrent?.() === false) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  const managedToolGrant = await prepareManagedToolGrantSources({
    urls: params.urls,
    ghostId,
    target: params.target,
    localResolved: localGrant.resolved,
    maxCount: params.maxCount,
    sessionId: params.sessionId,
    sessionInstanceId: params.sessionInstanceId,
    getLiveSessionGrantState: params.getLiveSessionGrantState,
  });
  if (!managedToolGrant.ok) return managedToolGrant;
  const isCurrent = () => params.target.isCurrent() && localGrant.isCurrent?.() !== false && managedToolGrant.isCurrent?.() !== false;
  const result = await withBlobIngestShared(() => grantAttachmentsToGhost(
    {
      isCurrent,
      resolveImageUrl: async (url) => {
        const local = localGrant.resolved.get(url);
        if (local) return local;
        const managed = managedToolGrant.resolved.get(url);
        if (managed) return managed;
        const r = resolveGhostAttachmentUrl(url);
        if (!r.blobHash) return r;
        const origin = await chatAttachmentOrigin(r.blobHash);
        if (!origin) {
          const userGranted = await ledger.hasRef({
            hash: r.blobHash,
            refKind: 'ghost-grant',
            refId: ghostId,
            originKind: 'user',
          });
          if (userGranted) {
            return { absPath: r.absPath, mimeType: r.mimeType, originKind: 'user' };
          }
          const toolGranted = await ledger.hasGhostToolGrant({
            hash: r.blobHash,
            ghostId,
          });
          if (toolGranted) {
            throw new GrantPolicyError('附件授权状态已变化，请重试');
          }
          throw new GrantPolicyError('该媒体不是聊天里出现过的附件或工具结果,不可过户');
        }
        return { absPath: r.absPath, mimeType: r.mimeType, originKind: origin };
      },
      readFile: (absPath) => fs.promises.readFile(absPath),
      writeBlob: (p) => blobStore.writeBlob(p),
      recordBlob: (p) => ledger.recordBlob(p),
      addRef: async (p) => {
        const exists = await ledger.hasRef({
          hash: p.hash,
          refKind: p.refKind,
          refId: p.refId,
          originKind: p.originKind,
        });
        if (!isCurrent()) throw new GrantPolicyError(GRANT_AUTHORIZATION_CHANGED_MESSAGE);
        return exists ? '' : ledger.addRef(p);
      },
      log,
    },
    { ghostId, urls: params.urls, maxCount: params.maxCount },
  ));
  if (!isCurrent()) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  return result.ok ? { ...result, isCurrent } : result;
}


function ghostHasTools(ghost: InstalledGhost): boolean {
  return (ghost.manifest.tools?.length ?? 0) > 0;
}


function ghostHasManual(ghost: InstalledGhost): boolean {
  return (ghost.manifest.manual?.items.length ?? 0) > 0;
}




function isGhostDiscoverable(ghost: InstalledGhost): boolean {
  return ghost.manifest.kind === 'chip' && (ghostHasTools(ghost) || ghostHasManual(ghost));
}


function visibleChipGhosts(
  workdir: string | null,
  installed = getGhostManager().list(),
  preferLatest = true,
): InstalledGhost[] {
  const visible = installed.filter(
      (ghost) =>
        ghost.enabled &&
        !ghost.retirement &&
        isGhostAvailableForActiveSession(installedGhostStoragePart(ghost)) &&
        isGhostDiscoverable(ghost) &&
        !isGhostDisabledForWorkdir(installedGhostStoragePart(ghost), workdir),
    );
  return preferLatest ? preferLatestLocalOrPublicGhosts(visible) : visible;
}


function findInstalledGhostForToolCall(instanceId: string): InstalledGhost | undefined {
  const manager = getGhostManager();
  return manager.findInstalledInstance(instanceId)
    ?? findInstalledGhostByInstanceId(manager.list(), instanceId);
}


const ghostVisibilityDeps = {
  listGhosts: () => getGhostManager().list(),
  findInstalledInstance: (id: string) => getGhostManager().findInstalledInstance(id),
  isAvailableForActiveSession: isGhostAvailableForActiveSession,
  isDisabledForWorkdir: isGhostDisabledForWorkdir,
  isDiscoverable: isGhostDiscoverable,
};


let pageControlGhostProvider: () => string | null = () => null;

function setPageControlGhostProvider(provider: () => string | null): void {
  pageControlGhostProvider = provider;
}

let sessionGoalActiveProvider: ((sessionId: string) => Promise<boolean> | boolean) | null =
  ports.isSessionGoalActive ?? null;

function setSessionGoalActiveProvider(
  provider: ((sessionId: string) => Promise<boolean> | boolean) | null,
): void {
  sessionGoalActiveProvider = provider;
}

function pageControlHidden(ghost: InstalledGhost): { tools: Set<string>; manual: Set<string> } | null {
  const replaces = ghost.manifest.browserExtension?.pageControlReplaces;
  if (!replaces || pageControlGhostProvider() !== installedGhostStoragePart(ghost)) return null;
  return { tools: new Set(replaces.tools), manual: new Set(replaces.manual ?? []) };
}

function isAgentPluginToolAvailableByInstance(instanceId: string, tool: string, workingDir: string): boolean {
  const target = findInstalledGhostByInstanceId(getGhostManager().list(), instanceId);
  if (!target || installedGhostStoragePart(target) !== instanceId) return false;
  const visibility = classifyInstalledGhostVisibility(target, workingDir, ghostVisibilityDeps);
  if (!visibility.ok || visibility.ghost.approval.state !== 'approved') return false;
  if (getGhostSetupAssessment(instanceId).state !== 'ready') return false;
  return !pageControlHidden(visibility.ghost)?.tools.has(tool) &&
    (visibility.ghost.manifest.tools ?? []).some(candidate =>
      candidate.name === tool && pluginToolVisible(visibility.ghost.manifest, candidate.name, 'model'));
}

function resolveAgentPluginTool(input: {
  ghostId: string;
  namespace?: string | null;
  tool: string;
  workingDir: string | null;
}):
  | { ok: true; instance: string; revision: string; ghostId: string; name: string; namespace?: string; tool: NonNullable<InstalledGhost['manifest']['tools']>[number] }
  | { ok: false; errorCode: string; message: string } {
  const visibility = classifyGhostVisibility(input.ghostId, input.workingDir, ghostVisibilityDeps, input.namespace ?? undefined);
  if (!visibility.ok) return { ok: false, errorCode: visibility.errorCode, message: visibility.message };
  const target = visibility.ghost;
  if (target.approval.state !== 'approved')
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  const declared = pageControlHidden(target)?.tools.has(input.tool)
    ? undefined
    : (target.manifest.tools ?? []).find((candidate) =>
        candidate.name === input.tool && pluginToolVisible(target.manifest, candidate.name, 'model'));
  if (!declared)
    return { ok: false, errorCode: 'TOOL_NOT_FOUND', message: toolNotFoundMessage(input.ghostId, input.tool, target.manifest, 'model') };
  return {
    ok: true,
    instance: installedGhostStoragePart(target),
    revision: target.approval.revision,
    ghostId: target.manifest.id,
    name: target.manifest.name,
    ...(installedGhostLogicalIdentity(target).namespace ? { namespace: installedGhostLogicalIdentity(target).namespace! } : {}),
    tool: declared,
  };
}

type StartupGhostCatalog = {
  instance: string;
  workdir: string;
  targets: Map<string, ReturnType<typeof registerStartupGhostToolTarget>>;
  tools: NonNullable<CindyGhostsMcpDeps['startupTools']>[number][];
};

const startupCatalogs = new WeakMap<object, StartupGhostCatalog>();

const PAGE_CONTROL_TOOL_MESSAGE =
  '这个插件工具已由 Cindy 的 browser 工具取代:读取或操作用户自己的浏览器,请用 cindy_browser 的 browser 工具,浏览器目标选「我的浏览器」(user-browser)。';


function ghostRecall(ghost: InstalledGhost): string | undefined {
  return ghost.manifest.whenToUse ?? ghost.manifest.description;
}

function ghostRosterItem(ghost: InstalledGhost, name = ghost.manifest.name) {
  const recall = ghostRecall(ghost);
  return {
    instanceKey: installedGhostStoragePart(ghost),
    id: ghost.manifest.id,
    ...(ghost.namespaceState === 'pending' ? {} : deliveryNamespaceFields(ghost)),
    name,
    ...(ghost.manifest.command ? { command: ghost.manifest.command } : {}),
    ...(recall ? { recall } : {}),
  };
}

function ghostSystemRosterItem(ghost: InstalledGhost) {
  return ghostRosterItem(
    ghost,
    ghost.namespace === 'local'
      ? `${ghost.manifest.name} (${t('settings.ghosts.detail.localDevelopment')})`
      : typeof ghost.namespace === 'string'
        ? `${ghost.manifest.name} (${ghost.namespace})`
        : ghost.publishingSource?.kind === 'public-market'
          ? `${ghost.manifest.name} (${t('settings.ghosts.detail.publicInstall')})`
          : ghost.manifest.name,
  );
}

function getGhostRosterSnapshot({ workingDir }: { workingDir?: string }): { prompt: string; visibleCount: number | null } {
  if (!workingDir?.trim()) return { prompt: '', visibleCount: null };
  const manager = getGhostManager();
  const ghosts = visibleChipGhosts(workingDir, manager.list());
  const scanComplete = typeof manager.isInstallationScanComplete === 'function' && manager.isInstallationScanComplete();
  const items = ghosts.map(ghostSystemRosterItem);
  return { prompt: buildGhostRosterPrompt(items, items.length ? ports.readRosterOptions?.() : undefined), visibleCount: scanComplete ? items.length : null };
}

function getGhostRosterPrompt(ctx: { workingDir?: string }): string {
  return getGhostRosterSnapshot(ctx).prompt;
}


function toCindyGhostInfo(ghost: InstalledGhost): CindyGhostInfo {
  const recall = ghostRecall(ghost);
  const hidden = pageControlHidden(ghost);
  let setup: CindyGhostInfo['setup'];
  try {
    setup = getGhostSetupAssessment(installedGhostStoragePart(ghost));
  } catch (error) {
    log.warn('ghost setup assessment omitted from discovery', {
      ghostId: installedGhostStoragePart(ghost),
      errorType: error instanceof Error ? error.name : typeof error,
    });
  }
  return {
    id: ghost.manifest.id,
    ...(ghost.namespaceState === 'pending' ? {} : deliveryNamespaceFields(ghost)),
    name: ghost.manifest.name,
    ...(ghost.manifest.command ? { command: ghost.manifest.command } : {}),
    ...(recall ? { recall } : {}),
    ...(ghost.manifest.manual
      ? {
          manual: ghost.manifest.manual.items
            .filter(({ name }) => !hidden?.manual.has(name))
            .map(({ name, description }) => ({
              name,
              description,
            })),
        }
      : {}),
    ...(setup ? { setup } : {}),
    tools: (ghost.manifest.tools ?? []).filter((tool) =>
      pluginToolVisible(ghost.manifest, tool.name, 'model') && !hidden?.tools.has(tool.name),
    ).map((tool) => ({
      name: tool.name,
      description: tool.description,
      ...(tool.parameters ? { parameters: tool.parameters } : {}),
    })),
  };
}


async function readPluginManual(target: InstalledGhost, request: Parameters<typeof lookupManual>[1], workdir: string | null) {
  const owner = activeOwnerScopeKey();
  const approval = ghostInstallApprovalToken(target.approval);
  const manual = await lookupManual(target, request);
  if (ports.onManualRead && manual.ok && manual.content && !request.offset) {
    try {
      if (!isAppSessionBoundaryPending() && owner === activeOwnerScopeKey()) {
        const current = classifyInstalledGhostVisibility(target, workdir, ghostVisibilityDeps);
        if (current.ok && approval && ghostInstallApprovalToken(current.ghost.approval) === approval)
          ports.onManualRead(installedGhostStoragePart(current.ghost));
      }
    } catch { }
  }
  return manual;
}

function getCindyGhostsMcpDeps(
  sessionCtx?: LiziMcpSessionContext,
  hostDeps: CindyGhostsHostDeps = {},
  pageCall?: PluginPageCall,
): CindyGhostsMcpDeps {
  const resolveSessionContext = (): LiziMcpSessionContext | undefined => {
    if (pageCall) return sessionCtx;
    return sessionCtx ? resolveLiziMcpSessionContext(sessionCtx) : getLiziMcpSessionContext();
  };
  const startupContext = !pageCall && sessionCtx?.sessionId && sessionCtx.sessionInstanceId &&
    sessionCtx.workingDir && !sessionCtx.remoteHostId && !sessionCtx.hostCaller &&
    typeof sessionCtx.vendorOptions?.[STARTUP_GHOST_TOOLS_OWNER_KEY] === 'string' &&
    sessionCtx.vendorOptions[STARTUP_GHOST_TOOLS_OWNER_KEY] === activeOwnerScopeKey() &&
    hostDeps.isStartupToolSessionCurrent && !isAppSessionBoundaryPending()
      ? { sessionId: sessionCtx.sessionId, instance: sessionCtx.sessionInstanceId, workdir: sessionCtx.workingDir,
          owner: sessionCtx.vendorOptions[STARTUP_GHOST_TOOLS_OWNER_KEY] }
      : undefined;
  const catalogKey = sessionCtx?.startupCatalogKey ?? sessionCtx?.vendorOptions;
  const previousCatalog = catalogKey ? startupCatalogs.get(catalogKey) : undefined;
  let startupCatalog = previousCatalog?.instance === startupContext?.instance &&
    previousCatalog?.workdir === startupContext?.workdir ? previousCatalog : undefined;
  let visibleAtStartup: InstalledGhost[] | undefined;
  if (!startupCatalog && startupContext) {
    const targets: StartupGhostCatalog['targets'] = new Map();
    const tools: StartupGhostCatalog['tools'] = [];
    startupCatalog = { instance: startupContext.instance, workdir: startupContext.workdir, targets, tools };
    visibleAtStartup = visibleChipGhosts(startupContext.workdir);
    for (const ghost of visibleAtStartup) {
      const hidden = pageControlHidden(ghost);
      let count = 0;
      for (const tool of ghost.manifest.tools ?? []) {
        const name = startupGhostToolName(ghost, tool);
        if (!name || hidden?.tools.has(tool.name)) continue;
        const inputSchema = prepareStartupGhostToolInputSchema(tool.parameters);
        if (!inputSchema) continue;
        targets.set(name, registerStartupGhostToolTarget(name, installedGhostStoragePart(ghost), tool.name));
        tools.push({ name, ghostId: ghost.manifest.id,
          namespace: installedGhostLogicalIdentity(ghost).namespace, tool: tool.name,
          description: tool.description, inputSchema });
        if (++count === 3 || tools.length === 8) break;
      }
      if (tools.length === 8) break;
    }
    if (catalogKey) startupCatalogs.set(catalogKey, startupCatalog);
  }
  const isStartupToolContextCurrent = () => {
    const context = resolveSessionContext();
    return !!startupContext && !isAppSessionBoundaryPending() &&
      startupContext.owner === activeOwnerScopeKey() &&
      context?.sessionId === startupContext.sessionId && context.sessionInstanceId === startupContext.instance &&
      context.workingDir === startupContext.workdir && !context.remoteHostId &&
      hostDeps.isStartupToolSessionCurrent?.(context.sessionId, startupContext.instance, startupContext.workdir) === true;
  };
  const installConsentPrompt = (publisher?: string | null, context = resolveSessionContext(),
    targetDevice?: string, signal?: AbortSignal,
  ): GhostInstallConsentPrompt => {
    return requireService('createTaskInstallConsentPrompt')(
      context?.sessionId && context.sessionInstanceId
        ? { sessionId: context.sessionId, sessionInstanceId: context.sessionInstanceId }
        : null,
      hostDeps.requestHostPermission,
      publisher,
      targetDevice,
      signal,
    );
  };
  const marketTools = hostDeps.pluginMarket && requireService('createPluginMarketAgentTools')({
    market: hostDeps.pluginMarket,
    installedState: (ghostId, namespace, scope) => {
      const ghosts = getGhostManager().list();
      const resolved = resolveInstalledGhost(ghosts, ghostId, namespace);
      const identity = { ghostId, scope, ...(namespace === undefined ? {} : { namespace }) };
      const ghost = resolved.status === 'unique' ? resolved.ghost
        : resolved.status === 'missing' ? installedGhostMatchingMarketPlugin(identity, ghosts) : undefined;
      const workdir = resolveSessionContext()?.workingDir ?? null;
      const visibilityDeps = { ...ghostVisibilityDeps, listGhosts: () => ghosts };
      const visibility = ghost && ghost.manifest.id !== ghostId
        ? classifyInstalledGhostVisibility(ghost, workdir, visibilityDeps)
        : classifyGhostVisibility(ghostId, workdir, visibilityDeps, namespace);
      return {
        exists: ghost !== undefined,
        errorCode: !visibility.ok && visibility.errorCode !== 'GHOST_ASLEEP' ? visibility.errorCode : null,
        ...(ghost ? { ghost } : {}),
      };
    },
    loadedVersion: ports.observeLoadedPluginVersion,
    captureRead: () => {
      const owner = getActiveAppSession();
      const assertCurrent = () => {
        const current = getActiveAppSession();
        if (isAppSessionBoundaryPending() || owner.generation !== current.generation ||
            owner.mode !== current.mode || owner.dataOwnerId !== current.dataOwnerId) {
          throwIpcError('PRECONDITION_FAILED', 'The active account changed during plugin discovery');
        }
      };
      assertCurrent();
      return assertCurrent;
    },
    captureInstall: (signal) => {
      const context = resolveSessionContext();
      const live = context?.sessionId && context.sessionInstanceId
        ? hostDeps.getLiveSessionGrantState?.(context.sessionId, context.sessionInstanceId)
        : null;
      const assertCurrent = () => {
        if (signal?.aborted || !live?.permissionMode || live.isCurrent?.() !== true ||
            workdirWriteVerdict(live.permissionMode, false) === 'deny') {
          throwIpcError('PERMISSION_DENIED', 'Plugin install requires a current writable task outside Plan mode');
        }
      };
      assertCurrent();
      captureGhostMutationOwnerForMcp();
      return {
        assertCurrent, release: () => undefined, ownerGeneration: getActiveAppSession().generation,
        consentPrompt: publisher => installConsentPrompt(publisher, context),
      };
    },
  });
  const pluginDevices = hostDeps.pluginDevices;
  const runDeviceOperation = async (
    device: string | undefined,
    write: boolean,
    signal: AbortSignal | undefined,
    work: (
      remote: ReturnType<NonNullable<GhostGatewayPorts['createRemotePluginAgent']>> | null,
      assertCurrent: () => void,
      label: string,
      targetId: string,
      context: LiziMcpSessionContext,
    ) => Promise<Record<string, unknown>>,
  ): Promise<Record<string, unknown>> => {
    if (!pluginDevices || pageCall) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY' };
    const context = resolveSessionContext();
    if (!context?.sessionId || !context.sessionInstanceId || context.remoteHostId || context.hostCaller) {
      return { ok: false, errorCode: 'PERMISSION_DENIED' };
    }
    const owner = getActiveAppSession();
    const from = pluginDevices.getLocalDeviceId();
    const targetId = !device || device === 'local' ? from : device;
    const label = pluginDevices.deviceLabel(targetId);
    try {
      const callerCurrent = pluginDevices.captureCaller(context);
      const targetCurrent = targetId !== from ? pluginDevices.captureTarget(targetId) : undefined;
      const authority = write ? hostDeps.getLiveSessionGrantState?.(context.sessionId, context.sessionInstanceId) : null;
      const assertAccountCurrent = () => {
        const now = getActiveAppSession();
        if (isAppSessionBoundaryPending() || owner.generation !== now.generation ||
            owner.mode !== now.mode || owner.dataOwnerId !== now.dataOwnerId) {
          throwIpcError('PERMISSION_DENIED', 'The task or account is no longer authorized');
        }
      };
      const assertAuthority = () => {
        callerCurrent();
        assertAccountCurrent();
        if (write && (!authority?.permissionMode || authority.isCurrent?.() !== true ||
            workdirWriteVerdict(authority.permissionMode, false) === 'deny')) {
          throwIpcError('PERMISSION_DENIED', 'The task or account is no longer authorized');
        }
        targetCurrent?.();
      };
      const assertCurrent = () => { signal?.throwIfAborted(); assertAuthority(); };
      return await pluginDevices.withAccountAccess(context.sessionId, async () => {
        assertCurrent();
        const remote = targetCurrent
          ? ports.createRemotePluginAgent?.({
              device: targetId, assertCurrent: assertAuthority, signal, invoke: pluginDevices.invoke,
              assertCleanupCurrent: () => { assertAccountCurrent(); targetCurrent(); },
            })
          : null;
        if (targetCurrent && !remote) return { ok: false, errorCode: 'REMOTE_UNSUPPORTED' };
        const result = await work(remote ?? null, assertCurrent, label, targetId, context);
        return { ...result, request_device_id: from, execution_device_id: targetId };
      });
    } catch (error) {
      const code = error && typeof error === 'object' && 'code' in error && typeof error.code === 'string'
        ? error.code : 'PLUGIN_MANAGEMENT_UNAVAILABLE';
      return { ok: false, errorCode: code, request_device_id: from, execution_device_id: targetId };
    }
  };
  const pluginOperation = (target: { ghostId: string; namespace: string | null; device?: string },
    request: AgentPluginOperation, signal?: AbortSignal): Promise<Record<string, unknown>> => {
    const select = request.kind === 'automation-host' && request.operation.action === 'select' ? request.operation : null;
    const write = select !== null || (request.kind === 'settings' && request.operation.action === 'update');
    return runDeviceOperation(target.device, write, signal, async (remote, assertCurrent, label, targetId, context) => {
      const { ghostId, namespace } = target;
      const confirmSelection = select ? async (confirmationSignal = signal) => {
        const context = resolveSessionContext();
        if (!context?.sessionId || !context.sessionInstanceId || !hostDeps.requestHostPermission) {
          return false;
        }
        const decision = await hostDeps.requestHostPermission(context.sessionId, context.sessionInstanceId, {
          kind: 'permission', requestId: randomUUID(), toolName: 'ghost_automation_host',
          input: { ghost_id: ghostId, namespace, device: targetId, revision: select.revision },
          title: t('settings.ghosts.detail.automationHostSelect').replace('{{name}}', ghostId),
          description: `${label} · ${targetId}`,
          metadata: { hostOwnedConfirmation: 'ghost-automation-host' },
        }, confirmationSignal ?? new AbortController().signal);
        if (!decision || decision.kind !== 'permission' || decision.behavior !== 'allow') return false;
        assertCurrent();
        return true;
      } : undefined;
      if (remote) return remote.plugin({ ghostId, namespace }, request, confirmSelection);
      if (confirmSelection && !await confirmSelection()) return { ok: false, errorCode: 'MUTATION_CANCELLED' };
      const resolved = resolveInstalledGhost(getGhostManager().list(), ghostId, namespace);
      if (resolved.status !== 'unique' || resolved.ghost.namespaceState !== 'confirmed' || resolved.ghost.namespace !== namespace) {
        return { ok: false, errorCode: resolved.status === 'ambiguous' ? 'GHOST_AMBIGUOUS' : 'GHOST_NOT_FOUND' };
      }
      const id = installedGhostStoragePart(resolved.ghost);
      const workdir = context.workingDir;
      if (ghostVisibilityDeps.isDisabledForWorkdir(id, workdir ?? null)) {
        return { ok: false, errorCode: 'GHOST_DISABLED_IN_WORKDIR' };
      }
      const current = () => {
        try { assertCurrent(); return true; } catch { return false; }
      };
      return ports.executeAgentPluginOperation!(resolved.ghost, request, current, request.kind === 'settings'
        ? ({ tool, args, timeoutMs, isCurrent }) => mcpDeps.callGhostTool({ ghostId, namespace, tool, args, signal }, {
            target: resolved.ghost, context, timeoutMs, isCurrent: () => isCurrent?.() === true,
          })
        : undefined);
    });
  };
  const uninstallPlugin: NonNullable<CindyGhostsMcpDeps['uninstallPlugin']> = ({ device, ...target }, signal) =>
    runDeviceOperation(device, true, signal, async (remote, assertCurrent, label, targetId, context) => {
      const requestPermission = hostDeps.requestHostPermission;
      if (!requestPermission) return { ok: false, errorCode: 'CONFIRMATION_UNAVAILABLE' };
      const confirm = async (installation: PluginUninstallConfirmation, confirmationSignal?: AbortSignal) => {
        assertCurrent();
        const deviceLabel = label === targetId ? targetId : `${label.replace(/[\r\n]+/g, ' ')} (${targetId})`;
        const timeout = AbortSignal.timeout(HOST_CONFIRM_TIMEOUT_MS);
        const decision = await requestPermission(context.sessionId!, context.sessionInstanceId!, {
          kind: 'permission', requestId: randomUUID(), toolName: 'ghost_plugin_uninstall',
          input: { ...installation, device: targetId },
          title: t('settings.ghosts.remote.uninstallOn')
            .replace('{{device}}', () => deviceLabel)
            .replace('{{name}}', () => `${installation.instance_id} (${installation.installed_version})`),
          description: t('settings.ghosts.uninstallConfirm.description'),
          metadata: { hostOwnedConfirmation: 'ghost-plugin-uninstall' },
        }, confirmationSignal ? AbortSignal.any([confirmationSignal, timeout]) : timeout);
        assertCurrent();
        return !timeout.aborted && decision?.kind === 'permission' && decision.behavior === 'allow';
      };
      if (remote) return remote.uninstall(target, (remoteSignal, installation) =>
        installation ? confirm(installation, remoteSignal) : Promise.resolve(false));
      const prepared = ports.prepareAgentPluginUninstall!(target, assertCurrent);
      if (!prepared.ok) return prepared;
      if (!await confirm(prepared.target, signal)) return { ok: false, errorCode: 'MUTATION_CANCELLED' };
      await prepared.commit(assertCurrent);
      return { ok: true, status: 'uninstalled', ...prepared.target };
    });
  const BUILTIN_MCP_SERVER_HINTS = new Map<string, string>([
    ['cindy', 'Built-in MCP server `cindy` is the plugin gateway itself (ghost_list / ghost_info / ghost_call), not an installed plugin. For Cindy host controls (worktree, session title, send_to_session), call built-in MCP server `cindy_helper` directly instead of ghost_info / ghost_market_search.'],
    ['cindy-helper', 'Built-in MCP server `cindy_helper` is a Cindy host toolset, not an installed plugin. Call `cindy_helper` `list_tools` / `call_tool` directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-scheduler', 'Built-in MCP server `cindy_scheduler` is a Cindy host toolset, not an installed plugin. Call `cindy_scheduler` `list_tools` / `call_tool` directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-memory', 'Built-in MCP server `cindy_memory` is a Cindy host toolset, not an installed plugin. Call `cindy_memory` `list_tools` / `call_tool` directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-browser', 'Built-in MCP server `cindy_browser` is a Cindy host toolset, not an installed plugin. Call `cindy_browser` `list_tools` / `call_tool` directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-computer', 'Built-in MCP server `cindy_computer` is a Cindy host toolset, not an installed plugin. Call `cindy_computer` `list_tools` / `call_tool` directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-ssh', 'Built-in MCP server `cindy_ssh` is a Cindy host toolset, not an installed plugin. Call `cindy_ssh` `list_tools` / `call_tool` directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-orca', 'Built-in MCP server `cindy_orca` is a Cindy host toolset, not an installed plugin. Call `cindy_orca` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-docs', 'Built-in MCP server `cindy_docs` is a Cindy host toolset, not an installed plugin. Call `cindy_docs` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-wechat', 'Built-in MCP server `cindy_wechat` is a Cindy host toolset, not an installed plugin. Call `cindy_wechat` `list_tools` / `call_tool` directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-slack', 'Built-in MCP server `cindy_slack` is a legacy IM-bot-coupled host toolset, not an installed plugin ID. For standalone Slack workspace access, check installed plugin `slack`. If `cindy_slack` is mounted in this session, call its tools directly.'],
    ['cindy-discord', 'Built-in MCP server `cindy_discord` is a Cindy host toolset, not an installed plugin. Call `cindy_discord` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-im', 'Built-in MCP server `cindy_im` is a Cindy host toolset, not an installed plugin. Call `cindy_im` tools (`list_targets`, `send_message`, `send_file`) directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-feishu-bot', 'Built-in MCP server `cindy_feishu_bot` is a Cindy host toolset, not an installed plugin. Call `cindy_feishu_bot` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-group-history', 'Built-in MCP server `cindy_group_history` is a Cindy host toolset, not an installed plugin. Call `cindy_group_history` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-imessage', 'Built-in MCP server `cindy_imessage` is a Cindy host toolset, not an installed plugin. Call `cindy_imessage` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-telegram-bot', 'Built-in MCP server `cindy_telegram_bot` is a Cindy host toolset, not an installed plugin. Call `cindy_telegram_bot` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
  ]);
  async function visibilityFailure(
    failure: Extract<ReturnType<typeof classifyGhostVisibility>, { ok: false }>,
    installed: InstalledGhost[], ghostId: string, namespace?: string | null,
  ) {
    if (pageCall || failure.errorCode !== 'GHOST_NOT_FOUND' ||
        installed.some(ghost => ghost.manifest.id === ghostId)) return failure;
    const builtinHint = BUILTIN_MCP_SERVER_HINTS.get(ghostId.trim().toLowerCase().replace(/_/g, '-'));
    if (builtinHint) return { ...failure, message: failure.message + ' ' + builtinHint };
    if (!isValidGhostId(ghostId)) return failure;
    const identity = JSON.stringify({ ghost_id: ghostId, ...(namespace !== undefined ? { namespace } : {}) });
    const next = marketTools
      ? 'If the task needs this plugin, use ghost_market_search to match the exact identity ' + identity +
        '. For a disabled match, ask the user to enable it. Call ghost_market_install only if the user requests or agrees to install it ' +
        'and a complete local search confirms one exact match. Use its exact plugin_id and release_id.'
      : 'Use the host-generated Plugins settings link for the task computer. Confirm availability there before continuing the unfinished step.';
    return { ...failure, message: failure.message + ' ' + next };
  }
  const audienceScope = async (signal: AbortSignal) => {
    const context = resolveSessionContext();
    const { sessionId, sessionInstanceId } = context ?? {};
    const live = sessionId && sessionInstanceId ? hostDeps.getLiveSessionGrantState?.(sessionId, sessionInstanceId) : null;
    const access = requireService('forgeAudienceAccess')();
    if (!access) throw new ForgeAudienceError('请使用当前组织账号管理插件可见范围。');
    if (!live || pageCall || context?.hostCaller || context?.remoteHostId || live.remoteHostId ||
      await live.contributionAccountAllowed?.() !== true) {
      throw new ForgeAudienceError('当前任务不能代表此账号管理组织插件。');
    }
    const gate = await getForgeSessionFsGate(context);
    if (!gate.ok) throw new ForgeAudienceError(gate.message);
    const assertCurrent = () => {
      if (signal.aborted || !access.current() || isAppSessionBoundaryPending() || live.isCurrent?.() !== true ||
        !live.permissionMode || workdirWriteVerdict(live.permissionMode, false) === 'deny') {
        throw new ForgeAudienceError('任务、权限或组织身份已变化，请重新预览。');
      }
    };
    assertCurrent();
    return {
      key: JSON.stringify([access.lease, sessionId, sessionInstanceId]), workdir: gate.workingDir, assertCurrent, signal,
      confirm: access.confirm,
      authorizeFile: (file: string) => authorizeDesktopSessionPath({
        sessionId, sessionInstanceId, workingDir: gate.workingDir, path: file, toolName: 'ghost_forge_audience', operation: 'read',
      }, hostDeps.getLiveSessionGrantState),
      api: {
        publishContext: access.api.publishContext.bind(access.api),
        visibilitySummary: (...args: Parameters<typeof access.api.visibilitySummary>) => access.api.visibilitySummary(...args),
        departments: (...args: Parameters<typeof access.api.departments>) => access.api.departments(...args),
        searchColleagues: (...args: Parameters<typeof access.api.searchColleagues>) => access.api.searchColleagues(...args),
        updateVisibility: (...args: Parameters<typeof access.api.updateVisibility>) => withForgeOwnerLease(async () => {
          assertCurrent();
          return access.api.updateVisibility(...args);
        }),
      },
    };
  };

  const contributionAuthority = async (write: boolean) => {
    const context = resolveSessionContext();
    const owner = requireService('contributionOwnerKey')();
    const live = context?.sessionId && context.sessionInstanceId
      ? hostDeps.getLiveSessionGrantState?.(context.sessionId, context.sessionInstanceId) : null;
    const assert = async (acceptedOperation = false) => {
      requireService('assertContributionOwner')(owner);
      if (!live || await live.contributionAccountAllowed?.(acceptedOperation) !== true || (write && (live.isCurrent?.() !== true || !live.permissionMode || workdirWriteVerdict(live.permissionMode, false) === 'deny'))) {
        throwIpcError('PERMISSION_DENIED', 'Community contributions require a current account task; shared-task guests cannot borrow the Host account');
      }
      requireService('assertContributionOwner')(owner);
    };
    await assert();
    const current = () => {
      try {
        requireService('assertContributionOwner')(owner);
        return !!live && (!write || (live.isCurrent?.() === true && !!live.permissionMode && workdirWriteVerdict(live.permissionMode, false) !== 'deny'));
      } catch { return false; }
    };
    return { context: context!, current, assert: () => assert(), assertAccepted: () => assert(true) };
  };
  const captureRemoteCaller = (): {
    allowed: boolean;
    sessionId?: string;
    sessionInstanceId?: string;
    assertCurrent: () => void;
  } => {
    const deny = (reason = '当前会话不允许访问同账号其他电脑上的插件。') => ({
      allowed: false,
      assertCurrent: () => {
        throwIpcError('PERMISSION_DENIED', reason);
      },
    });
    if (pageCall) return deny();
    const ctx = resolveSessionContext();
    if (!ctx?.sessionId || !ctx.sessionInstanceId || ctx.remoteHostId || ctx.hostCaller) return deny();
    if (!ports.captureRemotePluginCaller) return deny();
    const guard = ports.captureRemotePluginCaller({
      sessionId: ctx.sessionId,
      sessionInstanceId: ctx.sessionInstanceId,
    });
    if (!guard.allowed) return deny();
    return {
      allowed: true,
      sessionId: ctx.sessionId,
      sessionInstanceId: ctx.sessionInstanceId,
      assertCurrent: () => {
        const liveCtx = resolveSessionContext();
        if (pageCall || !liveCtx?.sessionId || liveCtx.remoteHostId || liveCtx.hostCaller
          || liveCtx.sessionId !== ctx.sessionId
          || liveCtx.sessionInstanceId !== ctx.sessionInstanceId) {
          throwIpcError('PERMISSION_DENIED', '当前会话已变更，禁止访问同账号其他电脑上的插件。');
        }
        guard.assertCurrent();
      },
    };
  };
  const isCallerStillAllowed = (caller: { allowed: boolean; assertCurrent: () => void }): boolean => {
    if (!caller.allowed) return false;
    try {
      caller.assertCurrent();
      return true;
    } catch {
      return false;
    }
  };
  const mcpDeps = {
    ...(marketTools ? {
      searchMarket: async (query: string, device?: string, signal?: AbortSignal) => {
        if (device && device !== 'local') {
          return runDeviceOperation(device, false, signal, remote => remote ? remote.search(query) : marketTools.search(query));
        }
        if (device === 'local') {
          return marketTools.search(query);
        }
        const remoteService = getRemotePluginCallService();
        const caller = captureRemoteCaller();
        const remoteAllowedBefore = Boolean(remoteService && caller.allowed);
        const [marketSettled, remoteSettled] = await Promise.allSettled([
          marketTools.search(query),
          remoteAllowedBefore ? remoteService!.searchRemotePlugins(query) : Promise.resolve({ entries: [], partial: false }),
        ]);
        const remoteAllowedAfter = Boolean(remoteService && isCallerStillAllowed(caller));
        const remotePlugins = remoteAllowedAfter && remoteSettled.status === 'fulfilled'
          ? remoteSettled.value.entries.map(toRemoteGhostSummary)
          : [];
        const remotePartial = remoteAllowedAfter
          && (remoteSettled.status === 'rejected' || remoteSettled.value.partial);
        if (marketSettled.status === 'fulfilled') {
          return {
            ...marketSettled.value,
            ...(remotePlugins.length > 0 ? { remote_plugins: remotePlugins } : {}),
            ...(remotePartial ? { remote_partial: true } : {}),
          };
        }
        if (remotePlugins.length > 0) {
          return {
            ok: true,
            items: [],
            has_more: false,
            complete: false,
            unavailable_sources: ['market'],
            remote_plugins: remotePlugins,
            ...(remotePartial ? { remote_partial: true } : {}),
          };
        }
        throw marketSettled.reason;
      },
      installMarket: async (request: Parameters<NonNullable<CindyGhostsMcpDeps['installMarket']>>[0], signal?: AbortSignal) => {
        const sessionId = resolveSessionContext()?.sessionId;
        if (sessionId && isUnattendedTurn(sessionId)) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Plugin installation requires an interactive task.' };
        }
        return marketTools.install(request, signal);
      },
      updateMarket: (request: Parameters<NonNullable<CindyGhostsMcpDeps['updateMarket']>>[0], signal?: AbortSignal) =>
        runDeviceOperation(request.device, true, signal, (remote, _current, label, targetId) => {
          if (!remote) return marketTools.update(request, signal);
          const target = label === targetId ? label : `${label} (${targetId})`;
          return remote.update(request, installConsentPrompt(undefined, resolveSessionContext(), target, signal));
        }),
    } : {}),
    ...(pluginDevices && ports.prepareAgentPluginUninstall && !pageCall ? { uninstallPlugin } : {}),
    ...(pluginDevices && (ports.executeAgentPluginOperation || ports.prepareAgentPluginUninstall) ? {
      pluginOperationReceipt: (device: string, operationId: string, signal?: AbortSignal) =>
        runDeviceOperation(device, false, signal, async remote => remote
          ? remote.inspectOperation(operationId)
          : { ok: false, errorCode: 'REMOTE_DEVICE_REQUIRED' }),
    } : {}),
    ...(pluginDevices && ports.executeAgentPluginOperation ? {
      pluginSettings: (target, operation, signal) => pluginOperation(target, { kind: 'settings', operation } as AgentPluginOperation, signal),
      pluginAutomationHost: (target, operation, signal) => pluginOperation(target, { kind: 'automation-host', operation }, signal),
    } as Pick<CindyGhostsMcpDeps, 'pluginSettings' | 'pluginAutomationHost'> : {}),
    onGhostToolResult(receipt) {
      if (sessionCtx?.agentKind !== 'claude-code') return;
      const ctx = resolveSessionContext();
      if (!ctx?.sessionId || ctx.agentKind !== 'claude-code' || ctx.remoteHostId) return;
      recordHostMcpPresentationReceipt({
        sessionId: ctx.sessionId,
        ...(receipt.toolUseId ? { toolUseId: receipt.toolUseId } : {}),
        serverName: 'cindy',
        toolName: 'ghost_call',
        input: receipt.input,
        fullText: receipt.fullText,
        isError: receipt.isError,
      });
    },
    async communityContribution(input) {
      try {
        const authority = await contributionAuthority(['prepare', 'submit', 'cancel', 'cancel-review', 'delist', 'reply-to-review', 'mark-review-read'].includes(input.action));
        const sourced = ports.contributionSource?.open({
          sessionId: authority.context.sessionId!, sessionInstanceId: authority.context.sessionInstanceId!,
          current: authority.current, assert: authority.assert, assertAccepted: authority.assertAccepted,
        });
        let result: unknown;
        if (input.action === 'read-reviews') {
          let query: ReviewReadQuery;
          try {
            const raw = input.query;
            if (raw.action === 'inbox') {
              if (raw.watch !== undefined && (typeof raw.watch !== 'string' || !raw.watch || raw.watch.length > 64)) {
                return { ok: false, errorCode: 'INVALID_ARGUMENT' };
              }
              query = raw.watch ? { action: 'inbox', watch: raw.watch } : { action: 'inbox' };
            } else if (raw.action === 'mine') {
              query = { action: 'mine', pluginId: feedbackId(raw.pluginId) };
            } else if (raw.action === 'thread') {
              if (raw.before && raw.after) return { ok: false, errorCode: 'INVALID_ARGUMENT' };
              query = {
                action: 'thread',
                pluginId: feedbackId(raw.pluginId),
                reviewId: feedbackId(raw.reviewId),
                ...(raw.before ? { before: threadCursor(raw.before) } : {}),
                ...(raw.after ? { after: threadCursor(raw.after) } : {}),
                ...(raw.recent !== undefined ? { recent: raw.recent } : {}),
              };
            } else {
              if (raw.limit !== undefined && (!Number.isInteger(raw.limit) || raw.limit < 1 || raw.limit > 50)) {
                return { ok: false, errorCode: 'INVALID_ARGUMENT' };
              }
              query = {
                action: 'list',
                pluginId: feedbackId(raw.pluginId),
                ...(raw.cursor ? { cursor: raw.cursor } : {}),
                ...(raw.textOnly !== undefined ? { textOnly: raw.textOnly } : {}),
                ...(raw.unreplied !== undefined ? { unreplied: raw.unreplied } : {}),
                ...(raw.sort ? { sort: raw.sort } : {}),
                ...(raw.limit !== undefined ? { limit: raw.limit } : {}),
                ...(raw.includeThreads !== undefined ? { includeThreads: raw.includeThreads } : {}),
              };
            }
          } catch { return { ok: false, errorCode: 'INVALID_ARGUMENT' }; }
          result = sourced
            ? await sourced.readReviews(query)
            : await requireService('community').readReviews(query, authority.assert);
        } else if (input.action === 'mark-review-read') {
          let readInput: ReviewMarkReadInput;
          try {
            if (input.kind !== 'review' && input.kind !== 'reply') return { ok: false, errorCode: 'INVALID_ARGUMENT' };
            readInput = { pluginId: feedbackId(input.pluginId), kind: input.kind };
          } catch { return { ok: false, errorCode: 'INVALID_ARGUMENT' }; }
          const applied = sourced
            ? await sourced.markReviewRead(readInput)
            : await requireService('community').markReviewRead(readInput, authority.assert);
          result = { read: applied };
        } else if (input.action === 'reply-to-review') {
          const [pluginId, id, revision, extra] = input.reviewRef.split('.');
          let reply: AuthorReply;
          try {
            const parsed = parseFeedbackWrite({
              action: 'message',
              pluginId,
              id,
              revision,
              messageId: randomUUID(),
              text: input.text,
              ...(input.anonymous !== undefined ? { anonymous: input.anonymous } : {}),
            });
            if (extra !== undefined || parsed.action !== 'message') return { ok: false, errorCode: 'INVALID_ARGUMENT' };
            reply = {
              pluginId: parsed.pluginId,
              id: parsed.id,
              revision: parsed.revision,
              text: parsed.text,
              ...(parsed.anonymous !== undefined ? { anonymous: parsed.anonymous } : {}),
            };
          } catch { return { ok: false, errorCode: 'INVALID_ARGUMENT' }; }
          const { sessionId, sessionInstanceId } = authority.context;
          const toolName = 'ghost_reply_to_review';
          const approve: AuthorReplyApproval = async (review, pluginName, role, anonymous) => {
            await authority.assert();
            const live = hostDeps.getLiveSessionGrantState?.(sessionId!, sessionInstanceId!);
            if (!live?.isCurrent?.()) throwIpcError('PERMISSION_DENIED', 'Current task required');
            if (live.permissionMode === 'bypassPermissions') return true;
            const facts = {
              plugin_id: pluginId,
              ...(pluginName ? { plugin_name: pluginName } : {}),
              review_id: id,
              role,
              ...(anonymous !== undefined ? { anonymous } : {}),
              review,
              text: reply.text,
              public: true,
            };
            if (live.permissionMode === 'auto' && live.reviewAction) {
              const decision = await live.reviewAction(toolAutoReviewAction(toolName, facts));
              await authority.assert();
              if (decision.verdict === 'block') throwIpcError('PERMISSION_DENIED', 'Review reply denied');
              if (decision.verdict === 'allow') return true;
            }
            if (!hostDeps.requestHostPermission) throwIpcError('PRECONDITION_FAILED', 'Reply confirmation unavailable');
            const titleKey = role === 'author'
              ? 'settings.ghosts.reviews.authorReply'
              : role === 'reviewer'
                ? 'settings.ghosts.reviews.reviewerFollowUp'
                : 'settings.ghosts.reviews.reply';
            const identityNote = role === 'user'
              ? (anonymous === false ? t('issueAgent.confirm.publicNameLabel') : t('settings.ghosts.reviews.anonymousAuthor'))
              : undefined;
            const decision = await hostDeps.requestHostPermission(sessionId!, sessionInstanceId!, {
              kind: 'permission', requestId: randomUUID(), toolName, input: facts,
              title: [t(titleKey), pluginName].filter(Boolean).join(' · '),
              description: [
                `${t('settings.ghosts.reviews.tab')} · ${review}`,
                `${t('settings.ghosts.reviews.reply')} · ${reply.text}`,
                [identityNote, t('settings.ghosts.reviews.replyReview')].filter(Boolean).join(' · '),
              ].join('\n\n'),
              metadata: { hostOwnedConfirmation: 'plugin_contribution' },
            }, AbortSignal.timeout(HOST_CONFIRM_TIMEOUT_MS));
            return decision?.kind === 'permission' && decision.behavior === 'allow';
          };
          const applied = sourced ? await sourced.replyToReview(reply, approve)
            : await requireService('community').replyToReview(reply, approve, authority.assert);
          if (!applied) return { ok: false, errorCode: 'MUTATION_CANCELLED' };
          result = { status: 'pending' };
        } else if (input.action === 'prepare') {
          const resolved = resolveInstalledGhost(getGhostManager().list(), input.ghostId, input.namespace);
          if (resolved.status !== 'unique') return { ok: false, errorCode: resolved.status === 'ambiguous' ? 'GHOST_AMBIGUOUS' : 'GHOST_NOT_FOUND' };
          result = sourced
            ? await sourced.prepareContribution(installedGhostStoragePart(resolved.ghost))
            : await requireService('community').prepareContribution(installedGhostStoragePart(resolved.ghost), 'ai');
        } else if (input.action === 'delist') {
          const { action: _action, ...args } = input;
          const parsed = delistRequest.safeParse({ ...args, idempotencyKey: randomUUID() });
          if (!parsed.success) throwIpcError('INVALID_PARAMS', 'Invalid delisting request');
          const request = parsed.data;
          const detail = await (sourced ?? requireService('community')).myPluginDetail(request.pluginId) as MyPluginDetailView;
          await authority.assert();
          if (detail.plugin.pluginId !== request.pluginId || detail.plugin.listingRevision !== request.expectedListingRevision)
            throwIpcError('CONTRIBUTION_REVISION_STALE', 'Refresh the marketplace listing');
          const context = authority.context;
          if (!hostDeps.requestHostPermission) throwIpcError('PRECONDITION_FAILED', 'Delisting confirmation is unavailable');
          const prefix = 'settings.ghosts.contribution.delist';
          const decision = await hostDeps.requestHostPermission(context.sessionId!, context.sessionInstanceId!, {
            kind: 'permission', requestId: randomUUID(), toolName: 'ghost_delist_plugin',
            input: { plugin_id: request.pluginId, reason: request.reason },
            title: t(`${prefix}.action`),
            description: [detail.plugin.market.name, request.pluginId, detail.plugin.market.version, t(`${prefix}.impact`),
              request.reason].filter(Boolean).join('\n'),
            metadata: { hostOwnedConfirmation: 'plugin_contribution' },
          }, AbortSignal.timeout(HOST_CONFIRM_TIMEOUT_MS));
          await authority.assert();
          if (decision?.kind !== 'permission' || decision.behavior !== 'allow') return { ok: false, errorCode: 'MUTATION_CANCELLED' };
          result = await (sourced ? sourced.delistPlugin(request) : requireService('community').delistPlugin(request, authority.assert));
        } else if (input.action === 'submit' || input.action === 'cancel-review') {
          const cancelTarget = input.action === 'cancel-review' ? await (sourced ?? requireService('community')).myPluginReviewTarget(input.pluginId, input.release.releaseId) : null;
          if (input.action === 'cancel-review' && (!cancelTarget || cancelTarget.release.sha256 !== input.release.sha256 || cancelTarget.release.revision !== input.release.revision)) throwIpcError('CONTRIBUTION_REVISION_STALE', 'Refresh this version before cancelling its review');
          if (input.action === 'cancel-review' && cancelTarget && ['approved', 'rejected', 'cancelled'].includes(cancelTarget.release.reviewStatus ?? '')) {
            await authority.assert();
            return { ok: true, result: cancelTarget.release };
          }
          const toolName = input.action === 'cancel-review' ? 'ghost_cancel_plugin_review' : 'ghost_contribution_submit';
          const prepared = input.action === 'cancel-review' && cancelTarget ? { preparedId: cancelTarget.release.releaseId, ghostId: input.pluginId, version: cancelTarget.release.version, sha256: cancelTarget.release.sha256, name: cancelTarget.name, description: t('settings.ghosts.contribution.cancelReviewDescription').replaceAll('{{version}}', cancelTarget.release.version) } : input.action === 'submit' ? (sourced ? sourced.preparedSummary(input.id) : requireService('getPreparedContribution')(input.id).summary) : undefined;
          if (!prepared) throwIpcError('PRECONDITION_FAILED', 'Contribution preparation is unavailable');
          const context = authority.context;
          const live = hostDeps.getLiveSessionGrantState!(context.sessionId!, context.sessionInstanceId!);
          let allowed = live?.permissionMode === 'bypassPermissions';
          if (!allowed && live?.permissionMode === 'auto' && live.reviewAction) {
            const decision = await live.reviewAction(toolAutoReviewAction(toolName, {
              prepared_id: prepared.preparedId, ghost_id: prepared.ghostId, version: prepared.version, sha256: prepared.sha256, public: true,
            }));
            await authority.assert();
            if (decision.verdict === 'block') return {
              ok: false,
              errorCode: 'PERMISSION_DENIED',
              message: decision.reason ?? 'Automatic review denied this action; no publishing or cancellation request was sent.',
            };
            allowed = decision.verdict === 'allow';
          }
          if (!allowed) {
            if (!hostDeps.requestHostPermission) throwIpcError('PRECONDITION_FAILED', 'Contribution confirmation is unavailable');
            const decision = await hostDeps.requestHostPermission(context.sessionId!, context.sessionInstanceId!, {
              kind: 'permission', requestId: randomUUID(), toolName,
              input: { prepared_id: prepared.preparedId, ghost_id: prepared.ghostId, version: prepared.version, sha256: prepared.sha256 },
              title: t(input.action === 'cancel-review' ? 'settings.ghosts.contribution.cancelReview' : 'settings.ghosts.contribution.confirmSubmit'),
              description: [
                input.action === 'cancel-review' ? '' : t('settings.ghosts.contribution.confirmPublic'),
                `${prepared.name} · ${prepared.version}`,
                prepared.description,
                ...('releaseNotes' in prepared && typeof prepared.releaseNotes === 'string' && prepared.releaseNotes.trim()
                  ? [t('settings.ghosts.contribution.releaseNotes'), prepared.releaseNotes] : []),
                input.action === 'cancel-review' ? '' : t('settings.ghosts.contribution.versionConsumedHint'),
              ].filter(Boolean).join('\n'),
              metadata: { hostOwnedConfirmation: 'plugin_contribution' },
            }, AbortSignal.timeout(10 * 60_000));
            allowed = decision?.kind === 'permission' && decision.behavior === 'allow';
          }
          await authority.assert();
          if (!allowed) return { ok: false, errorCode: 'MUTATION_CANCELLED' };
          const confirmed = { preparedId: prepared.preparedId, ghostId: prepared.ghostId, version: prepared.version, sha256: prepared.sha256 };
          result = input.action === 'cancel-review' ? await (sourced
            ? sourced.cancelPluginReview(input.pluginId, input.release, confirmed)
            : requireService('community').cancelPluginReview(input.pluginId, input.release, authority.assert))
            : sourced ? await sourced.submitContribution(input.id, confirmed)
            : await requireService('community').submitContribution(input.id, authority.assertAccepted);
        } else if (input.action === 'status') result = await (sourced ? sourced.contributionTransferStatus(input.id) : requireService('community').contributionTransferStatus(input.id));
        else if (input.action === 'cancel') result = sourced ? sourced.cancelContribution(input.id) : requireService('community').cancelContribution(input.id);
        else if (input.action === 'list') result = await (sourced ?? requireService('community')).listMyPlugins({ query: input.query ?? '', filter: input.filter ?? 'all', cursor: input.cursor });
        else if (input.action === 'submission') result = await (sourced ?? requireService('community')).myPluginSubmission(input.pluginId, input.submissionId);
        else if (input.action === 'detail') result = await (sourced ?? requireService('community')).myPluginDetail(input.pluginId, input.cursor);
        await authority.assert();
        return input.action === 'list' || input.action === 'detail'
          ? { ok: true, result, publishTargets: forgePublishTargets() }
          : { ok: true, result };
      } catch (error) {
        try { (ports.contributionSource ?? requireService('community')).mapContributionError(error); } catch (safe) {
          return {
            ok: false,
            errorCode: isIpcError(safe) ? safe.code : 'INTERNAL',
            message: isIpcError(safe) && safe.code !== 'INTERNAL'
              ? safe.message
              : 'Community contribution action could not complete; query the original operation before retrying.',
          };
        }
      }
    },
    connectAccount: async (target, signal) => {
      const context = resolveSessionContext();
      const ownerKey = activeOwnerScopeKey();
      const laneIds = { sessionId: context?.sessionId, sessionInstanceId: context?.sessionInstanceId };
      const originLane = readChannelToolScope(laneIds);
      const originSurface = ghostSetupInteractionSessionId(context);
      const botAuthorizationSession = !!context?.sessionId && await isBotAuthorizationSession(context.sessionId);
      const desktopSessionId = botAuthorizationSession ? context!.sessionId : ghostSetupInteractionSessionId(context);
      const allowHeadlessGithubDeviceFlow =
        !desktopSessionId
        && target.kind === 'plugin'
        && Boolean(context?.sessionId && !isUnattendedTurn(context.sessionId) && ports.readGithubConnection && ports.startGithubDeviceFlow);
      if (!desktopSessionId && !allowHeadlessGithubDeviceFlow) return { ok: false, errorCode: 'NO_SESSION_CONTEXT' };
      if (signal?.aborted) return { ok: false, errorCode: 'SETUP_CANCELLED' };
      if (target.kind === 'host') {
        if (!desktopSessionId) return { ok: false, errorCode: 'NO_SESSION_CONTEXT' };
        if (signal?.aborted) return { ok: false, errorCode: 'SETUP_CANCELLED' };
        const service = getBotAuthorizationService();
        if (!service) return { ok: false, errorCode: 'HOST_NOT_READY' };
        return service.request(desktopSessionId, target);
      }
      const workingDir = context?.workingDir ?? null;
      const visible = classifyGhostVisibility(target.id, workingDir, ghostVisibilityDeps,
        target.kind === 'plugin' ? target.namespace : undefined);
      if (!visible.ok) return visibilityFailure(visible, getGhostManager().list(), target.id, target.namespace);
      const sessionId = desktopSessionId;
      if (sessionId && !botAuthorizationSession && target.id === 'cindy-github' && connectGhostGithubAccount) {
        const result = await connectGhostGithubAccount({ sessionId, signal,
          ...(target.reauthorize ? { reauthorize: true } : {}),
          assertCurrent: () => {
            if (signal?.aborted
              || !classifyGhostVisibility(target.id, workingDir, ghostVisibilityDeps,
                target.kind === 'plugin' ? target.namespace : undefined).ok)
              throw new Error('AUTH_FAILED');
          } });
        if (result) return result;
      }
      const instanceId = installedGhostStoragePart(visible.ghost);
      const assessment = getGhostSetupAssessment(instanceId);
      const ghCliSecret = visible.ghost.manifest.network?.secrets?.find((secret) => secret.source === 'gh-cli');
      if (assessment.state === 'ready' && assessment.groups.length === 0 && ghCliSecret) {
        if (!canUseGithubHostCredentials(visible.ghost)) return { ok: false, errorCode: 'SETUP_REQUIRED' };
        const approvalToken = ghostInstallApprovalToken(visible.ghost.approval);
        const preferDeviceFlow = botAuthorizationSession || !desktopSessionId || !ports.openGithubSignIn;
        if (preferDeviceFlow && (!context?.sessionId || isUnattendedTurn(context.sessionId) || !ports.startGithubDeviceFlow)) {
          return { ok: false, errorCode: 'NO_SESSION_CONTEXT' };
        }
        const deviceFlowDenial = (): string | null => {
          if (readChannelToolScope(laneIds) !== originLane || ghostSetupInteractionSessionId(context) !== originSurface) {
            return 'OWNER_INPUT_REQUIRED';
          }
          if (!originLane) return originSurface ? null : 'OWNER_INPUT_REQUIRED';
          if (!originLane.requesterIsOwner) return 'OWNER_INPUT_REQUIRED';
          return originLane.chatKind === 'direct' ? null : 'PRIVATE_CHAT_REQUIRED';
        };
        let deviceFlowDenied: string | null = null;
        let deviceFlowStarted = false;
        const isCurrent = async () => {
          if (botAuthorizationSession && !(await isBotAuthorizationSession(sessionId!))) return false;
          if (deviceFlowStarted && deviceFlowDenial()) return false;
          if (signal?.aborted || ownerKey !== activeOwnerScopeKey() || isAppSessionBoundaryPending()) return false;
          const current = classifyGhostVisibility(target.id, workingDir, ghostVisibilityDeps, target.namespace);
          return current.ok && installedGhostStoragePart(current.ghost) === instanceId
            && canUseGithubHostCredentials(current.ghost)
            && ghostInstallApprovalToken(current.ghost.approval) === approvalToken;
        };
        if (!(await isCurrent())) return { ok: false, errorCode: 'SETUP_CANCELLED' };
        const scope = new AbortController();
        const deviceSignal = signal ? AbortSignal.any([signal, scope.signal]) : scope.signal;
        try {
          const result = await connectGithubSignInResult(target.id, target.reauthorize === true, {
            readConnection: () => requireService('readGithubConnection')({ instanceId, key: ghCliSecret.key }),
            openSignIn: async (options) => (await isCurrent()) && ports.openGithubSignIn?.(options) === true,
            ...(ports.startGithubDeviceFlow && (preferDeviceFlow || originLane) ? { startDeviceFlow: async (options) => {
              if (!(await isCurrent())) return { status: 'cancelled' };
              deviceFlowDenied = deviceFlowDenial();
              if (deviceFlowDenied) return { status: 'cancelled' };
              deviceFlowStarted = true;
              return ports.startGithubDeviceFlow!(options, deviceSignal);
            } } : {}),
            preferDeviceFlow,
            ...(target.organization ? { organization: target.organization } : {}),
          });
          if (deviceFlowDenied) return { ok: false, errorCode: deviceFlowDenied };
          if (await isCurrent()) return result;
          scope.abort();
          return { ok: false, errorCode: 'SETUP_CANCELLED' };
        } catch (error) {
          scope.abort();
          throw error;
        }
      }
      if (botAuthorizationSession && sessionId) {
        const service = getBotAuthorizationService();
        if (!service) return { ok: false, errorCode: 'HOST_NOT_READY' };
        return service.request(sessionId, {
          kind: 'plugin',
          id: visible.ghost.manifest.id,
          ...(visible.ghost.namespaceState === 'pending' ? {} : deliveryNamespaceFields(visible.ghost)),
          ...(target.reauthorize ? { reauthorize: true } : {}),
        });
      }
      if (!sessionId) return { ok: false, errorCode: 'NO_SESSION_CONTEXT' };
      if (assessment.state === 'ready' && assessment.groups.length === 0) {
        return {
          ok: false,
          errorCode: 'PLUGIN_CONNECTION_METHOD_REQUIRED',
          ghostId: target.id,
          settingsAvailable: Boolean(visible.ghost.manifest.settingsHtml),
          message: 'This plugin has no Host setup action. Use its existing plugin settings or documented login tool on the machine running this task. Do not request or copy tokens in chat; setup readiness does not verify platform access.',
        };
      }
      const coordinator = getGhostSetupCoordinator();
      if (!coordinator) return { ok: false, errorCode: 'HOST_NOT_READY' };
      const result = await coordinator.ensureReady({
        sessionId, ghostId: instanceId, workingDir, signal,
        ...(target.reauthorize ? { reauthorize: true } : {}),
      });
      if (!result.ok) return result;
      if (signal?.aborted) return { ok: false, errorCode: 'SETUP_CANCELLED' };
      const current = classifyGhostVisibility(target.id, workingDir, ghostVisibilityDeps,
        target.namespace);
      if (!current.ok) return current;
      if (installedGhostStoragePart(current.ghost) !== instanceId) {
        return { ok: false, errorCode: 'GHOST_NOT_FOUND' };
      }
      const final = getGhostSetupAssessment(instanceId);
      if (final.state !== 'ready') return { ok: false, errorCode: 'SETUP_REQUIRED' };
      return { ok: true, status: 'ready', ghostId: target.id,
        message: 'Host setup is ready. No plugin business operation was executed. Platform permissions are verified only by the requested operation.' };
    },
    callEvaluate: async (request, signal) => {
      if (!ports.callEvaluate) return { ok: false, errorCode: 'UNAVAILABLE', message: '当前主机尚未接入决策和重排模型', retryable: false, outcomeKnown: true };
      const imageGrants: Array<() => boolean> = [];
      const sessionContext = resolveSessionContext();
      const assertCurrent = () => {
        const live = requireLiveSessionInstance(sessionContext?.sessionId, sessionContext?.sessionInstanceId, hostDeps.getLiveSessionGrantState);
        if (!live.ok) throw new EvaluationError('PERMISSION_DENIED', live.message);
        if (imageGrants.some(isCurrent => !isCurrent())) throw new EvaluationError('PERMISSION_DENIED', '图片文件授权已变化');
      };
      return requireService('callEvaluate')(request, {
        sessionId: sessionContext?.sessionId, signal, assertCurrent,
        readImage: async ref => {
          assertCurrent();
          if (!sessionContext?.workingDir || Boolean(sessionContext.remoteHostId)) throw new EvaluationError('PERMISSION_DENIED', '无法读取当前任务的本机图片');
          const candidate = ref.startsWith('cindy-media://') ? blobStore.resolveSafe(ref).absPath
            : ref.startsWith('xdt-image://') ? requireService('resolveEvaluationImage')(ref).absPath
            : path.resolve(sessionContext.workingDir, ref);
          const source = classifyLocalAttachmentPath(candidate, sessionContext.workingDir, { mimeForExt: blobStore.mimeForExt });
          if (source.kind === 'not-local' || source.kind === 'unsupported-type' || !source.mimeType.startsWith('image/')) throw new EvaluationError('INVALID_INPUT', '请提供实际存在的图片文件');
          const target = source.absPath;
          const authorization = await authorizeDesktopSessionPath({ ...sessionContext,
            path: target, toolName: 'evaluate.decisions', operation: 'read',
          }, hostDeps.getLiveSessionGrantState);
          if (!authorization.allowed) throw new EvaluationError('PERMISSION_DENIED', '当前任务没有读取此图片的权限');
          if (authorization.isCurrent) imageGrants.push(authorization.isCurrent);
          assertCurrent();
          if (!await authorizedSessionPathStillBound(sessionContext.workingDir, target)) throw new EvaluationError('PERMISSION_DENIED', '图片路径已变化');
          const bytes = await requireService('readEvaluationImageFile')(target);
          assertCurrent();
          if (!await authorizedSessionPathStillBound(sessionContext.workingDir, target)) throw new EvaluationError('PERMISSION_DENIED', '图片路径已变化');
          return bytes;
        },
      });
    },
    deliverFiles: async (files) => {
      const context = resolveSessionContext();
      const live = requireLiveSessionInstance(context?.sessionId, context?.sessionInstanceId, hostDeps.getLiveSessionGrantState);
      if (!live.ok || !context?.workingDir || pageCall) return { ok: false, message: '当前任务不可用。' };
      const initial = hostDeps.getLiveSessionGrantState?.(live.sessionId, live.sessionInstanceId);
      return deliverFiles(files, {
        sessionId: live.sessionId,
        workingDir: context.workingDir,
        remoteHostId: context.remoteHostId,
        statRemote: ports.statRemoteDelivery,
        isCurrent: () => initial?.isCurrent?.() === true && (initial.remoteHostId ?? null) === (context.remoteHostId ?? null)
          && requireLiveSessionInstance(live.sessionId, live.sessionInstanceId, hostDeps.getLiveSessionGrantState).ok,
        authorize: (target) => authorizeDesktopSessionPath({
          ...context, sessionId: live.sessionId, sessionInstanceId: live.sessionInstanceId,
          path: target, toolName: 'deliver_files', operation: 'read',
        }, hostDeps.getLiveSessionGrantState),
      });
    },
    callMedia: async (request, transfer) => {
      const sessionContext = resolveSessionContext();
      const sessionId = sessionContext?.sessionId;
      if (request.action === 'import_image') {
        const live = requireLiveSessionInstance(sessionId, sessionContext?.sessionInstanceId, hostDeps.getLiveSessionGrantState);
        if (!live.ok || !sessionContext?.workingDir) return { ok: false, errorCode: 'PERMISSION_DENIED', message: live.ok ? '当前任务缺少工作目录。' : live.message };
        return requireService('publishImage')(request.path, { ...sessionContext, sessionId: live.sessionId }, {
          isCurrent: () => requireLiveSessionInstance(live.sessionId, live.sessionInstanceId, hostDeps.getLiveSessionGrantState).ok,
          authorize: (absPath) => authorizeDesktopSessionPath({
            ...sessionContext, sessionId: live.sessionId, sessionInstanceId: live.sessionInstanceId,
            path: absPath, toolName: 'media.import_image', operation: 'read',
          }, hostDeps.getLiveSessionGrantState),
        });
      }
      if (request.action === 'resolve_local_path') {
        if (!sessionId) {
          return {
            ok: false,
            errorCode: 'LOCAL_PATH_REVEAL_CONFIRM_UNAVAILABLE',
            message: '当前调用没有会话语境，无法让用户确认是否把本机路径返回给 Agent',
          };
        }
        const sessionInstanceId = sessionContext?.sessionInstanceId ?? null;
        if (sessionInstanceId && hostDeps.getLiveSessionGrantState) {
          try {
            const live = hostDeps.getLiveSessionGrantState(sessionId, sessionInstanceId);
            if (!live || live.isCurrent?.() === false) {
              return {
                ok: false,
                errorCode: 'LOCAL_PATH_REVEAL_DENIED',
                message: 'Task or Plan permissions changed; retry with the current scope.',
              };
            }
          } catch {
          }
        }
      }
      const downloadContext = (request.action === 'request' || request.action === 'poll' || (request.action === 'prepare' && request.sourceInvocationId)) && sessionId && sessionContext?.sessionInstanceId
        ? hostDeps.createMediaDownloadContext?.(sessionId, sessionContext.sessionInstanceId)
        : undefined;
      const channelScope = request.action === 'resolve_local_path' && sessionId
        ? readChannelToolScope({ sessionId, sessionInstanceId: sessionContext?.sessionInstanceId })
        : null;
      const resolveOptions = request.action === 'resolve_local_path' && sessionId
        && (
          isSessionSharedTaskActive(sessionId)
          || isSharedGuestTurnActive(sessionId)
          || channelScope?.requesterIsOwner === false
        )
        ? { restrictedToSessionId: sessionId }
        : undefined;
      if (request.action === 'resolve_local_path' && request.url.startsWith(PLUGIN_MEDIA_PREFIX)) {
        const caller = captureRemoteCaller();
        const ownerId = getActiveAppSession().dataOwnerId;
        const service = getRemotePluginCallService();
        if (!caller.allowed || !caller.sessionId || !caller.sessionInstanceId || !ownerId || resolveOptions) {
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前任务不能取回其他电脑的插件媒体。' };
        }
        const scope = receiptScope(caller.sessionId, caller.sessionInstanceId);
        const receipt = pluginMediaReceipts.lookup(request.url, scope);
        if (!receipt || !ports.pluginMedia) return {
          ok: false, errorCode: 'REMOTE_MEDIA_EXPIRED', message: '远端引用不属于当前任务或已过期，请重新查询或导出原件。',
        };
        return receivePluginMedia({
          receipt, ownerId, sessionId: caller.sessionId, store: blobStore, ports: ports.pluginMedia,
          signal: transfer?.signal, progress: transfer?.progress,
          warn: (message, fields) => log.warn(message, fields),
          assertCurrent: () => {
            caller.assertCurrent();
            if (scope !== receiptScope(caller.sessionId, caller.sessionInstanceId) ||
                getRemotePluginCallService() !== service) throw new Error('REMOTE_CONTEXT_CHANGED');
          },
          source: () => {
            if (!service) throw new Error('REMOTE_MEDIA_UNAVAILABLE');
            return service.captureMediaSource(receipt.device, receipt.original);
          },
          resolve: url => requireService('callCindyMedia')({ action: 'resolve_local_path', url },
            undefined, caller.sessionId, undefined, undefined, { restrictedToSessionId: caller.sessionId }),
          confirm: (absPath, mimeType, size) => requestMediaPathRevealConfirm({
            sessionId: caller.sessionId!, sessionInstanceId: caller.sessionInstanceId!,
            getLiveSessionGrantState: hostDeps.getLiveSessionGrantState, absPath, mimeType,
            ...(size === undefined ? {} : { remote: { deviceId: receipt.device, size } }),
          }),
        });
      }
      let result: Record<string, unknown>;
      try {
        result = await requireService('callCindyMedia')(
          request,
          downloadContext,
          sessionId,
          undefined,
          undefined,
          resolveOptions,
        );
      } finally {
        downloadContext?.dispose?.();
      }
      if (request.action === 'resolve_local_path' && result.ok !== false) {
        const localPath = typeof result.local_path === 'string' ? result.local_path : '';
        const mimeType = typeof result.mime_type === 'string' ? result.mime_type : '';
        if (!localPath || !mimeType) {
          return {
            ok: false,
            errorCode: 'INTERNAL',
            message: '媒体路径解析结果缺少必要字段',
          };
        }
        const confirmed = await requestMediaPathRevealConfirm({
          sessionId: sessionId ?? null,
          sessionInstanceId: resolveSessionContext()?.sessionInstanceId ?? null,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
          absPath: localPath,
          mimeType,
        });
        if (!confirmed.ok) return confirmed;
        if (confirmed.isCurrent?.() === false) return {
          ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED',
          message: 'Task or Plan permissions changed; retry with the current scope.',
        };
      }
      if (request.action !== 'resolve_local_path' && result.ok !== false && sessionId) {
        const committed = await commitMessageMediaRefs({
          sessionId,
          role: 'tool',
          content: result,
        });
        if (committed && committed.failed > 0) {
          log.warn('Core media result session ref commit incomplete', {
            sessionId,
            failed: committed.failed,
          });
        }
      }
      return result;
    },
    getRosterOptions: () => ports.readRosterOptions?.(),
    getRosterItems() {
      const context = resolveSessionContext();
      const workdir = context?.workingDir;
      const startupVisible = visibleAtStartup;
      visibleAtStartup = undefined;
      if (!workdir || readAllowedBuiltinPluginIds(context?.vendorOptions)) return [];
      const visible = startupContext && context?.sessionId === startupContext.sessionId &&
        context.sessionInstanceId === startupContext.instance && workdir === startupContext.workdir
        ? startupVisible ?? visibleChipGhosts(workdir) : visibleChipGhosts(workdir);
      const deliveredSystemRoster = context?.systemGhostRosterPrompt?.trim();
      if (deliveredSystemRoster && visible.length > 0) {
        const expectedSystem = formatGhostRosterWithMeta(visible.map(ghostSystemRosterItem));
        if (
          expectedSystem.text
          && expectedSystem.shortCount === 0
          && expectedSystem.omittedCount === 0
          && (
            deliveredSystemRoster === expectedSystem.text
            || deliveredSystemRoster === appendPluginMarketDiscoveryPolicy(expectedSystem.text)
          )
        ) {
          return [];
        }
      }
      return visible.map(ghost => ghostRosterItem(ghost));
    },
    ...(startupCatalog?.tools.length ? { startupTools: startupCatalog.tools } : {}),
    async listAwakeGhosts(): Promise<CindyGhostInfo[]> {
      const context = resolveSessionContext();
      const workdir = context?.workingDir ?? null;
      return visibleChipGhosts(workdir, await listInstalledGhostsAsync())
        .map(toCindyGhostInfo);
    },
    async listRemoteGhosts(device?: string) {
      const remoteService = getRemotePluginCallService();
      const caller = captureRemoteCaller();
      if (!remoteService || !caller.allowed) {
        return { plugins: [] };
      }
      const res = await remoteService.listRemotePlugins(device);
      if (!isCallerStillAllowed(caller)) {
        return { plugins: [] };
      }
      return {
        plugins: res.entries.map(toRemoteGhostSummary),
        ...(res.partial ? { partial: true } : {}),
      };
    },
    async getAwakeGhost(ghostId, namespace, device) {
      if (device && device !== 'local') {
        const caller = captureRemoteCaller();
        if (!caller.allowed) {
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: uiText('remotePluginCall.sessionAccessDenied', '当前会话不允许访问同账号其他电脑上的插件。'),
          };
        }
        const remoteService = getRemotePluginCallService();
        if (!remoteService) {
          return {
            ok: false,
            errorCode: 'REMOTE_UNSUPPORTED',
            message: uiText('remotePluginCall.serviceNotEnabled', '当前环境暂未启用跨设备插件调用。'),
          };
        }
        const res = await remoteService.getRemotePluginInfo(device, ghostId, namespace, {
          preSend: () => caller.assertCurrent(),
        });
        if (!isCallerStillAllowed(caller)) {
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: uiText('remotePluginCall.sessionAccessDenied', '当前任务不允许访问同账号其他电脑上的插件。'),
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            errorCode: (res.errorCode as 'GHOST_NOT_FOUND' | 'GHOST_AMBIGUOUS' | 'REMOTE_UNSUPPORTED' | 'REMOTE_UNAVAILABLE' | 'PERMISSION_DENIED') ?? 'REMOTE_UNAVAILABLE',
            message: res.message,
            ...(res.candidates ? { candidates: res.candidates.map(c => ({ ghostId: c.ghostId, namespace: c.namespace ?? null })) } : {}),
          };
        }
        return {
          ok: true,
          ghost: res.ghost,
          device: res.deviceId,
          ...(res.deviceName ? { deviceName: res.deviceName } : {}),
        };
      }
      const workdir = resolveSessionContext()?.workingDir ?? null;
      const installed = await listInstalledGhostsAsync();
      const visibility = classifyGhostVisibility(ghostId, workdir, { ...ghostVisibilityDeps, listGhosts: () => installed }, namespace);
      if (!visibility.ok) {
        const failure = await visibilityFailure(visibility, installed, ghostId, namespace);
        const remoteService = getRemotePluginCallService();
        const caller = captureRemoteCaller();
        const remoteHints = remoteService && caller.allowed
          ? remoteService.findMatchingRemotePlugins(ghostId, namespace).map(toRemoteGhostSummary)
          : [];
        return remoteHints.length > 0 ? { ...failure, remoteHints } : failure;
      }
      const visible = visibleChipGhosts(workdir, installed, false).some(
        (ghost) => ghost === visibility.ghost || ghost.dir === visibility.ghost.dir,
      );
      if (visible) {
        const pending = pendingUpdateForGhost(visibility.ghost);
        return {
          ok: true,
          ghost: {
            ...toCindyGhostInfo(visibility.ghost),
            version: visibility.ghost.manifest.version,
            ...(pending ? { pendingUpdate: { version: pending.version, reason: 'plugin-busy' as const } } : {}),
          },
        };
      }
      return {
        ok: false,
        errorCode: 'GHOST_NOT_FOUND',
        message: GHOST_NO_AGENT_SURFACE_MESSAGE,
      };
    },
    async readGhostManual(request) {
      if (request.device && request.device !== 'local') {
        const caller = captureRemoteCaller();
        if (!caller.allowed) {
          return {
            ok: false,
            manual: [],
            content: '',
            errorCode: 'PERMISSION_DENIED',
            message: uiText('remotePluginCall.sessionManualDenied', '当前会话不允许读取同账号其他电脑上的插件手册。'),
          };
        }
        const remoteService = getRemotePluginCallService();
        if (!remoteService) {
          return {
            ok: false,
            manual: [],
            content: '',
            errorCode: 'REMOTE_UNSUPPORTED',
            message: uiText('remotePluginCall.serviceNotEnabled', '当前环境暂未启用跨设备插件调用。'),
          };
        }
        if (!request.ghostId) {
          return invalidManualArgument(uiText('remotePluginCall.manualGhostIdRequired', '读取远端电脑上的插件手册必须指定 ghost_id。'));
        }
        const res = await remoteService.readRemotePluginManual(request.device, {
          ghostId: request.ghostId,
          ...(request.namespace !== undefined ? { namespace: request.namespace } : {}),
          ...(request.path !== undefined ? { path: request.path } : {}),
          ...(request.query !== undefined ? { query: request.query } : {}),
          ...(request.section !== undefined ? { section: request.section } : {}),
          ...(request.toc !== undefined ? { toc: request.toc } : {}),
          ...(request.offset !== undefined ? { offset: request.offset } : {}),
          ...(request.limit !== undefined ? { limit: request.limit } : {}),
        }, {
          preSend: () => caller.assertCurrent(),
        });
        if (!isCallerStillAllowed(caller)) {
          return {
            ok: false,
            manual: [],
            content: '',
            errorCode: 'PERMISSION_DENIED',
            message: uiText('remotePluginCall.sessionManualDenied', '当前任务不允许读取同账号其他电脑上的插件手册。'),
          };
        }
        return res;
      }
      const { ghostId, namespace, path: manualPath, query, section, toc, offset, limit } = request;
      if ((offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) ||
          (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) {
        return invalidManualArgument('offset 须为非负整数，limit 须为正整数。');
      }
      if ((!ghostId && (query === undefined || manualPath !== undefined || namespace !== undefined)) ||
          (query !== undefined && (section !== undefined || toc)) || (toc && (section !== undefined || offset !== undefined || limit !== undefined))) {
        return invalidManualArgument('跨插件只传 query 和可选分页参数；读目录、章节或指定 path 请传 ghost_id，query、toc 和 section 不能混用。');
      }
      const workdir = resolveSessionContext()?.workingDir ?? null;
      if (query !== undefined && (!workdir || pageCall)) {
        return { ok: true, content: '', manual: [], hits: [], message: '当前上下文没有可供检索的任务手册。' };
      }
      const installed = await listInstalledGhostsAsync();
      const visibleManual = (ghost: InstalledGhost): InstalledGhost => {
        const hidden = pageControlHidden(ghost)?.manual;
        return hidden?.size && ghost.manifest.manual ? { ...ghost, manifest: { ...ghost.manifest,
          manual: { ...ghost.manifest.manual, items: ghost.manifest.manual.items.filter(item => !hidden.has(item.name)) },
        } } : ghost;
      };
      if (query !== undefined) {
        let targets: InstalledGhost[];
        if (ghostId) {
          const found = classifyGhostVisibility(ghostId, workdir, { ...ghostVisibilityDeps, listGhosts: () => installed }, namespace);
          const target = found.ok && found.ghost.approval.state === 'approved' && isGhostDiscoverable(found.ghost)
            ? visibleManual(found.ghost) : undefined;
          if (!target || !ghostHasManual(target) || (manualPath !== undefined && pageControlHidden(target)?.manual.has(manualPath.split('/')[0]!))) {
            return { ok: false, content: '', manual: [], errorCode: 'GHOST_NOT_FOUND', message: t('newChat.pluginSetup.targetNotFound') };
          }
          targets = [target];
        } else {
          targets = visibleChipGhosts(workdir, installed).filter(ghost => ghost.approval.state === 'approved')
            .map(visibleManual).filter(ghostHasManual);
        }
        const result = await searchManuals(targets, request);
        if ((resolveSessionContext()?.workingDir ?? null) !== workdir || targets.some(target => {
          const current = classifyInstalledGhostVisibility(target, workdir, ghostVisibilityDeps);
          return !current.ok || current.ghost.approval.state !== 'approved' ||
            JSON.stringify(visibleManual(current.ghost).manifest.manual) !== JSON.stringify(target.manifest.manual);
        })) return { ok: true, content: '', manual: [], hits: [], message: '会话可用手册已变化，请重新查询。' };
        return result;
      }
      if (!ghostId) return invalidManualArgument('请传 ghost_id 或 query。');
      const visibility = classifyGhostVisibility(ghostId, workdir, { ...ghostVisibilityDeps, listGhosts: () => installed }, namespace);
      if (!visibility.ok) {
        return {
          manual: [],
          content: '',
          ...await visibilityFailure(visibility, installed, ghostId, namespace),
        };
      }
      if (!ghostHasManual(visibility.ghost)) {
        return {
          ok: false,
          manual: [],
          content: '',
          errorCode: 'GHOST_NOT_FOUND',
          message: '该插件未声明可供读取的手册;不要重试,改用其它方式完成。',
        };
      }
      const hiddenManual = pageControlHidden(visibility.ghost)?.manual;
      if (hiddenManual?.size && hiddenManual.has(String(manualPath ?? '').split('/')[0])) {
        return { ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: PAGE_CONTROL_TOOL_MESSAGE };
      }
      return readPluginManual(visibleManual(visibility.ghost), request, workdir);
    },
    async callGhostTool({
      device,
      ghostId,
      namespace,
      tool,
      args,
      startupToolName,
      attachments,
      dir,
      saveDir,
      agentToolUseId,
      grantOnly,
      setupPlan,
      signal,
    }, settingsCall?: LocalSettingsToolCall): ReturnType<CindyGhostsMcpDeps['callGhostTool']> {
      if (device && device !== 'local') {
        const caller = captureRemoteCaller();
        if (!caller.allowed) {
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: uiText('remotePluginCall.sessionCallDenied', '当前会话不允许调用同账号其他电脑上的插件。'),
          };
        }
        const remoteService = getRemotePluginCallService();
        if (!remoteService) {
          return {
            ok: false,
            errorCode: 'REMOTE_UNSUPPORTED',
            message: uiText('remotePluginCall.serviceNotEnabled', '当前环境暂未启用跨设备插件调用。'),
          };
        }
        const upfront = validateRemoteGhostCallInput({
          attachments,
          dir,
          saveDir,
          grantOnly,
          setupPlan,
          args,
        });
        if (!upfront.ok) {
          return {
            ok: false,
            errorCode: (upfront.errorCode as CindyGhostCallErrorCode) ?? 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED',
            message: upfront.message,
          };
        }
        const liveGrant = caller.sessionId && caller.sessionInstanceId
          ? hostDeps.getLiveSessionGrantState?.(caller.sessionId, caller.sessionInstanceId)
          : null;
        const bypassPermissions = liveGrant?.permissionMode === 'bypassPermissions'
          && liveGrant.isCurrent?.() !== false;
        const res = await remoteService.callRemotePluginTool(
          device,
          {
            ghostId,
            ...(namespace !== undefined ? { namespace } : {}),
            tool,
            args: upfront.sanitizedArgs,
          },
          signal,
          {
            preSend: () => caller.assertCurrent(),
            ...(caller.sessionId ? { sessionId: caller.sessionId } : {}),
            ...(agentToolUseId ? { toolUseId: agentToolUseId } : {}),
            ...(bypassPermissions ? { bypassPermissions: true } : {}),
          },
        );
        if (!isCallerStillAllowed(caller)) {
          return {
            ok: false,
            errorCode: 'PERMISSION_DENIED',
            message: uiText('remotePluginCall.sessionCallDenied', '当前任务不允许调用同账号其他电脑上的插件。'),
          };
        }
        if (!res.ok) {
          return {
            ok: false,
            errorCode: (res.errorCode as CindyGhostCallErrorCode) ?? 'REMOTE_UNAVAILABLE',
            message: res.message,
          };
        }
        return {
          ok: true,
          ...pluginMediaReceipts.issue(res.result, receiptScope(caller.sessionId, caller.sessionInstanceId), device),
          ...(res.images?.length ? { images: res.images } : {}),
          ...(res.imagesOmitted ? { imagesOmitted: res.imagesOmitted } : {}),
        };
      }
      if (pageCall) await pageCall.assertCurrent();
      const audience = pageCall ? (pageCall.audience ?? 'app') : 'model' as const;
      const sessionContext = settingsCall?.context ?? resolveSessionContext();
      const sessionIdForConfirm = sessionContext?.sessionId ?? null;
      const sessionInstanceIdForGrant = sessionContext?.sessionInstanceId ?? null;
      const sessionWorkdir = sessionContext?.workingDir ?? null;
      const handoffWorkdir = sessionContext?.remoteHostId ? null : sessionWorkdir;
      const startupTarget = startupToolName ? startupCatalog?.targets.get(startupToolName) : undefined;
      const startupDenied = { ok: false as const, errorCode: 'PERMISSION_DENIED' as const,
        message: 'This startup plugin tool is no longer available. Use ghost_info to check the current plugin.' };
      if (startupToolName && (!startupTarget || startupTarget.tool !== tool || !isStartupToolContextCurrent())) {
        return startupDenied;
      }
      const pageGhost = pageCall ? findInstalledGhostForToolCall(pageCall.instance) : undefined;
      const startupGhost = startupTarget ? findInstalledGhostForToolCall(startupTarget.instance) : undefined;
      if (startupToolName && (!startupGhost || !startupGhost.manifest.tools?.some(candidate =>
        candidate.name === tool && startupGhostToolName(startupGhost, candidate) === startupToolName))) return startupDenied;
      const pinnedGhost = startupGhost ?? pageGhost ?? settingsCall?.target;
      const installed = pageCall || startupTarget || settingsCall ? (pinnedGhost ? [pinnedGhost] : []) : await listInstalledGhostsAsync();
      const initialVisibility = classifyGhostVisibility(
        ghostId,
        sessionWorkdir,
        { ...ghostVisibilityDeps, listGhosts: () => installed },
        namespace,
      );
      if (!initialVisibility.ok) return visibilityFailure(initialVisibility, installed, ghostId, namespace);
      const target = { ...initialVisibility.ghost };
      if (pageCall && (pageCall.instance !== installedGhostStoragePart(target) || pageCall.tool !== tool ||
          target.approval.state !== 'approved' || target.approval.revision !== pageCall.revision ||
          pageCall.sessionId !== (sessionContext?.sessionId ?? null))) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Page call authorization changed' };
      const instanceId = installedGhostStoragePart(target);
      const resultUi = getPluginToolUi(target.manifest) ?? (target.approval?.state === 'approved'
        ? getPluginToolUi(getGhostManager().readApprovedInstallReceipt(instanceId, target.approval.revision)?.manifest ?? target.manifest)
        : undefined);
      const hasViewOnlyResult = Boolean(resultUi?.tools[tool]);
      const approvalToken = ghostInstallApprovalToken(target.approval);
      const grantTarget: GhostGrantTarget = {
        approvalToken,
        isCurrent: () => {
          if (settingsCall && !settingsCall.isCurrent()) return false;
          if (startupTarget && !isStartupToolContextCurrent()) return false;
          const visibility = classifyInstalledGhostVisibility(target, sessionWorkdir, ghostVisibilityDeps);
          return visibility.ok && ghostInstallApprovalToken(visibility.ghost.approval) === approvalToken;
        },
      };
      let mergedArgs = args;
      let pageAttachmentHashes: string[] = [];
      const savedFiles: ReturnType<typeof deliveryReference>[] = [];
      const handoffChecks: Array<() => boolean> = [grantTarget.isCurrent];
      const handoffExpired = () => handoffChecks.some((isCurrent) => !isCurrent());
      const handoffDenied = { ok: false as const, errorCode: 'PERMISSION_DENIED' as const,
        message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
      if (settingsCall && !settingsCall.isCurrent()) return handoffDenied;
      if (!grantOnly && pageControlHidden(target)?.tools.has(tool)) {
        return { ok: false, errorCode: 'TOOL_NOT_FOUND', message: PAGE_CONTROL_TOOL_MESSAGE };
      }
      if (
        !grantOnly &&
        !(target.manifest.tools ?? []).some((candidate) => candidate.name === tool && pluginToolVisible(target.manifest, candidate.name, audience))
      ) {
        return {
          ok: false,
          errorCode: 'TOOL_NOT_FOUND',
          message: toolNotFoundMessage(ghostId, tool, target.manifest, audience),
        };
      }
      if (grantOnly && (!attachments || attachments.length === 0)) {
        return {
          ok: false,
          errorCode: 'ATTACHMENT_INVALID',
          message: 'grant_only 调用必须携带 attachments(要预授权的文件地址列表)',
        };
      }
      const setupCoordinator = getGhostSetupCoordinator();
      if (!setupCoordinator) {
        return {
          ok: false,
          errorCode: 'INTERNAL',
          message: '插件设置通道尚未就绪，本次调用未执行。',
        };
      }
      const authorizationSessionId = ghostSetupInteractionSessionId(sessionContext);
      const authorizationService = getBotAuthorizationService();
      if (authorizationService && authorizationSessionId && await isBotAuthorizationSession(authorizationSessionId)) {
        const service = authorizationService;
        const card = await service.request(authorizationSessionId, { kind: 'plugin', id: target.manifest.id, ...deliveryNamespaceFields(target), ...(setupPlan && getGhostSetupAssessment(instanceId).reauthSuggest ? { reauthorize: true } : {}) }, setupPlan);
        if (!card.ok) return card;
      }
      const setup = await setupCoordinator.ensureReady({
        sessionId: ghostSetupInteractionSessionId(sessionContext),
        ghostId: instanceId,
        ...(!grantOnly ? { tool } : {}),
        workingDir: sessionWorkdir,
        ...(ports.setupFollowsToolCancellation || settingsCall ? { signal } : {}),
        ...(setupPlan ? { plan: setupPlan } : {}),
      });
      if (!setup.ok) return setup;
      if (startupTarget && !grantTarget.isCurrent()) return startupDenied;

      const refreshedVisibility = classifyInstalledGhostVisibility(
        target,
        sessionWorkdir,
        ghostVisibilityDeps,
      );
      if (!refreshedVisibility.ok) return refreshedVisibility;
      const refreshed = refreshedVisibility.ghost;
      if (
        !grantOnly &&
        !(refreshed.manifest.tools ?? []).some((candidate) => candidate.name === tool && pluginToolVisible(refreshed.manifest, candidate.name, audience))
      ) {
        return {
          ok: false,
          errorCode: 'TOOL_NOT_FOUND',
          message: toolNotFoundMessage(ghostId, tool, refreshed.manifest, audience),
        };
      }
      let finalAssessment;
      try {
        finalAssessment = getGhostSetupAssessment(instanceId);
      } catch {
        return {
          ok: false,
          errorCode: 'INTERNAL',
          message: t('newChat.pluginSetup.assessmentReadFailed'),
        };
      }
      if (finalAssessment.state !== 'ready') {
        return {
          ok: false,
          errorCode: 'SETUP_REQUIRED',
          message: t('newChat.pluginSetup.setupChangedDuringResume'),
          setup: finalAssessment,
        };
      }
      if (grantOnly) {
        const grantVisibility = classifyInstalledGhostVisibility(
          target,
          sessionWorkdir,
          ghostVisibilityDeps,
        );
        if (!grantVisibility.ok) return grantVisibility;
        try {
          const grantOnlyAssessment = getGhostSetupAssessment(instanceId);
          if (grantOnlyAssessment.state !== 'ready') {
            return {
              ok: false,
              errorCode: 'SETUP_REQUIRED',
              message: t('newChat.pluginSetup.setupIncomplete'),
              setup: grantOnlyAssessment,
            };
          }
        } catch {
          return {
            ok: false,
            errorCode: 'INTERNAL',
            message: t('newChat.pluginSetup.assessmentReadFailed'),
          };
        }
        const grant = await grantAttachmentUrls({
          ghostId: instanceId,
          target: grantTarget,
          urls: attachments!,
          workdirAbs: handoffWorkdir,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
          maxCount: MAX_GRANT_ONLY_ATTACHMENTS,
        });
        if (!grant.ok) {
          return { ok: false, errorCode: grant.errorCode ?? 'ATTACHMENT_INVALID', message: grant.message };
        }
        const postGrantVisibility = classifyInstalledGhostVisibility(
          target,
          sessionWorkdir,
          ghostVisibilityDeps,
        );
        if (!postGrantVisibility.ok) return postGrantVisibility;
        let postGrantAssessment: GhostSetupAssessment;
        try {
          postGrantAssessment = getGhostSetupAssessment(instanceId);
          if (postGrantAssessment.state !== 'ready') {
            return {
              ok: false,
              errorCode: 'SETUP_REQUIRED',
              message: t('newChat.pluginSetup.setupChangedDuringResume'),
              setup: postGrantAssessment,
            };
          }
        } catch {
          return {
            ok: false,
            errorCode: 'INTERNAL',
            message: t('newChat.pluginSetup.assessmentReadFailed'),
          };
        }
        if (!grant.isCurrent()) return handoffDenied;
        log.info('ghost grant-only: batch pre-granted', { ghostId, count: grant.hashes.length });
        return {
          ok: true,
          ...(postGrantAssessment.reauthSuggest ? { setup: postGrantAssessment } : {}),
          result: {
            ok: true,
            granted_count: grant.hashes.length,
            attachments: grant.hashes,
            guidance:
              '整批文件已过户并获授权;在当前权限档位下继续逐次调用目标工具,可引用原路径或这些指纹。若热切回需要确认的权限档位,后续重新交接可能再次弹出确认卡。不要向用户复述指纹列表。',
          },
        };
      }
      const callId = randomUUID();
      let attachmentUrls = [...new Set(attachments ?? [])];
      const handoffDeclared = toolDeclaresHandoff(target, tool);
      let handoffPrepared: Extract<Awaited<ReturnType<typeof prepareHandoffAttachments>>, { ok: true }> | null = null;
      const handoffUrls = handoffDeclared ? attachmentUrls.filter((url) => isHandoffCandidate(url, handoffWorkdir)) : [];
      if (handoffUrls.length > 0) {
        if (attachmentUrls.length > GHOST_HANDOFF_MAX_FILES) {
          return { ok: false, errorCode: 'ATTACHMENT_INVALID', message: `附件过多(单次上限 ${GHOST_HANDOFF_MAX_FILES} 项)` };
        }
        const prepared = await prepareHandoffAttachments({
          urls: handoffUrls,
          ghostId: instanceId,
          target: grantTarget,
          workdirAbs: handoffWorkdir,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!prepared.ok) return { ok: false, errorCode: prepared.errorCode ?? 'ATTACHMENT_INVALID', message: prepared.message };
        if (prepared.isCurrent) handoffChecks.push(prepared.isCurrent);
        if (handoffExpired()) return handoffDenied;
        handoffPrepared = prepared;
        attachmentUrls = attachmentUrls.filter((url) => !handoffUrls.includes(url));
      }
      if (attachmentUrls.length > 0) {
        const grant = await grantAttachmentUrls({
          ghostId: instanceId,
          target: grantTarget,
          urls: attachmentUrls,
          workdirAbs: handoffWorkdir,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
          maxCount: MAX_GRANT_ATTACHMENTS,
        });
        if (!grant.ok) {
          return { ok: false, errorCode: grant.errorCode ?? 'ATTACHMENT_INVALID', message: grant.message };
        }
        handoffChecks.push(grant.isCurrent);
        if (handoffExpired()) return handoffDenied;
        mergedArgs = { ...args, attachments: grant.hashes };
        pageAttachmentHashes = grant.hashes;
      }
      let handoffFiles: GhostHandoffFile[] = [];
      let publishArgs = args;
      if (handoffDeclared) {
        mergedArgs = withoutHandoffArg(mergedArgs);
        publishArgs = withoutHandoffArg(args);
      }
      if (dir !== undefined) {
        if (handoffExpired()) return handoffDenied;
        const dirConfirm = await confirmDepositOutsideWorkdir({
          ghostId: instanceId,
          target: grantTarget,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          lane: 'dir',
          dirAbs: dir,
          workdirAbs: handoffWorkdir,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!dirConfirm.ok) {
          return { ok: false, errorCode: dirConfirm.errorCode ?? 'DIR_INVALID', message: dirConfirm.message };
        }
        if (dirConfirm.isCurrent) handoffChecks.push(dirConfirm.isCurrent);
        if (handoffExpired()) return handoffDenied;
        if (sessionContext?.remoteHostId && !dirConfirm.userGranted) {
          return { ok: false, errorCode: 'DIR_INVALID', message: SSH_LOCAL_DIR_REQUIRED_MESSAGE };
        }
        const deposited = getDirDepositVault().deposit({
          callId,
          ghostId: installedGhostStoragePart(target),
          dirAbs: dirConfirm.userGranted ? dirConfirm.approvedRealPath : dir,
          workdirAbs: handoffWorkdir,
          userGranted: dirConfirm.userGranted,
          ...(dirConfirm.userGranted ? { expectedRealPath: dirConfirm.approvedRealPath } : {}),
        });
        if (!deposited.ok) {
          return { ok: false, errorCode: 'DIR_INVALID', message: deposited.message };
        }
        mergedArgs = { ...mergedArgs, dir_deposit: deposited.receipt };
      }
      if (saveDir !== undefined) {
        if (handoffExpired()) return handoffDenied;
        const saveConfirm = await confirmDepositOutsideWorkdir({
          ghostId: instanceId,
          target: grantTarget,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          lane: 'save_dir',
          dirAbs: saveDir,
          workdirAbs: handoffWorkdir,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!saveConfirm.ok) {
          return { ok: false, errorCode: saveConfirm.errorCode ?? 'DIR_INVALID', message: saveConfirm.message };
        }
        if (saveConfirm.isCurrent) handoffChecks.push(saveConfirm.isCurrent);
        if (handoffExpired()) return handoffDenied;
        if (sessionContext?.remoteHostId && !saveConfirm.userGranted) {
          return { ok: false, errorCode: 'DIR_INVALID', message: SSH_LOCAL_DIR_REQUIRED_MESSAGE };
        }
        const saveDeposited = getSaveDepositVault().deposit({
          ghostId: installedGhostStoragePart(target),
          dirAbs: saveConfirm.userGranted ? saveConfirm.approvedRealPath : saveDir,
          workdirAbs: handoffWorkdir,
          userGranted: saveConfirm.userGranted,
          onSaved: (target, size) => {
            if (savedFiles.length < 20 && size > 0) savedFiles.push(deliveryReference(target, size));
          },
          ...(saveConfirm.userGranted ? { expectedRealPath: saveConfirm.approvedRealPath } : {}),
        });
        if (!saveDeposited.ok) {
          return { ok: false, errorCode: 'DIR_INVALID', message: saveDeposited.message };
        }
        mergedArgs = { ...mergedArgs, save_deposit: saveDeposited.receipt };
      }
      if ('session_context' in mergedArgs) {
        const { session_context: _dropped, ...rest } = mergedArgs;
        void _dropped;
        mergedArgs = rest;
      }
      const preDispatchVisibility = classifyInstalledGhostVisibility(
        target,
        sessionWorkdir,
        ghostVisibilityDeps,
      );
      if (!preDispatchVisibility.ok) return preDispatchVisibility;
      const preDispatch = preDispatchVisibility.ghost;
      if (!(preDispatch.manifest.tools ?? []).some((c) => c.name === tool && pluginToolVisible(preDispatch.manifest, c.name, audience))) {
        return {
          ok: false,
          errorCode: 'TOOL_NOT_FOUND',
          message: toolNotFoundMessage(ghostId, tool, preDispatch.manifest, audience),
        };
      }
      try {
        const preDispatchAssessment = getGhostSetupAssessment(instanceId);
        if (preDispatchAssessment.state !== 'ready') {
          return {
            ok: false,
            errorCode: 'SETUP_REQUIRED',
            message: t('newChat.pluginSetup.setupChangedDuringResume'),
            setup: preDispatchAssessment,
          };
        }
      } catch {
        return {
          ok: false,
          errorCode: 'INTERNAL',
          message: t('newChat.pluginSetup.assessmentReadFailed'),
        };
      }
      const injectedContext = preDispatch.manifest.sessionContext === true
        ? await buildGhostSessionContext(sessionIdForConfirm, sessionWorkdir,
          acceptsSharedWorkspace(preDispatch.manifest), sessionContext?.deviceId ?? pageCall?.deviceId)
        : undefined;
      const contextManifest = injectedContext ? findInstalledGhostForToolCall(instanceId)?.manifest : undefined;
      const postCtxVisibility = classifyInstalledGhostVisibility(
        target,
        sessionWorkdir,
        ghostVisibilityDeps,
      );
      if (!postCtxVisibility.ok) return postCtxVisibility;
      const postCtx = postCtxVisibility.ghost;
      if (!(postCtx.manifest.tools ?? []).some((c) => c.name === tool && pluginToolVisible(postCtx.manifest, c.name, audience))) {
        return {
          ok: false,
          errorCode: 'TOOL_NOT_FOUND',
          message: toolNotFoundMessage(ghostId, tool, postCtx.manifest, audience),
        };
      }
      let postCtxAssessment: GhostSetupAssessment;
      try {
        postCtxAssessment = getGhostSetupAssessment(instanceId);
        if (postCtxAssessment.state !== 'ready') {
          return {
            ok: false,
            errorCode: 'SETUP_REQUIRED',
            message: t('newChat.pluginSetup.setupChangedDuringResume'),
            setup: postCtxAssessment,
          };
        }
      } catch {
        return {
          ok: false,
          errorCode: 'INTERNAL',
          message: t('newChat.pluginSetup.assessmentReadFailed'),
        };
      }
      if (handoffExpired()) return handoffDenied;
      const handoffRoot = handoffPrepared ? getGhostHandoffStore().currentRoot() : '';
      const releaseHandoff = handoffPrepared ? getGhostHandoffStore().hold(instanceId) : () => {};
      if (!releaseHandoff) {
        return { ok: false, errorCode: 'ATTACHMENT_INVALID', message: '插件正在更换来源,文件未交出,请稍后重试' };
      }
      if (handoffPrepared) {
        try {
          handoffFiles = await getGhostHandoffStore().import(instanceId, handoffPrepared.files, () => {
            if (handoffExpired()) throw new Error(GRANT_AUTHORIZATION_CHANGED_MESSAGE);
          }, handoffRoot);
        } catch (error) {
          releaseHandoff();
          if (handoffExpired()) return handoffDenied;
          return {
            ok: false,
            errorCode: 'ATTACHMENT_INVALID',
            message: error instanceof GhostHandoffQuotaError ? handoffQuotaMessage() : '附件保存失败,请稍后重试',
          };
        }
        if (handoffExpired()) {
          for (const file of handoffFiles) await getGhostHandoffStore().delete(instanceId, file.ref, handoffRoot).catch(() => false);
          releaseHandoff();
          return handoffDenied;
        }
        mergedArgs = { ...mergedArgs, [GHOST_HANDOFF_FILES_ARG]: handoffFiles };
      }
      const cardService = getGhostCardService();
      const callSessionContext = settingsCall?.context ?? resolveSessionContext();
      cardService.registerCall(callId, {
        ghostId: instanceId,
        logicalGhostId: pluginStoragePart(installedGhostLogicalIdentity(target)),
        tool,
        toolUseId: agentToolUseId ?? null,
        ...(startupTarget ? { startupToolName } : {}),
        sessionId: callSessionContext?.sessionId ?? null,
        sessionInstanceId: callSessionContext?.sessionInstanceId,
        remoteHostId: callSessionContext?.remoteHostId ?? null,
      });
      const revokeCall = () => { cardService.finalizeCall(callId); };
      if (pageCall || settingsCall) {
        if (signal?.aborted) { revokeCall(); signal.throwIfAborted(); }
        signal?.addEventListener('abort', revokeCall, { once: true });
      }
      const discardHandoff = async () => {
        for (const file of handoffFiles) await getGhostHandoffStore().delete(instanceId, file.ref, handoffRoot).catch(() => false);
      };
      let result: Awaited<ReturnType<ReturnType<typeof getGhostPipeDispatcher>['callGhostTool']>>;
      try {
        if (injectedContext && contextManifest?.sessionContext === true) {
          const manifest = handoffPrepared ? findInstalledGhostForToolCall(instanceId)?.manifest : contextManifest;
          if (manifest?.sessionContext === true) {
            const context = injectedContext.shared_workspace && !acceptsSharedWorkspace(manifest)
              ? deriveGhostSessionContext(sessionIdForConfirm, null, null)
              : injectedContext;
            mergedArgs = { ...mergedArgs, session_context: context };
          }
        }
        result = await getGhostPipeDispatcher().callGhostTool({
          ghostId: instanceId,
          agentCall: !pageCall && !settingsCall,
          ...(pageCall?.usageSource ? { usageSource: pageCall.usageSource } : pageCall ? { usagePurpose: 'unclassified' as const } : {}),
          tool,
          args: mergedArgs,
          callId,
          signal,
          sessionId: callSessionContext?.sessionId,
          ...(startupTarget || settingsCall ? { isCurrent: grantTarget.isCurrent } : {}),
          ...(settingsCall?.timeoutMs !== undefined ? { timeoutMs: settingsCall.timeoutMs } : {}),
          onProgress: pageCall?.onProgress,
        });
        if (!result.ok) await discardHandoff();
        if (settingsCall) {
          return result.ok && hasViewOnlyResult ? { ...result, result: pluginModelResult(result.result) } : result;
        }
      } catch (error) {
        await discardHandoff();
        throw error;
      } finally {
        if (settingsCall) {
          signal?.removeEventListener('abort', revokeCall);
          revokeCall();
          drainGhostCallMedia(instanceId, callId);
        }
        releaseHandoff();
      }
      signal?.removeEventListener('abort', revokeCall);
      const producedMedia = drainGhostCallMedia(instanceId, callId);
      if (pageCall) {
        cardService.finalizeCall(callId);
        await pageCall.assertCurrent();
        return result;
      }
      if (result.ok && callSessionContext?.sessionId && !callSessionContext.remoteHostId) {
        await publishPluginAppResult(target, callSessionContext.sessionId, tool, publishArgs, result.result, pageAttachmentHashes, handoffFiles)
          .catch(() => log.warn('Plugin App card could not be stored'));
      }
      if (result.ok && hasViewOnlyResult) {
        result.result = pluginModelResult(result.result);
      }
      const requestedImages = result.ok ? result.images : undefined;
      const plainResult: GhostToolCallResult = result.ok && result.images ? { ok: true, result: result.result } : result;
      const finalized = withCardToken(plainResult, cardService.finalizeCall(callId), callId, cardService.isTurnEnd(callId));
      if (!finalized.ok) return finalized;
      const fitted = requestedImages?.length ? await fitGhostModelImages(requestedImages, compressInlineImage) : null;
      const modelImages = {
        ...(fitted?.images.length ? { images: fitted.images } : {}),
        ...(fitted?.omitted ? { imagesOmitted: fitted.omitted } : {}),
      };
      const advisory = postCtxAssessment.reauthSuggest ? { setup: postCtxAssessment } : {};
      const base = producedMedia.length > 0
        ? { ...finalized, ...advisory, producedMedia, ...modelImages }
        : { ...finalized, ...advisory, ...modelImages };
      return savedFiles.length && !callSessionContext?.remoteHostId && !handoffExpired() ? { ...base, xdt_saved_files: savedFiles } : base;
    },
    async forgeGuide(): Promise<string> {
      return (await loadForgeGuide()).FORGE_GUIDE;
    },
    async forgePageManual(): Promise<string> {
      return (await loadForgeGuide()).FORGE_PAGE_MANUAL;
    },
    async forgeScaffold(request): Promise<CindyForgeScaffoldResult> {
      return withForgeOwnerLease(async () => {
        const gate = await getForgeSessionFsGate(resolveSessionContext());
        if (!gate.ok) return gate;
        const declaredMinCindyVersion = request.minCindyVersion?.trim();
        const stableCindyVersionPattern =
          /^(0|[1-9]\d*)\.(0|[1-9]\d*)\.(0|[1-9]\d*)$/;
        if (
          declaredMinCindyVersion &&
          (declaredMinCindyVersion === '0.0.0' ||
            !(request.withUi
              ? (compareCindyVersions(declaredMinCindyVersion, PLUGIN_UI_MIN_CINDY_VERSION) ?? -1) >= 0
              : stableCindyVersionPattern.test(declaredMinCindyVersion)))
        ) {
          return {
            ok: false,
            errorCode: 'INVALID_INPUT',
            message: request.withUi ? `交互页面要求 minCindyVersion >= ${PLUGIN_UI_MIN_CINDY_VERSION}` : 'minCindyVersion 必须是插件实际依赖的首个 Cindy 正式版本（major.minor.patch）',
          };
        }
        const currentCindyVersion = hostDeps.getAppVersion?.().trim();
        const stableCurrentCindyVersion =
          currentCindyVersion &&
          currentCindyVersion !== '0.0.0' &&
          stableCindyVersionPattern.test(currentCindyVersion)
            ? currentCindyVersion
            : null;
        const defaultMinCindyVersion = request.withUi &&
          (!stableCurrentCindyVersion || (compareCindyVersions(stableCurrentCindyVersion, PLUGIN_UI_MIN_CINDY_VERSION) ?? -1) < 0)
            ? PLUGIN_UI_MIN_CINDY_VERSION : stableCurrentCindyVersion;
        const minCindyVersion = declaredMinCindyVersion || defaultMinCindyVersion;
        if (!minCindyVersion) {
          return {
            ok: false,
            errorCode: 'INVALID_INPUT',
            message:
              '当前是未发布或预发布 Cindy 构建，请明确填写 minCindyVersion（插件实际依赖的首个 Cindy 正式版本）',
          };
        }
        const access = await authorizeForgeOutsideWorkdir({
          dir: request.dir,
          sessionWorkdir: gate.workingDir,
          sessionContext: resolveSessionContext(),
          toolName: 'ghost_forge_scaffold',
          operation: 'write',
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!access.ok) return access;
        const currentAccess = assertForgeGrantCurrent(access);
        if (!currentAccess.ok) return currentAccess;
        const result = await scaffoldGhostDir({ ...request, minCindyVersion }, {
          sessionWorkdir: gate.workingDir,
          forbiddenRootDirs: requireService('ghostForgeForbiddenRootDirs')(),
          writeScaffold: requireService('writeForgeScaffoldWithStableParent'),
          ...forgeOutsidePackFlags(currentAccess),
        });
        if (result.ok) {
          log.info('ghost forge scaffold created', {
            dir: result.dir,
            template: result.template,
            files: result.files,
          });
        }
        return result;
      });
    },
    async forgePack({ dir, iconSource, intent }): Promise<CindyForgePackResult> {
      return withForgeOwnerLease(async () => {
        const sessionContext = resolveSessionContext();
        const gate = await getForgeSessionFsGate(sessionContext);
        if (!gate.ok) return gate;
        const access = await authorizeForgeOutsideWorkdir({
          dir,
          sessionWorkdir: gate.workingDir,
          sessionContext,
          toolName: 'ghost_forge_pack',
          operation: intent === 'check' ? 'read' : 'write',
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!access.ok) return access;
        const currentAccess = assertForgeGrantCurrent(access);
        if (!currentAccess.ok) return currentAccess;
        const build = intent === 'check' ? prepareForgePackage : packGhostDir;
        const attempt = await packForgeSource<ForgeSourceSuccess>(
          build, dir, gate.workingDir, iconSource, forgeOutsidePackFlags(currentAccess),
        );
        if (!attempt.ok) return attempt.result;
        const stillGranted = assertForgeGrantCurrent(currentAccess);
        if (!stillGranted.ok) return stillGranted;
        const { packed, iconNote, authoring } = attempt;
        if (!('cindyPath' in packed)) {
          return {
            ok: true,
            checked: true,
            id: packed.manifest.id,
            name: packed.manifest.name,
            version: packed.manifest.version,
            authoring,
            note: `已预检当前源码。未生成交付产物或安装插件。${iconNote}`,
          };
        }
        if (intent === 'publish') {
          const alreadyInstalled = getGhostManager()
            .list()
            .some((ghost) => ghost.manifest.id === packed.manifest.id);
          let staged;
          try {
            staged = completeForgePackStaging({
              buf: packed.buf,
              manifestId: packed.manifest.id,
              owner: captureGhostMutationOwnerForMcp(),
              operationKind: alreadyInstalled ? 'update' : 'install',
              authorCindyPath: packed.cindyPath,
            });
          } catch (err) {
            return {
              ok: false,
              errorCode: 'INTERNAL',
              message: err instanceof Error ? err.message : String(err),
            };
          }
          log.info('ghost forge packed for publish', { dir, id: packed.manifest.id });
          return {
            ok: true,
            cindyPath: staged.agentCindyPath,
            id: packed.manifest.id,
            name: packed.manifest.name,
            version: packed.manifest.version,
            publishToken: staged.ticket,
            publishTargets: forgePublishTargets(),
            ...(packed.navIcon ? { navIcon: packed.navIcon } : {}),
            authoring,
            note: `${iconNote}已打包为待发布产物。仅企业组织成员可用 ghost_forge_publish 提交;个人账号不可用。`,
          };
        }
        log.info('ghost forge packed', { dir, cindyPath: packed.cindyPath, id: packed.manifest.id });
        return {
          ok: true,
          cindyPath: packed.cindyPath,
          id: packed.manifest.id,
          name: packed.manifest.name,
          version: packed.manifest.version,
          publishTargets: forgePublishTargets(),
          ...(packed.navIcon ? { navIcon: packed.navIcon } : {}),
          authoring,
          note: `${iconNote}已完成校验和打包；本工具不会安装或更新插件。`,
        };
      });
    },
    async forgeInstall({ dir, iconSource, targetInstanceId, installCopy, namespace }): Promise<CindyForgeInstallResult> {
      const sessionContext = resolveSessionContext();
      const packedAttempt = await withForgeOwnerLease(async (mutationOwner) => {
        const gate = await getForgeSessionFsGate(sessionContext);
        if (!gate.ok) return gate;
        const access = await authorizeForgeOutsideWorkdir({
          dir,
          sessionWorkdir: gate.workingDir,
          sessionContext,
          toolName: 'ghost_forge_install',
          operation: 'write',
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!access.ok) return access;
        const currentAccess = assertForgeGrantCurrent(access);
        if (!currentAccess.ok) return currentAccess;
        const attempt = await packForgeSource(packGhostDir, dir, gate.workingDir, iconSource, forgeOutsidePackFlags(currentAccess));
        if (!attempt.ok) return attempt.result;
        const stillGranted = assertForgeGrantCurrent(currentAccess);
        if (!stillGranted.ok) return stillGranted;
        const canonicalSourceDir = currentAccess.allowOutsideWorkdir
          ? currentAccess.authorizedDir
          : resolveCanonicalForgeDir(path.resolve(gate.workingDir, dir));
        return {
          ok: true as const,
          packed: attempt.packed,
          iconNote: attempt.iconNote,
          authoring: attempt.authoring,
          canonicalSourceDir,
          mutationOwner,
          ...(stillGranted.isCurrent
            ? { isCurrent: stillGranted.isCurrent }
            : {}),
        };
      });
      if (!packedAttempt.ok) return packedAttempt;
      try {
        const installed = await requireService('installOrUpdateLocalGhostPackageFromForge')(
          packedAttempt.packed.cindyPath,
          {
            ghostId: packedAttempt.packed.manifest.id,
            packageSha256: createHash('sha256').update(packedAttempt.packed.buf).digest('hex'),
            consentPrompt: installConsentPrompt(),
            mutationOwner: packedAttempt.mutationOwner,
            canonicalSourceDir: packedAttempt.canonicalSourceDir,
            ...(targetInstanceId !== undefined ? { targetInstanceId } : {}),
            ...(installCopy !== undefined ? { installCopy } : {}),
            ...(namespace !== undefined ? { namespace } : {}),
            ...(packedAttempt.isCurrent ? { isCurrent: packedAttempt.isCurrent } : {}),
          },
        );
        log.info('ghost forge install completed', {
          dir,
          id: installed.ghost.manifest.id,
          version: installed.ghost.manifest.version,
          action: installed.action,
        });
        return {
          ok: true,
          action: installed.action,
          id: installed.ghost.manifest.id,
          name: installed.ghost.manifest.name,
          version: installed.ghost.manifest.version,
          enabled: installed.ghost.enabled,
          instanceId: installedGhostStoragePart(installed.ghost),
          namespace: installed.ghost.namespace ?? null,
          publishTargets: forgePublishTargets(),
          authoring: packedAttempt.authoring,
          note:
            installed.action === 'installed'
              ? `${packedAttempt.iconNote}插件已完成校验、打包和安装，并已启用。`
              : installed.sourceChanged
                ? `${packedAttempt.iconNote}插件已换为本地来源；旧账号与数据已隔离保存，需要在当前插件中重新连接账号。`
                : `${packedAttempt.iconNote}插件已完成校验、打包和原位更新；原有启用状态、配置与数据保持不变。`,
        };
      } catch (err) {
        if (err instanceof GhostInstallTargetRequiredError) return {
          ok: false, errorCode: 'INSTALL_TARGET_REQUIRED', message: err.message,
          targets: err.targets, copyNamespace: err.copyNamespace,
        };
        if (isIpcError(err) && err.code === 'MUTATION_CANCELLED') {
          return {
            ok: false,
            errorCode: 'MUTATION_CANCELLED',
            message: '用户拒绝了这次插件安装或更新。除非用户再次要求，不要重试。',
          };
        }
        return {
          ok: false,
          errorCode: isIpcError(err) ? err.code : 'INTERNAL',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
    ...(pluginDevices && !pageCall ? {
      async forgeSimulate(request: Parameters<NonNullable<CindyGhostsMcpDeps['forgeSimulate']>>[0], signal: AbortSignal) {
        const owner = getActiveAppSession();
        const context = resolveSessionContext();
        if (!owner.dataOwnerId || isAppSessionBoundaryPending() || !context?.sessionId ||
            !context.sessionInstanceId || context.remoteHostId || context.hostCaller) {
          return { ok: false, errorCode: 'SIMULATION_PERMISSION_DENIED', message: '请在当前账号拥有的本机任务中运行 Forge 模拟。' };
        }
        const ownerKey = activeOwnerScopeKey();
        const assertCaller = pluginDevices.captureCaller(context);
        return simulateForgePlugin(request, {
          isCurrent: () => {
            if (isAppSessionBoundaryPending() || activeOwnerScopeKey() !== ownerKey) return false;
            try { assertCaller(); return true; }
            catch { return false; }
          },
          readInstall: id => {
            const ghost = readForgeSimulationInstall(getGhostManager(), id);
            return ghost && isGhostAvailableForActiveSession(id) ? ghost : null;
          },
        }, signal);
      },
    } : {}),
    ...(ports.forgeAudienceAccess ? {
      async forgeAudience(input: Parameters<NonNullable<CindyGhostsMcpDeps['forgeAudience']>>[0], signal = new AbortController().signal) {
        try {
          return await audiencePreviews.run(input, await audienceScope(signal));
        } catch (error) {
          const code = (error as { code?: string })?.code;
          if (code === 'VISIBILITY_CHANGED') return { ok: false as const, errorCode: code, message: '可见范围已被修改，请基于最新名单重新预览。' };
          if (code === 'FORBIDDEN') return { ok: false as const, errorCode: code, message: '当前身份没有此插件的管理或发布权限。' };
          return { ok: false as const, errorCode: 'AUDIENCE_UNAVAILABLE',
            message: error instanceof ForgeAudienceError ? error.message : '操作未确认完成，请先查询当前范围并检查组织权限和名单。' };
        }
      },
    } : {}),
    async forgePublish({ token, audienceHint, audienceToken }): Promise<CindyForgePublishResult> {
      const staging = getForgePackStagingController();
      const session = () => ({ token, currentOwner: getActiveAppSession(), boundaryPending: isAppSessionBoundaryPending() });
      const initial = session();
      const staged = audienceToken && !initial.boundaryPending ? staging.peek(token) : null;
      let preview: { consume: ReturnType<ForgeAudiencePreviews['prepareForPublish']>; assertCurrent(): void } | undefined;
      if (audienceToken && staged && sameActiveAppSessionOwner(staged.owner, initial.currentOwner)) {
        try {
          if (audienceHint) throw new ForgeAudienceError('预览票据不能与手动选择提示同传。');
          const scope = await audienceScope(new AbortController().signal);
          scope.assertCurrent();
          preview = {
            consume: audiencePreviews.prepareForPublish(audienceToken, staged.manifestId, scope.key),
            assertCurrent: scope.assertCurrent,
          };
        } catch (err) {
          return {
            ok: false,
            errorCode: err instanceof ForgeAudienceError ? 'AUDIENCE_PREVIEW_INVALID' : 'INTERNAL',
            message: err instanceof Error ? err.message : String(err),
          };
        }
      }
      const consumed = consumeForgePackForPublish(staging, preview ? session() : initial);
      if (consumed.kind === 'rejected') {
        const errorCode =
          consumed.reason === 'session-boundary-pending'
            ? 'SESSION_BOUNDARY_PENDING'
            : consumed.reason === 'owner-mismatch'
              ? 'PUBLISH_TOKEN_OWNER_MISMATCH'
              : 'PUBLISH_TOKEN_INVALID';
        return {
          ok: false,
          errorCode,
          message:
            consumed.reason === 'session-boundary-pending'
              ? '账号切换中，请稍后重试'
              : consumed.reason === 'owner-mismatch'
                ? '发布票据无效、已过期或已被使用，请重新打包'
                : "发布票据无效、已过期或已被使用。发布票据只能由 ghost_forge_pack(intent='publish') 签发；若刚才使用的是缺省的纯打包模式，请用 intent='publish' 重新打一次。",
        };
      }
      const ticket = consumed.ticket;
      if (!requireService('currentPublisherIdentity')()) {
        releaseForgePackStaging(ticket.stagingPath);
        return forgePublishTargets()?.join() === 'public'
          ? {
              ok: false,
              errorCode: 'NOT_ORG_MEMBER',
              message: '当前是个人身份，只能发布到公开市场：按手册 §7.3 用 ghost_contribution_prepare 投稿，不要再询问发布目标。',
            }
          : {
              ok: false,
              errorCode: 'PUBLISHER_IDENTITY_UNAVAILABLE',
              message: '无法确认当前的组织身份（可能未登录，或登录信息不完整）。请让用户确认已登录组织账号后重试；不要改为发布到公开市场。',
            };
      }
      try {
        const context = resolveSessionContext();
        const sessionId = context?.sessionId;
        const instanceId = context?.sessionInstanceId;
        const task = sessionId && instanceId && hostDeps.getLiveSessionGrantState && !context?.remoteHostId && !context?.hostCaller
          ? { sessionId, isCurrent: () => requireLiveSessionInstance(sessionId, instanceId, hostDeps.getLiveSessionGrantState).ok }
          : undefined;
        const started = requireService('startPluginPublish')(ticket.stagingPath, null, {
          ...(preview ? { preparedAudience: preview.consume(), assertCurrent: preview.assertCurrent } : {}),
          manifestId: ticket.manifestId,
          packageSha256: ticket.packageSha256,
          onTerminal: () => releaseForgePackStaging(ticket.stagingPath),
        }, audienceHint, task);
        return {
          ok: true,
          transferId: started.transferId,
          uploadId: started.uploadId,
          note: '已开始处理发布请求。默认沿用当前可见范围，首次发布、无法读取范围、预填名单或要求调整时会显示确认屏。用 ghost_forge_publish_status 查询进度和审核状态。',
        };
      } catch (err) {
        releaseForgePackStaging(ticket.stagingPath);
        return {
          ok: false,
          errorCode: err instanceof ForgeAudienceError ? 'AUDIENCE_PREVIEW_INVALID' : 'INTERNAL',
          message: err instanceof Error ? err.message : String(err),
        };
      }
    },
    async forgePublishStatus({ transferId }): Promise<CindyForgePublishStatusResult> {
      const orch = requireService('getPluginPublisherOrchestrator')();
      const progress = await orch.refreshReviewStatus(transferId);
      if (!progress) {
        return { ok: false, errorCode: 'NOT_FOUND', message: '找不到这次发布传输' };
      }
      return {
        ok: true,
        transferId: progress.transferId,
        uploadId: progress.uploadId,
        stage: progress.stage,
        status: progress.status ?? null,
        reviewStatus: progress.reviewStatus ?? null,
        ghostId: progress.ghostId ?? null,
        version: progress.version ?? null,
        bytesHashed: progress.bytesHashed,
        bytesSent: progress.bytesSent,
        totalBytes: progress.totalBytes,
        errorCode: progress.errorCode ?? null,
        message: progress.message ?? null,
      };
    },
    logger: log,
  } satisfies CindyGhostsMcpDeps;
  return mcpDeps;
}

async function getRemoteGhostApprovalSnapshot(
  ghostId: string,
  namespace: string | null | undefined,
  catalogVersion: string,
): Promise<RemoteGhostApprovalSnapshot | null> {
  const installed = await listInstalledGhostsAsync();
  const visibility = classifyGhostVisibility(ghostId, null, { ...ghostVisibilityDeps, listGhosts: () => installed }, namespace);
  if (!visibility.ok || visibility.ghost.approval.state !== 'approved') return null;
  const instanceId = installedGhostStoragePart(visibility.ghost);
  try {
    if (getGhostSetupAssessment(instanceId).state !== 'ready') return null;
  } catch {
    return null;
  }
  return buildRemoteGhostToolApprovalSnapshot(visibility.ghost, catalogVersion);
}

async function readRemoteGhostManual(request: RemoteGhostManualRequest): ReturnType<CindyGhostsMcpDeps['readGhostManual']> {
  const { ghostId, namespace, path: manualPath, query, section, toc, offset, limit } = request;
  if (!ghostId || typeof ghostId !== 'string') {
    return invalidManualArgument('远端手册查询必须指定 ghost_id。');
  }
  if ((offset !== undefined && (!Number.isSafeInteger(offset) || offset < 0)) ||
      (limit !== undefined && (!Number.isSafeInteger(limit) || limit < 1))) {
    return invalidManualArgument('offset 须为非负整数，limit 须为正整数。');
  }
  if ((query !== undefined && (section !== undefined || toc)) ||
      (toc && (section !== undefined || offset !== undefined || limit !== undefined))) {
    return invalidManualArgument('query、toc 和 section 不能混用。');
  }
  const installed = await listInstalledGhostsAsync();
  const visibleManual = (ghost: InstalledGhost): InstalledGhost => {
    const hidden = pageControlHidden(ghost)?.manual;
    return hidden?.size && ghost.manifest.manual ? {
      ...ghost,
      manifest: {
        ...ghost.manifest,
        manual: { ...ghost.manifest.manual, items: ghost.manifest.manual.items.filter(item => !hidden.has(item.name)) },
      },
    } : ghost;
  };
  const visibility = classifyGhostVisibility(ghostId, null, { ...ghostVisibilityDeps, listGhosts: () => installed }, namespace);
  if (!visibility.ok) {
    return {
      ok: false,
      manual: [],
      content: '',
      errorCode: visibility.errorCode,
      message: visibility.message,
      ...('candidates' in visibility && visibility.candidates ? { candidates: visibility.candidates } : {}),
    };
  }
  const target = visibleManual(visibility.ghost);
  if (target.approval.state !== 'approved' || !isGhostDiscoverable(target) || !ghostHasManual(target)) {
    return {
      ok: false,
      manual: [],
      content: '',
      errorCode: 'GHOST_NOT_FOUND',
      message: '该插件未声明可供读取的手册;不要重试,改用其它方式完成。',
    };
  }
  try {
    const assessment = getGhostSetupAssessment(installedGhostStoragePart(visibility.ghost));
    if (assessment.state !== 'ready') {
      return {
        ok: false,
        manual: [],
        content: '',
        errorCode: 'REMOTE_SETUP_REQUIRED',
        message: uiText(
          'remotePluginCall.setupRequired',
          '插件「{{plugin}}」在安装设备上未就绪或登录已过期，请到安装设备完成配置/登录后再试。',
        ).replaceAll('{{plugin}}', target.manifest.name),
      };
    }
  } catch {
    return {
      ok: false,
      manual: [],
      content: '',
      errorCode: 'INTERNAL',
      message: t('newChat.pluginSetup.assessmentReadFailed'),
    };
  }
  const hiddenManual = pageControlHidden(visibility.ghost)?.manual;
  if (hiddenManual?.size && hiddenManual.has(String(manualPath ?? '').split('/')[0])) {
    return { ok: false, manual: [], content: '', errorCode: 'GHOST_NOT_FOUND', message: PAGE_CONTROL_TOOL_MESSAGE };
  }
  if (query !== undefined) {
    const result = await searchManuals([target], request);
    const after = classifyInstalledGhostVisibility(target, null, ghostVisibilityDeps);
    if (!after.ok || after.ghost.approval.state !== 'approved' ||
        JSON.stringify(visibleManual(after.ghost).manifest.manual) !== JSON.stringify(target.manifest.manual)) {
      return { ok: true, content: '', manual: [], hits: [], message: '插件可用手册已变化，请重新查询。' };
    }
    return result;
  }
  return readPluginManual(target, request, null);
}

async function executeRemoteGhostCall(request: RemoteGhostCallRequest): Promise<RemoteGhostCallResponse> {
  const validated = validateRemoteGhostCallInput({
    attachments: request.attachments,
    dir: request.dir,
    saveDir: request.saveDir,
    grantOnly: request.grantOnly,
    setupPlan: request.setupPlan,
    args: request.args,
    hop: request.hop,
  });
  if (!validated.ok) return validated;
  if (request.isCurrent && !request.isCurrent()) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }

  const installed = await listInstalledGhostsAsync();
  const initialVisibility = classifyGhostVisibility(
    request.ghostId,
    null,
    { ...ghostVisibilityDeps, listGhosts: () => installed },
    request.namespace,
  );
  if (!initialVisibility.ok) {
    return {
      ok: false,
      errorCode: initialVisibility.errorCode,
      message: initialVisibility.message,
      ...('candidates' in initialVisibility && initialVisibility.candidates
        ? { candidates: initialVisibility.candidates }
        : {}),
    };
  }
  const target = { ...initialVisibility.ghost };
  if (target.approval.state !== 'approved') {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }
  const instanceId = installedGhostStoragePart(target);
  const approvalToken = ghostInstallApprovalToken(target.approval);
  if (request.expectedApprovalToken && request.expectedApprovalToken !== approvalToken) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }
  if (pageControlHidden(target)?.tools.has(request.tool)) {
    return { ok: false, errorCode: 'TOOL_NOT_FOUND', message: PAGE_CONTROL_TOOL_MESSAGE };
  }
  if (!(target.manifest.tools ?? []).some(candidate =>
    candidate.name === request.tool && pluginToolVisible(target.manifest, candidate.name, 'model'))) {
    return {
      ok: false,
      errorCode: 'TOOL_NOT_FOUND',
      message: toolNotFoundMessage(request.ghostId, request.tool, target.manifest, 'model'),
    };
  }

  const checkReady = (): { ok: true } | { ok: false; errorCode: string; message: string } => {
    try {
      const assessment = getGhostSetupAssessment(instanceId);
      if (assessment.state !== 'ready') {
        return {
          ok: false,
          errorCode: 'REMOTE_SETUP_REQUIRED',
          message: uiText(
            'remotePluginCall.setupRequired',
            '插件「{{plugin}}」在安装设备上未就绪或登录已过期，请到安装设备完成配置/登录后再试。',
          ).replaceAll('{{plugin}}', target.manifest.name),
        };
      }
      return { ok: true };
    } catch {
      return {
        ok: false,
        errorCode: 'INTERNAL',
        message: t('newChat.pluginSetup.assessmentReadFailed'),
      };
    }
  };
  const preReady = checkReady();
  if (!preReady.ok) return preReady;

  const isCallCurrent = () => {
    if (request.signal?.aborted) return false;
    if (request.isCurrent && !request.isCurrent()) return false;
    const visibility = classifyInstalledGhostVisibility(target, null, ghostVisibilityDeps);
    return visibility.ok && ghostInstallApprovalToken(visibility.ghost.approval) === approvalToken;
  };
  if (request.signal?.aborted) {
    return { ok: false, errorCode: 'CANCELLED', message: uiText('remotePluginCall.cancelled', '远程插件调用已取消。') };
  }
  if (!isCallCurrent()) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  }

  const resultUi = getPluginToolUi(target.manifest) ?? (
    getPluginToolUi(getGhostManager().readApprovedInstallReceipt(instanceId, target.approval.revision)?.manifest ?? target.manifest)
  );
  const hasViewOnlyResult = Boolean(resultUi?.tools[request.tool]);

  const lease = getRemoteGhostCallTracker().begin({
    ghostInstanceId: instanceId,
    externalCallId: request.externalCallId,
    callerDeviceId: request.callerDeviceId,
    hop: validated.hop,
  });

  let rawResult: Awaited<ReturnType<ReturnType<typeof getGhostPipeDispatcher>['callGhostTool']>>;
  try {
    rawResult = await getGhostPipeDispatcher().callGhostTool({
      ghostId: instanceId,
      agentCall: true,
      tool: request.tool,
      args: validated.sanitizedArgs,
      callId: lease.localExecutionId,
      signal: request.signal,
      sessionId: undefined,
      isCurrent: isCallCurrent,
    });
  } finally {
    lease.release();
    drainGhostCallMedia(instanceId, lease.localExecutionId);
  }

  if (!rawResult.ok) {
    if (request.signal?.aborted && rawResult.errorCode === 'PERMISSION_DENIED') {
      return {
        ok: false,
        errorCode: 'CANCELLED',
        message: uiText('remotePluginCall.cancelledBeforeSend', '远程插件调用在发送前已取消。'),
      };
    }
    if (rawResult.errorCode === 'TIMEOUT') {
      return {
        ok: false,
        errorCode: 'REMOTE_RESULT_UNKNOWN',
        message: uiText(
          'remotePluginCall.resultUnknownTimeout',
          '等待目标电脑回执超时，无法确认本次远程插件调用结果；如涉及写入操作请勿自动重试，先核对实际状态。',
        ),
      };
    }
    const postReady = checkReady();
    if (!postReady.ok && postReady.errorCode === 'REMOTE_SETUP_REQUIRED') {
      return postReady;
    }
    if (isRemoteSetupRequiredErrorCode(rawResult.errorCode)) {
      return {
        ok: false,
        errorCode: 'REMOTE_SETUP_REQUIRED',
        message: uiText(
          'remotePluginCall.setupRequired',
          '插件「{{plugin}}」在安装设备上未就绪或登录已过期，请到安装设备完成配置/登录后再试。',
        ).replaceAll('{{plugin}}', target.manifest.name),
      };
    }
    return {
      ok: false,
      errorCode: rawResult.errorCode ?? 'INTERNAL',
      message: rawResult.message ?? '远程插件调用失败',
    };
  }

  const modelValue = hasViewOnlyResult ? pluginModelResult(rawResult.result) : rawResult.result;
  const sanitizedResult = sanitizeRemoteGhostCallResult(modelValue);
  const requestedImages = rawResult.images;
  const fitted = requestedImages?.length
    ? await fitGhostModelImages(requestedImages, compressInlineImage, REMOTE_GHOST_MODEL_IMAGE_BUDGET_BYTES)
    : null;
  return {
    ok: true,
    result: sanitizedResult,
    ...(fitted?.images.length ? { images: fitted.images } : {}),
    ...(fitted?.omitted ? { imagesOmitted: fitted.omitted } : {}),
  };
}

async function listLocalReadyPluginSnapshots(): Promise<Array<{
  ghost: InstalledGhost;
  info: CindyGhostInfo;
  approvalSnapshot: RemoteGhostApprovalSnapshot;
}>> {
  const installed = await listInstalledGhostsAsync();
  const visible = visibleChipGhosts(null, installed, false);
  const out: Array<{
    ghost: InstalledGhost;
    info: CindyGhostInfo;
    approvalSnapshot: RemoteGhostApprovalSnapshot;
  }> = [];
  for (const ghost of visible) {
    if (!ghost.enabled || ghost.approval.state !== 'approved') continue;
    const instanceId = installedGhostStoragePart(ghost);
    try {
      if (getGhostSetupAssessment(instanceId).state !== 'ready') continue;
    } catch {
      continue;
    }
    const approvalSnapshot = buildRemoteGhostToolApprovalSnapshot(ghost, '0');
    if (!approvalSnapshot) continue;
    out.push({
      ghost,
      info: toCindyGhostInfo(ghost),
      approvalSnapshot,
    });
  }
  return out;
}

return {
  authorizeDesktopSessionPath,
  setPageControlGhostProvider,
  setSessionGoalActiveProvider,
  getGhostRosterPrompt,
  getGhostRosterSnapshot,
  getCindyGhostsMcpDeps,
  resolveAgentPluginTool,
  isAgentPluginToolAvailableByInstance,
  executeRemoteGhostCall,
  readRemoteGhostManual,
  getRemoteGhostApprovalSnapshot,
  listLocalReadyPluginSnapshots,
};
}

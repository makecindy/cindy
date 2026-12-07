import { EvaluationError } from '../cindy-evaluate/errors.js';
import { getPluginToolUi } from '@cindy/plugin-protocol';

import { pluginToolVisible, compareCindyVersions, PLUGIN_UI_MIN_CINDY_VERSION } from '@cindy/plugin-protocol';

import type { PluginPageCall } from '../mcp-apps/pluginPageCall.js';

import type { GhostInstallConsentPrompt } from '../cindy-brain/ghostInstallConsent.js';
import type { HostPermissionRequester } from '../cindy-brain/ghostInstallConsentInteraction.js';

import type { PluginMarketService } from '../plugin-market/service.js';
import type { AgentPluginOperation } from '../cindy-brain/agentPluginManagement.js';
import type { PrepareAgentPluginUninstall } from '../cindy-brain/agentPluginUninstall.js';
import type { PluginUninstallConfirmation } from '../../shared/pluginManagement.js';
import { HOST_CONFIRM_TIMEOUT_MS } from '../maker-ipc/hostConfirmTiming.js';

import { throwIpcError } from '../utils/ipcValidate.js';
import { recordHostMcpPresentationReceipt } from './hostMcpPresentationStore.js';

/**
 * ghost.ts — cindy-tools ghost 总机的 host 侧接线(docs/dev-rules/plugin-security-and-authoring.md)。
 * ---------------------------------------------------------------------------
 * 网关模式由 ghost_list / ghost_info / ghost_manual / ghost_call 按需发现和调用。
 * 普通本机任务可在同一网关挂载显式声明的少量具名工具。目录和花名册在会话启动时固定，
 * 插件可用性和调用资格仍由宿主现查。
 *
 *   - listAwakeGhosts / getAwakeGhost:每次调用都重新扫 GhostManager(不缓存),
 *     装/卸/唤醒/沉睡对新老会话"下一次查询即生效";
 *   - callGhostTool:透传给管子派发器(pipeDispatcher),资格审/按需拉起/
 *     配对超时/崩溃收卷全在那边,错误码两侧同构直接原样交回;
 *   - forgeGuide / forgeScaffold / forgePack / forgeInstall:意识锻造(agent 帮用户做意识)——
 *     手册、骨架与打包真身在 cindy-brain/forge.ts；pack 始终只产出文件，只有显式
 *     forgeInstall 才复用本地包事务安装/更新，publish intent 改签一次性发布票据。
 *
 * cindy-tools 是意识系统工具集,包内零 Electron
 * 依赖,全部能力经本文件注入(设计规范规则 2)。
 */

import fs from 'node:fs';

import path from 'node:path';

import { createHash, randomUUID } from 'node:crypto';


import { buildGhostRosterPrompt, prepareStartupGhostToolInputSchema } from 'cindy-tools';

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

import { classifyLocalAttachmentPath } from '../cindy-brain/ghostLocalPathGrant.js';

import { toolNotFoundMessage } from '../cindy-brain/pipeDispatcher.js';

import {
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

import { GhostInstallTargetRequiredError } from '../cindy-brain/ghostInstallTarget.js';

import { getGhostSetupCoordinator as desktopSetupCoordinator } from '../cindy-brain/ghostSetupCoordinator.js';

import { createGhostVisibility } from '../cindy-brain/ghostVisibility.js';
import { registerStartupGhostToolTarget, STARTUP_GHOST_TOOLS_OWNER_KEY, startupGhostToolName } from '../cindy-brain/startupGhostTool.js';

import { readInstalledGhostManual } from '../cindy-brain/ghostManual.js';

import { isGhostDisabledForWorkdir } from '../cindy-brain/ghostWorkdirPrefs.js';

import { FORGE_GUIDE, FORGE_PAGE_MANUAL, packGhostDir, scaffoldGhostDir } from '../cindy-brain/forge.js';
import { readForgeSimulationInstall, simulateForgePlugin } from '../cindy-brain/forgeSimulation.js';

import {
  completeForgePackStaging,
  getForgePackStagingController,
  releaseForgePackStaging,
} from '../cindy-brain/forgePackStaging.js';

import { consumeForgePackForPublish } from '../cindy-brain/forgePackPublishConsume.js';

import { workdirWriteVerdict } from '../cindy-brain/fsSlot.js';

import type { MediaDownloadContext } from '../cindy-media/mediaDownload.js';

import * as ledger from '../cindy-media/ledger.js';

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

import { createLogger } from '../logger.js';

import { isIpcError } from '../../shared/ipc-errors.js';


/* ────────────────────────────────────────────────────────────────────────
 * workdir 外过户 / Forge 源码确认:
 *   - 对象在会话 workdir 内 → 自动放行;
 *   - 本地活跃会话当前为 Full Access(bypassPermissions) → Host 自动放行;
 *   - Auto → 原生已接管则不复审，否则当前会话审阅器(allow / block / ask);
 *   - 其余(Ask、无会话、远程、查询失败)→ 弹确认卡,用户点允许才继续。
 * 禁止在 Host 已按当前档位放行后再因目录边界悄悄硬断。
 * Full Access 只替代本处确认,不扩大插件 manifest slot、网络、
 * 凭证、Setup、安装/更新等其它授权边界。Forge 受管根仍硬拒。
 * ──────────────────────────────────────────────────────────────────────── */

export interface GhostGrantLiveSessionState {
  /** Rechecks account-owned input and the current helper surface. */
  contributionAccountAllowed?: (acceptedOperation?: boolean) => Promise<boolean>;
  permissionMode: PermissionMode | null;
  remoteHostId: string | null;
  /** Includes the captured permission/Plan generations and forbids active or unknown Plan. */
  isCurrent?: () => boolean;
  reviewAction?: (action: ReviewableAction) => Promise<AutoReviewDecision>;
  /** Supplied by the live harness; absent means Cindy owns review. */
  autoReviewOwner?: 'native' | 'cindy';
}


export interface CindyGhostsHostDeps {
  pluginMarket?: Pick<PluginMarketService, 'query' | 'detail' | 'install'>;
  pluginDevices?: {
    getLocalDeviceId(): string;
    deviceLabel(id: string): string;
    captureCaller(context: LiziMcpSessionContext): () => void;
    captureTarget(id: string): () => void;
    invoke: Parameters<typeof import('./remotePluginAgent.js').createRemotePluginAgent>[0]['invoke'];
    withAccountAccess<T>(sessionId: string | undefined, work: () => Promise<T>): Promise<T>;
  };
  createMediaDownloadContext?: (sessionId: string, sessionInstanceId: string) => MediaDownloadContext | undefined;
  /** 当前 Desktop 版本；Forge scaffold 用它生成具体插件包的默认最低版本。 */
  getAppVersion?: () => string;
  /** Runtime owner for a startup tool call; the task must have finished starting. */
  isStartupToolSessionCurrent?: (sessionId: string, instanceId: string, workdir: string) => boolean;
  /**
   * 现读活跃 Maker Session 的运行时状态。不得回退 DB:权限热切换先作用于
   * runtime、后持久化,DB 在合法窗口内会滞后;缺失/异常必须 fail closed。
   */
  getLiveSessionGrantState?: (
    sessionId: string,
    sessionInstanceId: string,
  ) => GhostGrantLiveSessionState | null;
  /**
   * 向当前任务投一张宿主权限确认卡(桌面对话、手机远控与 IM 渠道卡通用)，等用户
   * 允许或拒绝。由 Host 主动发起，不经 Agent 自身审批回调，Full Access 也会弹。
   * 会话不存在或实例不匹配返回 null。
   */
  requestHostPermission?: HostPermissionRequester;

}
export interface GhostGatewayPorts {
  callEvaluate: typeof import('../cindy-evaluate/service.js').callEvaluate;
  readEvaluationImageFile: typeof import('../cindy-evaluate/service.js').readEvaluationImageFile;
  resolveEvaluationImage: (url: string) => { absPath: string };
  publishPluginAppResult: typeof import('../mcp-apps/pluginCards.js').publishPluginAppResult;
  pluginModelResult: typeof import('../mcp-apps/pluginCards.js').pluginModelResult;
  community: typeof import('../plugin-contributions/host.js');
  contributionOwnerKey: typeof import('../plugin-contributions/prepared.js').contributionOwnerKey;
  assertContributionOwner: typeof import('../plugin-contributions/prepared.js').assertContributionOwner;
  getPreparedContribution: typeof import('../plugin-contributions/prepared.js').getPreparedContribution;
  createPluginMarketAgentTools: typeof import('../plugin-market/agentTools.js').createPluginMarketAgentTools;
  createTaskInstallConsentPrompt: typeof import('../cindy-brain/ghostInstallConsentInteraction.js').createTaskInstallConsentPrompt;
  getBotAuthorizationService: typeof import('../maker-ipc/botAuthorizationService.js').getBotAuthorizationService;
  isBotAuthorizationSession: typeof import('../maker-ipc/botAuthorizationHost.js').isBotAuthorizationSession;
  publishImage: typeof import('../cindy-media/publishImage.js').publishImage;
  getSessionFsSnapshot: typeof import('../localDb/ipc/sessions.js').getSessionFsSnapshot;
  getGhostCardService: typeof import('../cindy-brain/index.js').getGhostCardService;
  /** GitHub device login of a managed cloud instance; absent or null keeps Cindy's GitHub sign-in. */
  connectGhostGithubAccount?: typeof import('../cindy-brain/index.js').connectGhostGithubAccount;
  getGhostManager: typeof import('../cindy-brain/index.js').getGhostManager;
  observeLoadedPluginVersion?: typeof import('../cindy-brain/index.js').observeLoadedPluginVersion;
  executeAgentPluginOperation?: typeof import('../cindy-brain/index.js').executeAgentPluginOperation;
  prepareAgentPluginUninstall?: PrepareAgentPluginUninstall;
  createRemotePluginAgent?: typeof import('./remotePluginAgent.js').createRemotePluginAgent;
  listInstalledGhostsAsync: typeof import('../cindy-brain/index.js').listInstalledGhostsAsync;
  getGhostPipeDispatcher: typeof import('../cindy-brain/index.js').getGhostPipeDispatcher;
  getGhostSetupAssessment: typeof import('../cindy-brain/index.js').getGhostSetupAssessment;
  ghostForgeForbiddenRootDirs: typeof import('../cindy-brain/index.js').ghostForgeForbiddenRootDirs;
  captureGhostMutationOwnerForMcp: typeof import('../cindy-brain/index.js').captureGhostMutationOwnerForMcp;
  acquireGhostMutationLeaseForMcp: typeof import('../cindy-brain/index.js').acquireGhostMutationLeaseForMcp;
  installOrUpdateLocalGhostPackageFromForge: typeof import('../cindy-brain/index.js').installOrUpdateLocalGhostPackageFromForge;
  isGhostAvailableForActiveSession: typeof import('../cindy-brain/index.js').isGhostAvailableForActiveSession;
  getGhostHandoffStore: typeof import('../cindy-brain/index.js').getGhostHandoffStore;
  writeForgeScaffoldWithStableParent: typeof import('../cindy-brain/forgeScaffoldCapability.js').writeForgeScaffoldWithStableParent;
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

/** Internal binding for settings calls from an already verified local task. */
interface LocalSettingsToolCall {
  target: InstalledGhost;
  context: LiziMcpSessionContext;
  isCurrent(): boolean;
  timeoutMs?: number;
}

/** Shared plugin discovery, authorization and tool execution. The launchers supply
 * their real platform services; all consent, identity and grant rules stay here. */
type PlatformService = "callEvaluate" | "readEvaluationImageFile" | "resolveEvaluationImage" | "community" | "contributionOwnerKey" | "assertContributionOwner" | "getPreparedContribution" | "createPluginMarketAgentTools" | "createTaskInstallConsentPrompt" | "publishImage" | "ghostForgeForbiddenRootDirs" | "installOrUpdateLocalGhostPackageFromForge" | "writeForgeScaffoldWithStableParent" | "currentPublisherIdentity" | "currentPublishTargets" | "getPluginPublisherOrchestrator" | "startPluginPublish" | "callCindyMedia" | "forkForgeIconConversionHost" | "openGithubSignIn" | "readGithubConnection" | "startGithubDeviceFlow";
export type PluginGatewayPorts = Omit<GhostGatewayPorts, PlatformService> & Partial<Pick<GhostGatewayPorts, PlatformService>> & {
  getGhostGrantConfirmBridge?: typeof desktopGrantBridge;
  getGhostSetupCoordinator?: typeof desktopSetupCoordinator;
  /** Host waits may follow tool cancellation; desktop setup cards retain their own lifetime. */
  setupFollowsToolCancellation?: boolean;
  /** Optional read-only Goal activity probe injected by launchers that run GoalController. */
  isSessionGoalActive?: (sessionId: string) => Promise<boolean>;
};

/**
 * Publish targets reported to the Agent (#1541). Only the launcher knows the auth state: a
 * personal identity is public-only, so the Agent must not ask. A Host without the port (the
 * headless Node Host) reports null ("unknown"), and so does a launcher that is signed out or has
 * an unusable organization identity — never public-only (MagicLizi review on #12495).
 */
export function publishTargetsFromPort(
  port: (() => Array<'organization' | 'public'> | null) | undefined,
): Array<'organization' | 'public'> | null {
  return port?.() ?? null;
}

export function createGhostGateway(ports: PluginGatewayPorts) {
const { classifyGhostVisibility, classifyInstalledGhostVisibility, preferLatestLocalOrPublicGhosts } = createGhostVisibility(ports.t);
const { publishPluginAppResult, pluginModelResult, getBotAuthorizationService, isBotAuthorizationSession, getSessionFsSnapshot, getGhostCardService, connectGhostGithubAccount, getGhostManager, listInstalledGhostsAsync, getGhostPipeDispatcher, getGhostSetupAssessment, captureGhostMutationOwnerForMcp, acquireGhostMutationLeaseForMcp, isGhostAvailableForActiveSession, getGhostHandoffStore, blobStore, commitMessageMediaRefs, resolveGhostAttachmentUrl, t } = ports;
const getGhostGrantConfirmBridge = ports.getGhostGrantConfirmBridge ?? desktopGrantBridge;
const getGhostSetupCoordinator = ports.getGhostSetupCoordinator ?? desktopSetupCoordinator;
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


/** realpath 对尚未创建的 scaffold 目标会失败,改走已存在的最深祖先。 */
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
    // The DB plan flag is the next-message checkbox, not execution authority.
    // In-workdir Forge writes need the same live Plan guard as outside grants.
    try {
      const { sessionId, sessionInstanceId } = params.sessionContext ?? {};
      const live = sessionId && sessionInstanceId
        ? params.getLiveSessionGrantState?.(sessionId, sessionInstanceId) : null;
      if (live?.permissionMode && live.permissionMode !== 'plan'
        && !live.remoteHostId && live.isCurrent?.() === true) {
        return { ok: true, allowOutsideWorkdir: false, isCurrent: live.isCurrent };
      }
    } catch { /* Unavailable runtime authority cannot authorize writes. */ }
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
    /* pack/scaffold still report DIR_NOT_FOUND */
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
    /* write targets may not exist yet */
  }
  const granted = await requestGrantConfirm({
    ghostId: CINDY_SESSION_FS_GRANT_ID,
    sessionId: live.sessionId,
    sessionInstanceId: live.sessionInstanceId,
    lane: 'outside_workdir',
    // This Host callback receives only a canonical path, without the original
    // harness arguments. Native ownership cannot prove it reviewed this target.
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


/** pack 与显式 install 共用同一套可选 AI 图标叠加，避免二次打包丢失图标。 */
async function packForgeSource(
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
  let iconNote = '';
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
      iconNote = 'AI 图标已嵌入安装包。';
    } catch (err) {
      iconNote = 'AI 图标处理失败，已保留默认图标。';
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
  let packed = await packGhostDir(dir, iconPng ? { ...packOptions, iconPng } : packOptions);
  // icon overlay 的任何失败都不是打包门槛：用原源码再打一次。若原源码
  // 本身也不合法，则返回原本就会出现的结构化错误。
  if (!packed.ok && iconPng) {
    const fallbackPacked = await packGhostDir(dir, packOptions);
    if (fallbackPacked.ok) {
      packed = fallbackPacked;
      iconNote = 'AI 图标处理失败，已保留默认图标。';
    } else {
      return { ok: false as const, result: fallbackPacked };
    }
  }
  if (!packed.ok) return { ok: false as const, result: packed };
  return { ok: true as const, packed, iconNote };
}


type GhostGrantApprovalSource = 'user' | 'full-access' | 'auto-review';


type GhostGrantTarget = {
  approvalToken: string;
  isCurrent: () => boolean;
};


/** 确认卡内嵌图片预览的文件体积上限(只是预览阈值,不是过户限制——超阈值
 *  照样可过户,卡片上退化为文件名 + 路径 + 大小)。 */
const GRANT_PREVIEW_MAX_BYTES = 4 * 1024 * 1024;


/** 一张确认卡最多内嵌几张图片预览(批量预授权张数多,预览只给前几张)。 */
const GRANT_PREVIEW_MAX_ITEMS = 8;


/** workdir 外附件单批总字节上限:过户流程会把整批字节读进内存并跨确认卡
 *  持有(最长 10 分钟),不设闸的话 32 张大视频能把 main 进程打到 OOM。 */
const GRANT_BATCH_MAX_TOTAL_BYTES = 1024 * 1024 * 1024;


function grantBatchTooLargeMessage(): string {
  return `本批附件总体积过大(超过 ${Math.floor(GRANT_BATCH_MAX_TOTAL_BYTES / (1024 * 1024))}MB),请拆成多批过户`;
}


/** 已读入的文件字节 → dataURL 缩略预览(确认卡展示真实字节;非图/超阈值缺省)。 */
function buildGrantPreviewDataUrl(buffer: Uint8Array, mimeType: string): string | undefined {
  if (!mimeType.startsWith('image/') || buffer.byteLength > GRANT_PREVIEW_MAX_BYTES)
    return undefined;
  return `data:${mimeType};base64,${Buffer.from(buffer).toString('base64')}`;
}


/**
 * 目录/落盘过户的**会话内授权记忆**:同一会话里,同一意识对同一真身路径
 * 的同一通道允许过一次后不再重复弹卡(目录内容会变,不做跨会话永久记忆——
 * 与 attachments 的「按内容指纹永久」区分开)。内存态,体量 = 本进程生命周期
 * 内允许过的条目数,极小,无需清理钩子。
 *
 * lane 取值:'dir' / 'save_dir'(票据通道按路径本身记),以及
 * 'attachments-dir'(确认卡「允许该目录」勾选——按文件的精确父目录记,
 * 不递归子目录;后续该目录下的媒体文件对该意识本会话免弹)。
 */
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


/**
 * session-context 槽注入体铸造(能力「盖章工作单」):只有主机能证明会话
 * 不是远程工作区(sessions.remoteHostId 为空)时 workdir_is_local 才为 true;
 * workdir_is_read_only 复用 fs 槽的 permission / plan 裁决,避免插件靠 prompt
 * 猜测。证明不了会话时两项都 fail closed。
 */
async function buildGhostSessionContext(
  sessionId: string | null,
  alsWorkdir: string | null,
): Promise<GhostSessionContextInjected> {
  const [snapshot, goalActive] = await Promise.all([
    sessionId ? getSessionFsSnapshot(sessionId) : Promise.resolve(null),
    sessionId && sessionGoalActiveProvider
      ? Promise.resolve(sessionGoalActiveProvider(sessionId)).catch(() => false)
      : Promise.resolve(false),
  ]);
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


/* ────────────────────────────────────────────────────────────────────────
 * Forge C-4 门:Forge 做的是**本机文件写**,裸 MCP workingDir 只是标签,不能
 * 直接交给 fs。权威 session 行决定它是否本机、是否当前可写(远程/只读/plan 一律
 * fail closed)。owner lease 在 scaffold/pack 的首个 await 前捕获并持到打包结束；
 * 装入确认在租约外求得，落位再取租约，账号 teardown 不会被确认卡拖住。
 * ──────────────────────────────────────────────────────────────────────── */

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


/** 意识显示名(确认卡标题用;查不到回落 id)。 */
function ghostDisplayName(ghostId: string): string {
  if (ghostId === CINDY_FORGE_GRANT_ID) return 'Forge';
  if (ghostId === CINDY_SESSION_FS_GRANT_ID) return 'Cindy';
  const g = findInstalledGhostByInstanceId(getGhostManager().list(), ghostId);
  return g?.manifest.name ?? ghostId;
}


/** 目标路径是否位于会话 workdir 内(realpath 归一化,口径同 dirDeposit)。 */
function isInsideSessionWorkdir(targetAbs: string, workdirAbs: string | null): boolean {
  if (!workdirAbs) return false;
  try {
    return isPathInsideDir(fs.realpathSync.native(workdirAbs), fs.realpathSync.native(targetAbs));
  } catch {
    return false;
  }
}


/**
 * 确认卡超时 = 没人点，不是用户拒绝。运行 Cindy 的电脑和已升级的同账号远程桌面控制端
 * 可直接确认；手机端目前只显示只读提示，IM 只收到文字提醒。模型重试只会再等一轮，必须
 * 停手转告。超时后旧卡已撤下，只能等用户准备好确认后由 Agent 重新发起新卡。
 */
const GRANT_CONFIRM_TIMEOUT_FACTS =
  'Cindy 弹出了确认卡，时限内没有人确认，本次调用已取消，那张卡也已撤下。这不是用户拒绝。'
  + '用户可在运行 Cindy 的电脑或已升级的同账号远程桌面控制端确认（手机和 IM 里暂无法确认）。'
  + '不要自动重试；请告诉用户这一步需要由其点击允许，等用户表示可以确认后再重新调用一次（会弹出新的确认卡）';
const GRANT_CONFIRM_TIMEOUT_MESSAGE =
  `文件授权确认超时：${GRANT_CONFIRM_TIMEOUT_FACTS}，或改用不需要这次授权的办法（例如请用户把文件放进当前工作目录，或作为附件发进对话）。`;
const LOCAL_PATH_REVEAL_TIMEOUT_MESSAGE =
  `本机路径确认超时：${GRANT_CONFIRM_TIMEOUT_FACTS}，或改用不需要本机路径的办法（例如直接用受管地址把媒体展示给用户，并说明你没能自己检查）。`;

/**
 * 弹过户确认卡并等待用户决定。message 是可直达模型的人话(拒绝/超时要能让
 * 模型停手转告用户,而不是自纠重试)。
 */
async function requestGrantConfirm(params: {
  ghostId: string;
  target?: GhostGrantTarget;
  sessionId: string | null;
  sessionInstanceId: string | null;
  lane: GhostGrantLane;
  items: GhostGrantFileItem[];
  /** Native approval of an alias does not authorize a newly resolved target. */
  requiresResolvedPathReview?: boolean;
  toolName?: string;
  operation?: 'read' | 'write';
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
}): Promise<
  | { ok: true; approvalSource: GhostGrantApprovalSource; allowDirs?: boolean; isCurrent?: () => boolean }
  | { ok: false; message: string }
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
      // 远程会话的 workingDir 是另一台机器上的路径。即使档位为 Full Access,
      // 也不能据此静默读取本机同名/任意路径;保留原确认边界。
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
        // The harness already owns this MCP invocation. Keep live authority and
        // path/slot checks, but do not ask a second model to reinterpret its intent.
        // A remote task cannot extend approval to controller-local files.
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
        if (decision.verdict === 'allow') {
          log.info('ghost grant: AI approved outside-workdir handoff', { ghostId: params.ghostId, lane: params.lane, grantSource: 'auto-review' });
          return { ok: true, approvalSource: 'auto-review', isCurrent };
        }
        if (decision.verdict === 'block') return { ok: false, message: decision.reason ?? 'Automatic review denied this file handoff.' };
      }
    } catch (error) {
      // 自动扩权查询必须 fail closed:运行时状态读不到就继续走原确认路径,
      // 绝不回退可能滞后的 DB permission_mode。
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


/**
 * 媒体仓路径揭示沿用当前会话权限；远端权限不能授权控制端的本机路径。
 */
async function requestMediaPathRevealConfirm(params: {
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
  absPath: string;
  mimeType: string;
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
      isCurrent = live?.isCurrent;
      if (expired()) return denied;
      if (live?.permissionMode === 'bypassPermissions' && !live.remoteHostId) {
        return { ok: true, isCurrent };
      }
      if (live?.permissionMode === 'auto' && live.reviewAction) {
        if (live.autoReviewOwner === 'native' && !live.remoteHostId && live.isCurrent?.() === true && isCurrent?.() === true) {
          log.debug('ghost media: native reviewer owns path reveal');
          return { ok: true, isCurrent };
        }
        const decision = await live.reviewAction(toolAutoReviewAction('cindy_media.resolve_local_path', {
          path: params.absPath, mimeType: params.mimeType,
        }, 'Return the controller local path of this managed media to the agent.'));
        if (expired()) return denied;
        if (decision.verdict === 'allow') return { ok: true, isCurrent };
        if (decision.verdict === 'block') return {
          ok: false, errorCode: 'LOCAL_PATH_REVEAL_DENIED', message: decision.reason ?? 'Automatic review denied revealing this path.',
        };
      }
    } catch {
      // Same failure boundary as file handoffs: a live-state/reviewer exception
      // must reach the existing confirmation path, never disclose the path.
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
    const stat = fs.statSync(params.absPath);
    if (!stat.isFile()) throw new Error('not a file');
    size = stat.size;
  } catch {
    return {
      ok: false,
      errorCode: 'MEDIA_FILE_NOT_FOUND',
      message: '该受管媒体文件在确认前已不存在',
    };
  }
  const decision = await bridge.request(params.sessionId, {
    ghostId: 'cindy-media',
    ghostName: 'Cindy Media',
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
  if (expired()) return denied;
  if (decision.confirmed) return { ok: true, isCurrent };
  // Nobody answered: keep it apart from DENIED so the Agent does not read it as a refusal.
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


/**
 * attachments 的「任意本地路径」预处理:原有三层解析不命中、但输入是真实
 * 存在的本地媒体文件路径时,按两层策略放行(workdir 内直通记 tool、外部
 * 确认后记 user),产出 url → ResolvedGrantSource 的旁路表;workdir 外的
 * 多个文件合并进**一次**确认卡,不连环弹。
 */
async function prepareLocalPathAttachments(params: {
  urls: string[];
  ghostId: string;
  target: GhostGrantTarget;
  workdirAbs: string | null;
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
  /** 项数上限(普通调用 MAX_GRANT_ATTACHMENTS;grant_only 批量预授权放宽)。 */
  maxCount: number;
}): Promise<
  { ok: true; resolved: Map<string, ResolvedGrantSource>; isCurrent?: () => boolean } | { ok: false; message: string }
> {
  const resolved = new Map<string, ResolvedGrantSource>();
  let isCurrent = params.target.isCurrent;
  // 超项数上限时不弹确认,直接交给 grant 流程报标准错(别让用户白点一次)。
  if (params.urls.length > params.maxCount) return { ok: true, resolved };
  const outside: Array<{
    url: string;
    absPath: string;
    mimeType: string;
    size: number;
    name: string;
  }> = [];
  for (const url of params.urls) {
    // 原有三层(会话图缓存/总仓 blob/缩图缓存)能解析的地址不归本分支管。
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
    if (c.kind === 'not-local') continue; // 非本地文件 → 交回 grant 流程的教学错误
    if (c.kind === 'unsupported-type') {
      // attachments 的字节归宿是媒体总仓(规则 25:非媒体不入仓),类型死角由
      // dir 通道补齐——同样吃两层策略,能力面上无类型限制。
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
    // 总量闸(读盘之前,用 classify 层的 stat size):整批字节会驻留内存
    // 直到落仓完成,超限直接拒并教模型分批。
    const totalBytes = outside.reduce((sum, o) => sum + o.size, 0);
    if (totalBytes > GRANT_BATCH_MAX_TOTAL_BYTES) {
      return {
        ok: false,
        message: grantBatchTooLargeMessage(),
      };
    }
    // 人工授权记忆(按张、永久):先算内容指纹查账本,该意识名下已有 user
    // provenance 的 ghost-grant 授权行才直接放行。Full Access 自动交接写入
    // 独立 ghost-tool-grant + tool provenance,热切回 ask/auto 后必须恢复确认。
    // 指纹算法与
    // blobStore.writeBlob 同(sha256 hex),读到的字节顺便喂预览。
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
      // 两级记忆:内容指纹永久授权(账本)→ 目录级会话授权(确认卡勾选)。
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
        // 短路命中也带 T1 字节:授权判定用的字节 = 实际过户的字节(防换文件)。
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
      // 批量预授权可到 32 张,内嵌预览只给前几张**图片**(每张 dataURL 最大
      // ~5.3MB,全带会撑爆一次 IPC broadcast;视频/音频本就无预览,不占名额;
      // 其余条目显示图标 + 名称 + 路径)。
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
        // 人工确认记 user;Full Access 自动交接记 tool,不能伪装成用户点击。
        // 两者都带 T1 字节落仓——确认/授权判定时读到的字节就是实际过户
        // 的字节,中途换文件无效。
        resolved.set(o.url, {
          absPath: o.absPath,
          mimeType: o.mimeType,
          originKind: confirm.approvalSource === 'user' ? 'user' : 'tool',
          buffer: o.buffer,
        });
      }
      // 「允许该目录」勾选:把每张图的精确父目录记入会话级记忆,后续同目录
      // 媒体文件对该意识本会话免弹(跨调用批量任务只需点一次)。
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


/** 只有参数表显式声明保留参数的工具才接收交接副本。 */
function toolDeclaresHandoff(ghost: InstalledGhost, tool: string): boolean {
  return ghostToolDeclaresHandoff(ghost.manifest.tools?.find((candidate) => candidate.name === tool));
}


function withoutHandoffArg(args: Record<string, unknown>): Record<string, unknown> {
  if (!(GHOST_HANDOFF_FILES_ARG in args)) return args;
  const { [GHOST_HANDOFF_FILES_ARG]: _forged, ...rest } = args;
  void _forged;
  return rest;
}


/**
 * Read the file the classifier resolved, not whatever the path points to now:
 * no final link, and after opening the path must still be that same file at
 * the same real path (a swapped parent directory changes the real path).
 */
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
    // Bounded by the opened size: a file that grows after classification is not read past the cap.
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


/** 非媒体本地文件(媒体链路解析不了、媒体白名单外)走交接副本。 */
function isHandoffCandidate(url: string, workdirAbs: string | null): boolean {
  try {
    resolveGhostAttachmentUrl(url);
    return false;
  } catch {
    return classifyLocalAttachmentPath(url, workdirAbs, { mimeForExt: blobStore.mimeForExt }).kind === 'unsupported-type';
  }
}


/**
 * 交接副本的过户前置:限额与配额在弹卡前判定;字节在授权判定前读入,
 * 落盘的就是批准时的字节。workdir 外沿用附件的两层策略(lane=handoff),
 * 不做目录级会话记忆。
 */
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
  | { ok: false; message: string }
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
    // Files can grow between stat and read: the batch cap applies to the bytes actually read.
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


/**
 * dir / save_dir 的 workdir 外授权:目标真实存在且在 workdir 外时，人工确认
 * 或本地活跃 Full Access 可令历史字段 userGranted=true，交给票据库旁路钳制；
 * 目标不存在/类型不对时不弹卡(直接交给 deposit 报标准错，别让用户为一个
 * 必失败的请求点允许)。
 */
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
  | { ok: false; message: string }
> {
  if (!params.target.isCurrent()) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  if (!path.isAbsolute(params.dirAbs)) return { ok: true, userGranted: false };
  let real: string;
  let stat: fs.Stats;
  try {
    real = fs.realpathSync.native(params.dirAbs);
    stat = fs.statSync(real);
  } catch {
    return { ok: true, userGranted: false }; // 不存在 → deposit 报「目录不存在」
  }
  if (isInsideSessionWorkdir(real, params.workdirAbs)) return { ok: true, userGranted: false };

  // 会话内授权记忆:同一意识对同一真身路径同一通道,本会话允许过一次即放行。
  if (
    params.sessionId &&
    dirGrantMemory.has(dirGrantMemoryKey(params.sessionId, params.ghostId, params.target.approvalToken, params.lane, real))
  ) {
    return { ok: true, userGranted: true, approvedRealPath: real, isCurrent: params.target.isCurrent };
  }

  let item: GhostGrantFileItem;
  if (stat.isDirectory()) {
    if (params.lane === 'dir') {
      // 上行读票据:预收集给用户看清体量(文件数/总字节);超限在这里直接拒,
      // 不浪费一次用户点击(deposit 会再收集一次,量级小可接受)。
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
    return { ok: true, userGranted: false }; // 类型不对 → deposit 报标准错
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
  // Full Access 是每次在实时档位上自动裁决,不伪造「用户确认过」的目录
  // 记忆。这样热切回 ask/auto 后,同一路径的新过户会立刻恢复询问。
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


/**
 * 总仓 blob 的工具交接必须先整批完成权限裁决，再交给 attachmentGrant
 * 的两阶段解析/落仓。这样 grant_only 仍只弹一张确认卡，同时把确认前
 * 读到的同一批字节限制在统一的内存上限内。
 */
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
  { ok: true; resolved: Map<string, ResolvedGrantSource>; isCurrent?: () => boolean } | { ok: false; message: string }
> {
  // Preserve attachmentGrant's standard count error and, importantly, do not
  // read or confirm an over-limit batch before that error is produced.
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


/**
 * attachments 过户全链路(普通调用与 grant_only 批量预授权共用同一条链):
 * 本地路径两层策略预处理(workdir 内直通 / 外部确认卡)→ 逐张解析(会话图
 * 缓存 / 总仓 blob + 出生闸 + 授权记忆 / 缩图缓存 / 本地旁路)→ 落仓记账,
 * 返回指纹数组。任何一张失败整批拒。
 */
async function grantAttachmentUrls(params: {
  ghostId: string;
  target: GhostGrantTarget;
  urls: string[];
  workdirAbs: string | null;
  sessionId: string | null;
  sessionInstanceId: string | null;
  getLiveSessionGrantState?: CindyGhostsHostDeps['getLiveSessionGrantState'];
  maxCount: number;
}): Promise<{ ok: true; hashes: string[]; isCurrent: () => boolean } | { ok: false; message: string }> {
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
  // 保留两次预处理捕获的授权，不能用后取的快照替换先前代次。
  const isCurrent = () => params.target.isCurrent() && localGrant.isCurrent?.() !== false && managedToolGrant.isCurrent?.() !== false;
  const result = await grantAttachmentsToGhost(
    {
      isCurrent,
      // 宽容解析:模型可能只有本地路径、缩图副本路径、或把 xdt-image
      // 地址的会话段拼丢(多个会话实测都踩过)——统一归一化。
      // 总仓 blob 形态(聊天附件或当前 Agent 工具结果的受管地址)额外过
      // 账本出生闸:必须进过聊天流(session-attachment)才可过户,
      // 纯画廊产物/孤儿文件拒;过户行按真实出生记账(user/tool)。
      resolveImageUrl: async (url) => {
        const local = localGrant.resolved.get(url);
        if (local) return local;
        const managed = managedToolGrant.resolved.get(url);
        if (managed) return managed;
        const r = resolveGhostAttachmentUrl(url);
        if (!r.blobHash) return r;
        const origin = await chatAttachmentOrigin(r.blobHash);
        if (!origin) {
          // 交接记忆:该内容此前已过户给本意识时,模型拿总仓地址再引用
          // 直接放行——workdir 外确认流落仓后,模型手里的地址就是总仓
          // 形态,不放行会逼它绕回原路径。人工确认与 Host 工具代办必须
          // 保留各自 provenance:后者仍是 ghost-tool-grant,绝不升级成人工
          // 永久授权；这里只复用它本来就已经赋予插件的取件能力。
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
            // The batch preflight above must have covered every tool grant.
            // If the ledger changes during the async resolve phase, fail
            // closed instead of silently opening a one-item confirmation path.
            throw new GrantPolicyError('附件授权状态已变化，请重试');
          }
          // 策略拒绝标记:message 原样透给模型(落格式教学文案会误导自纠)。
          throw new GrantPolicyError('该媒体不是聊天里出现过的附件或工具结果,不可过户');
        }
        return { absPath: r.absPath, mimeType: r.mimeType, originKind: origin };
      },
      readFile: (absPath) => fs.promises.readFile(absPath),
      writeBlob: (p) => blobStore.writeBlob(p),
      recordBlob: (p) => ledger.recordBlob(p),
      // 顺序调用幂等化:同 (指纹,意识,引用类型,来源) 已有交接行就不再插入。
      // 并发 check-then-insert 仍可能产生重复账行,但不会改变归属或扩权语义。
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
  );
  if (!isCurrent()) return { ok: false, message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
  return result.ok ? { ...result, isCurrent } : result;
}


function ghostHasTools(ghost: InstalledGhost): boolean {
  return (ghost.manifest.tools?.length ?? 0) > 0;
}


/** Manual discovery is independent of plugin tools, including Host-backed capabilities. */
function ghostHasManual(ghost: InstalledGhost): boolean {
  return (ghost.manifest.manual?.items.length ?? 0) > 0;
}




/** The Agent-facing discovery surface: chips that expose tools or a manual. */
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


/** A cold registry cannot prove absence; list() restores it before exact matching. */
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


/**
 * 「我的浏览器」由哪个插件提供(宿主正在经它的扩展承接页面控制)。该插件声明的
 * pageControlReplaces 工具与手册此时对 Agent 隐藏:操作用户浏览器只留 Browser Use
 * 一套。未接线或桥接未运行时返回 null,插件工具照常可用。
 */
/** 返回承接页面控制的插件实例标识(installedGhostStoragePart)。 */
let pageControlGhostProvider: () => string | null = () => null;

function setPageControlGhostProvider(provider: () => string | null): void {
  pageControlGhostProvider = provider;
}

/** 宿主倒置注入的活跃 /goal 只读查询：避免 ghost.desktop.ts 反向 import goal-host 形成环依赖。 */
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

/**
 * Answer-component buttons may call only what the task's Agent could reach with
 * ghost_call here: an approved instance visible in this workdir and a model-visible
 * tool. No new capability, manifest field or approval; the click still goes through
 * the task's permission check before dispatch.
 */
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

// The Agent owns the key for its entire runtime, including MCP reconnects.
// Weak ownership keeps abandoned launches from retaining plugin definitions.
const startupCatalogs = new WeakMap<object, StartupGhostCatalog>();

const PAGE_CONTROL_TOOL_MESSAGE =
  '这个插件工具已由 Cindy 的 browser 工具取代:读取或操作用户自己的浏览器,请用 cindy_browser 的 browser 工具,浏览器目标选「我的浏览器」(user-browser)。';


function ghostRecall(ghost: InstalledGhost): string | undefined {
  return ghost.manifest.whenToUse ?? ghost.manifest.description;
}


/** 供各 harness 会话装配 system/developer 段；每次调用按 workdir 取一次数据。 */
function getGhostRosterPrompt({ workingDir }: { workingDir?: string }): string {
  if (!workingDir) return '';
  const items = visibleChipGhosts(workingDir).map((ghost) => {
    const recall = ghostRecall(ghost);
    return {
      id: ghost.manifest.id,
      ...(ghost.namespaceState === 'pending' ? {} : deliveryNamespaceFields(ghost)),
      name: ghost.namespace === 'local'
        ? `${ghost.manifest.name} (${t('settings.ghosts.detail.localDevelopment')})`
        : typeof ghost.namespace === 'string'
          ? `${ghost.manifest.name} (${ghost.namespace})`
          : ghost.publishingSource?.kind === 'public-market'
            ? `${ghost.manifest.name} (${t('settings.ghosts.detail.publicInstall')})` : ghost.manifest.name,
      ...(ghost.manifest.command ? { command: ghost.manifest.command } : {}),
      ...(recall ? { recall } : {}),
    };
  });
  return buildGhostRosterPrompt(items);
}


function toCindyGhostInfo(ghost: InstalledGhost): CindyGhostInfo {
  const recall = ghostRecall(ghost);
  const hidden = pageControlHidden(ghost);
  let setup: CindyGhostInfo['setup'];
  try {
    setup = getGhostSetupAssessment(installedGhostStoragePart(ghost));
  } catch (error) {
    // Discovery is best-effort per plugin. Keep this plugin discoverable
    // without claiming it is ready; ghost_call retains the strict setup gate.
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


/**
 * 构造总机 deps。具名目录使用任务快照，运行时资格仍按调用现查。
 *
 * sessionCtx:Claude in-process SDK 路径的会话语境(toClaudeSdkConfig(ctx)
 * 时按 session 闭包进来;每次 startSession 都重建 provider,语境不串号)。
 * Codex / Pi HTTP bridge 建线时可以收到仅供生成目录的任务语境，tool-call 期仍经
 * AsyncLocalStorage(getLiziMcpSessionContext)恢复。运行时取语境按
 * resolveLiziMcpSessionContext 的口径:有具体闭包语境(Claude)就用它,只有空占位
 * (Codex / Pi bridge)才读 ALS。反过来 "ALS 优先" 会被串号:任务 A 的工具调用里
 * 唤醒任务 B 时,B 新建的 Claude 进程继承 A 的 ALS,B 的插件卡片就记到了 A 名下。
 * 页面调用例外：Main 消费一次性票据后显式传 pageCall 和卡片任务语境；
 * 不建立页面 ALS，避免冷恢复时创建的 Agent/MCP 长期对象继承页面权限。
 */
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
    installedState: (ghostId, namespace) => {
      const visibility = classifyGhostVisibility(ghostId, resolveSessionContext()?.workingDir ?? null, ghostVisibilityDeps, namespace);
      const resolved = resolveInstalledGhost(getGhostManager().list(), ghostId, namespace);
      return {
        exists: resolved.status === 'unique',
        errorCode: visibility.ok ? null : visibility.errorCode,
        ...(resolved.status === 'unique' ? { ghost: resolved.ghost } : {}),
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
      // 确认卡可能等几分钟，不能占用 owner mutation lease；切号只要等十秒。
      // 捕获当前 owner 只为边界期 fail closed。落位由市场装入出口自行取租约。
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
              // Abandoning our own pending confirmation still requires the original account and target.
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
    ['cindy-slack', 'Built-in MCP server `cindy_slack` is a Cindy host toolset, not an installed plugin. Call `cindy_slack` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-discord', 'Built-in MCP server `cindy_discord` is a Cindy host toolset, not an installed plugin. Call `cindy_discord` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-feishu-bot', 'Built-in MCP server `cindy_feishu_bot` is a Cindy host toolset, not an installed plugin. Call `cindy_feishu_bot` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-group-history', 'Built-in MCP server `cindy_group_history` is a Cindy host toolset, not an installed plugin. Call `cindy_group_history` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-imessage', 'Built-in MCP server `cindy_imessage` is a Cindy host toolset, not an installed plugin. Call `cindy_imessage` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
    ['cindy-telegram-bot', 'Built-in MCP server `cindy_telegram_bot` is a Cindy host toolset, not an installed plugin. Call `cindy_telegram_bot` tools directly instead of ghost_info / ghost_call / ghost_market_search.'],
  ]);
  async function visibilityFailure(
    failure: Extract<ReturnType<typeof classifyGhostVisibility>, { ok: false }>,
    installed: InstalledGhost[], ghostId: string, namespace?: string | null,
  ) {
    // GHOST_NOT_FOUND can also hide a signed-out or tool-less installation.
    // Plugin pages and stale grants must never discover marketplace identities.
    if (pageCall || failure.errorCode !== 'GHOST_NOT_FOUND' ||
        installed.some(ghost => ghost.manifest.id === ghostId)) return failure;
    const builtinHint = BUILTIN_MCP_SERVER_HINTS.get(ghostId.trim().toLowerCase().replace(/_/g, '-'));
    if (builtinHint) return { ...failure, message: failure.message + ' ' + builtinHint };
    if (!isValidGhostId(ghostId)) return failure;
    const identity = JSON.stringify({ ghost_id: ghostId, ...(namespace !== undefined ? { namespace } : {}) });
    const next = marketTools
      ? 'If this plugin is required for the request, use ghost_market_search with query ' + JSON.stringify(ghostId) +
        ' and match the exact identity ' + identity + '. When sources are complete and one exact listing matches, use ghost_market_install with its plugin_id and release_id to present the native confirmation. ' +
        'If sources are incomplete or ambiguous, show the host-generated Plugins settings link for the task computer. After acceptance inspect ghost_info and resume only the unfinished step. If declined, stop prompting.'
      : 'Use the host-generated Plugins settings link for the task computer. Confirm availability there before continuing the unfinished step.';
    return { ...failure, message: failure.message + ' ' + next };
  }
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
    return { context: context!, assert: () => assert(), assertAccepted: () => assert(true) };
  };
  const mcpDeps = {
    ...(marketTools ? {
      searchMarket: (query: string, device?: string, signal?: AbortSignal) =>
        !device || device === 'local' ? marketTools.search(query)
          : runDeviceOperation(device, false, signal, remote => remote ? remote.search(query) : marketTools.search(query)),
      installMarket: (request: { pluginId: string; releaseId: string }, signal?: AbortSignal) => marketTools.install(request, signal),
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
        const authority = await contributionAuthority(['prepare', 'submit', 'cancel', 'cancel-review'].includes(input.action));
        let result: unknown;
        if (input.action === 'prepare') {
          const resolved = resolveInstalledGhost(getGhostManager().list(), input.ghostId, input.namespace);
          if (resolved.status !== 'unique') return { ok: false, errorCode: resolved.status === 'ambiguous' ? 'GHOST_AMBIGUOUS' : 'GHOST_NOT_FOUND' };
          result = await requireService('community').prepareContribution(installedGhostStoragePart(resolved.ghost), 'ai');
        } else if (input.action === 'submit' || input.action === 'cancel-review') {
          const cancelTarget = input.action === 'cancel-review' ? await requireService('community').myPluginReviewTarget(input.pluginId, input.release.releaseId) : null;
          if (input.action === 'cancel-review' && (!cancelTarget || cancelTarget.release.sha256 !== input.release.sha256 || cancelTarget.release.revision !== input.release.revision)) throwIpcError('CONTRIBUTION_REVISION_STALE', 'Refresh this version before cancelling its review');
          if (input.action === 'cancel-review' && cancelTarget && ['approved', 'rejected', 'cancelled'].includes(cancelTarget.release.reviewStatus ?? '')) {
            await authority.assert();
            return { ok: true, result: cancelTarget.release };
          }
          const toolName = input.action === 'cancel-review' ? 'ghost_cancel_plugin_review' : 'ghost_contribution_submit';
          const prepared = input.action === 'cancel-review' && cancelTarget ? { preparedId: cancelTarget.release.releaseId, ghostId: input.pluginId, version: cancelTarget.release.version, sha256: cancelTarget.release.sha256, name: cancelTarget.name, description: t('settings.ghosts.contribution.cancelReviewDescription').replaceAll('{{version}}', cancelTarget.release.version) } : input.action === 'submit' ? requireService('getPreparedContribution')(input.id).summary : undefined;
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
          result = input.action === 'cancel-review' ? await requireService('community').cancelPluginReview(input.pluginId, input.release, authority.assert) : await requireService('community').submitContribution(input.id, authority.assertAccepted);
        } else if (input.action === 'status') result = await requireService('community').contributionTransferStatus(input.id);
        else if (input.action === 'cancel') result = requireService('community').cancelContribution(input.id);
        else if (input.action === 'list') result = await requireService('community').listMyPlugins({ query: input.query ?? '', filter: input.filter ?? 'all', cursor: input.cursor });
        else if (input.action === 'submission') result = await requireService('community').myPluginSubmission(input.pluginId, input.submissionId);
        else if (input.action === 'detail') result = await requireService('community').myPluginDetail(input.pluginId, input.cursor);
        await authority.assert();
        // ghost_my_plugins also tells the Agent which publish targets this identity has (#1541).
        return input.action === 'list' || input.action === 'detail'
          ? { ok: true, result, publishTargets: forgePublishTargets() }
          : { ok: true, result };
      } catch (error) {
        try { requireService('community').mapContributionError(error); } catch (safe) {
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
      // The requesting turn's sender evidence, captured before any await (see deviceFlowDenial).
      const laneIds = { sessionId: context?.sessionId, sessionInstanceId: context?.sessionInstanceId };
      const originLane = readChannelToolScope(laneIds);
      const originSurface = ghostSetupInteractionSessionId(context);
      // Persistent owner-chat cards outlive this turn and render on Desktop.
      // Only the verified teammate owner session may bypass the headless waiter
      // guard; ordinary/guest sessions still need an interactive turn surface.
      const botAuthorizationSession = !!context?.sessionId && await isBotAuthorizationSession(context.sessionId);
      const desktopSessionId = botAuthorizationSession ? context!.sessionId : ghostSetupInteractionSessionId(context);
      const allowHeadlessGithubDeviceFlow =
        !desktopSessionId
        && target.kind === 'plugin'
        && Boolean(context?.sessionId && !isUnattendedTurn(context.sessionId) && ports.readGithubConnection && ports.startGithubDeviceFlow);
      if (!desktopSessionId && !allowHeadlessGithubDeviceFlow) return { ok: false, errorCode: 'NO_SESSION_CONTEXT' };
      if (signal?.aborted) return { ok: false, errorCode: 'SETUP_CANCELLED' };
      // The persistent teammate service retains its own session/policy checks.
      // Ordinary tasks use the same setup gate as ghost_call, without dispatching
      // a business tool or granting files merely to obtain a connection card.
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
        // Whoever enters a device code picks this computer's gh account, so only the channel-verified
        // user in a private chat (or a Desktop surface) may start one or receive its code, and only
        // while the requesting turn is still current. Plugin approval is not the sender's authority,
        // and a headless turn without a verified sender has none.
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
            // A Desktop dialog that could not open is no sender evidence; only a verified chat lane may fall back.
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
        // gh-cli and other Host-derived sources deliberately have no synchronous
        // setup requirement. An empty assessment is not proof of platform login.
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
    callMedia: async (request) => {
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
      const downloadContext = (request.action === 'request' || request.action === 'poll' || (request.action === 'prepare' && request.sourceInvocationId)) && sessionId && sessionContext?.sessionInstanceId
        ? hostDeps.createMediaDownloadContext?.(sessionId, sessionContext.sessionInstanceId)
        : undefined;
      let result: Record<string, unknown>;
      try {
        result = await requireService('callCindyMedia')(request, downloadContext, sessionId);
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
        // Core 结果返回给当前 Agent 前先同步挂到本会话。后续消息落库钩子仍会
        // 幂等补账，但不能依赖那个异步时序：Agent 可能紧接着通过
        // ghost_call.attachments 把结果交给插件。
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
    // 花名册快照(server 装配时取一次):唤醒的芯片意识 + 召回线索,进
    // ghost_list 工具描述做语义召回。system 段由 getGhostRosterPrompt 在每个
    // session 装配时按 workdir 单独取数,更准确;实时真相以 ghost_list 调用返回为准。
    // 线索优先 whenToUse(给模型
    // 的场景枚举,可独立调优),缺省回落 description(给人的自我介绍);
    // 两者皆无的意识只列名字与指令(作者该去补——手册已教)。
    //
    // 目录级禁用(ghostWorkdirPrefs):被用户在本会话 workdir 停用的意识
    // 不进花名册,ghost_list 也不返回;ghost_info / ghost_call 会明说当前
    // 目录停用。装配时刻 ALS 未必生效,workdir 取 ALS 优先、建线闭包
    // 兜底;若没有解析到 workingDir(包括 Codex/Pi bridge 建线期空值),花名册
    // 宁缺勿全,不注入工具描述;Codex 正常 startSession 的 developerInstructions
    // 会在拿到真实 workdir 后单独装配 system 段。
    //
    // 伙伴冻结 Toolset 只清空本花名册快照（不把全量插件写进工具描述）；
    // ghost_list / ghost_info / ghost_call 仍按实时可见性发现已装插件，
    // 内置工具冻结名单不套到插件 ID；授权卡同样由 Host 按实时插件可见性守门。
    getRosterItems() {
      const context = resolveSessionContext();
      const workdir = context?.workingDir;
      if (!workdir || readAllowedBuiltinPluginIds(context?.vendorOptions)) return [];
      const visible = startupContext && context?.sessionId === startupContext.sessionId &&
        context.sessionInstanceId === startupContext.instance && workdir === startupContext.workdir
        ? visibleAtStartup ?? visibleChipGhosts(workdir) : visibleChipGhosts(workdir);
      visibleAtStartup = undefined;
      return visible
        .map((g) => {
          const recall = ghostRecall(g);
          return {
            id: g.manifest.id,
            ...(g.namespaceState === 'pending' ? {} : deliveryNamespaceFields(g)),
            name: g.manifest.name,
            ...(g.manifest.command ? { command: g.manifest.command } : {}),
            ...(recall ? { recall } : {}),
          };
        });
    },
    ...(startupCatalog?.tools.length ? { startupTools: startupCatalog.tools } : {}),
    async listAwakeGhosts(): Promise<CindyGhostInfo[]> {
      // 现查同样按会话 workdir 滤掉目录级禁用的意识(ALS 恢复的真实语境
      // 优先)——模型主动 ghost_list 也看不到被禁用的条目,清单层面干净。
      const context = resolveSessionContext();
      const workdir = context?.workingDir ?? null;
      return visibleChipGhosts(workdir, await listInstalledGhostsAsync())
        .map(toCindyGhostInfo);
    },
    async getAwakeGhost(ghostId, namespace) {
      const workdir = resolveSessionContext()?.workingDir ?? null;
      const installed = await listInstalledGhostsAsync();
      const visibility = classifyGhostVisibility(ghostId, workdir, { ...ghostVisibilityDeps, listGhosts: () => installed }, namespace);
      if (!visibility.ok) return visibilityFailure(visibility, installed, ghostId, namespace);
      // classifyGhostVisibility already picked the version among discoverable
      // copies; here only check the winner (or an exact instance) is listed.
      const visible = visibleChipGhosts(workdir, installed, false).some(
        (ghost) => ghost === visibility.ghost || ghost.dir === visibility.ghost.dir,
      );
      if (visible) {
        return { ok: true, ghost: toCindyGhostInfo(visibility.ghost) };
      }
      return {
        ok: false,
        errorCode: 'GHOST_NOT_FOUND',
        message: GHOST_NO_AGENT_SURFACE_MESSAGE,
      };
    },
    async readGhostManual({ ghostId, namespace, path: manualPath }) {
      const workdir = resolveSessionContext()?.workingDir ?? null;
      const installed = await listInstalledGhostsAsync();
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
      return readInstalledGhostManual(visibility.ghost, manualPath);
    },
    async callGhostTool({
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
      if (pageCall) await pageCall.assertCurrent();
      // Answer-component calls reach only what the Agent could call (audience model); pages keep app.
      const audience = pageCall ? (pageCall.audience ?? 'app') : 'model' as const;
      const sessionContext = settingsCall?.context ?? resolveSessionContext();
      const sessionIdForConfirm = sessionContext?.sessionId ?? null;
      const sessionInstanceIdForGrant = sessionContext?.sessionInstanceId ?? null;
      const sessionWorkdir = sessionContext?.workingDir ?? null;
      const startupTarget = startupToolName ? startupCatalog?.targets.get(startupToolName) : undefined;
      const startupDenied = { ok: false as const, errorCode: 'PERMISSION_DENIED' as const,
        message: 'This startup plugin tool is no longer available. Use ghost_info to check the current plugin.' };
      if (startupToolName && (!startupTarget || startupTarget.tool !== tool || !isStartupToolContextCurrent())) {
        return startupDenied;
      }
      // Page authority already binds a physical instance; do not rediscover
      // every installed plugin for each page interaction.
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
      // Capture result privacy from this approved revision before any async work.
      // Missing historical HTML disables pages, not the original view-only data boundary.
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
      // 媒体过户:显式 attachments 逐张落媒体总仓 + 记可读引用
      // (人工确认 = ghost-grant；Host 工具代办 = ghost-tool-grant),指纹注入
      // args.attachments 交给意识。任何一张失败整批拒(ATTACHMENT_INVALID),
      // 不做半成品授权。全链路见 grantAttachmentUrls。
      let mergedArgs = args;
      let pageAttachmentHashes: string[] = [];
      // 文件交接的原授权要贯穿后续目录审批、上下文查询和最终派发。
      const handoffChecks: Array<() => boolean> = [grantTarget.isCurrent];
      const handoffExpired = () => handoffChecks.some((isCurrent) => !isCurrent());
      const handoffDenied = { ok: false as const, errorCode: 'PERMISSION_DENIED' as const,
        message: GRANT_AUTHORIZATION_CHANGED_MESSAGE };
      if (settingsCall && !settingsCall.isCurrent()) return handoffDenied;
      // Runtime setup gate: the shared visibility check above runs before any
      // durable attachment grant, directory ticket, sandbox, card call, or dispatch.
      // grant_only never dispatches and intentionally ignores its tool field.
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

      // OAuth/settings may take minutes. Re-resolve mutable target facts after
      // the waiter completes and before beginning the existing side effects.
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
      // 批量预授权(grant_only):只过户不派发。它与普通调用共用上面的
      // Host-authoritative setup gate，确保任何授权副作用之前插件已经 ready。
      if (grantOnly) {
        // Full pre-grant gate: confirm target, workdir, and setup readiness
        // BEFORE grantAttachmentUrls creates durable ledger entries.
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
          workdirAbs: sessionWorkdir,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
          maxCount: MAX_GRANT_ONLY_ATTACHMENTS,
        });
        if (!grant.ok) {
          return { ok: false, errorCode: 'ATTACHMENT_INVALID', message: grant.message };
        }
        // Post-grant revalidation: the grant process includes an async user
        // confirmation step; re-check everything before returning success.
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
      // 对话文件交接:目标工具参数表声明保留参数才启用;未声明时一个字节都不变
      // (非媒体照旧报「请改用 dir」)。保留参数的值只能由宿主注入。
      const handoffDeclared = toolDeclaresHandoff(target, tool);
      let handoffPrepared: Extract<Awaited<ReturnType<typeof prepareHandoffAttachments>>, { ok: true }> | null = null;
      const handoffUrls = handoffDeclared ? attachmentUrls.filter((url) => isHandoffCandidate(url, sessionWorkdir)) : [];
      if (handoffUrls.length > 0) {
        if (attachmentUrls.length > GHOST_HANDOFF_MAX_FILES) {
          return { ok: false, errorCode: 'ATTACHMENT_INVALID', message: `附件过多(单次上限 ${GHOST_HANDOFF_MAX_FILES} 项)` };
        }
        const prepared = await prepareHandoffAttachments({
          urls: handoffUrls,
          ghostId: instanceId,
          target: grantTarget,
          workdirAbs: sessionWorkdir,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!prepared.ok) return { ok: false, errorCode: 'ATTACHMENT_INVALID', message: prepared.message };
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
          workdirAbs: sessionWorkdir,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
          maxCount: MAX_GRANT_ATTACHMENTS,
        });
        if (!grant.ok) {
          return { ok: false, errorCode: 'ATTACHMENT_INVALID', message: grant.message };
        }
        handoffChecks.push(grant.isCurrent);
        if (handoffExpired()) return handoffDenied;
        mergedArgs = { ...args, attachments: grant.hashes };
        pageAttachmentHashes = grant.hashes;
      }
      // The reserved value is host-minted; the copies themselves are stored just before dispatch.
      let handoffFiles: GhostHandoffFile[] = [];
      let publishArgs = args;
      if (handoffDeclared) {
        mergedArgs = withoutHandoffArg(mergedArgs);
        publishArgs = withoutHandoffArg(args);
      }
      // 目录过户(xd-service 意识化二期):dir 收集文件发一次性票据,元数据
      // 注入 args.dir_deposit——意识拿到的只有票据与相对路径清单;上传时
      // networkSlot 凭票读盘代组 multipart。钳制两层策略:workdir 内直通,
      // workdir 外(含无 workdir 语境)经确认卡放行。
      if (dir !== undefined) {
        if (handoffExpired()) return handoffDenied;
        const dirConfirm = await confirmDepositOutsideWorkdir({
          ghostId: instanceId,
          target: grantTarget,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          lane: 'dir',
          dirAbs: dir,
          workdirAbs: sessionWorkdir,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!dirConfirm.ok) {
          return { ok: false, errorCode: 'DIR_INVALID', message: dirConfirm.message };
        }
        if (dirConfirm.isCurrent) handoffChecks.push(dirConfirm.isCurrent);
        if (handoffExpired()) return handoffDenied;
        const deposited = getDirDepositVault().deposit({
          callId,
          ghostId: installedGhostStoragePart(target),
          dirAbs: dirConfirm.userGranted ? dirConfirm.approvedRealPath : dir,
          workdirAbs: sessionWorkdir,
          userGranted: dirConfirm.userGranted,
          ...(dirConfirm.userGranted ? { expectedRealPath: dirConfirm.approvedRealPath } : {}),
        });
        if (!deposited.ok) {
          return { ok: false, errorCode: 'DIR_INVALID', message: deposited.message };
        }
        mergedArgs = { ...mergedArgs, dir_deposit: deposited.receipt };
      }
      // 下行落盘过户(附件下载不降级):save_dir 发限时票据注入
      // args.save_deposit——意识 fetch as:'file' 报票据,主机把响应字节直接
      // 写进该目录,绝对路径与字节不进沙箱。钳制两层策略同 dir。
      if (saveDir !== undefined) {
        if (handoffExpired()) return handoffDenied;
        const saveConfirm = await confirmDepositOutsideWorkdir({
          ghostId: instanceId,
          target: grantTarget,
          sessionId: sessionIdForConfirm,
          sessionInstanceId: sessionInstanceIdForGrant,
          lane: 'save_dir',
          dirAbs: saveDir,
          workdirAbs: sessionWorkdir,
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!saveConfirm.ok) {
          return { ok: false, errorCode: 'DIR_INVALID', message: saveConfirm.message };
        }
        if (saveConfirm.isCurrent) handoffChecks.push(saveConfirm.isCurrent);
        if (handoffExpired()) return handoffDenied;
        const saveDeposited = getSaveDepositVault().deposit({
          ghostId: installedGhostStoragePart(target),
          dirAbs: saveConfirm.userGranted ? saveConfirm.approvedRealPath : saveDir,
          workdirAbs: sessionWorkdir,
          userGranted: saveConfirm.userGranted,
          ...(saveConfirm.userGranted ? { expectedRealPath: saveConfirm.approvedRealPath } : {}),
        });
        if (!saveDeposited.ok) {
          return { ok: false, errorCode: 'DIR_INVALID', message: saveDeposited.message };
        }
        mergedArgs = { ...mergedArgs, save_deposit: saveDeposited.receipt };
      }
      // ── session-context 槽:注入宿主铸造的会话上下文(盖章工作单)────
      // agent / 上游自报的同名字段一律剥除——这个字段的全部价值在于
      // "主机铸造、不可伪造";未声明槽的插件连剥除后的空位都不给。
      if ('session_context' in mergedArgs) {
        const { session_context: _dropped, ...rest } = mergedArgs;
        void _dropped;
        mergedArgs = rest;
      }
      // Pre-dispatch revalidation: attachment grants and dir tickets may have
      // taken time; confirm the target is still available before committing the
      // callId and dispatching to the sandbox.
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
      // Session-context capability: use the revalidated manifest to decide injection.
      // Re-read manifest after the async buildGhostSessionContext to guard against
      // a same-ID plugin replacement removing the declaration during the await.
      if (preDispatch.manifest.sessionContext === true) {
        const ctx = await buildGhostSessionContext(sessionIdForConfirm, sessionWorkdir);
        const postCtxManifest = findInstalledGhostForToolCall(instanceId)?.manifest;
        if (postCtxManifest?.sessionContext === true) {
          mergedArgs = { ...mergedArgs, session_context: ctx };
        }
      }
      // Full revalidation after session-context await (DB query may take time)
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
      // 交接副本最后落盘:前面任何一道闸失败都不留副本、不占配额。
      // Cleanup uses the owner root the copies were written under, not the current account.
      const handoffRoot = handoffPrepared ? getGhostHandoffStore().currentRoot() : '';
      // Held from storing until dispatch settles: a source change waits for this call.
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
        // The final rename can race an approval change: re-check and drop the new copies.
        if (handoffExpired()) {
          for (const file of handoffFiles) await getGhostHandoffStore().delete(instanceId, file.ref, handoffRoot).catch(() => false);
          releaseHandoff();
          return handoffDenied;
        }
        mergedArgs = { ...mergedArgs, [GHOST_HANDOFF_FILES_ARG]: handoffFiles };
      }
      // ── 卡槽③:callId 在这里预铸并登记给卡片服务 ────────────────────
      // 时序契约:register(供片窗开)→ dispatch(意识拿到同一 callId,执行
      // 中可 card-update)→ finalize(问"这单供过卡吗",开晚到宽限窗)→
      // 真供过卡才把 xdt_card_id 注入 result(mcpServer 提升到顶层,renderer
      // 据此配对取卡;没供过 = 结果零变化,模型永远看不到内部 UUID)。
      const cardService = getGhostCardService();
      const callSessionContext = settingsCall?.context ?? resolveSessionContext();
      cardService.registerCall(callId, {
        ghostId: instanceId,
        logicalGhostId: pluginStoragePart(installedGhostLogicalIdentity(target)),
        tool,
        toolUseId: agentToolUseId ?? null,
        ...(startupTarget ? { startupToolName } : {}),
        // ALS 优先(codex 每单恢复)、闭包兜底(claude 建线期按 session 绑定)
        // ——此前 claude 路径这里恒为 null,卡片只能靠 toolUseId 启发式锚定。
        sessionId: callSessionContext?.sessionId ?? null,
        sessionInstanceId: callSessionContext?.sessionInstanceId,
        // 未声明 network 的 Agent 调用只能借本机 Agent 授权走 Desktop 出网；
        // SSH remote 会话保留 host id，由 networkSlot 明确拒绝本地出口。
        remoteHostId: callSessionContext?.remoteHostId ?? null,
      });
      // GhostToolCallResult 与 CindyGhostCallResult 同构(错误码枚举一致),
      // 原样透传;类型层若有漂移 tsc 会拦。
      const revokeCall = () => { cardService.finalizeCall(callId); };
      if (pageCall || settingsCall) {
        if (signal?.aborted) { revokeCall(); signal.throwIfAborted(); }
        signal?.addEventListener('abort', revokeCall, { once: true });
      }
      // A failed call publishes no card, so its copies could never be used: drop them
      // instead of letting retries against a broken plugin fill the quota.
      const discardHandoff = async () => {
        for (const file of handoffFiles) await getGhostHandoffStore().delete(instanceId, file.ref, handoffRoot).catch(() => false);
      };
      let result: Awaited<ReturnType<ReturnType<typeof getGhostPipeDispatcher>['callGhostTool']>>;
      try {
        result = await getGhostPipeDispatcher().callGhostTool({
          ghostId: instanceId,
          tool,
          args: mergedArgs,
          callId,
          signal,
          sessionId: callSessionContext?.sessionId,
          ...(startupTarget || settingsCall ? { isCurrent: grantTarget.isCurrent } : {}),
          ...(settingsCall?.timeoutMs !== undefined ? { timeoutMs: settingsCall.timeoutMs } : {}),
          onProgress: pageCall?.onProgress,
        });
        // Still held: a source change must not move the copies before they are dropped.
        if (!result.ok) await discardHandoff();
        if (settingsCall) {
          // The settings API consumes the value/revision, not a plugin App card.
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
      // 收口取账(ghostMediaLedger):本次调用期间主机实际入库的媒体地址。
      // 失败也 drain(清账防泄漏),但只在成功结果上附带——cindy-tools 层
      // 在意识未声明媒体字段时以 xdt_media_produced 注入,兜底 IM/hook 送达。
      const producedMedia = drainGhostCallMedia(instanceId, callId);
      // Images the plugin shows the model stay out of the card and media-ledger
      // path (never stored, never sent to IM): fit them into the inline budget
      // and let ghost_call return them as image content (ghostModelImages.ts).
      if (pageCall) {
        cardService.finalizeCall(callId);
        await pageCall.assertCurrent();
        return result;
      }
      if (result.ok && callSessionContext?.sessionId && !callSessionContext.remoteHostId) {
        await publishPluginAppResult(target, callSessionContext.sessionId, tool, publishArgs, result.result, pageAttachmentHashes, handoffFiles)
          .catch(() => log.warn('Plugin App card could not be stored'));
      }
      // View-only metadata is independent of card creation (visibility-only tools,
      // SSH and taskless model calls may not produce a local card). Legacy tools
      // without a UI declaration retain their ordinary JSON result unchanged.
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
      // 附最后一道 gate(postCtx)的快照:它是派发前最新的 ready 判定。
      const advisory = postCtxAssessment.reauthSuggest ? { setup: postCtxAssessment } : {};
      const base = producedMedia.length > 0
        ? { ...finalized, ...advisory, producedMedia, ...modelImages }
        : { ...finalized, ...advisory, ...modelImages };
      return base;
    },
    async forgeGuide(): Promise<string> {
      return FORGE_GUIDE;
    },
    async forgePageManual(): Promise<string> {
      return FORGE_PAGE_MANUAL;
    },
    async forgeScaffold(request): Promise<CindyForgeScaffoldResult> {
      // C-4:owner lease 在首个 await 前捕获并持到副作用结束;workingDir 取权威
      // session snapshot(远程/只读/plan fail closed),不用裸 MCP workingDir。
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
          operation: 'write',
          getLiveSessionGrantState: hostDeps.getLiveSessionGrantState,
        });
        if (!access.ok) return access;
        const currentAccess = assertForgeGrantCurrent(access);
        if (!currentAccess.ok) return currentAccess;
        const attempt = await packForgeSource(dir, gate.workingDir, iconSource, forgeOutsidePackFlags(currentAccess));
        if (!attempt.ok) return attempt.result;
        const stillGranted = assertForgeGrantCurrent(currentAccess);
        if (!stillGranted.ok) return stillGranted;
        const { packed, iconNote } = attempt;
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
        const attempt = await packForgeSource(dir, gate.workingDir, iconSource, forgeOutsidePackFlags(currentAccess));
        if (!attempt.ok) return attempt.result;
        const stillGranted = assertForgeGrantCurrent(currentAccess);
        if (!stillGranted.ok) return stillGranted;
        return {
          ok: true as const,
          packed: attempt.packed,
          iconNote: attempt.iconNote,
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
        // Same live account/input boundary used by plugin management, with no
        // lookup of messages, task settings or other data for the fixture.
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
    async forgePublish({ token, audienceHint }): Promise<CindyForgePublishResult> {
      const boundaryPending = isAppSessionBoundaryPending();
      const consumed = consumeForgePackForPublish(getForgePackStagingController(), {
        token,
        currentOwner: getActiveAppSession(),
        boundaryPending,
      });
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
        // Only an explicit personal identity is sent to the public market; an unknown one is not.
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
        const started = requireService('startPluginPublish')(ticket.stagingPath, null, {
          manifestId: ticket.manifestId,
          packageSha256: ticket.packageSha256,
          onTerminal: () => releaseForgePackStaging(ticket.stagingPath),
        }, audienceHint);
        return {
          ok: true,
          transferId: started.transferId,
          uploadId: started.uploadId,
          note: '已开始发布并弹出确认屏。用 ghost_forge_publish_status 查询进度;用户取消或确认后才会继续传输。',
        };
      } catch (err) {
        releaseForgePackStaging(ticket.stagingPath);
        return {
          ok: false,
          errorCode: 'INTERNAL',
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
return { authorizeDesktopSessionPath, setPageControlGhostProvider, setSessionGoalActiveProvider, getGhostRosterPrompt, getCindyGhostsMcpDeps, resolveAgentPluginTool };
}

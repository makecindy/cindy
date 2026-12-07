import { withoutScheduledModelDispatch } from './scheduledModelDispatch.js';
import { acceptSharedTurnValue } from '../sharedTurnValue.js';
import { lookupShareAvailability, allocateShareAvailability, reportShareAvailabilityStatus } from '../../device-link/providerShareAvailability.js';
/**
 * 远程 Agent 的控制端接线：Maker 遇到「Agent 在另一台电脑上运行」的任务时调用这里。
 *
 * 本机为任务准备：
 *  - 本机 Cindy 工具：与本机 Pi 任务同一套 MCP 桥身份登记(按任务、按实例)，对方的工具请求经
 *    隧道转发到这里；外部 HTTP MCP 也从本机发出；
 *  - 执行器：文件与命令在本机执行，写入前交给「每轮改动对比」抓取改前内容；
 *  - 项目说明快照与记忆索引快照(记忆在本机，对方不读它自己的记忆库)；
 *  - 插件花名册快照(插件工具在本机，对方不看它自己装了什么)。
 */
import type { PreserveAttachmentBatch } from '../../maker-host/attachmentPreservation.js';
import { createHash, randomUUID } from 'node:crypto';
import path from 'node:path';

import type {
  AgentDeps,
  AgentEvent,
  AgentKind,
  EngineKind,
  AgentSessionHandle,
  Logger,
  MakerMemoryManager,
  McpProvider,
  PiExtraSpawnConfig,
  PiExtraSpawnConfigContext,
  StartSessionOptions,
} from '@cindy/maker-core';
import {
  LOCAL_AGENT_CLIENT,
  AgentStartupStoppedError,
  AgentStartupResourcesReleasedError,
  isolatedBotProfile,
  resolveAllowedManagedSkills,
  snapshotManagedSkillGrants,
} from '@cindy/maker-core';
import { isProviderSharePeer, isScopedPeer, parseProviderSharePeer, providerShareHostPeer } from '@cindy/device-link';
import { createLogger } from '../../logger.js';
import { activeOwnerScopeKey, isAppSessionBoundaryPending } from '../../appSessionState.js';
import { getClientEndpoint } from '../../clientEndpointsService.js';
import { canSwitchSharedHistoryOnRestoreFailure } from '../../../shared/sharedTaskRecovery.js';
import { findReceivedShare, findReceivedShareForExecution, parseProviderShareAgentDeviceId, providerShareAccessEpoch,
  onProviderShareReceivedChanged } from '../../device-link/providerShareGuest.js';
import { hasLinkedProviderShareGuest, noteLinkedProviderShareExecutor } from '../../device-link/agentNetLinkedShares.js';
import { getRemoteLinkCloseEpoch, isPeerDeliveringBusinessTraffic, notePeerRestartAuthorized, onPeerRestartRecovered, onRemoteLinkClosed, wasPeerRecentlyRestarted } from '../../device-link/index.js';
import { isTemporaryProviderMetadataFailure } from '../../device-link/providerMetadataContinuity.js';
import { credentialGrantFor } from '../executor/credentialGrants';
import type { ExecutorCaptureHooks } from '../executor/executor';
import type { PdfTextExtractor } from '../executor/files';
import type { GuardedFetch } from '../executor/webFetch';
import { RemoteConnectionPool } from './connectionPool';
import { createDirectStatusBatcher } from './directStatusBatch.js';
import { clearAgentNetStandbyPlacement, readAgentNetStandbyPlacement, rememberAgentNetStandbyPlacement, type AgentNetStandbyPlacement } from './agentNetStandbyPlacement.js';
import { isRetryableLinkError, isSharedTaskAuthorizationDenied, remoteAgentErrorFrom, type RemoteAgentInvoke } from './poller';
import { remoteAgentEventMapper } from './eventMap';
import {
  collectAncestorInstructionFiles,
  collectAncestorMarkers,
  collectInstructionImports,
  collectPersonalConfig,
  collectProjectInstructionFiles,
  type LocalManagedSkill,
} from './projectFiles';
import { isGitRepo, mcpTargets, prepareRemoteMemorySnapshot } from './localEnvironment.js';
import { RemoteAgentPoller, RemoteAgentRunClient, RemoteAgentRemoteError, remoteAgentInvoker } from './runClient';
import { decideProviderGroupFailure, ProviderGroupUsageLimitError } from '../../provider-group/failurePolicy.js';
import { registerPendingRemoteStart, startRemoteAgentSession, type PreparedRemoteMcp } from './startRemote';
import type { RemoteExecBackgroundContinuation } from './backgroundJobWakeup';
import { authorizeSharedTaskExecutor, authorizeSharedTaskHistory, sharedTaskLeaseDeadline,
  trackActiveSharedTaskProbe, trackLiveSharedTaskTarget, rememberSharedTaskAuthorization, forgetSharedTaskAuthorization,
  captureSharedTaskAuthorizationCheck } from './providerShareTaskLocation.js';
import { readStartupRecoveryRemainingMs } from '../../../shared/sharedTaskRecovery.js';

export interface DeviceAgentServiceDeps {
  attachmentPreservation?(sessionId: string): PreserveAttachmentBatch;
  attachmentStorageRoots?(sessionId: string): Record<string, string>;
  readImageDeliveryEpoch?(sessionId: string): Promise<number>;
  remoteInvoke(deviceId: string, channel: string, args: unknown[], options?: Parameters<RemoteAgentInvoke>[1]): Promise<{ ok: boolean; result?: unknown; error?: { code?: string; message?: string } }>;
  /** Re-open the authenticated share link after a successful lease renewal. */
  renewSharedProviderLink?(peer: string): Promise<unknown>;
  rgPath(): string;
  /** 本机 codex 程序(给对方的 Codex 提供 exec-server 执行环境)。 */
  codexPath?(): string | undefined;
  /** 本机 Cindy 工具(与本机 Pi 任务同一组 provider)。 */
  mcpProviders(): McpProvider[];
  prepareMcpBridge(
    providers: McpProvider[],
    logger: Logger,
    ctx: PiExtraSpawnConfigContext,
  ): Promise<PiExtraSpawnConfig | null>;
  makerMemory(): MakerMemoryManager | undefined;
  canInheritProjectMemory?(sessionId: string): Promise<boolean>;
  /** 本机按真实工作目录生成的插件花名册段(与本机任务同一份 formatter 与过滤)。 */
  ghostRosterPrompt?(workingDir: string): string;
  /** 本机的 Cindy 托管 Skill(内置与插件带的，与本机任务同一来源)：对方 Agent 用它们，不用对方自己的。 */
  managedSkills?(sessionId?: string): ReturnType<NonNullable<AgentDeps['getManagedSkills']>>;
  /** 本机停用的 Skill(与本机任务同一份偏好)。 */
  disabledSkillPaths?(kind: EngineKind): readonly string[] | Promise<readonly string[]>;
  captureKnownFileBefore(input: { sessionId: string; provider: 'claude-code' | 'pi' | 'acp'; cwd: string; targetPath: string }): Promise<void>;
  noteOpaqueTurnChange(input: { sessionId: string; provider: 'claude-code' | 'pi' | 'acp'; cwd: string }): void;
  /** 改写来自对方的事件(如 Claude Code 的 Cindy 工具名换回自带工具名)。 */
  mapEvent?: (kind: AgentKind) => ((event: AgentEvent) => AgentEvent) | undefined;
  /** Read 读 PDF 时取文字。 */
  extractPdfText?: PdfTextExtractor;
  /** 这个任务由供应商组分配(本机的组或另一台电脑上的组)：打开时告诉那台不要再进入它自己的组。 */
  isGroupAssigned?(sessionId: string): boolean;
  /**
   * 供应商组「需要换一台」(分享的人，docs/product-rules/provider-groups.md §6.1)：打开任务时声明支持并带回交接后
   * 要用的凭证，对方发来的新凭证交回这里。
   */
  groupSwitch?: {
    takeForOpen(sessionId: string): string | undefined;
    release?(sessionId: string): void;
    offer(sessionId: string, token: string): void;
    /** 用户亲自接手后的这次发送开始新的一轮(取走即用掉)。 */
    takeNewRound?(sessionId: string): boolean;
  };
  /** 任务的「Agent 所在电脑」是不是分享来的供应商(受邀者任务)。 */
  isSharedProviderDevice?(deviceId: string): boolean;
  /** 受邀者在设置里把这个分享切成了「信任 {分享者}」(每次操作前问一遍)。 */
  skipSharedProviderCredentialConsent?(deviceId: string): boolean;
  /** 受邀者任务在本机抓取网页的出站通道(WebFetch)。 */
  webFetch?: GuardedFetch;
  /** 受邀者任务里凭证类操作确认卡上的说明(按界面语言)。 */
  sharedProviderCredentialNotice?(): string;
  /** 远程执行器访问本机工作树前等待后台 worktree 完整检出就绪。 */
  ensureWorktreeReady?(sessionId: string, signal?: AbortSignal): Promise<void>;
  /** 远程执行器（cindy_exec）工作类后台命令自然退出时的自动续跑通道（动态读取，兼容延迟注册）。 */
  backgroundContinuation?(): RemoteExecBackgroundContinuation | null;
  /** 远程执行器上仍会唤醒会话的后台命令有没有(见 StartRemoteAgentDeps.backgroundCommandWork)。 */
  backgroundCommandWork?(sessionId: string, reporterId: string, working: boolean): void;
  /** 远程插件引擎(ACP)连接释放远端运行实例时清空旧进程遗留的后台活动态。 */
  onRemotePluginEngineReset?(sessionId: string): void;
  logger: Logger;
}

/** 没有提供界面语言的说明时用的英文说明。 */
const SHARED_PROVIDER_CREDENTIAL_NOTICE =
  "This task uses a shared provider, so what the agent reads passes through the sharer's computer or another computer they arrange. "
  + 'This may involve credentials, so it needs your confirmation. '
  + 'Always allow for this session skips further shared-provider credential confirmations in this task. '
  + 'Changing its permission mode or Plan mode, or quitting Cindy, requires confirmation again.';

/**
 * 每台电脑一个拉取器：那台上的全部任务共用一个 poll，不挤占设备互联的其它请求。本机作为控制端的任务
 * 与供应商组替受邀者中转的任务(remote-agent/host 的 groupRelay)共用同一份，同一台电脑只占一个长等待。
 * 空闲的拉取器不发任何请求，同账号电脑数量有限，留着复用。
 */
const sharedPollers = new WeakMap<DeviceAgentServiceDeps['remoteInvoke'], Map<string, RemoteAgentPoller>>();

// A live direct handle may capture its failed turn's existing authorization for
// group recovery. Runtime drain may then close it; the original grant still fences
// recovery. Identity prevents old cleanup from clearing a replacement handle.
export interface DirectGuestRecovery {
  ownerRoute: string;
  isCurrent(): boolean;
  requestSwitch(): Promise<string | undefined>;
  /** Retire an unstarted run's grant after recovery settles or is abandoned. */
  dispose?(): void;
}

interface DirectGuestSession {
  ownerRoute: string;
  /** Pinned scoped executor peer (`ps:<shareId>:<executorDeviceId>`) when known. */
  target?: string;
  requestSwitch(): Promise<string | undefined>;
  captureRecovery?(): DirectGuestRecovery | null;
  probeReconnect?(isCurrent?: () => boolean): Promise<'ok' | 'offline' | 'unavailable'>;
}

const liveDirectGuestSessions = new Map<string, DirectGuestSession & {
  identity: object;
  failedStartCleanup?(): void;
}>();
const DIRECT_GRANT_ID = /^[0-9a-f-]{36}$/;
const RENEWAL_TICK_MS = 60_000;

/** Only M's explicit pre-process/confirmed-exit evidence permits another runtime. */
function confirmedStoppedStartup(error: unknown): error is RemoteAgentRemoteError {
  return error instanceof RemoteAgentRemoteError && error.phase === 'start'
    && (error.info.name === 'AgentStartupStoppedError' || error.info.name === 'AgentNotAuthenticatedError');
}

export function liveDirectGuestSession(sessionId: string): Readonly<DirectGuestSession> | null {
  return liveDirectGuestSessions.get(sessionId) ?? null;
}

export function remoteAgentPollerFor(
  deviceId: string,
  remoteInvoke: DeviceAgentServiceDeps['remoteInvoke'],
  log?: { warn(message: string, meta?: Record<string, unknown>): void },
): RemoteAgentPoller {
  let byDevice = sharedPollers.get(remoteInvoke);
  if (!byDevice) {
    byDevice = new Map();
    sharedPollers.set(remoteInvoke, byDevice);
  }
  let poller = byDevice.get(deviceId);
  if (!poller) {
    // Only scoped direct-share executor routes (`ps:<share>:<device>`) can lose an
    // in-memory per-task grant on restart and have O reinstall it. Same-account
    // devices must never exempt explicit `ACCESS_REVOKED` via restart grace.
    const canReauthorizeSharedPeerAfterRestart = isProviderSharePeer(deviceId);
    poller = new RemoteAgentPoller(
      remoteAgentInvoker(deviceId, remoteInvoke),
      log,
      Date.now,
      () => isPeerDeliveringBusinessTraffic(deviceId),
      canReauthorizeSharedPeerAfterRestart ? () => wasPeerRecentlyRestarted(deviceId) : undefined,
      (listener) => onPeerRestartRecovered(deviceId, listener),
      () => notePeerRestartAuthorized(deviceId),
      () => notePeerRestartAuthorized(deviceId),
    );
    byDevice.set(deviceId, poller);
  }
  return poller;
}

/** Maker 的 startDeviceAgentSession 实现。 */
export function createDeviceAgentStarter(deps: DeviceAgentServiceDeps) {
  const log = deps.logger.child('remote-agent');
  const registerStatusBatch = createDirectStatusBatcher((owner, batch, beforeDispatch) =>
    remoteAgentInvoker(owner, deps.remoteInvoke)([batch], { beforeDispatch }));
  // Agent 统一流有突发限流；启动阶段日志必须完整落在 main 流，才能解释慢启动。
  const startupLog = createLogger('remote-agent:startup');
  const pollerFor = (deviceId: string): RemoteAgentPoller => remoteAgentPollerFor(deviceId, deps.remoteInvoke, log);
  // 每台运行 Agent 的电脑一个连接池：对方按这台设备计名额，池里算的是本机在那台上开着的连接；
  // 闲置多久可以让出按那台用户设置的闲置收回时长(打开前与主动让出前从 caps 读)。
  const pools = new Map<string, RemoteConnectionPool>();
  const directTasks = new Map<string, { target: string; agentKind: AgentKind; model: string; reused?: boolean;
    availability?: boolean; standby?: boolean; directStatusBatch?: boolean; linkedShareExecutor?: boolean; linkedShareExecutorRequested?: boolean; until: number; authorizedUntil: number; leaseDeadline: number; wallDeadline: number; renewAt: number; accessEpoch: number; generation?: string }>();
  type StandbySource = Omit<AgentNetStandbyPlacement, 'admissionId'> & { scope: string; accessEpoch: number; closeEpoch: number;
    ownerCloseEpoch: number; sourceSessionId: string; agentKind: AgentKind; model: string; wallDeadline: number; leaseDeadline: number };
  const standbySources = new Map<string, StandbySource>();
  const standbyPreparationAt = new Map<string, number>();
  const rememberStandbySource = (source: StandbySource) => {
    const key = JSON.stringify([source.scope, source.shareId, source.target, source.agentKind, source.model]);
    standbySources.delete(key);
    if (standbySources.size >= 512) standbySources.delete(standbySources.keys().next().value!);
    standbySources.set(key, source);
  };
  const poolFor = (deviceId: string): RemoteConnectionPool => {
    let pool = pools.get(deviceId);
    if (!pool) {
      const invoke = remoteAgentInvoker(deviceId, deps.remoteInvoke);
      pool = new RemoteConnectionPool({ log, readCaps: () => RemoteAgentRunClient.caps(invoke) });
      pools.set(deviceId, pool);
    }
    return pool;
  };
  /** `acp` = a plugin engine of that computer (`options.providerId` names it). */
  type StartInput = { agentKind: EngineKind; deviceId: string; options: StartSessionOptions };
  const startAttempt = async (input: StartInput, skipDirect: boolean,
    attempt: ReturnType<typeof registerPendingRemoteStart>, recoverLostHistoryGrant = true,
    reissuedHistory = false): Promise<AgentSessionHandle> => {
    const initialShareId = parseProviderShareAgentDeviceId(input.deviceId);
    const pluginEngine = input.agentKind === 'acp';
    // 下面的分享组分配、直连与备用记录只认内置引擎；插件引擎走分享者本机直连，这里给内置分支一个兜底种类。
    const agentKind: AgentKind = input.agentKind === 'acp' ? 'pi' : input.agentKind;
    const ownerScope = activeOwnerScopeKey();
    const initialEndpoint = getClientEndpoint('deviceLinkApiBaseUrl');
    const initialRouteCloseEpoch = getRemoteLinkCloseEpoch(input.deviceId);
    const initialOwner = initialShareId ? findReceivedShareForExecution(initialShareId) : null;
    const initialOwnerPeer = initialShareId && initialOwner?.hostDeviceId
      ? providerShareHostPeer(initialShareId, initialOwner.hostDeviceId) : undefined;
    const initialOwnerCloseEpoch = initialOwnerPeer ? getRemoteLinkCloseEpoch(initialOwnerPeer) : undefined;
    const initialAccessEpoch = initialShareId && initialOwner?.status === 'active'
      ? providerShareAccessEpoch(initialShareId) : undefined;
    let assertOwnerLinkCurrent: (() => void) | undefined;
    let startupOwnerPeer: string | undefined;
    let inheritsProjectMemory = false;
    const requireCurrent = () => {
      attempt.signal.throwIfAborted();
      assertOwnerLinkCurrent?.();
      if (inheritsProjectMemory && (activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending())) {
        throw new Error('REMOTE_AGENT_ACCOUNT_CHANGED');
      }
      if (initialShareId && initialAccessEpoch !== undefined && (findReceivedShareForExecution(initialShareId)?.status !== 'active'
        || providerShareAccessEpoch(initialShareId) !== initialAccessEpoch || activeOwnerScopeKey() !== ownerScope
        || isAppSessionBoundaryPending())) {
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider permission changed during startup');
      }
    };
    requireCurrent();
    const opts: StartSessionOptions = { ...input.options };
    // Main-process creation and relocation may omit the switch. Only an ordinary
    // project on our own device route inherits the task computer's setting.
    if (opts.makerMemoryEnabled === undefined && opts.sessionId && !initialShareId && !isScopedPeer(input.deviceId)
      && !opts[LOCAL_AGENT_CLIENT] && !opts.botRuntimeProfile && !opts.makerMemorySwitchOwned
      && !opts.makerMemoryScopeKey && !opts.reviewMode && !opts.readOnlyTools && !opts.remoteHostId
      && opts.workspaceKind !== 'dialogue') {
      opts.makerMemoryEnabled = deps.makerMemory()?.isEnabled() === true
        && (await opts.isNewMakerTask?.() === true || await deps.canInheritProjectMemory?.(opts.sessionId) === true);
      inheritsProjectMemory = opts.makerMemoryEnabled;
      requireCurrent();
    }
    await prepareRemoteMemorySnapshot(opts, deps.makerMemory, requireCurrent, log);
    // 插件工具同样经隧道回到本机：花名册也按本机真实工作目录现算一次(会话内恒定)。
    // 与本机引擎同一判断：隔离运行的伙伴另有发现规则，带空花名册(不带时对方会回退到它自己的插件)；
    // V2 伙伴在自己项目里的对话按普通任务，照常带。外部应用只开放它自己的工具，不带。
    const isolatedBot = isolatedBotProfile(opts.botRuntimeProfile);
    if (opts.ghostRosterSnapshot === undefined && isolatedBot) {
      opts.ghostRosterSnapshot = '';
    } else if (opts.ghostRosterSnapshot === undefined && deps.ghostRosterPrompt && !opts[LOCAL_AGENT_CLIENT]) {
      try {
        opts.ghostRosterSnapshot = deps.ghostRosterPrompt(opts.workingDir);
      } catch (error) {
        log.warn('remote agent: plugin roster unavailable; starting without it', { error: String(error) });
      }
    }
    requireCurrent();
    const sessionId = opts.sessionId;
    // 受邀者任务(分享来的供应商)：可直连组内执行电脑；不可达时由分享者的电脑中转。
    //  - Agent 自带的 WebFetch 在分享者电脑上已关闭，改由本机抓取；
    //  - 凭证类文件不随启动同步，任务中读写凭证类文件、执行读取凭证的命令不论权限档都要本机确认。
    // 同账号任务都不提供。
    const shared = deps.isSharedProviderDevice?.(input.deviceId) === true || !!parseProviderShareAgentDeviceId(input.deviceId);
    const shareId = shared ? parseProviderShareAgentDeviceId(input.deviceId) : null;
    // 插件引擎不参与供应商组分配与组内换机：打开自有电脑的插件引擎时不携带 groupAssigned / groupSwitch，
    // 避免被远端宿主按协议拒绝；直连分享的插件引擎仍不携带 groupAssigned，但保留 groupSwitch 以便对方
    // 账号移除/变更导致旧会话无法恢复时，受控交接上下文并重开新会话。
    const groupSwitch = (!pluginEngine || !!shareId) && sessionId && deps.groupSwitch ? deps.groupSwitch : null;
    const switchToken = groupSwitch && sessionId && !opts.resumeSessionId ? groupSwitch.takeForOpen(sessionId) : undefined;
    if (switchToken && sessionId) {
      directTasks.delete(`${parseProviderShareAgentDeviceId(input.deviceId) ?? ''}:${sessionId}`);
      forgetSharedTaskAuthorization(input.deviceId, sessionId);
    }
    let target = input.deviceId;
    let grantRenewable = true;
    let selectedDirectRoute: ReturnType<typeof directTasks.get>;
    let cloudAllocation = false;
    let prepareStandby: (() => Promise<void>) | undefined;
    let preparedAdmission: AgentNetStandbyPlacement | undefined;
    let standbyOpenRequested = false;
    const assertSameOwner = () => {
      if (activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending()) throw new Error('Standby owner changed');
    };
    const abandonPreparedAdmission = async (placement: AgentNetStandbyPlacement) => {
      if (!sessionId || activeOwnerScopeKey() !== ownerScope || isAppSessionBoundaryPending()) return;
      forgetSharedTaskAuthorization(input.deviceId, sessionId, placement.admissionId);
      // Finish the exact local reservation before the caller can retry placement.
      // The unused remote reservation can also expire if M is unreachable.
      void remoteAgentInvoker(placement.target, deps.remoteInvoke)([{
        op: 'direct-release', sessionId, generation: placement.admissionId,
      }], { beforeDispatch: assertSameOwner }).catch(() => undefined);
      await clearAgentNetStandbyPlacement(placement, sessionId, assertSameOwner)
        .catch(error => log.warn('could not clear unused standby task location', { error: String(error) }));
    };
    const releaseFailedDirectAllocation = async (generation: string | undefined): Promise<void> => {
      if (!sessionId || !generation) return;
      forgetSharedTaskAuthorization(input.deviceId, sessionId, generation);
      if (selectedDirectRoute?.standby) return;
      // A late failure from an old open must never revoke a newer allocation.
      if (shareId && (selectedDirectRoute?.availability || cloudAllocation)) {
        await reportShareAvailabilityStatus(shareId, sessionId, generation, false).catch(() => undefined);
        return;
      }
      try {
        await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
          op: 'direct-release', sessionId, generation,
        }]);
      } catch (error) {
        log.warn('shared provider failed direct allocation release will expire', { error: String(error) });
      }
    };
    const standbyPlacement = input.agentKind !== 'acp' && shareId && sessionId ? await readAgentNetStandbyPlacement(shareId, sessionId) : undefined;
    const handoffPlacement = switchToken ? standbyPlacement : undefined;
    const registerHistoricalRestoreSwitchRecovery = (error: unknown): void => {
      if (!opts.resumeSessionId || standbyPlacement || !shareId || !sessionId || !groupSwitch
        || initialAccessEpoch === undefined || attempt.signal.aborted
        || !canSwitchSharedHistoryOnRestoreFailure(error)) return;
      try { requireCurrent(); } catch { return; }
      const initialShare = findReceivedShare(shareId);
      if (initialShare?.status !== 'active'
        || providerShareAccessEpoch(shareId) !== initialAccessEpoch
        || getClientEndpoint('deviceLinkApiBaseUrl') !== initialEndpoint
        || getRemoteLinkCloseEpoch(input.deviceId) !== initialRouteCloseEpoch
        || (initialOwnerPeer && initialOwnerCloseEpoch !== undefined
          && getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch)) return;
      const shareIdentity = JSON.stringify([initialShare.memberId, initialShare.hostDeviceId, initialShare.providerId]);
      const recoveryIdentity = {};
      const pending = registerPendingRemoteStart(sessionId);
      let active = true;
      let timer: ReturnType<typeof setTimeout> | undefined;
      const dispose = () => {
        if (!active) return;
        active = false;
        if (timer) clearTimeout(timer);
        pending.signal.removeEventListener('abort', dispose);
        pending.dispose();
        if (liveDirectGuestSessions.get(sessionId)?.identity === recoveryIdentity) {
          liveDirectGuestSessions.delete(sessionId);
        }
      };
      const isCurrent = () => {
        const nowShare = findReceivedShare(shareId);
        if (active && !pending.signal.aborted && !isAppSessionBoundaryPending()
          && activeOwnerScopeKey() === ownerScope
          && getClientEndpoint('deviceLinkApiBaseUrl') === initialEndpoint
          && nowShare?.status === 'active'
          && JSON.stringify([nowShare.memberId, nowShare.hostDeviceId, nowShare.providerId]) === shareIdentity
          && providerShareAccessEpoch(shareId) === initialAccessEpoch
          && getRemoteLinkCloseEpoch(input.deviceId) === initialRouteCloseEpoch
          && (!initialOwnerPeer || initialOwnerCloseEpoch === undefined
            || getRemoteLinkCloseEpoch(initialOwnerPeer) === initialOwnerCloseEpoch)) {
          return true;
        }
        dispose();
        return false;
      };
      const recovery: DirectGuestRecovery = {
        ownerRoute: input.deviceId, isCurrent, dispose,
        async requestSwitch() {
          if (!isCurrent()) return undefined;
          const result = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
            op: 'direct-switch', sessionId,
          }]);
          if (!isCurrent()) return undefined;
          const reply = result && typeof result === 'object'
            ? result as { token?: unknown } : null;
          return typeof reply?.token === 'string' ? reply.token : undefined;
        },
      };
      liveDirectGuestSessions.set(sessionId, { identity: recoveryIdentity,
        ...recovery, captureRecovery: () => isCurrent() ? recovery : null, failedStartCleanup: dispose });
      pending.signal.addEventListener('abort', dispose, { once: true });
      timer = setTimeout(dispose, 30_000);
      (timer as { unref?: () => void }).unref?.();
    };
    requireCurrent();
    if (input.agentKind === 'acp' && shareId) {
      if (initialOwnerPeer && (initialOwner?.hostDeviceOnline ?? initialOwner?.hostOnline)) {
        const closeEpoch = getRemoteLinkCloseEpoch(initialOwnerPeer);
        startupOwnerPeer = initialOwnerPeer;
        assertOwnerLinkCurrent = () => {
          if (getRemoteLinkCloseEpoch(initialOwnerPeer) !== closeEpoch) {
            throw new Error('[LINK_NOT_OPEN] shared owner link closed during startup');
          }
        };
        await deps.renewSharedProviderLink?.(initialOwnerPeer);
        requireCurrent();
      }
    } else if (shareId && (opts.resumeSessionId || (standbyPlacement && !switchToken))) {
      if (!sessionId) throw new Error('[REMOTE_AGENT_INVALID] shared history requires its task identity');
      const allocationStartedAt = Date.now();
      const allocationStartedMonotonic = performance.now();
      const parentRemainingMs = readStartupRecoveryRemainingMs(input.options);
      const parentDeadlineAt = parentRemainingMs !== undefined
        ? allocationStartedMonotonic + parentRemainingMs
        : undefined;
      requireCurrent();
      let history: Awaited<ReturnType<typeof authorizeSharedTaskHistory>>;
      try {
        history = await authorizeSharedTaskHistory(input.deviceId, sessionId, agentKind, opts.model,
          attempt.signal, standbyPlacement ?? null, parentDeadlineAt);
      } catch (error) {
        registerHistoricalRestoreSwitchRecovery(error);
        throw error;
      }
      if (attempt.signal.aborted) void releaseFailedDirectAllocation(history.generation);
      requireCurrent();
      const authorization = reissuedHistory ? { ...history, reused: false } : history;
      target = authorization.target;
      const taskKey = `${shareId}:${sessionId}`;
      directTasks.delete(taskKey);
      if (authorization.direct) directTasks.set(taskKey, { target, availability: authorization.availability, standby: authorization.standby, agentKind: agentKind, model: opts.model,
        directStatusBatch: authorization.directStatusBatch,
        ...(authorization.reused ? { reused: true } : {}),
        accessEpoch: providerShareAccessEpoch(shareId),
        until: Math.min(allocationStartedAt + 25 * 60_000, authorization.authorizedUntil ?? Infinity),
        authorizedUntil: authorization.authorizedUntil ?? allocationStartedAt + 29 * 60_000,
        leaseDeadline: authorization.leaseDeadline ?? allocationStartedMonotonic + 30 * 60_000,
        wallDeadline: authorization.wallDeadline ?? allocationStartedAt + 30 * 60_000,
        renewAt: authorization.renewAt ?? allocationStartedAt + 20 * 60_000,
        ...(authorization.generation ? { generation: authorization.generation } : {}) });
      selectedDirectRoute = directTasks.get(taskKey);
      if (authorization.standby) {
        const authorized = captureSharedTaskAuthorizationCheck(input.deviceId, sessionId, agentKind, opts.model, target);
        startupOwnerPeer = target;
        assertOwnerLinkCurrent = () => {
          if (!authorized?.()) throw new Error('[ACCESS_REVOKED] Shared standby permission changed during startup');
        };
      }
    } else if (!skipDirect && shareId && sessionId && !deps.isGroupAssigned?.(sessionId) && !switchToken
      && findReceivedShareForExecution(shareId)?.status === 'active') {
      const taskKey = `${shareId}:${sessionId}`;
      const cached = directTasks.get(taskKey);
      const cachedOwner = cached && !cached.linkedShareExecutor && !cached.linkedShareExecutorRequested && !cached.availability
        && hasLinkedProviderShareGuest(shareId) ? findReceivedShare(shareId) : null;
      const shouldUpgradeCached = Boolean(cachedOwner?.status === 'active' && (cachedOwner.hostDeviceOnline ?? cachedOwner.hostOnline));
      if (cached && !shouldUpgradeCached && cached.accessEpoch === providerShareAccessEpoch(shareId) && cached.until > Date.now()
        && cached.wallDeadline > Date.now() && cached.leaseDeadline > performance.now() && cached.agentKind === agentKind && cached.model === opts.model) {
        try {
          // M's grant is memory-only. A process restart can invalidate it even
          // while G's cached route still has time left.
          await RemoteAgentRunClient.caps(remoteAgentInvoker(cached.target, deps.remoteInvoke));
          requireCurrent();
          if (cached.leaseDeadline <= performance.now()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
          selectedDirectRoute = cached;
          target = cached.target;
        } catch {
          requireCurrent();
          directTasks.delete(taskKey);
        }
      }
      if (target === input.deviceId) {
        directTasks.delete(taskKey);
        // An unavailable lookup cannot prove that this task has no pinned executor.
        // Keep it outside the legacy owner fallback, including owner-link failures.
        const pinned = await lookupShareAvailability(shareId, sessionId);
        requireCurrent();
        const liveOwner = findReceivedShare(shareId);
        const owner = liveOwner ?? findReceivedShareForExecution(shareId);
        cloudAllocation = !!pinned || !liveOwner || (liveOwner.hostDeviceOnline ?? liveOwner.hostOnline) === false;
        const usePreparedExecutor = async (): Promise<boolean> => {
          if (pinned || !owner || owner.status !== 'active' || !initialOwnerPeer) return false;
          const epoch = providerShareAccessEpoch(shareId);
          const candidates = [...standbySources].reverse();
          let full: unknown;
          for (const [key, source] of candidates) {
            if (source.scope !== ownerScope || source.wallDeadline <= Date.now() || source.leaseDeadline <= performance.now()
              || getRemoteLinkCloseEpoch(source.target) !== source.closeEpoch) { standbySources.delete(key); continue; }
            if (source.shareId !== shareId || source.memberId !== owner.memberId || source.ownerDeviceId !== owner.hostDeviceId
              || source.accessEpoch !== epoch || source.model !== opts.model || source.agentKind !== agentKind
              || source.ownerCloseEpoch !== initialOwnerCloseEpoch || source.sourceSessionId === sessionId) continue;
            const current = () => {
              requireCurrent();
              if (getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch
                || getRemoteLinkCloseEpoch(source.target) !== source.closeEpoch) {
                throw new Error('[ACCESS_REVOKED] Shared standby connection changed');
              }
            };
            current();
            const wall = Date.now(), mono = performance.now();
            const admissionId = randomUUID();
            let value: unknown;
            try {
              value = await remoteAgentInvoker(source.target, deps.remoteInvoke)([{
                op: 'standby-admit', sourceSessionId: source.sourceSessionId, sessionId, admissionId, agentKind: agentKind, model: opts.model,
              }], { beforeDispatch: current });
            } catch (error) {
              current();
              // A confirmed refusal did not grant an execution slot; another prepared computer can answer.
              const { code } = remoteAgentErrorFrom(error, 'UNKNOWN');
              if (code === 'REMOTE_AGENT_BUSY') full = error;
              if (code === 'ACCESS_REVOKED' || code === 'FORBIDDEN') {
                standbySources.delete(key);
                continue;
              }
              if (['REMOTE_AGENT_BUSY', 'REMOTE_AGENT_UNAVAILABLE', 'REMOTE_AGENT_UNSUPPORTED', 'DEVICE_OFFLINE', 'NOT_CONNECTED']
                .includes(code ?? '')) continue;
              throw error;
            }
            const placement = { shareId, memberId: source.memberId, ownerDeviceId: source.ownerDeviceId,
              target: source.target, admissionId };
            let leaseDeadline: number, wallDeadline: number;
            try {
              current();
              const generation = (value as { generation?: unknown } | null)?.generation;
              leaseDeadline = Math.min(source.leaseDeadline, sharedTaskLeaseDeadline(value, mono) ?? mono);
              wallDeadline = Math.min(source.wallDeadline, wall + leaseDeadline - mono);
              if (generation !== admissionId || leaseDeadline <= performance.now() || wallDeadline <= Date.now()) {
                throw new Error('[REMOTE_AGENT_UNAVAILABLE] Shared standby authorization is unavailable');
              }
              // Persist before sending an open. A failed acknowledgement must
              // never permit the next attempt to start on a different machine.
              await rememberAgentNetStandbyPlacement(placement, sessionId, current);
              current();
            } catch (error) {
              await abandonPreparedAdmission(placement);
              throw error;
            }
            preparedAdmission = placement;
            target = source.target;
            startupOwnerPeer = source.target;
            assertOwnerLinkCurrent = () => {
              if (getRemoteLinkCloseEpoch(source.target) !== source.closeEpoch
                || getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch) {
                throw new Error('[ACCESS_REVOKED] Shared standby connection changed');
              }
            };
            cloudAllocation = false;
            selectedDirectRoute = { target, agentKind: agentKind, model: opts.model, reused: true, standby: true,
              until: wallDeadline, authorizedUntil: wallDeadline, leaseDeadline, wallDeadline,
              renewAt: wall + (leaseDeadline - mono) * 2 / 3,
              accessEpoch: epoch, generation: admissionId };
            directTasks.set(taskKey, selectedDirectRoute);
            // Keep the confirmed finite grant available if the open reply is lost.
            rememberSharedTaskAuthorization(input.deviceId, sessionId, agentKind, opts.model,
              { ...selectedDirectRoute, direct: true });
            return true;
          }
          if (full) throw full;
          return false;
        };
        if (cloudAllocation && owner?.standbyOnline === undefined && !pinned) {
          if (!await usePreparedExecutor()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] No prepared shared executor is reachable');
        }
        if (target === input.deviceId && !cloudAllocation && owner?.hostDeviceId && (owner.hostDeviceOnline ?? owner.hostOnline)) {
          const ownerPeer = providerShareHostPeer(shareId, owner.hostDeviceId);
          const closeEpoch = getRemoteLinkCloseEpoch(ownerPeer);
          startupOwnerPeer = ownerPeer;
          assertOwnerLinkCurrent = () => {
            if (getRemoteLinkCloseEpoch(ownerPeer) !== closeEpoch) {
              throw new Error('[LINK_NOT_OPEN] shared owner link closed during startup');
            }
          };
          try { await deps.renewSharedProviderLink?.(ownerPeer); }
          catch (error) {
            requireCurrent();
            // No allocate/open has been sent: a failed owner handshake can use
            // the existing server-authorized standby route without replaying a write.
            // Explicit close/denial must not be mistaken for a transport outage.
            if (!isTemporaryProviderMetadataFailure(error)) throw error;
            if (owner.standbyOnline !== undefined) cloudAllocation = true;
            else {
              assertOwnerLinkCurrent = undefined;
              startupOwnerPeer = undefined;
              if (!await usePreparedExecutor()) throw error;
            }
          }
          requireCurrent();
        }
        let authorizingPrepared = false;
        if (target === input.deviceId) try {
          const allocationStartedAt = Date.now();
          const allocationStartedMonotonic = performance.now();
          const availability = cloudAllocation;
          const requestedLinkedExecutor = !availability && hasLinkedProviderShareGuest(shareId);
          const allocation = availability
            ? await allocateShareAvailability(shareId, sessionId, agentKind, opts.model)
            : await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
              op: 'allocate', agentKind: agentKind, model: opts.model, sessionId, prepareStandby: true,
              ...(requestedLinkedExecutor ? { linkedShareExecutor: true as const } : {}),
            }]);
          let row = allocation && typeof allocation === 'object'
            ? allocation as { deviceId?: unknown; generation?: unknown; directStatusBatch?: unknown; standby?: unknown;
              standbyRetry?: unknown; canPrepareStandby?: unknown; linkedShareExecutor?: unknown } : null;
          if (attempt.signal.aborted) {
            const generation = typeof row?.generation === 'string' && DIRECT_GRANT_ID.test(row.generation) ? row.generation : undefined;
            void releaseFailedDirectAllocation(generation);
            requireCurrent();
          }
          if (row?.standbyRetry === true && !availability) {
            requireCurrent();
            assertOwnerLinkCurrent = undefined;
            startupOwnerPeer = undefined;
            authorizingPrepared = true;
            if (!await usePreparedExecutor()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] No prepared shared executor is reachable');
            row = null;
          }
          if (row?.canPrepareStandby === true && owner && initialOwnerPeer && initialOwnerCloseEpoch !== undefined) {
            const excludeExecutorDeviceId = typeof row.deviceId === 'string' ? row.deviceId : undefined;
            const accessEpoch = providerShareAccessEpoch(shareId);
            prepareStandby = async () => {
              const key = JSON.stringify([ownerScope, shareId, agentKind, opts.model]);
              if ((standbyPreparationAt.get(key) ?? 0) > performance.now()) return;
              const current = () => {
                requireCurrent();
                if (providerShareAccessEpoch(shareId) !== accessEpoch
                  || getRemoteLinkCloseEpoch(initialOwnerPeer) !== initialOwnerCloseEpoch) {
                  throw new Error('[ACCESS_REVOKED] Shared standby preparation is no longer current');
                }
              };
              current();
              if (standbyPreparationAt.size >= 512) standbyPreparationAt.delete(standbyPreparationAt.keys().next().value!);
              standbyPreparationAt.set(key, performance.now() + 5 * 60_000);
              const sourceSessionId = randomUUID(), mono = performance.now(), wall = Date.now();
              const value = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
                op: 'standby-prepare', agentKind: agentKind, model: opts.model, sessionId: sourceSessionId, excludeExecutorDeviceId,
                ...(hasLinkedProviderShareGuest(shareId) ? { linkedShareExecutor: true as const } : {}),
              }], { beforeDispatch: current });
              current();
              const prepared = value as { deviceId?: unknown; standby?: unknown; linkedShareExecutor?: unknown } | null;
              if (prepared?.standby !== true || typeof prepared.deviceId !== 'string'
                || prepared.deviceId === owner.hostDeviceId || prepared.deviceId === excludeExecutorDeviceId) return;
              const leaseDeadline = sharedTaskLeaseDeadline(value, mono) ?? mono;
              if (leaseDeadline <= performance.now()) return;
              if (prepared.linkedShareExecutor === true) {
                noteLinkedProviderShareExecutor(shareId, prepared.deviceId, wall + leaseDeadline - mono);
              }
              const executor = providerShareHostPeer(shareId, prepared.deviceId);
              standbyPreparationAt.set(key, Math.max(performance.now() + 60_000, leaseDeadline - 5 * 60_000));
              rememberStandbySource({ scope: ownerScope, shareId, memberId: owner.memberId, ownerDeviceId: owner.hostDeviceId,
                accessEpoch, target: executor, closeEpoch: getRemoteLinkCloseEpoch(executor), ownerCloseEpoch: initialOwnerCloseEpoch,
                sourceSessionId, agentKind: agentKind, model: opts.model, leaseDeadline, wallDeadline: wall + leaseDeadline - mono });
            };
            if (row.deviceId === undefined) row = null;
          }
          if (row) {
            let proposed: string;
            const generation = typeof row.generation === 'string' && DIRECT_GRANT_ID.test(row.generation)
              ? row.generation : undefined;
            // Validate before publishing any route; the handshake also consumes this lease.
            let leaseDeadline: number;
            try {
              if (typeof row.deviceId !== 'string') throw new Error('[REMOTE_AGENT_INVALID] invalid shared executor');
              proposed = providerShareHostPeer(shareId, row.deviceId);
              leaseDeadline = sharedTaskLeaseDeadline(allocation, allocationStartedMonotonic) ?? allocationStartedMonotonic + 30 * 60_000;
              if (row.linkedShareExecutor === true) {
                noteLinkedProviderShareExecutor(shareId, row.deviceId,
                  allocationStartedAt + Math.max(0, leaseDeadline - allocationStartedMonotonic));
              }
              // A fresh task grant does not refresh G's cached transport state.
              // Confirm only this executor, using the share's existing relay.
              const releaseProbe = trackActiveSharedTaskProbe(proposed);
              let caps: Awaited<ReturnType<typeof RemoteAgentRunClient.caps>>;
              try {
                await deps.renewSharedProviderLink?.(proposed);
                requireCurrent();
                caps = await RemoteAgentRunClient.caps(remoteAgentInvoker(proposed, deps.remoteInvoke));
              } finally {
                releaseProbe();
              }
              requireCurrent();
              if (!caps.directGuestExecution || !caps.agents.some(agent => agent.kind === agentKind && agent.available)) {
                throw new Error('[REMOTE_AGENT_PEER_TOO_OLD] shared executor cannot accept this task');
              }
              if (leaseDeadline <= performance.now()) throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
            }
            catch (error) {
              void releaseFailedDirectAllocation(generation);
              throw error;
            }
            target = proposed;
            for (const [key, route] of directTasks) if (route.until <= Date.now()) directTasks.delete(key);
            if (directTasks.size >= 512) directTasks.delete(directTasks.keys().next().value!);
            directTasks.set(taskKey, { target, agentKind: agentKind, model: opts.model, availability,
              directStatusBatch: row?.directStatusBatch === true,
              ...(row.linkedShareExecutor === true ? { linkedShareExecutor: true } : {}),
              ...(requestedLinkedExecutor ? { linkedShareExecutorRequested: true } : {}),
              accessEpoch: providerShareAccessEpoch(shareId),
              until: allocationStartedAt + 25 * 60_000,
              authorizedUntil: allocationStartedAt + 29 * 60_000,
              leaseDeadline,
              wallDeadline: allocationStartedAt + leaseDeadline - allocationStartedMonotonic,
              renewAt: allocationStartedAt + Math.min(20 * 60_000, (leaseDeadline - allocationStartedMonotonic) * 2 / 3),
              ...(generation ? { generation } : {}) });
            selectedDirectRoute = directTasks.get(taskKey);
            if (row.standby === true && owner && !availability && selectedDirectRoute && initialOwnerCloseEpoch !== undefined) {
              rememberStandbySource({
                scope: ownerScope, shareId, memberId: owner.memberId, ownerDeviceId: owner.hostDeviceId,
                accessEpoch: providerShareAccessEpoch(shareId), target, closeEpoch: getRemoteLinkCloseEpoch(target),
                ownerCloseEpoch: initialOwnerCloseEpoch, sourceSessionId: sessionId, agentKind: agentKind, model: opts.model,
                leaseDeadline, wallDeadline: selectedDirectRoute.wallDeadline,
              });
            }
          }
        } catch (error) {
          requireCurrent();
          if (cloudAllocation || authorizingPrepared) throw error;
          log.warn('shared provider direct executor unavailable; using group owner', { error: String(error) });
        }
      }
    }
    requireCurrent();
    const poller = pollerFor(target);
    const directIdentity = {};
    let reconnectAuthorization: ((isCurrent: () => boolean, options?: { force?: boolean }) => Promise<void>) | undefined;
    let canRecoverAuthorization: (() => boolean) | undefined;
    if (shareId && sessionId && target !== input.deviceId) {
      liveDirectGuestSessions.set(sessionId, {
        identity: directIdentity,
        ownerRoute: input.deviceId,
        target,
        async requestSwitch() {
          const result = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{ op: 'direct-switch', sessionId }]);
          const token = result && typeof result === 'object' ? (result as { token?: unknown }).token : undefined;
          return typeof token === 'string' ? token : undefined;
        },
      });
    }
    const clearDirectIdentity = () => {
      if (sessionId && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity) {
        liveDirectGuestSessions.delete(sessionId);
      }
    };
    const openingDirectGeneration = selectedDirectRoute?.generation;
    // Keep this attempt's grant even if another start replaces the task's route cache.
    const openingDirectRoute = selectedDirectRoute;
    const startupAuthorization = opts.resumeSessionId && sessionId && openingDirectRoute
      ? captureSharedTaskAuthorizationCheck(input.deviceId, sessionId, agentKind, opts.model, target) : null;
    let reusedHistory = openingDirectRoute?.reused === true;
    let leaseDeadline = openingDirectRoute?.leaseDeadline ?? performance.now();
    let wallDeadline = openingDirectRoute?.wallDeadline ?? Date.now();
    let expiryTimer: ReturnType<typeof setTimeout> | undefined;
    const startupAbort = attempt;
    let expireLive: (() => void) | undefined;
    function armLeaseExpiry(): void {
      if (expiryTimer) clearTimeout(expiryTimer);
      const expire = () => {
        if (Date.now() < wallDeadline && performance.now() < leaseDeadline) { armLeaseExpiry(); return; }
        startupAbort.abort(new Error('[REMOTE_AGENT_EXPIRED] shared task authorization has expired'));
        expireLive?.();
      };
      const remaining = Math.min(wallDeadline - Date.now(), leaseDeadline - performance.now());
      if (remaining <= 0) { expire(); return; }
      expiryTimer = setTimeout(expire, remaining);
      (expiryTimer as { unref?: () => void }).unref?.();
    }
    if (openingDirectRoute) armLeaseExpiry();
    const assertLeaseAlive = () => {
      if (Date.now() >= wallDeadline || performance.now() >= leaseDeadline) {
        armLeaseExpiry();
        throw new Error('[REMOTE_AGENT_EXPIRED] shared task authorization has expired');
      }
    };
    const webFetch = deps.webFetch && shared ? deps.webFetch : undefined;
    const collect = { skipCredentials: shared };
    let cancelPreparedHandle: (() => void) | undefined;
    let preparedCleanup: Promise<void> | undefined;
    let restartedHistory = false;
    // The executor can stall before confirming startup. Feed changes into the
    // existing attempt cancellation so close/release/local cleanup do not wait for it.
    const recheckStartup = () => {
      try { requireCurrent(); }
      catch (error) { attempt.abort(error instanceof Error ? error : new Error(String(error))); }
    };
    const offStartupPermission = initialShareId ? onProviderShareReceivedChanged(recheckStartup) : undefined;
    const offStartupLink = startupOwnerPeer ? onRemoteLinkClosed(startupOwnerPeer, recheckStartup) : undefined;
    const offStandbyOwner = openingDirectRoute?.standby && initialOwnerPeer && initialOwnerPeer !== startupOwnerPeer
      ? onRemoteLinkClosed(initialOwnerPeer, recheckStartup) : undefined;
    const handle = await startRemoteAgentSession(input.agentKind, opts, {
      startupSignal: attempt.signal,
      assertStartupCurrent: requireCurrent,
      ...(preparedAdmission ? { onStartupOpenRequest: () => { standbyOpenRequested = true; } } : {}),
      nativeHistoryBackup: !shared && !isProviderSharePeer(target) && !opts[LOCAL_AGENT_CLIENT],
      recoverSharedReconnect: shared && target === input.deviceId,
      canRecoverAuthorization: () => canRecoverAuthorization?.() ?? false,
      reconnectAuthorization: (isCurrent, options) => reconnectAuthorization?.(isCurrent, options) ?? Promise.resolve(),
      onTaskGrantRenewable: (renewable) => { grantRenewable = renewable; },
      readImageDeliveryEpoch: deps.readImageDeliveryEpoch,
      attachmentPreservation: deps.attachmentPreservation,
      attachmentStorageRoots: deps.attachmentStorageRoots,
      ...(deps.ensureWorktreeReady ? { ensureWorktreeReady: deps.ensureWorktreeReady } : {}),
      ...(deps.backgroundContinuation
        ? {
            backgroundContinuation: {
              dispatch: async (req) => {
                const targetContinuation = deps.backgroundContinuation?.();
                if (!targetContinuation) return { ok: false };
                return targetContinuation.dispatch(req);
              },
              cancelQueued: (sid, cid) => deps.backgroundContinuation?.()?.cancelQueued?.(sid, cid) ?? false,
            },
            ...(deps.backgroundCommandWork
              ? {
                  backgroundCommandWork: (sid: string, reporterId: string, working: boolean) =>
                    deps.backgroundCommandWork?.(sid, reporterId, working),
                }
              : {}),
          }
        : {}),
      ...(deps.onRemotePluginEngineReset
        ? { onRemotePluginEngineReset: (sid: string) => deps.onRemotePluginEngineReset?.(sid) }
        : {}),
      invoke: poller.invoke,
      poller,
      pool: poolFor(target),
      rgPath: deps.rgPath(),
      codexPath: () => deps.codexPath?.(),
      ...(target !== input.deviceId
        || (!handoffPlacement && (opts[LOCAL_AGENT_CLIENT]?.groupAssigned
          || (!pluginEngine && sessionId && deps.isGroupAssigned?.(sessionId))))
        ? { groupAssigned: true } : {}),
      ...(groupSwitch && sessionId
        ? {
            groupSwitch: {
              ...(switchToken ? { token: switchToken } : {}),
              ...(handoffPlacement ? { requireToken: true as const } : {}),
              offer: (token: string) => groupSwitch.offer(sessionId, token),
              takeNewRound: () => groupSwitch.takeNewRound?.(sessionId) ?? false,
            },
          }
        : {}),
      ...(webFetch ? { webFetch } : {}),
      ...(shared
        ? {
            credentialConsent: {
              description: deps.sharedProviderCredentialNotice?.() ?? SHARED_PROVIDER_CREDENTIAL_NOTICE,
              // 受邀者在设置里对这个分享选了「信任 {分享者}」：实时读，运行中切换下一步就生效。
              skip: () => deps.skipSharedProviderCredentialConsent?.(input.deviceId) === true,
              ...(sessionId ? { grant: credentialGrantFor(sessionId, input.deviceId) } : {}),
            },
          }
        : {}),
      prepareMcp: async ({ kind, opts: startOpts, vendorOptions }): Promise<PreparedRemoteMcp> => {
        const client = startOpts[LOCAL_AGENT_CLIENT];
        if (client) return {
          servers: new Map([[client.mcpName ?? 'client', { url: client.url, headers: { authorization: `Bearer ${client.token}` } }]]),
          dispose() {},
        };
        const extra = await deps.prepareMcpBridge(deps.mcpProviders(), deps.logger, {
          agentKind: kind,
          sessionId: startOpts.sessionId,
          ...(startOpts.sessionInstanceId ? { sessionInstanceId: startOpts.sessionInstanceId } : {}),
          workingDir: startOpts.workingDir,
          ...(startOpts.makerMemoryScopeKey ? { memoryScopeKey: startOpts.makerMemoryScopeKey } : {}),
          memoryEnabled: startOpts.makerMemoryEnabled === true,
          // V2 teammates (projectContext) use the ordinary task's MCP surface; their policy is a snapshot only.
          ...(isolatedBotProfile(startOpts.botRuntimeProfile)?.mcpPolicy ? { botMcpPolicy: isolatedBotProfile(startOpts.botRuntimeProfile)!.mcpPolicy } : {}),
          vendorOptions,
          mcpCallerKind: 'root',
          mcpCallerAttested: true,
          ...(input.agentKind === 'acp' ? { recordMcpToolResults: true } : {}),
        });
        return {
          servers: mcpTargets(extra),
          dispose: () => extra?.disposeSessionCtx?.(),
          closeSessionInstance: () => extra?.closeSessionInstance?.(),
          ...(extra?.takeMcpToolResult ? { takeMcpToolResult: extra.takeMcpToolResult } : {}),
        };
      },
      capture: ({ kind, opts: startOpts }): ExecutorCaptureHooks | undefined => {
        if (startOpts[LOCAL_AGENT_CLIENT]) return undefined;
        // Codex 自己报告每轮改动；Claude Code、Pi 与插件引擎(acp)的写入由执行器在写之前抓取。
        if (kind === 'codex' || !startOpts.sessionId) return undefined;
        const sessionId = startOpts.sessionId;
        const provider = kind;
        return {
          beforeWrite: (targetPath) => deps.captureKnownFileBefore({ sessionId, provider, cwd: startOpts.workingDir, targetPath }),
          noteOpaqueWrite: () => deps.noteOpaqueTurnChange({ sessionId, provider, cwd: startOpts.workingDir }),
        };
      },
      collectProjectFiles: (workingDir) => collectProjectInstructionFiles(workingDir, collect),
      // Codex 经执行环境在本机直接读取项目与上级目录的说明，不必同步。
      collectAncestorFiles: agentKind === 'codex'
        ? undefined
        : (workingDir) => collectAncestorInstructionFiles(workingDir, collect),
      // Codex 建线程时沿上级目录逐级查找 .git 与插件清单：先把有没有报过去，对方不再逐个经设备互联来问。
      ...(agentKind === 'codex' ? { collectAncestorMarkers } : {}),
      collectPersonal: async (kind, projectFiles, agent) => {
        // 与本机引擎同一规则：隔离运行的伙伴按授权挑托管 Skill；V2 伙伴在自己项目里的对话按普通任务，
        // 不套伙伴授权。停用的都不带；个人 Skill 只按停用过滤。
        const disabledSkillPaths = [...(await deps.disabledSkillPaths?.(kind) ?? [])];
        let managedSkills: LocalManagedSkill[] | undefined;
        if (deps.managedSkills) {
          try {
            const taskId = opts.botRuntimeProfile || opts.remoteHostId || opts.reviewMode || opts[LOCAL_AGENT_CLIENT] ? undefined : sessionId;
            managedSkills = resolveAllowedManagedSkills(
              await deps.managedSkills(taskId),
              snapshotManagedSkillGrants(isolatedBot?.skillPolicy),
              disabledSkillPaths,
            ).flatMap((skill) => skill.path ? [{ command: skill.claudeCommandName, dir: path.dirname(skill.path) }] : []);
          } catch (error) {
            // 列不出来时不声明，对方沿用它自己的托管 Skill。
            log.warn('remote agent: managed skills unavailable; the agent computer keeps its own', { error: String(error) });
          }
        }
        return collectPersonalConfig(kind, projectFiles, {
          ...collect,
          ...(isolatedBot ? {} : { disabledSkillPaths }),
          ...(managedSkills ? { managedSkills } : {}),
          ...(managedSkills && agent?.managedSkillDigests ? { agentDigests: agent.managedSkillDigests } : {}),
        });
      },
      collectImports: (imports) => collectInstructionImports(imports, collect),
      isGitRepo,
      ...(deps.extractPdfText ? { extractPdfText: deps.extractPdfText } : {}),
      mapEvent: kind => {
        const map = (deps.mapEvent ?? remoteAgentEventMapper)(kind);
        if (kind !== 'codex' || !sessionId || !initialShareId || initialAccessEpoch === undefined) return map;
        return event => {
          const mapped = map?.(event) ?? event;
          return mapped.type === 'done' && activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending()
            && providerShareAccessEpoch(initialShareId) === initialAccessEpoch
            ? acceptSharedTurnValue(mapped, sessionId, input.deviceId) : mapped;
        };
      },
      newId: randomUUID,
      log: {
        debug: (message, fields) => startupLog.debug(message, fields),
        info: (message, fields) => log.info(message, fields),
        warn: (message, fields) => log.warn(message, fields),
      },
    }).finally(() => {
      offStartupPermission?.();
      offStartupLink?.();
      offStandbyOwner?.();
    }).then(async handle => {
      // Keep cancellation attached until the service finishes its optional early renewal.
      const closePrepared = () => preparedCleanup ??= handle.close({ reason: 'account-boundary' });
      cancelPreparedHandle = () => { void closePrepared().catch(() => undefined); };
      attempt.signal.addEventListener('abort', cancelPreparedHandle, { once: true });
      if (startupAbort.signal.aborted) {
        await closePrepared();
        throw startupAbort.signal.reason;
      }
      return handle;
    }).catch(async (error: unknown) => {
      if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
      if (expiryTimer) clearTimeout(expiryTimer);
      const ownsDirectIdentity = !!sessionId
        && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity;
      if (target !== input.deviceId && shareId && sessionId) {
        if ((opts.resumeSessionId || standbyPlacement) && recoverLostHistoryGrant && !startupAbort.signal.aborted
          && isSharedTaskAuthorizationDenied(error)) {
          const original = parseProviderSharePeer(target);
          if (original?.role === 'host') {
            requireCurrent();
            clearDirectIdentity();
            // M restarted and lost its memory-only grant. Reissue only for the
            // original M through O; never send native history to another peer.
            let reauthorized: Awaited<ReturnType<typeof authorizeSharedTaskExecutor>>;
            try {
              reauthorized = await authorizeSharedTaskExecutor(input.deviceId, sessionId,
                agentKind, opts.model, original.deviceId, false, attempt.signal,
                openingDirectRoute?.reused ? { ...openingDirectRoute, direct: true } : undefined);
            } catch (reauthError) {
              const taskKey = `${shareId}:${sessionId}`;
              if (directTasks.get(taskKey) === openingDirectRoute) directTasks.delete(taskKey);
              registerHistoricalRestoreSwitchRecovery(reauthError);
              throw reauthError;
            }
            if (!reauthorized.direct || reauthorized.target !== target) throw error;
            requireCurrent();
            restartedHistory = true;
            return startAttempt(input, false, attempt, false, !reauthorized.reused);
          }
        }
        const taskKey = `${shareId}:${sessionId}`;
        const failed = directTasks.get(taskKey);
        // A confirmed M startup failure has not dispatched the user's input. Keep
        // its exact grant available to the same input-recovery path used by a
        // running task. O must issue the switch token before this route retires;
        // the native ID still belongs only to M and never goes through fallback.
        if (opts.resumeSessionId && groupSwitch && ownsDirectIdentity && openingDirectRoute && openingDirectGeneration
          && !openingDirectRoute.availability && !cloudAllocation && !startupAbort.signal.aborted
          && confirmedStoppedStartup(error)
          && decideProviderGroupFailure({ ...error.info, message: error.message }, 'start').action === 'switch') {
          requireCurrent();
          // Capture before startup, never recreate it after failure: explicit
          // link close or an owner change during M's startup must stay terminal.
          const authorized = startupAuthorization;
          if (authorized?.()) {
            const pending = registerPendingRemoteStart(sessionId);
            let active = true;
            let timer: ReturnType<typeof setTimeout> | undefined;
            const dispose = () => {
              if (!active) return;
              active = false;
              if (timer) clearTimeout(timer);
              pending.signal.removeEventListener('abort', dispose);
              pending.dispose();
              clearDirectIdentity();
              if (directTasks.get(taskKey) === openingDirectRoute) directTasks.delete(taskKey);
              void releaseFailedDirectAllocation(openingDirectGeneration);
            };
            const isCurrent = () => {
              if (active && !pending.signal.aborted && authorized()) return true;
              dispose();
              return false;
            };
            const recovery: DirectGuestRecovery = {
              ownerRoute: input.deviceId, isCurrent, dispose,
              async requestSwitch() {
                if (!isCurrent()) return undefined;
                const result = await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
                  op: 'direct-switch', sessionId, generation: openingDirectGeneration,
                }]);
                if (!isCurrent()) return undefined;
                const reply = result && typeof result === 'object'
                  ? result as { token?: unknown; generation?: unknown } : null;
                // Older O ignores the request generation. It cannot prove that
                // the token belongs to this failure rather than another open.
                return reply?.generation === openingDirectGeneration && typeof reply.token === 'string' ? reply.token : undefined;
              },
            };
            liveDirectGuestSessions.set(sessionId, { identity: directIdentity,
              ...recovery, captureRecovery: () => isCurrent() ? recovery : null, failedStartCleanup: dispose });
            pending.signal.addEventListener('abort', dispose, { once: true });
            timer = setTimeout(dispose, Math.max(0, Math.min(openingDirectRoute.authorizedUntil - Date.now(),
              wallDeadline - Date.now(), leaseDeadline - performance.now())));
            (timer as { unref?: () => void }).unref?.();
            throw error;
          }
        }
        const retainStandby = openingDirectRoute?.standby
          && (!preparedAdmission || (standbyOpenRequested && !confirmedStoppedStartup(error)));
        clearDirectIdentity();
        if (ownsDirectIdentity && failed?.target === target && failed.generation === openingDirectGeneration) {
          directTasks.delete(taskKey);
          if (!retainStandby) {
            if (startupAbort.signal.aborted) void releaseFailedDirectAllocation(openingDirectGeneration);
            else await releaseFailedDirectAllocation(openingDirectGeneration);
          }
        }
        if (preparedAdmission && !retainStandby) {
          await abandonPreparedAdmission(preparedAdmission);
        }
        // A native resume ID belongs only to M, including failure after caps.
        if (opts.resumeSessionId || startupAbort.signal.aborted
          || (error instanceof Error && error.message.startsWith('[REMOTE_AGENT_EXPIRED]'))) throw error;
        // M can disappear after caps succeeds. O's established relay path may
        // still reach another group member, so retry that same share route once.
        requireCurrent();
        if (selectedDirectRoute?.availability || selectedDirectRoute?.standby || cloudAllocation) throw error;
        const fallback = await startAttempt(input, true, attempt);
        target = input.deviceId;
        return fallback;
      }
      clearDirectIdentity();
      throw error;
    });
    if (attempt.signal.aborted) {
      if (expiryTimer) clearTimeout(expiryTimer);
      if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
      const ownsIdentity = !!sessionId && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity;
      clearDirectIdentity();
      if (ownsIdentity && shareId && sessionId && directTasks.get(shareId + ':' + sessionId) === openingDirectRoute) {
        directTasks.delete(shareId + ':' + sessionId);
        void releaseFailedDirectAllocation(openingDirectGeneration);
      }
      await (preparedCleanup ?? handle.close({ reason: 'account-boundary' }));
      throw attempt.signal.reason;
    }
    // The recursive attempt already owns its lease and lifecycle. Wrapping it
    // again would install a second set of status/renewal timers from this attempt.
    if (restartedHistory) return handle;
    if (shareId && sessionId && target !== input.deviceId) {
      const taskKey = `${shareId}:${sessionId}`;
      const targetDeviceId = parseProviderSharePeer(target)?.deviceId;
      const reportOwner = activeOwnerScopeKey();
      const reportEpoch = providerShareAccessEpoch(shareId);
      const reportCloseEpoch = getRemoteLinkCloseEpoch(input.deviceId);
      const reportPeerCloseEpoch = initialOwnerPeer ? getRemoteLinkCloseEpoch(initialOwnerPeer) : undefined;
      let statusGeneration = openingDirectGeneration;
      const makeStatusBatch = () => registerStatusBatch(input.deviceId, JSON.stringify([reportOwner, reportEpoch]), sessionId, {
          read: () => handle.isTurnRunning?.() === true,
          generation: () => statusGeneration,
          current: () => activeOwnerScopeKey() === reportOwner && providerShareAccessEpoch(shareId) === reportEpoch
            && getRemoteLinkCloseEpoch(input.deviceId) === reportCloseEpoch
            && (!initialOwnerPeer || getRemoteLinkCloseEpoch(initialOwnerPeer) === reportPeerCloseEpoch),
        });
      let statusBatch = openingDirectRoute?.directStatusBatch && !openingDirectRoute.availability ? makeStatusBatch() : undefined;
      const report = (running: boolean) => {
        if (openingDirectRoute?.standby && directTasks.get(taskKey)?.standby !== false) return;
        if (statusBatch) { statusBatch.report(running); return; }
        if (openingDirectRoute?.availability && statusGeneration) {
          void reportShareAvailabilityStatus(shareId, sessionId, statusGeneration, running).catch(() => undefined);
          return;
        }
        void remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
          op: 'direct-status', sessionId, running,
        }]).catch(() => undefined);
      };
      const statusTimer = statusBatch ? undefined : setInterval(() => report(handle.isTurnRunning?.() === true), 30_000);
      statusTimer?.unref?.();
      const updateStatusGrant = (generation: string | undefined, canBatch: boolean) => {
        statusGeneration = generation;
        if (!statusBatch && canBatch && !openingDirectRoute?.availability) {
          statusBatch = makeStatusBatch();
          if (statusTimer) clearInterval(statusTimer);
        }
      };
      let authorizedUntil = openingDirectRoute?.authorizedUntil ?? Date.now();
      let authorizedAccessEpoch = initialAccessEpoch ?? providerShareAccessEpoch(shareId);
      const permissionCurrent = () => (openingDirectRoute?.standby
        ? findReceivedShareForExecution(shareId, { existingLease: true })
        : findReceivedShare(shareId, { existingLease: true }))?.status === 'active'
        && providerShareAccessEpoch(shareId) === authorizedAccessEpoch && activeOwnerScopeKey() === ownerScope && !isAppSessionBoundaryPending();
      let offPermissionChange = () => {};
      // The same monotonic budget has been active throughout local preparation and M startup.
      let nextRenewAt = openingDirectRoute?.renewAt ?? Date.now();
      // The proxy's model snapshot can lag behind a successful setModel RPC.
      let authorizedModel = handle.model;
      let changingModel = false;
      let renewing = false;
      let stopped = false;
      const clearLiveTarget = trackLiveSharedTaskTarget(sessionId, input.deviceId, target,
        () => !stopped && permissionCurrent() && Date.now() < Math.min(authorizedUntil, wallDeadline) && performance.now() < leaseDeadline);
      let awaitingTurnEnd = false;
      let authorizationTurn = Promise.resolve();
      const serializeAuthorization = <T>(work: () => Promise<T>): Promise<T> => {
        const result = authorizationTurn.then(work);
        authorizationTurn = result.then(() => undefined, () => undefined);
        return result;
      };
      const applyAuthorization = async (model: string, isCurrent: () => boolean = () => true): Promise<void> => {
        assertLeaseAlive();
        if (stopped || !isCurrent() || performance.now() >= leaseDeadline || !targetDeviceId || !deps.renewSharedProviderLink) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared executor authorization cannot be renewed');
        }
        const allocationStartedAt = Date.now();
        const allocationStartedMonotonic = performance.now();
        const allocationAccessEpoch = providerShareAccessEpoch(shareId);
        const requestedLinkedExecutor = !selectedDirectRoute?.availability && hasLinkedProviderShareGuest(shareId);
        const value = selectedDirectRoute?.availability
          ? await allocateShareAvailability(shareId, sessionId, agentKind, model)
          : await remoteAgentInvoker(input.deviceId, deps.remoteInvoke)([{
            op: 'allocate', agentKind: agentKind, model, sessionId,
            preferredExecutorDeviceId: targetDeviceId,
            ...(requestedLinkedExecutor ? { linkedShareExecutor: true as const } : {}),
          }]);
        const row = value && typeof value === 'object'
          ? value as { deviceId?: unknown; generation?: unknown; standby?: unknown; directStatusBatch?: unknown; linkedShareExecutor?: unknown } : null;
        if (row?.deviceId !== targetDeviceId) {
          directTasks.delete(taskKey);
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] current shared executor cannot accept this model');
        }
        const releaseStoppedGrant = async (): Promise<never> => {
          const generation = typeof row.generation === 'string' && DIRECT_GRANT_ID.test(row.generation) ? row.generation : undefined;
          await releaseFailedDirectAllocation(generation);
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task has closed');
        };
        if (stopped || !isCurrent() || performance.now() >= leaseDeadline
          || providerShareAccessEpoch(shareId) !== allocationAccessEpoch) return releaseStoppedGrant();
        const nextLeaseDeadline = sharedTaskLeaseDeadline(value, allocationStartedMonotonic) ?? allocationStartedMonotonic + 30 * 60_000;
        if (row.linkedShareExecutor === true) {
          noteLinkedProviderShareExecutor(shareId, targetDeviceId,
            allocationStartedAt + Math.max(0, nextLeaseDeadline - allocationStartedMonotonic));
        }
        try { await deps.renewSharedProviderLink(target); }
        catch (error) {
          if (stopped || !isCurrent() || performance.now() >= leaseDeadline) return releaseStoppedGrant();
          throw error;
        }
        if (stopped || !isCurrent() || performance.now() >= leaseDeadline
          || providerShareAccessEpoch(shareId) !== allocationAccessEpoch) return releaseStoppedGrant();
        const generation = typeof row.generation === 'string' && DIRECT_GRANT_ID.test(row.generation) ? row.generation : undefined;
        updateStatusGrant(generation, row.directStatusBatch === true);
        directTasks.set(taskKey, { target, agentKind: agentKind, model, availability: selectedDirectRoute?.availability, standby: false,
          directStatusBatch: row.directStatusBatch === true,
          ...(row.linkedShareExecutor === true ? { linkedShareExecutor: true } : {}),
          ...(requestedLinkedExecutor ? { linkedShareExecutorRequested: true } : {}),
          accessEpoch: allocationAccessEpoch,
          until: allocationStartedAt + 25 * 60_000,
          authorizedUntil: allocationStartedAt + 29 * 60_000,
          leaseDeadline: nextLeaseDeadline,
          wallDeadline: allocationStartedAt + nextLeaseDeadline - allocationStartedMonotonic,
          renewAt: allocationStartedAt + Math.min(20 * 60_000, (nextLeaseDeadline - allocationStartedMonotonic) * 2 / 3),
          ...(generation ? { generation } : {}) });
        authorizedUntil = allocationStartedAt + 29 * 60_000;
        authorizedAccessEpoch = allocationAccessEpoch;
        leaseDeadline = nextLeaseDeadline;
        wallDeadline = allocationStartedAt + nextLeaseDeadline - allocationStartedMonotonic;
        const share = findReceivedShare(shareId);
        if (row.standby === true && share?.status === 'active' && initialOwnerCloseEpoch !== undefined) {
          rememberStandbySource({ scope: ownerScope, shareId, memberId: share.memberId, ownerDeviceId: share.hostDeviceId,
            accessEpoch: allocationAccessEpoch, target, closeEpoch: getRemoteLinkCloseEpoch(target), ownerCloseEpoch: initialOwnerCloseEpoch,
            sourceSessionId: sessionId, agentKind: agentKind, model, leaseDeadline, wallDeadline });
        }
        rememberSharedTaskAuthorization(input.deviceId, sessionId, agentKind, model,
          { ...directTasks.get(taskKey)!, direct: true });
        armLeaseExpiry();
        nextRenewAt = directTasks.get(taskKey)!.renewAt;
        if (permissionCurrent()) reusedHistory = false;
      };
      // Poll recovery can run while send is waiting for its RPC result. Serialize
      // grants separately from sends, or renewal would stall behind that request.
      let grantTurn = Promise.resolve();
      const serializeGrant = (work: () => Promise<void>): Promise<void> => {
        const result = grantTurn.then(work);
        grantTurn = result.catch(() => undefined);
        return result;
      };
      const authorizeCurrentExecutor = (model: string, isCurrent?: () => boolean): Promise<void> =>
        serializeGrant(() => applyAuthorization(model, isCurrent));
      const restoreHistoricalExecutor = (isCurrent: () => boolean): Promise<void> => serializeGrant(async () => {
        assertLeaseAlive();
        const previous = directTasks.get(taskKey);
        if (stopped || !isCurrent() || !previous || previous.target !== target || !targetDeviceId
          || liveDirectGuestSessions.get(sessionId)?.identity !== directIdentity) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] original shared executor authorization is no longer retained');
        }
        // Restoring a live history handle has the same original window as
        // reopening it. Only an explicit renewal/model change may replace it.
        const restored = await authorizeSharedTaskExecutor(input.deviceId, sessionId,
          agentKind, authorizedModel, targetDeviceId, false, attempt.signal, { ...previous, direct: true });
        if (stopped || !isCurrent() || directTasks.get(taskKey) !== previous
          || liveDirectGuestSessions.get(sessionId)?.identity !== directIdentity) {
          await releaseFailedDirectAllocation(restored.generation);
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task has closed');
        }
        directTasks.set(taskKey, { ...previous, ...restored, standby: false, generation: restored.generation });
        updateStatusGrant(restored.generation, restored.directStatusBatch === true);
        authorizedUntil = Math.min(authorizedUntil, restored.authorizedUntil ?? authorizedUntil);
        leaseDeadline = Math.min(leaseDeadline, restored.leaseDeadline ?? leaseDeadline);
        wallDeadline = Math.min(wallDeadline, restored.wallDeadline ?? wallDeadline);
        nextRenewAt = Math.min(nextRenewAt, restored.renewAt ?? nextRenewAt);
        armLeaseExpiry();
      });
      // setModel already owns the grant for its new model until its RPC settles.
      // An outage callback must not replace that grant with the previous model.
      const confirmExistingExecutor = async (isCurrent: () => boolean, force = false): Promise<void> => {
        assertLeaseAlive();
        if (stopped || !isCurrent() || Date.now() >= authorizedUntil || performance.now() >= leaseDeadline) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
        }
        // caps is a generic capability read and never proves this task's grant
        // still exists. Do not turn an unrelated caps failure into a fresh
        // 30-minute authorization. A task-scoped open denial asks for force.
        if (force) {
          if (reusedHistory) await restoreHistoricalExecutor(isCurrent);
          else await authorizeCurrentExecutor(authorizedModel, isCurrent);
        }
        else await RemoteAgentRunClient.caps(remoteAgentInvoker(target, deps.remoteInvoke));
        if (stopped || !isCurrent() || Date.now() >= authorizedUntil || performance.now() >= leaseDeadline) {
          throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has expired');
        }
      };
      reconnectAuthorization = (isCurrent, options) => changingModel ? Promise.resolve()
        : confirmExistingExecutor(() => !changingModel && isCurrent(), options?.force === true);
      canRecoverAuthorization = () => !stopped && !changingModel
        && Date.now() < authorizedUntil && performance.now() < leaseDeadline
        && findReceivedShareForExecution(shareId, { existingLease: true })?.status === 'active';
      const direct = liveDirectGuestSessions.get(sessionId);
      if (direct?.identity === directIdentity) direct.captureRecovery = () => {
        const isCurrent = captureSharedTaskAuthorizationCheck(input.deviceId, sessionId,
          agentKind, authorizedModel, target);
        return isCurrent ? { ownerRoute: direct.ownerRoute, isCurrent, requestSwitch: async () => {
          if (!isCurrent()) return undefined;
          const token = await direct.requestSwitch();
          return isCurrent() ? token : undefined;
        } } : null;
      };
      if (direct?.identity === directIdentity) direct.probeReconnect = (isCurrent = () => true) => serializeAuthorization(async () => {
        const isRetryableProbeError = (err: unknown): boolean => {
          const message = err instanceof Error ? err.message : String(err);
          return !stopped && (
            isRetryableLinkError(err)
            || remoteAgentErrorFrom(err).code === 'REMOTE_AGENT_UNAVAILABLE'
            || /\[SHARED_TASK_RECOVERY_(?:offline|timeout|relay)\]/.test(message)
          );
        };
        try {
          await confirmExistingExecutor(isCurrent);
          return stopped || !isCurrent() ? 'unavailable' : 'ok';
        } catch (error) {
          const code = (error as { code?: unknown } | null)?.code;
          const reportedCode = remoteAgentErrorFrom(error).code;
          const accessRevoked = code === 'ACCESS_REVOKED' || reportedCode === 'ACCESS_REVOKED';
          if (accessRevoked && canRecoverAuthorization?.() && wasPeerRecentlyRestarted(target)) {
            // Delegated executor M drops its in-memory grant across restart and rejects
            // `caps` with ACCESS_REVOKED until O reissues the task grant for M.
            try {
              await confirmExistingExecutor(isCurrent, true);
              return stopped || !isCurrent() ? 'unavailable' : 'ok';
            } catch (reauthError) {
              if (isRetryableProbeError(reauthError)) return 'offline';
              notePeerRestartAuthorized(target);
              return 'unavailable';
            }
          }
          return isRetryableProbeError(error) ? 'offline' : 'unavailable';
        }
      });
      const canRenew = () => {
        if (!reusedHistory) return true;
        const owner = openingDirectRoute?.standby ? findReceivedShare(shareId) : null;
        return owner?.status === 'active' && (owner.hostDeviceOnline ?? owner.hostOnline);
      };
      const renew = () => {
        if (!grantRenewable || !canRenew() || changingModel || renewing || Date.now() < nextRenewAt) return;
        renewing = true;
        // A send can remain pending through prompt preparation/compaction. It
        // must not hold renewal behind the send queue until the lease expires.
        // Use the existing grant queue, checking the model transition again when
        // our turn arrives so an in-flight setModel keeps its new model grant.
        void serializeGrant(async () => {
          if (stopped || changingModel || !grantRenewable || !canRenew() || Date.now() < nextRenewAt) return;
          await applyAuthorization(authorizedModel);
        }).catch((error: unknown) => {
          log.warn('shared provider direct authorization renewal failed', { error: String(error) });
        }).finally(() => {
          renewing = false;
          // After a failed renewal, retry while the existing 30-minute lease is still alive.
          if (nextRenewAt <= Date.now()) nextRenewAt = Date.now() + RENEWAL_TICK_MS;
        });
      };
      let renewTimer: ReturnType<typeof setTimeout> | undefined;
      if (deps.renewSharedProviderLink) {
        const tick = () => {
          renew();
          renewTimer = setTimeout(tick, RENEWAL_TICK_MS);
          renewTimer.unref?.();
        };
        const phase = statusBatch || openingDirectRoute?.standby
          ? Math.min(nextRenewAt - Date.now(), createHash('sha256').update(sessionId).digest().readUInt32BE(0) % RENEWAL_TICK_MS)
          : RENEWAL_TICK_MS;
        renewTimer = setTimeout(tick, Math.max(1, phase));
        renewTimer.unref?.();
      }
      if (handle.setModel) {
        const setModel = handle.setModel.bind(handle);
        handle.setModel = (model, options) => serializeAuthorization(async () => {
          assertLeaseAlive();
          const previousModel = authorizedModel;
          if (model === previousModel) return setModel(model, options);
          if (awaitingTurnEnd || handle.isTurnRunning?.() === true || handle.isPreparingUserTurn?.() === true) {
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] wait for the shared task turn to finish before changing models');
          }
          // The executor's lease pins one model. Reauthorize the same M before
          // asking its live Agent to switch, then restore the old model on failure.
          changingModel = true;
          try {
            await authorizeCurrentExecutor(model);
            await setModel(model, options);
            authorizedModel = model;
          } catch (error) {
            if (stopped) throw error;
            // The allocate response can be lost after O has already changed M's
            // lease. Reconfirm A even when B's outcome is ambiguous.
            try {
              await withoutScheduledModelDispatch(async () => {
                await authorizeCurrentExecutor(previousModel);
                await setModel(previousModel, { providerId: null });
              });
            } catch (restoreError) {
              directTasks.delete(taskKey);
              log.warn('shared provider previous model could not be restored', { error: String(restoreError) });
              throw new Error('[REMOTE_AGENT_UNAVAILABLE] previous shared model authorization could not be confirmed');
            }
            throw error;
          } finally {
            changingModel = false;
          }
        });
      }
      const events = handle.events.bind(handle);
      handle.events = () => ({
        async *[Symbol.asyncIterator]() {
          for await (const event of events()) {
            if (event.type === 'done' || (event.type === 'error' && event.data
              && typeof event.data === 'object' && 'isTerminal' in event.data && event.data.isTerminal === true)) {
              awaitingTurnEnd = false;
            }
            yield event;
          }
        },
      });
      const send = handle.send.bind(handle);
      handle.send = (message, options) => serializeAuthorization(async () => {
        if (stopped) throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared task authorization has ended');
        assertLeaseAlive();
        // A failed background renewal must become a visible error before a
        // later turn uses an expired grant on the old executor.
        if (!reusedHistory && Date.now() >= authorizedUntil) await authorizeCurrentExecutor(authorizedModel);
        report(true);
        awaitingTurnEnd = true;
        try { await send(message, options); }
        catch (error) { awaitingTurnEnd = false; throw error; }
        finally { report(handle.isTurnRunning?.() === true); }
      });
      const close = handle.close.bind(handle);
      const stop = () => {
        stopped = true;
        offPermissionChange();
        if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
        clearLiveTarget();
        clearDirectIdentity();
        if (statusTimer) clearInterval(statusTimer);
        if (renewTimer) clearTimeout(renewTimer);
        if (expiryTimer) clearTimeout(expiryTimer);
        if (statusBatch) statusBatch.close();
        else report(false);
      };
      expireLive = () => {
        if (stopped) return;
        if (liveDirectGuestSessions.get(sessionId)?.identity === directIdentity) {
          directTasks.delete(taskKey); forgetSharedTaskAuthorization(input.deviceId, sessionId);
        }
        stop();
        // Local teardown does not wait for the expired remote route to accept close.
        void close({ reason: 'account-boundary' }).catch((error: unknown) => {
          log.warn('shared provider expired task close notification failed', { error: String(error) });
        });
      };
      handle.close = async (options) => {
        if (options?.reason !== 'navigation' && liveDirectGuestSessions.get(sessionId)?.identity === directIdentity) {
          directTasks.delete(taskKey); forgetSharedTaskAuthorization(input.deviceId, sessionId);
        }
        stop(); await close(options);
      };
      if (permissionCurrent() && (!preparedAdmission || authorizedModel !== opts.model)) rememberSharedTaskAuthorization(input.deviceId, sessionId, agentKind, authorizedModel,
        { ...directTasks.get(taskKey)!, direct: true });
      offPermissionChange = onProviderShareReceivedChanged(() => { if (!permissionCurrent()) expireLive?.(); });
      if (!permissionCurrent()) {
        expireLive();
        throw new Error('[REMOTE_AGENT_UNAVAILABLE] shared provider permission changed during startup');
      }
      if (handle.detach) {
        const detach = handle.detach.bind(handle);
        handle.detach = async (options) => { stop(); await detach(options); };
      }
      // Opening a resumed task can take longer than the early-renewal window.
      // Refresh before handing it back if that window has already passed.
      if (!reusedHistory && nextRenewAt <= Date.now()) {
        try { await serializeAuthorization(() => authorizeCurrentExecutor(authorizedModel)); }
        catch (error) {
          if (!stopped && Date.now() < authorizedUntil && performance.now() < leaseDeadline && isRetryableLinkError(error)) {
            nextRenewAt = Date.now() + 60_000;
          } else {
            stop();
            // Renewal can fail with a new "closed" error after cancellation.
            // Preserve the prepared handle's actual cleanup proof, including failure.
            if (attempt.signal.aborted && preparedCleanup) {
              await preparedCleanup;
              throw new AgentStartupResourcesReleasedError(attempt.signal.reason);
            }
            await close().catch(() => undefined);
            throw error;
          }
        }
      }
    }
    // Keep the switch intent across a failed open. O binds the token to this
    // guest and task; release it only after a usable session is returned.
    try {
      if (switchToken && sessionId) {
        if (handoffPlacement) {
          try {
            assertSameOwner();
            await clearAgentNetStandbyPlacement(handoffPlacement, sessionId, assertSameOwner);
          } catch (error) {
            await handle.close({ reason: 'navigation' }).catch(() => undefined);
            throw new Error('[REMOTE_AGENT_UNAVAILABLE] Could not update the shared task location after handoff', { cause: error });
          }
          forgetSharedTaskAuthorization(input.deviceId, sessionId);
        }
        if (groupSwitch?.takeForOpen(sessionId) === switchToken) groupSwitch.release?.(sessionId);
      }
    } finally {
      if (cancelPreparedHandle) attempt.signal.removeEventListener('abort', cancelPreparedHandle);
    }
    if (prepareStandby) void prepareStandby().catch(() => undefined);
    if (preparedCleanup) await preparedCleanup;
    return handle;
  };
  return async (input: StartInput): Promise<AgentSessionHandle> => {
    if (!input.options.sessionId) throw new Error('remote agent sessions require a session id');
    liveDirectGuestSessions.get(input.options.sessionId)?.failedStartCleanup?.();
    const attempt = registerPendingRemoteStart(input.options.sessionId);
    let startup!: Promise<AgentSessionHandle>;
    let rejectCancelled!: (error: unknown) => void;
    const cancelled = new Promise<never>((_, reject) => { rejectCancelled = reject; });
    const onCancel = () => { rejectCancelled(attempt.cancellationError(Promise.resolve().then(() => startup))); };
    attempt.signal.addEventListener('abort', onCancel, { once: true });
    try {
      startup = startAttempt(input, false, attempt).then(async handle => {
        if (attempt.signal.aborted) {
          await handle.close({ reason: 'account-boundary' });
          throw new AgentStartupResourcesReleasedError(attempt.signal.reason);
        }
        return handle;
      }, error => {
        // Before the remote starter (or after awaited handle teardown), the
        // attempt's own abort reason carries no remaining local resources.
        if (attempt.signal.aborted && error === attempt.signal.reason) throw new AgentStartupResourcesReleasedError(error);
        throw error;
      });
      return await Promise.race([startup, cancelled]);
    } catch (error) {
      // M proved that it never started a process or has stopped it, and
      // startRemote has finished G's local cleanup. Preserve that evidence as
      // a local class so Maker releases this attempt's guards before reopening.
      if (confirmedStoppedStartup(error) || error instanceof ProviderGroupUsageLimitError) {
        throw new AgentStartupStoppedError(error);
      }
      throw error;
    } finally {
      attempt.signal.removeEventListener('abort', onCancel);
      attempt.dispose();
    }
  };
}

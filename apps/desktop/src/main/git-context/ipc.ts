import type { TaskArchiveSnapshot } from '@cindy/maker-shared/ghost-card-task-archive';
import { getSharedGhCliTokenSource } from './ghCliTokenSource.js';
import { readGithubTokenDetailed } from './githubToken.desktop.js';
import { glabCliTokenSource } from './glabCliTokenSource';
import { createGitlabTokenChain, gitlabPluginToken } from './gitlabTokenChain';
import { getGhostSetupChangeBus } from '../cindy-brain/ghostSetupChangeBus.js';
import { createPluginLogicalIdentity, pluginInstallStoragePart, pluginNewInstallRelId } from '../../shared/pluginIdentity.js';
import {
  activeOwnerScopeKey,
  getActiveDataOwnerPushStamp,
  isAppSessionBoundaryPending,
  onAppSessionInvalidated,
} from '../appSessionState.js';
import type { DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { GITHUB_READ_CHANNEL } from '../../shared/githubReadInvoke.js';
import { fetchGitlabMrStatus } from './gitlabPrSummary';
import { outboundFetch } from '../maker-host/outbound-fetch.desktop';
import { setGithubReadRuntime } from './githubReadRuntime';
import { handleGithubReadInvoke } from './githubToolRouting';
import { manageSessionPrs } from './manageSessionPrs';
/**
 * git-context IPC 装配层 — 单例组装 + handler 注册 + renderer 广播。
 *
 * Channels(invoke):
 *   git-context:get             (workdir) → GitContextSnapshot
 *   git-context:get-for-session ({sessionId,workingDir,worktreePath,remoteHostId}) → SessionGitDirResult
 *   git-context:watch           (workdir) → void(开始监听 HEAD,refcount)
 *   git-context:unwatch       (workdir) → void
 *   git-context:pr-refs:list  (sessionId) → SessionPrRef[]
 *   git-context:pr-status     (queries[]) → PrStatusResult[]
 *
 * Channels(push,main → all windows):
 *   git-context:changed           { workdir, head }
 *   git-context:pr-refs-changed   { sessionId }
 *   git-context:pr-status-changed PrStatusResult (metadata stripped)
 *
 * GitHub token 只用本地 gh CLI 登录态(`gh auth token`,零配置)——agent 干活
 * 本来就靠 gh,凭证天然就有;拿不到时按原因降级 gh-missing / gh-not-logged-in,
 * 徽标点击打开内置 gh 安装和设备码登录。不做 app 级 PAT 绑定。
 */

import { app, BrowserWindow, ipcMain } from 'electron';
import { isScopedPeer } from '@cindy/device-link';
import { getDeviceId } from '../authManager';
import { schedulePrTriggers, type Schedule } from '@cindy/maker-scheduler';
import { GithubClient } from '@cindy/github-client';
import { prStatusKey, isPrHost, parseSessionPrUrl, sessionPrUrl } from '@cindy/maker-shared';
import { getScheduleWebhookHost } from '../scheduler-host/webhook/runtime';
import { GITHUB_EVENT_CACHE_TTL_MS, type GithubPrRefresh } from '../scheduler-host/webhook/github';
import { cachedGithubPrHeads, refreshGithubPrEvents } from './githubPrEvents';
import { eq, inArray } from 'drizzle-orm';
import path from 'node:path';
import { realpath } from 'node:fs/promises';
import { getMakerIfReady } from '../maker-host/index.js';

import { createLogger } from '../logger.js';
import { getCurrentDbClientSnapshot, getCurrentDbClientUserId, getDbClient } from '../localDb/client/current';
import { sessions } from '../localDb/schema.js';
import {
  createGithubReadService,
  githubGraphqlRaw,
  githubReadScope,
  githubStatusFetch,
  githubTransport,
  resolveGithubItem,
  shouldPreferGithubRest,
} from './githubReadHost';
import type { GithubReadService } from './githubReadService';
import type { GithubReadMethod } from '@cindy/maker-shared';
import { optionalNullableString, requireString, throwIpcError } from '../utils/ipcValidate';
import { registerGithubSetupIpc } from './githubSetupIpc.js';
import { GitContextService } from './GitContextService.js';
import {
  findLiveLinkedWorktreeLive,
  getSessionGitTelemetryCandidateLive,
  resolveSessionGitDirLive,
} from './sessionDirResolver.js';
import {
  readSshDraftGitHead,
  resolveAuthoritativeSessionGitTarget,
  resolveReadyRemoteGitHost,
  resolveRemoteSessionGitDir,
} from './remoteSessionDirResolver.js';
import { findSshDraftProjectRows } from './sshDraftProjectLookup.js';
import { ensureRemoteHostReady, getRemoteSshPool } from '../remote-ssh/index.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import * as worktreeStore from '../worktree/worktreeStore.js';
import {
  ensurePrRefsBackfill,
  listAllPrRefs,
  listGithubPrSessions,
  listPrRefs,
  managePrRefs,
  setPrRefsChangedListener,
} from './prRefsStore.js';
import {
  createPrStatusBroadcastGate,
  filterPrStatusQueriesForRefs,
  PrStatusService,
  withoutPrMetadata,
  type PrStatusQuery,
  type PrStatusResult,
  type PrRemoteState,
} from './prStatusService.js';

import {
  fetchPrRemoteBatchWithFallback,
  fetchPrRemoteRest,
  fetchPrRemoteWithFallback,
} from './prSummary';
import { changesBetween, PrFollowWatch } from './prFollowWatch';
import { PrMergedAutoSync } from './prMergedAutoSync.js';
import { tryFastForwardDefaultBranchAfterMerge } from '../worktree/branchSync.js';
import { isExistingDirectory } from '../worktree/existingDirectory.js';
import { gitExec } from '../worktree/gitExec.js';
import { getSchedulerIfInitialized, getScheduleStorageIfInitialized } from '../scheduler-host/index.desktop.js';
import {
  isSessionInTurn,
  isSessionTurnPendingCompletion,
  onSessionDispatchIdle,
} from '../maker-ipc/register.js';

const gitlabSetupSubscriptions: Array<() => void> = [];
const log = createLogger('git-context/ipc');

export const GIT_CONTEXT_INVOKE = {
  GET: 'git-context:get',
  GET_FOR_SESSION: 'git-context:get-for-session',
  GET_FOR_SSH_DRAFT: 'git-context:get-for-ssh-draft',
  FIND_LINKED_WORKTREE: 'git-context:find-linked-worktree',
  WATCH: 'git-context:watch',
  UNWATCH: 'git-context:unwatch',
  PR_REFS_LIST: 'git-context:pr-refs:list',
  PR_REFS_LIST_ALL: 'git-context:pr-refs:list-all',
  PR_REFS_MANAGE: 'git-context:pr-refs:manage',
  PR_STATUS: 'git-context:pr-status',
} as const;

export const GIT_CONTEXT_PUSH = {
  CHANGED: 'git-context:changed',
  PR_REFS_CHANGED: 'git-context:pr-refs-changed',
  PR_STATUS_CHANGED: 'git-context:pr-status-changed',
} as const;

function broadcastToAllWindows(
  channel: string,
  payload: unknown,
  ownerStamp?: DataOwnerPushStamp,
): void {
  for (const win of BrowserWindow.getAllWindows()) {
    if (win.isDestroyed()) continue;
    try {
      if (ownerStamp !== undefined) win.webContents.send(channel, payload, ownerStamp);
      else win.webContents.send(channel, payload);
    } catch (e) {
      log.warn(`broadcast failed: ${String(e)}`);
    }
  }
}

async function readGithubToken() {
  return readGithubTokenDetailed();
}

const ADAPTIVE_LOW_QUOTA_TTL_MS = 5 * 60_000;
const ADAPTIVE_CRITICAL_QUOTA_TTL_MS = 15 * 60_000;

async function fetchPrRemote(token: string, q: PrStatusQuery): Promise<PrRemoteState> {
  // fetchImpl:api.github.com 是境外端点,走吃系统代理的通道(见 maker-host/outbound-fetch)。
  const client = new GithubClient({
    token,
    owner: q.owner,
    repo: q.repo,
    fetchImpl: githubStatusFetch(token),
  });
  return fetchPrRemoteWithFallback(client, q, {
    log,
    shouldPreferRest: () => shouldPreferGithubRest(token),
  });
}

async function fetchPrRemoteBatch(token: string, queries: readonly PrStatusQuery[]) {
  const fetchImpl = githubStatusFetch(token);
  return fetchPrRemoteBatchWithFallback(queries, {
    executeGraphql: (query, variables) => githubGraphqlRaw(token, query, variables),
    fetchRest: (q) =>
      fetchPrRemoteRest(
        new GithubClient({ token, owner: q.owner, repo: q.repo, fetchImpl }),
        q,
      ),
    shouldPreferRest: () => shouldPreferGithubRest(token),
    log,
  });
}

let gitContextService: GitContextService | null = null;
let prStatusService: PrStatusService | null = null;
let githubReadService: GithubReadService | null = null;
// The runner restores the input queue before checking it. The watch only
// parks a wakeup on an actual turn, whose completion can wake it immediately.
const isPrWatchTargetInTurn = (sessionId: string) =>
  isSessionInTurn(sessionId) || isSessionTurnPendingCompletion(sessionId);
const prWatchAutoRunAllowed = () => {
  const scheduler = getSchedulerIfInitialized();
  return scheduler?.isPassive() === false && !scheduler.isStopping();
};
/** Runs the schedules that follow a PR as soon as a status refresh sees that PR change. */
const prFollowWatch = new PrFollowWatch({
  // A passive instance (dev beside a release build on the same data) never starts runs by itself,
  // and a stopping scheduler (app quit / account switch) must not take status events as new runs.
  autoRunAllowed: prWatchAutoRunAllowed,
  listActive: async () => (await getSchedulerIfInitialized()?.list({ status: 'active' })) ?? [],
  hasSuccessfulPrRunSince: async (id, since) => (await getScheduleStorageIfInitialized()?.hasSuccessfulPrRunSince(id, since)) ?? false,
  lastSuccessfulMrObservation: async id => (await getScheduleStorageIfInitialized()?.lastSuccessfulMrObservation(id)) ?? null,
  inflight: (id) => getSchedulerIfInitialized()?.getInflightCount(id) ?? 0,
  hasCapacity: (schedule) => {
    const scheduler = getSchedulerIfInitialized();
    if (!scheduler) return false;
    return schedule?.preRunHook?.command?.trim()
      ? scheduler.hasFreePrecheckSlot()
      : scheduler.hasFreeSlot();
  },
  isSessionBusy: isPrWatchTargetInTurn,
  refreshSiblingOpenPrs: async ({ owner, repo, mergedNumber }) => {
    const service = prStatusService;
    if (!service) return;
    const scope = await githubReadScope();
    const active = (await getSchedulerIfInitialized()?.list({ status: 'active' })) ?? [];
    const ownerLower = owner.toLowerCase();
    const repoLower = repo.toLowerCase();
    const seen = new Set<number>();
    const queries: PrStatusQuery[] = [];
    for (const s of active) {
      for (const rule of schedulePrTriggers(s)) {
        const ref = parseSessionPrUrl(rule.url);
        if (!ref || ref.provider !== 'github') continue;
        if (ref.owner.toLowerCase() !== ownerLower || ref.repo.toLowerCase() !== repoLower) continue;
        if (ref.prNumber === mergedNumber || seen.has(ref.prNumber)) continue;
        seen.add(ref.prNumber);
        queries.push({ provider: 'github', owner: ref.owner, repo: ref.repo, prNumber: ref.prNumber });
      }
    }
    if (queries.length === 0) return;
    log.info('pr follow watch: refreshing sibling open PRs after base merge', {
      repo: `${owner}/${repo}`,
      mergedNumber,
      siblingCount: queries.length,
    });
    for (let offset = 0; offset < queries.length; offset += PR_STATUS_BATCH) {
      if (scope !== await githubReadScope() || prStatusService !== service || !prWatchAutoRunAllowed()) return;
      await service.getStatuses(queries.slice(offset, offset + PR_STATUS_BATCH), {
        waitForFresh: true, refresh: true,
      });
    }
  },
  runNow: async (id, trigger, expectedSchedule, mrObservation) => {
    const scheduler = getSchedulerIfInitialized();
    if (!scheduler) return null;
    // PrFollowWatch owns the single pending doorbell for every watched schedule (both
    // explicit prTrigger and legacy hook URLs), so busy deferrals must not clobber nextFireAt.
    return scheduler.runNow(id, { trigger, mrObservation, expectedSchedule, deferToCaller: true });
  },
  log,
});

/** Resolve unique local repository roots linked to sessions referencing a PR. */
async function findLocalBaseReposForPr(query: PrStatusQuery): Promise<string[]> {
  if (getCurrentDbClientUserId() === null) return [];
  const targetKey = prStatusKey(query);
  const allRefs = await listAllPrRefs();
  const matchingSessionIds = [
    ...new Set(
      allRefs
        .filter((ref) => prStatusKey(ref) === targetKey)
        .map((ref) => ref.sessionId),
    ),
  ];
  if (matchingSessionIds.length === 0) return [];
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      id: sessions.id,
      workingDir: sessions.workingDir,
      remoteHostId: sessions.remoteHostId,
    })
    .from(sessions)
    .where(inArray(sessions.id, matchingSessionIds));
  const repos = new Set<string>();
  for (const row of rows) {
    if (row.remoteHostId) continue;
    const wt = worktreeStore.get(row.id);
    if (wt?.baseRepo && path.isAbsolute(wt.baseRepo)) {
      repos.add(wt.baseRepo);
      continue;
    }
    if (!row.workingDir || !path.isAbsolute(row.workingDir)) continue;
    if (!(await isExistingDirectory(row.workingDir))) continue;
    try {
      const commonDir = (
        await gitExec(
          ['rev-parse', '--path-format=absolute', '--git-common-dir'],
          row.workingDir,
          { timeoutMs: 3_000, repairSafeDirectory: false, extraEnv: { LC_ALL: 'C' } },
        )
      ).stdout.trim();
      if (commonDir) {
        const candidate = path.basename(commonDir) === '.git' ? path.dirname(commonDir) : row.workingDir;
        if (path.isAbsolute(candidate)) repos.add(candidate);
      }
    } catch {
      // Not a local git repo or directory removed; ignore silently.
    }
  }
  return [...repos];
}

/** Auto fast-forwards local default branch when an observed PR transitions to merged. */
const prMergedAutoSync = new PrMergedAutoSync({
  findLocalBaseReposForPr,
  fastForwardDefaultBranch: (repo) => tryFastForwardDefaultBranchAfterMerge(repo, async (checkoutPath) => {
    const maker = getMakerIfReady();
    if (!maker) return false;
    const checkout = await realpath(checkoutPath);
    for (const session of maker.listActiveSessions()) {
      if (session.remoteHostId) continue;
      if (!session.isTurnRunning() && session.listBackgroundTasks().length === 0) continue;
      // A task in a subdirectory still owns the checkout while its turn is running.
      const workDir = await realpath(session.workDir).catch(() => null);
      if (workDir && (workDir === checkout || workDir.startsWith(`${checkout}${path.sep}`))) return true;
    }
    return false;
  }),
  log,
});
/** Re-read current facts before running the existing follow-up gate. No new agent task. */
export async function refreshSchedulePr(url: string, schedule?: Schedule): Promise<number | null> {
  if (!prStatusService) throw new Error('HOST_NOT_READY');
  // GitHub PR or GitLab MR: the same host-qualified identity the status reader and follow watcher use.
  const ref = parseSessionPrUrl(url);
  if (!ref) throw new Error('INVALID_PR_URL');
  const before = prFollowWatch.observedSignature(ref);
  const { url: link, ...query } = ref;
  void link;
  const [result] = await prStatusService.getStatuses([query], { waitForFresh: true, refresh: true });
  if (!result?.ok) {
    // The run history shows this message: say what the user can fix, keep the stable code first.
    const reason = (result as { reason?: unknown } | undefined)?.reason;
    const host = query.host ?? 'this GitLab instance';
    const hint = reason === 'glab-missing'
      ? `no GitLab account for ${host}: glab is not installed and the GitLab plugin has no connection for it`
      : reason === 'glab-not-logged-in'
        ? `no GitLab account for ${host}: glab is not signed in and the GitLab plugin has no connection for it`
        : typeof reason === 'string' ? reason : undefined;
    throw new Error(hint ? `PR_VERIFICATION_FAILED: ${hint}` : 'PR_VERIFICATION_FAILED');
  }
  if (schedule && ref.provider === 'gitlab' && !changesBetween(before, prFollowWatch.observedSignature(ref), ref.provider).length) {
    await prFollowWatch.reconcileInitialMrWork(schedule, result);
  }
  return prMergedAt(result);
}

/** Merge time of a followed PR/MR, read through the shared status cache; null while open or unknown. */
export async function readPrMergedAt(url: string): Promise<number | null> {
  if (!prStatusService) return null;
  const ref = parseSessionPrUrl(url);
  if (!ref) return null;
  const { url: link, ...query } = ref;
  void link;
  const [result] = await prStatusService.getStatuses([query]);
  return prMergedAt(result);
}

/** Zero-network cache-only merge time check for pr-status watch wakeups. */
export async function readCachedPrMergedAt(url: string): Promise<number | null> {
  if (!prStatusService) return null;
  const ref = parseSessionPrUrl(url);
  if (!ref) return null;
  const { url: link, ...query } = ref;
  void link;
  const [result] = await prStatusService.cachedStatuses([query]);
  return prMergedAt(result);
}

function prMergedAt(result: PrStatusResult | undefined): number | null {
  if (!result?.ok || result.status !== 'merged') return null;
  const mergedAt = Date.parse(String(result.metadata?.merged_at ?? ''));
  return Number.isFinite(mergedAt) ? mergedAt : null;
}

export async function githubPrHeads(urls: readonly string[]): Promise<Record<string, string>> {
  if (!prStatusService) throw new Error('HOST_NOT_READY');
  return cachedGithubPrHeads(prStatusService, urls);
}

export async function notifyGithubPrEvents(urls: readonly string[], isCurrent: () => boolean, refresh: GithubPrRefresh): Promise<void> {
  if (!prStatusService) throw new Error('HOST_NOT_READY');
  await refreshGithubPrEvents(prStatusService, prFollowWatch, urls, isCurrent, refresh);
  if (isCurrent()) log.info('github app: refreshed PR statuses', { reason: refresh.reason, count: urls.length, gates: refresh.notify.length });
}

export async function manageGithubPrs(
  sessionId: string,
  args: Record<string, unknown>,
  origin = 'same-account-remote',
  assertCurrent?: () => void,
): Promise<Record<string, unknown>> {
  if (!prStatusService) throw new Error('HOST_NOT_READY');
  return manageSessionPrs(
    sessionId,
    args,
    async (pr) => {
      const [status] = await prStatusService!.getStatuses([pr], { waitForFresh: true });
      if (!status?.ok) throw new Error('PR_VERIFICATION_FAILED');
    },
    origin,
    assertCurrent,
  );
}
export async function readGithub(
  method: GithubReadMethod,
  args: unknown,
): Promise<Record<string, unknown>> {
  if (!githubReadService) throw new Error('HOST_NOT_READY');
  return githubReadService.read(method, args);
}

/** main 启动期注册(bootstrap-electron 调一次)。 */
export function registerGitContextIpc(deps?: { readGitlabPluginToken?: (host: string) => string | null }): void {
  const gitlabTokens = createGitlabTokenChain({
    glab: glabCliTokenSource,
    pluginToken: deps?.readGitlabPluginToken ?? gitlabPluginToken,
    ownerScope: activeOwnerScopeKey,
  });
  gitContextService = new GitContextService({
    onChanged: (snapshot) => broadcastToAllWindows(GIT_CONTEXT_PUSH.CHANGED, snapshot),
  });
  const prStatusBroadcaster = createPrStatusBroadcastGate((status) => {
    if (isAppSessionBoundaryPending()) return;
    const ownerStamp = getActiveDataOwnerPushStamp();
    if (ownerStamp.dataOwnerId === null) return;
    broadcastToAllWindows(GIT_CONTEXT_PUSH.PR_STATUS_CHANGED, status, ownerStamp);
  });
  prStatusService = new PrStatusService({
    readToken: readGithubToken,
    invalidateGithubTokenCache: () => getSharedGhCliTokenSource().invalidate(),
    // Account configured for the instance in the GitLab plugin first, then local glab sign-in.
    readGitlabToken: (host) => gitlabTokens.readTokenDetailed(host),
    fetchGitlab: (token, query) => fetchGitlabMrStatus(token, query, outboundFetch),
    rejectGitlabToken: (host) => gitlabTokens.rejectToken(host),
    invalidateGitlabTokenFailures: () => gitlabTokens.invalidateNegativeCache(),
    scope: githubReadScope,
    fetchPr: fetchPrRemote,
    fetchPrBatch: fetchPrRemoteBatch,
    // The renderer keeps its last value while awaiting fresh counts; no delayed second tick.
    staleTtlMs: 0,
    eventCacheTtlMs: query => query.provider !== 'gitlab' && getScheduleWebhookHost()?.githubEventsHealthy(sessionPrUrl(query))
      ? GITHUB_EVENT_CACHE_TTL_MS : undefined,
    adaptiveCacheTtlMs: (query, scope) => {
      if (query.provider === 'gitlab' || !scope) return undefined;
      const pressure = githubTransport.getCombinedRateLimitPressure(scope);
      if (pressure === 'critical' || pressure === 'exhausted') return ADAPTIVE_CRITICAL_QUOTA_TTL_MS;
      if (pressure === 'low') return ADAPTIVE_LOW_QUOTA_TTL_MS;
      return undefined;
    },
    onInvalidated: () => {
      prFollowWatch.reset();
      prMergedAutoSync.reset();
      prStatusBroadcaster.reset();
    },
    onObserved: (query, result) => {
      prFollowWatch.observe(query, result);
      prMergedAutoSync.observe(query, result);
      prStatusBroadcaster.observe(query, result);
    },
  });
  gitlabSetupSubscriptions.push(
    onAppSessionInvalidated(() => {
      prStatusService?.invalidate();
      githubTransport.invalidate();
    }),
    onSessionDispatchIdle((sessionId) => {
      // Defer one tick so sessionEventDelivery's synchronous onExternalTurnSettled() drains
      // any queued user turn first; only wake deferred PR follow-ups when truly idle.
      setImmediate(() => {
        if (!prStatusService) return;
        if (!isPrWatchTargetInTurn(sessionId)) {
          prFollowWatch.notifySessionIdle(sessionId);
        }
      });
    }),
  );
  const gitlabId = 'cindy-gitlab';
  const namespacedId = pluginInstallStoragePart(pluginNewInstallRelId(createPluginLogicalIdentity(null, gitlabId)));
  for (const id of new Set([gitlabId, namespacedId])) {
    gitlabSetupSubscriptions.push(getGhostSetupChangeBus().subscribe(id, event => {
      if (event.source !== 'connection' && event.source !== 'manifest') return;
      gitlabTokens.invalidateNegativeCache();
      prStatusService?.invalidate();
    }));
  }
  app.on('browser-window-focus', () => {
    prStatusService?.invalidateGitlabAuthFailures();
    prStatusService?.invalidateGithubAuthFailures();
  });
  githubReadService = createGithubReadService(prStatusService);
  setGithubReadRuntime({
    read: readGithub,
    manage: manageGithubPrs,
    find: (args, remote) => listGithubPrSessions(args, getDeviceId(), remote),
  });
  registerGithubSetupIpc(() => {
    prStatusService?.invalidate();
    githubTransport.invalidate();
  });
  // 自动化「指定 PR 或 Issue」：识别编号是 PR 还是 Issue（仅本机窗口）。
  ipcMain.handle('git-context:github-item:resolve', async (event, repository: unknown, number: unknown) => {
    assertTrustedAppRendererEvent(event);
    if (typeof repository !== 'string' || typeof number !== 'number') throwIpcError('INVALID_PARAMS', 'repository and number are required');
    return resolveGithubItem(repository, number);
  });
  ipcMain.handle(GITHUB_READ_CHANNEL, async (event, payload: unknown) => {
    const remote = getDeviceLinkInvokeContext();
    if (!remote) assertTrustedAppRendererEvent(event);
    const source = remote
      ? (remote.sharedTask || isScopedPeer(remote.controllerDeviceId) ? 'scoped' : 'same-account')
      : 'local';
    const owner = getCurrentDbClientSnapshot();
    return handleGithubReadInvoke(payload, source, () => {
      if (!owner || isAppSessionBoundaryPending() || owner !== getCurrentDbClientSnapshot())
        throwIpcError('PERMISSION_DENIED', 'Account changed');
    }, remote?.assertGithubPluginWriteAccess);
  });
  setPrRefsChangedListener((sessionId) => {
    broadcastToAllWindows(GIT_CONTEXT_PUSH.PR_REFS_CHANGED, { sessionId });
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.GET, async (_e, workdir: unknown) => {
    const dir = requireString(workdir, 'workdir');
    return gitContextService!.get(dir);
  });

  // 按 session 解析「对话真实工作目录」+ 其 HEAD + 来源:从 agent tool-call 遥测
  // 推断(Codex cwd / cc 编辑路径),拿不到才回退 worktree / working_dir。
  // renderer 用返回的 workdir 去 watch,用 source 决定分支信任度。
  ipcMain.handle(GIT_CONTEXT_INVOKE.GET_FOR_SESSION, async (event, payload: unknown) => {
    const obj = payload as {
      sessionId?: unknown;
      workingDir?: unknown;
      worktreePath?: unknown;
      remoteHostId?: unknown;
    };
    const sessionId = requireString(obj?.sessionId, 'sessionId');
    let fallbackWorkingDir =
      typeof obj?.workingDir === 'string' && obj.workingDir !== '' ? obj.workingDir : null;
    let fallbackWorktreePath =
      typeof obj?.worktreePath === 'string' && obj.worktreePath !== '' ? obj.worktreePath : null;
    const requestedRemoteHostId = optionalNullableString(obj?.remoteHostId) ?? null;
    let remoteHostId = requestedRemoteHostId;

    // Any remote SSH exec must be anchored to main-owned session state. The
    // renderer cannot choose an arbitrary registered host/path, and a
    // device-link controller cannot override the controlled device's paths or
    // nested SSH host with a stale/forged projection.
    const deviceLinkInvoke = isDeviceLinkInvoke();
    // The SSH branch can hydrate a persisted host and execute a command on it;
    // only Cindy's own top-level renderer may start that privileged path.
    // device-link invokes are authorized by their existing async context.
    if (requestedRemoteHostId !== null && !deviceLinkInvoke) {
      assertTrustedAppRendererEvent(event);
    }
    if (deviceLinkInvoke || requestedRemoteHostId) {
      try {
        const db = getDbClient().drizzle;
        const [row] = await db
          .select({
            workingDir: sessions.workingDir,
            worktreePath: sessions.worktreePath,
            remoteHostId: sessions.remoteHostId,
          })
          .from(sessions)
          .where(eq(sessions.id, sessionId))
          .limit(1);
        if (!row) return { workdir: null, head: null, source: null };
        const target = resolveAuthoritativeSessionGitTarget({
          stored: row,
          requestedRemoteHostId,
          isDeviceLink: deviceLinkInvoke,
          liveLocalWorktreePath: worktreeStore.get(sessionId)?.path ?? null,
        });
        if (!target) return { workdir: null, head: null, source: null };
        fallbackWorkingDir = target.workingDir;
        fallbackWorktreePath = target.worktreePath;
        remoteHostId = target.remoteHostId;
      } catch (err) {
        log.warn('remote git context session lookup failed', {
          sessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        return { workdir: null, head: null, source: null };
      }
    }
    if (remoteHostId) {
      const host = await resolveReadyRemoteGitHost(remoteHostId, {
        ensureReady: ensureRemoteHostReady,
        getHost: (hostId) => getRemoteSshPool().get(hostId),
      });
      if (!host) return { workdir: null, head: null, source: null };
      const telemetryPath = await getSessionGitTelemetryCandidateLive(
        sessionId,
        // SSH sessions run through the bash-based remote runtime; a
        // device-link session without nested SSH probes its controlled
        // Desktop filesystem and must retain that process platform.
        'linux',
      );
      return resolveRemoteSessionGitDir({
        telemetryPath,
        fallbackWorktreePath,
        fallbackWorkingDir,
        host,
      });
    }
    return resolveSessionGitDirLive({ sessionId, fallbackWorktreePath, fallbackWorkingDir });
  });

  // 侧栏任务信息 worktree 徽标:本机 Desktop 专用。扫遥测里仍活着的 linked worktree,
  // 不跟 get-for-session 的「只看最近一次」语义。device-link / SSH 不走这条。
  ipcMain.handle(GIT_CONTEXT_INVOKE.FIND_LINKED_WORKTREE, async (event, payload: unknown) => {
    if (isDeviceLinkInvoke()) return null;
    assertTrustedAppRendererEvent(event);
    const obj = payload as { sessionId?: unknown };
    const sessionId = requireString(obj?.sessionId, 'sessionId');
    return findLiveLinkedWorktreeLive(sessionId);
  });

  // Local-only display read. The renderer pair selects a saved project in the
  // current account's DB. Direct reads use the saved cwd. Grouped project
  // roots must also be confirmed by Git from the saved cwd.
  ipcMain.handle(GIT_CONTEXT_INVOKE.GET_FOR_SSH_DRAFT, async (event, payload: unknown) => {
    if (isDeviceLinkInvoke()) return null;
    assertTrustedAppRendererEvent(event);
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return null;

    try {
      return await readSshDraftGitHead(payload, {
        isCurrentOwner: () =>
          !isAppSessionBoundaryPending() && owner === getCurrentDbClientSnapshot(),
        findProjects: (hostId, workingDir) =>
          findSshDraftProjectRows(owner.client.drizzle, hostId, workingDir),
        getHost: (hostId) => getRemoteSshPool().get(hostId),
      });
    } catch {
      // This optional label should disappear if the project or DB is unavailable.
      return null;
    }
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.WATCH, async (_e, workdir: unknown) => {
    const dir = requireString(workdir, 'workdir');
    await gitContextService!.watch(dir);
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.UNWATCH, async (_e, workdir: unknown) => {
    const dir = requireString(workdir, 'workdir');
    await gitContextService!.unwatch(dir);
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.PR_REFS_LIST, async (_e, sessionId: unknown) => {
    const sid = requireString(sessionId, 'sessionId');
    void ensurePrRefsBackfill();
    return listPrRefs(sid);
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.PR_REFS_LIST_ALL, async () => {
    // PrRefsProvider 挂在 App 顶层,首次调用通常早于登录后的 db ensureReady。
    // 未就绪时返回 null 当"稍后再试"信号(renderer 定时重试),不抛错刷日志。
    if (getCurrentDbClientUserId() === null) return null;
    void ensurePrRefsBackfill();
    return listAllPrRefs();
  });

  // Same-account remote dispatch already authenticates the controller. Shared-task
  // guests cannot call this channel (it is absent from their separate allowlist).
  ipcMain.handle(GIT_CONTEXT_INVOKE.PR_REFS_MANAGE, async (event, payload: unknown) => {
    if (!isDeviceLinkInvoke()) assertTrustedAppRendererEvent(event);
    const obj = payload as {
      sessionId?: unknown;
      action?: unknown;
      id?: unknown;
      url?: unknown;
      ids?: unknown;
    };
    const sessionId = requireString(obj?.sessionId, 'sessionId');
    const action = requireString(obj?.action, 'action');
    if (!['list', 'add', 'remove', 'restore', 'pin', 'unpin', 'reorder'].includes(action)) {
      throwIpcError('INVALID_PARAMS', 'Unknown PR action');
    }
    if (action === 'reorder' && (!Array.isArray(obj.ids) || obj.ids.length === 0)) {
      throwIpcError('INVALID_PARAMS', 'ids must be a nonempty array');
    }
    const operation =
      action === 'reorder'
        ? {
            action: 'reorder' as const,
            ids: (obj.ids as unknown[]).map((id) => requireString(id, 'id')),
          }
        : action === 'list'
          ? { action: 'list' as const }
          : action === 'add'
            ? { action: 'add' as const, url: requireString(obj?.url, 'url') }
            : {
                action: action as 'remove' | 'restore' | 'pin' | 'unpin',
                id: requireString(obj?.id, 'id'),
              };
    return managePrRefs(sessionId, operation, async (ref) => {
      const [status] = await prStatusService!.getStatuses([ref], {
        remote: isDeviceLinkInvoke(),
        waitForFresh: true,
      });
      if (!status?.ok) {
        throwIpcError(
          status?.reason === 'not-found' ? 'NOT_FOUND' : 'PRECONDITION_FAILED',
          status?.reason === 'glab-missing' || status?.reason === 'glab-not-logged-in'
            ? status.reason
            : 'Unable to verify PR or MR',
        );
      }
    });
  });

  const statusHandler = async (event: Electron.IpcMainInvokeEvent, queries: unknown, options?: unknown) => {
    let rawQueries: unknown = queries;
    let remoteSessionId: string | null = null;
    if (isDeviceLinkInvoke()) {
      const obj = queries as { sessionId?: unknown; queries?: unknown };
      remoteSessionId = requireString(obj?.sessionId, 'sessionId');
      rawQueries = obj?.queries;
    }
    const forceRefresh =
      !remoteSessionId &&
      Boolean(
        options &&
        typeof options === 'object' &&
        !Array.isArray(options) &&
        (options as { refresh?: unknown }).refresh === true,
      );
    if (forceRefresh) {
      assertTrustedAppRendererEvent(event);
    }
    if (!Array.isArray(rawQueries)) {
      throwIpcError('INVALID_PARAMS', 'queries 必须是数组');
    }
    let parsed: PrStatusQuery[] = (rawQueries as unknown[]).map((q) => {
      const obj = q as {
        owner?: unknown;
        repo?: unknown;
        prNumber?: unknown;
        provider?: unknown;
        host?: unknown;
      };
      const owner = requireString(obj?.owner, 'owner');
      const repo = requireString(obj?.repo, 'repo');
      const prNumber = Number(obj?.prNumber);
      if (!Number.isSafeInteger(prNumber) || prNumber <= 0) {
        throwIpcError('INVALID_PARAMS', 'prNumber 必须是正整数');
      }
      const provider = obj.provider ?? 'github';
      const host = obj.host ?? 'github.com';
      if (
        (provider !== 'github' && provider !== 'gitlab') ||
        !isPrHost(host) ||
        (provider === 'github' && host !== 'github.com') ||
        !/^[A-Za-z0-9_.-]+$/.test(repo) ||
        `${owner}/${repo}`.split('/').some((part) => part === '.' || part === '..') ||
        !(
          provider === 'gitlab' ? /^[A-Za-z0-9_.-]+(?:\/[A-Za-z0-9_.-]+)*$/ : /^[A-Za-z0-9_.-]+$/
        ).test(owner)
      )
        throwIpcError('INVALID_PARAMS', 'Invalid PR identity');
      return {
        owner,
        repo,
        prNumber,
        ...(provider === 'gitlab' ? { provider, host: host.toLowerCase() } : {}),
      };
    });
    if (remoteSessionId) {
      // A remote controller may only ask for statuses of PRs already extracted
      // from that session's messages. This blocks a bare status-channel call
      // from querying an unrelated private repository with the controlled
      // device's gh token; intentionally mentioning a PR in the task remains
      // part of the existing remote-control product behavior.
      try {
        const refs = await listPrRefs(remoteSessionId);
        parsed = filterPrStatusQueriesForRefs(parsed, refs);
      } catch (err) {
        // DB failures must not turn into an unfiltered token-bearing request;
        // fail closed and let the remote renderer retry on its next refresh.
        log.warn('remote PR refs lookup failed (fail closed)', {
          sessionId: remoteSessionId,
          err: err instanceof Error ? err.message : String(err),
        });
        return [];
      }
    }
    const statuses = await prStatusService!.getStatuses(parsed, {
      remote: remoteSessionId !== null,
      ...(forceRefresh ? { waitForFresh: true, refresh: true } : {}),
    });
    return statuses.map(withoutPrMetadata);
  };
  ipcMain.handle(GIT_CONTEXT_INVOKE.PR_STATUS, statusHandler);
  ipcMain.handle('git-context:mr-status', statusHandler);
}

/**
 * 任务摘要（get_task_digest）用：本机任务最近提到的几个 PR 的远端状态。与 PR_STATUS
 * 同一服务与缓存；服务未就绪或任务没有 PR 时返回空数组。只读本机已记录的 PR 引用。
 */
export async function readSessionPrStatuses(
  sessionId: string,
  limit = 3,
): Promise<PrStatusResult[]> {
  if (!prStatusService) return [];
  const refs = (await listPrRefs(sessionId)).slice(0, limit);
  if (refs.length === 0) return [];
  return prStatusService.getStatuses(refs);
}

/**
 * 手机查看插件卡片的 PR 状态位用：只查该任务已记录的 PR(与远程 PR_STATUS 同一过滤),
 * 走同一服务与缓存。查不到或失败返回 undefined,卡片保留插件写的快照。
 * nonBlocking=true 时冷缓存不阻塞卡片回包，先立即返回快照并后台预热，拿到变化结果后经 onWarmed 推送刷新。
 */
export async function readSessionPrStatus(
  sessionId: string,
  key: string,
  options?: { nonBlocking?: boolean; onWarmed?: () => void },
): Promise<PrStatusResult | undefined> {
  if (!prStatusService) return undefined;
  try {
    const ref = (await listPrRefs(sessionId)).find(
      (item) => prStatusKey(item) === (key.includes(':') ? key : `github:github.com/${key}`),
    );
    if (!ref) return undefined;
    if (options?.nonBlocking) {
      const [entry] = await prStatusService.getCachedOrWarmStatuses([ref], { remote: true });
      if (entry?.warmed && options.onWarmed) {
        const notify = options.onWarmed;
        void entry.warmed
          .then(({ result, changed }) => {
            if (result.ok && changed) notify();
          })
          .catch(() => undefined);
      }
      return entry?.status;
    }
    const [status] = await prStatusService.getStatuses([ref], { remote: true });
    return status;
  } catch {
    return undefined;
  }
}

/** 与电脑端任务页 areAllTaskPrsMerged 同一上限:超过这么多关联 PR 的任务不算可归档。 */
const MAX_TASK_ARCHIVE_PRS = 30;
const PR_STATUS_BATCH = 10;

/** Resolve an opted-in archive against the task's own PR references, including cards outside the message list. */
export async function readOptedInTaskArchiveStatus(sessionId: string, cardKeys: ReadonlySet<string>): Promise<TaskArchiveSnapshot> {
  const refs = await listPrRefs(sessionId);
  if (!refs.length || refs.length > MAX_TASK_ARCHIVE_PRS) return { status: 'disabled' };
  const identities = new Set(Array.from(cardKeys, key => key.includes(':') ? key : `github:github.com/${key}`));
  if (!refs.some(ref => identities.has(prStatusKey(ref)))) return { status: 'disabled' };
  return readBlockingArchiveStatus(refs);
}

async function readBlockingArchiveStatus(refs: Awaited<ReturnType<typeof listPrRefs>>): Promise<TaskArchiveSnapshot> {
  if (!prStatusService) return { status: 'waiting' };
  for (let i = 0; i < refs.length; i += PR_STATUS_BATCH) {
    const batch = refs.slice(i, i + PR_STATUS_BATCH);
    const statuses = await prStatusService.getStatuses(batch, { remote: true, waitForFresh: true });
    if (statuses.some(status => status.ok && status.status === 'closed')) return { status: 'disabled' };
    if (statuses.some(status => status.ok && (status.status === 'open' || status.status === 'draft')))
      return { status: 'waiting', hasUnmergedPr: true };
    if (statuses.length !== batch.length || !statuses.every(status => status.ok && status.status === 'merged')) return { status: 'waiting' };
  }
  return { status: 'ready' };
}

/**
 * 手机读插件卡片的归档按钮用：任务记录的每个 PR 都确认已合并才算完成(与电脑端任务页同一判据)。
 * 没有关联 PR、超过上限、任一 PR 查不到或失败都返回 false,卡片上不露出归档。
 * nonBlocking=true 时不阻塞等待冷 PR，后台补查若确认全部已合并则经 onWarmed 通知刷新。
 */
export async function readSessionPrsAllMerged(
  sessionId: string,
  options?: { nonBlocking?: boolean; onWarmed?: () => void },
): Promise<boolean> {
  if (!prStatusService) return false;
  try {
    const refs = await listPrRefs(sessionId);
    if (refs.length === 0 || refs.length > MAX_TASK_ARCHIVE_PRS) return false;
    if (options?.nonBlocking) {
      let allMergedNow = true;
      let definiteUnmerged = false;
      const pendingWarms: Array<Promise<{ result: PrStatusResult; changed: boolean }>> = [];
      for (let i = 0; i < refs.length; i += PR_STATUS_BATCH) {
        const batch = refs.slice(i, i + PR_STATUS_BATCH);
        const entries = await prStatusService.getCachedOrWarmStatuses(batch, { remote: true });
        if (entries.length !== batch.length) return false;
        for (const entry of entries) {
          const mergedNow = entry.status?.ok === true && entry.status.status === 'merged';
          if (!mergedNow) {
            allMergedNow = false;
            if (entry.warmed) pendingWarms.push(entry.warmed);
            else definiteUnmerged = true;
          }
        }
      }
      if (allMergedNow) return true;
      if (!definiteUnmerged && pendingWarms.length > 0 && options.onWarmed) {
        const notify = options.onWarmed;
        void Promise.all(pendingWarms)
          .then((results) => {
            if (results.every(({ result }) => result.ok && result.status === 'merged')) notify();
          })
          .catch(() => undefined);
      }
      return false;
    }
    return (await readBlockingArchiveStatus(refs)).status === 'ready';
  } catch {
    return false;
  }
}

/** 应用退出时清理 watcher 订阅。 */
export async function disposeGitContext(): Promise<void> {
  for (const unsubscribe of gitlabSetupSubscriptions.splice(0)) unsubscribe();
  await gitContextService?.dispose();
}

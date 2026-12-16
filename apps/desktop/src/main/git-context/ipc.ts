import { captureLocalSshDocument, readDocumentSshDraft } from '../remote-ssh/sshConnectedPathCore.js';
import { blockingArchiveStatus, optedInArchiveStatus, MAX_TASK_ARCHIVE_PRS, PR_STATUS_BATCH } from './taskArchivePrStatusCore.js';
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
import { createGitContextCore } from './gitContextCore.js';
import {
  authorizeDeviceGitDir,
  createDeviceGitRereadAuthorizer,
  readDeviceGitOwnerScope,
  requireDeviceOwnedGitDirectory,
  resolveDeviceOwnedDirectory,
} from './deviceGitScope.js';
import { createGitWatchHandlers } from './watchIpc.js';
import { watcherHostClient } from '../watcher-host/index.js';
import { onDeviceLinkControllerReleased } from '../device-link/dispatch.desktop.js';
import {
  findLiveLinkedWorktreeLive,
  getSessionGitTelemetryCandidateLive,
  resolveSessionGitDirLive,
} from './sessionDirResolver.js';
import {
  resolveAuthoritativeSessionGitTarget,
  resolveReadyRemoteGitHost,
  resolveRemoteSessionGitDir,
} from './remoteSessionDirResolver.js';
import { findSshDraftProjectRows } from './sshDraftProjectLookup.js';
import { ensureRemoteHostReady, getRemoteSshPool } from '../remote-ssh/index.js';
import { tapWindowBroadcast } from '../device-link/broadcast-tap.js';
import { getDeviceLinkInvokeContext, isDeviceLinkInvoke } from '../device-link/invoke-context.js';
import { assertTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import * as worktreeStore from '../worktree/worktreeStore.js';
import {
  ensurePrRefsBackfill,
  listAllPrRefs,
  listRemoteListablePrRefs,
  listGithubPrSessions,
  listPrRefs,
  managePrRefs,
  setPrRefsChangedListener,
  type SessionPrRef,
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
import { canPrecheckBusyPrWatch, getSchedulerIfInitialized, getScheduleStorageIfInitialized } from '../scheduler-host/index.desktop.js';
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

let gitContextCore: ReturnType<typeof createGitContextCore> | null = null;

function requireDeviceLinkControllerId(): string {
  const controllerDeviceId = getDeviceLinkInvokeContext()?.controllerDeviceId;
  if (typeof controllerDeviceId !== 'string' || controllerDeviceId.length === 0) {
    throwIpcError('PERMISSION_DENIED', 'Controller context is required');
  }
  return controllerDeviceId;
}
let prStatusService: PrStatusService | null = null;
let githubReadService: GithubReadService | null = null;
const isPrWatchTargetInTurn = (sessionId: string) =>
  isSessionInTurn(sessionId) || isSessionTurnPendingCompletion(sessionId);
const prWatchAutoRunAllowed = () => {
  const scheduler = getSchedulerIfInitialized();
  return scheduler?.isPassive() === false && !scheduler.isStopping();
};
const prFollowWatch = new PrFollowWatch({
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
  canPrecheckBusyPrWatch,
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
    return scheduler.dispatchEvent(id, { kind: 'watch', trigger, mrObservation, expectedSchedule });
  },
  log,
});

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
    }
  }
  return [...repos];
}

const prMergedAutoSync = new PrMergedAutoSync({
  findLocalBaseReposForPr,
  fastForwardDefaultBranch: (repo) => tryFastForwardDefaultBranchAfterMerge(repo, async (checkoutPath) => {
    const maker = getMakerIfReady();
    if (!maker) return false;
    const checkout = await realpath(checkoutPath);
    for (const session of maker.listActiveSessions()) {
      if (session.remoteHostId) continue;
      if (!session.isTurnRunning() && session.listBackgroundTasks().length === 0) continue;
      const workDir = await realpath(session.workDir).catch(() => null);
      if (workDir && (workDir === checkout || workDir.startsWith(`${checkout}${path.sep}`))) return true;
    }
    return false;
  }),
  log,
});
export async function refreshSchedulePr(url: string, schedule?: Schedule): Promise<number | null> {
  if (!prStatusService) throw new Error('HOST_NOT_READY');
  const ref = parseSessionPrUrl(url);
  if (!ref) throw new Error('INVALID_PR_URL');
  const before = prFollowWatch.observedSignature(ref);
  const { url: link, ...query } = ref;
  void link;
  const [result] = await prStatusService.getStatuses([query], { waitForFresh: true, refresh: true });
  if (!result?.ok) {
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

export async function readPrMergedAt(url: string): Promise<number | null> {
  if (!prStatusService) return null;
  const ref = parseSessionPrUrl(url);
  if (!ref) return null;
  const { url: link, ...query } = ref;
  void link;
  const [result] = await prStatusService.getStatuses([query]);
  return prMergedAt(result);
}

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

export function registerGitContextIpc(deps?: { readGitlabPluginToken?: (host: string) => string | null }): void {
  const gitlabTokens = createGitlabTokenChain({
    glab: glabCliTokenSource,
    pluginToken: deps?.readGitlabPluginToken ?? gitlabPluginToken,
    ownerScope: activeOwnerScopeKey,
  });
  gitContextCore = createGitContextCore({
    onChanged: (snapshot) => {
      broadcastToAllWindows(GIT_CONTEXT_PUSH.CHANGED, snapshot);
      if (isAppSessionBoundaryPending()) return;
      const ownerStamp = getActiveDataOwnerPushStamp();
      if (ownerStamp.dataOwnerId === null) return;
      tapWindowBroadcast(GIT_CONTEXT_PUSH.CHANGED, snapshot, ownerStamp);
    },
    subscribeFn: (dir, ignore, onEvents, onError) =>
      watcherHostClient.subscribe(dir, ignore, onEvents, onError),
  });
  const prStatusBroadcaster = createPrStatusBroadcastGate((status) => {
    if (isAppSessionBoundaryPending()) return;
    const ownerStamp = getActiveDataOwnerPushStamp();
    if (ownerStamp.dataOwnerId === null) return;
    broadcastToAllWindows(GIT_CONTEXT_PUSH.PR_STATUS_CHANGED, status, ownerStamp);
    tapWindowBroadcast(GIT_CONTEXT_PUSH.PR_STATUS_CHANGED, status, ownerStamp);
  });
  prStatusService = new PrStatusService({
    readToken: readGithubToken,
    invalidateGithubTokenCache: () => getSharedGhCliTokenSource().invalidate(),
    readGitlabToken: (host) => gitlabTokens.readTokenDetailed(host),
    fetchGitlab: (token, query) => fetchGitlabMrStatus(token, query, outboundFetch),
    rejectGitlabToken: (host) => gitlabTokens.rejectToken(host),
    invalidateGitlabTokenFailures: () => gitlabTokens.invalidateNegativeCache(),
    scope: githubReadScope,
    fetchPr: fetchPrRemote,
    fetchPrBatch: fetchPrRemoteBatch,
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
      void gitContextCore?.invalidateOwnerWatches();
    }),
    onDeviceLinkControllerReleased((peer) => {
      if (peer) gitContextCore?.releaseController(peer);
      else gitContextCore?.releaseAllControllers();
    }),
    onSessionDispatchIdle((sessionId) => {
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
  setPrRefsChangedListener((sessionId, client) => {
    broadcastToAllWindows(GIT_CONTEXT_PUSH.PR_REFS_CHANGED, { sessionId });
    if (isAppSessionBoundaryPending()) return;
    const ownerStamp = getActiveDataOwnerPushStamp();
    const current = getCurrentDbClientSnapshot();
    if (ownerStamp.dataOwnerId === null || current?.client !== client || current.userId !== ownerStamp.dataOwnerId) return;
    tapWindowBroadcast(GIT_CONTEXT_PUSH.PR_REFS_CHANGED, { sessionId }, ownerStamp);
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.GET, async (_e, workdir: unknown) => {
    if (isDeviceLinkInvoke()) {
      requireDeviceLinkControllerId();
      const target = await requireDeviceOwnedGitDirectory(requireString(workdir, 'workdir'));
      return gitContextCore!.get(target, { authorizeGitDir: createDeviceGitRereadAuthorizer(target) });
    }
    return gitContextCore!.get(workdir);
  });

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

    const deviceLinkInvoke = isDeviceLinkInvoke();
    if (deviceLinkInvoke) requireDeviceLinkControllerId();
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
        'linux',
      );
      return resolveRemoteSessionGitDir({
        telemetryPath,
        fallbackWorktreePath,
        fallbackWorkingDir,
        host,
      });
    }
    if (deviceLinkInvoke) {
      const scope = await readDeviceGitOwnerScope();
      const result = await resolveSessionGitDirLive({ sessionId, fallbackWorktreePath, fallbackWorkingDir }, {
        authorizeDir: async (dir) => {
          scope.assertCurrent();
          return (await resolveDeviceOwnedDirectory(dir, scope)) !== null;
        },
        authorizeGitDir: (gitDir) => authorizeDeviceGitDir(scope, gitDir),
      });
      scope.assertCurrent();
      return result;
    }
    return resolveSessionGitDirLive({ sessionId, fallbackWorktreePath, fallbackWorkingDir });
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.FIND_LINKED_WORKTREE, async (event, payload: unknown) => {
    if (isDeviceLinkInvoke()) return null;
    assertTrustedAppRendererEvent(event);
    const obj = payload as { sessionId?: unknown };
    const sessionId = requireString(obj?.sessionId, 'sessionId');
    return findLiveLinkedWorktreeLive(sessionId);
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.GET_FOR_SSH_DRAFT, async (event, payload: unknown) => {
    if (isDeviceLinkInvoke()) return null;
    assertTrustedAppRendererEvent(event);
    const owner = getCurrentDbClientSnapshot();
    if (!owner) return null;

    try {
      const document = captureLocalSshDocument(event, assertTrustedAppRendererEvent);
      return await readDocumentSshDraft(document, payload, () => true, {
        captureReady: async id => {
          const host = getRemoteSshPool().get(id);
          if (!host) throw new Error('SSH_NOT_CONNECTED');
          return (await host.captureReadyHostKey()).assertCurrent;
        },
        isCurrentOwner: () =>
          !isAppSessionBoundaryPending() && owner === getCurrentDbClientSnapshot(),
        findProjects: (hostId, workingDir) =>
          findSshDraftProjectRows(owner.client.drizzle, hostId, workingDir),
        getHost: (hostId) => getRemoteSshPool().get(hostId),
      });
    } catch {
      return null;
    }
  });

  const watchHandlers = createGitWatchHandlers(gitContextCore.service);
  ipcMain.handle(GIT_CONTEXT_INVOKE.WATCH, async (event, workdir: unknown, consumer: unknown) => {
    if (isDeviceLinkInvoke()) {
      const controllerId = requireDeviceLinkControllerId();
      const target = await requireDeviceOwnedGitDirectory(requireString(workdir, 'workdir'));
      return gitContextCore!.watchForController(controllerId, target, consumer, {
        authorizeGitDir: createDeviceGitRereadAuthorizer(target),
      });
    }
    return watchHandlers.watch(event, workdir, consumer);
  });
  ipcMain.handle(GIT_CONTEXT_INVOKE.UNWATCH, async (event, workdir: unknown, consumer: unknown) => {
    if (isDeviceLinkInvoke()) {
      const controllerId = requireDeviceLinkControllerId();
      const target = await requireDeviceOwnedGitDirectory(requireString(workdir, 'workdir'));
      return gitContextCore!.unwatchForController(controllerId, target, consumer);
    }
    return watchHandlers.unwatch(event, workdir, consumer);
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.PR_REFS_LIST, async (_e, sessionId: unknown) => {
    const sid = requireString(sessionId, 'sessionId');
    void ensurePrRefsBackfill();
    return listPrRefs(sid);
  });

  ipcMain.handle(GIT_CONTEXT_INVOKE.PR_REFS_LIST_ALL, async () => {
    if (getCurrentDbClientUserId() === null) return null;
    void ensurePrRefsBackfill();
    return isDeviceLinkInvoke() ? listRemoteListablePrRefs() : listAllPrRefs();
  });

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
      try {
        const refs = await listPrRefs(remoteSessionId);
        parsed = filterPrStatusQueriesForRefs(parsed, refs);
      } catch (err) {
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

export async function readSessionPrStatuses(
  sessionId: string,
  limit = 3,
): Promise<PrStatusResult[]> {
  if (!prStatusService) return [];
  const refs = (await listPrRefs(sessionId)).slice(0, limit);
  if (refs.length === 0) return [];
  return prStatusService.getStatuses(refs);
}

export async function readCachedSessionPrStatuses(
  sessionId: string,
  limit = 2,
): Promise<Array<{ ref: SessionPrRef; status?: PrStatusResult }>> {
  const refs = (await listPrRefs(sessionId)).slice(0, limit);
  if (refs.length === 0) return [];
  if (!prStatusService) return refs.map((ref) => ({ ref }));
  const entries = await prStatusService.getCachedOrWarmStatuses(refs);
  return refs.map((ref, index) => {
    const entry = entries[index];
    void entry?.warmed?.catch(() => undefined);
    return entry?.status ? { ref, status: entry.status } : { ref };
  });
}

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

export async function readOptedInTaskArchiveStatus(sessionId: string, cardKeys: ReadonlySet<string>): Promise<TaskArchiveSnapshot> {
  const refs = await listPrRefs(sessionId);
  return optedInArchiveStatus(refs, cardKeys, archiveLookup());
}

function archiveLookup() {
  const service = prStatusService;
  return service ? (refs: Awaited<ReturnType<typeof listPrRefs>>) =>
    service.getStatuses(refs, { remote: true, waitForFresh: true }) : undefined;
}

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
    return (await blockingArchiveStatus(refs, archiveLookup())).status === 'ready';
  } catch {
    return false;
  }
}

export async function disposeGitContext(): Promise<void> {
  for (const unsubscribe of gitlabSetupSubscriptions.splice(0)) unsubscribe();
  await gitContextCore?.dispose();
}

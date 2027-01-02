import { createTaskPermissionBinding } from './pluginTaskPermissionCore.js';
import {
  getHostPluginTaskTeam,
  releaseHostPluginTaskWorker,
  setHostPluginTaskTeamPlan,
  startHostPluginTaskTeam,
} from './pluginTaskTeamCore.js';
import type { PluginTaskOrigins } from './pluginTaskOriginCore.js';
import { attachRunPreview, createPluginTaskDispatch, projectObservedRun, taskRunSettled } from './pluginTaskDispatchCore.js';
import { preparePluginTaskCreation, type HostPluginTaskExecutionPorts } from './pluginTaskCreationCore.js';
import {
  listHostPluginTaskModels,
  openHostPluginTask,
  preparePluginTaskArchive,
  preparePluginTaskModelChange,
  readHostPluginTaskRoute,
  type HostPluginTaskControlPorts,
  type HostPluginTaskWindow,
} from './pluginTaskControlsCore.js';
import {
  createHostPluginImProjects, createImProjectService, imProjectPermissionCeiling, preparePluginImProjectFollow, type HostPluginImProjectPorts,
} from './pluginImProjectsCore.js';
import { preparePluginPageTask } from './pluginPageTasksCore.js';
import type { RuntimePluginHostPorts } from '../../../desktop/src/main/cindy-brain/runtimePluginHostCore.js';
import { createHash } from 'node:crypto';
import path from 'node:path';
import { and, asc, desc, eq, getTableColumns, gt, isNull, ne, or, sql } from 'drizzle-orm';
import type { Session } from '@cindy/maker-core';
import { isTeammateProjectPath } from '@cindy/maker-shared/teammate-project';
import type { SessionActivitySnapshot } from '@cindy/maker-shared/session-activity';
import type { GhostPipeCompanionsChanged, InstalledGhost } from '../../../desktop/src/shared/ghost.js';
import { isSingleBotAvatarGrapheme } from '../../../desktop/src/shared/botAvatarValue.js';
import { BOT_FAILURE_REASONS, isBotFailureAttentionWorthy, type BotFailureReason } from '../../../desktop/src/shared/botFailureReason.js';
import type { PluginTargetCandidate, PluginTargetKind, PluginTargetRef } from '../../../desktop/src/shared/pluginTargets.js';
import {
  PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS,
  pluginTaskCreatePermissionModes,
  type PluginTaskRoute,
  type PluginTaskRun,
  type PluginTaskView,
} from '../../../desktop/src/shared/pluginTasks.js';
import { projectKeyComparisonKey } from '../../../desktop/src/shared/projectKeys.js';
import { readRegisteredOrgImLane } from '../../../desktop/src/main/cindy-brain/orgImHostRequestCore.js';
import { companionHomes } from '../../../desktop/src/main/companion-cloud/homes.js';
import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { getMessagesForHistory } from '../../../desktop/src/main/localDb/chatHistoryReader.js';
import { mergeBotReadPositions, readBotDirectoryChatPreview } from '../../../desktop/src/main/localDb/ipc/botDirectoryCore.js';
import type { BotRemoteResourceSource } from '../../../desktop/src/main/localDb/ipc/bots.js';
import { listProjectAliases } from '../../../desktop/src/main/localDb/ipc/projectAliasesCore.js';
import { listRecentWorkdirs } from '../../../desktop/src/main/localDb/ipc/recentWorkdirsCore.js';
import type { SetSessionHiddenInput } from '../../../desktop/src/main/localDb/ipc/sessionHiddenCore.js';
import { botProfiles, botSessionLinks, pluginTaskRequests, sessions } from '../../../desktop/src/main/localDb/schema.js';
import { resolveBotCanonicalSession } from '../../../desktop/src/main/maker-ipc/botCanonicalSessionRegistry.js';
import { createBotReadStateLedger } from '../../../desktop/src/main/maker-ipc/botReadStateStoreCore.js';
import { createCompanionLiveLocalCore } from '../../../desktop/src/main/maker-ipc/companionLiveLocalCore.js';
import { createPluginCompanionRemote } from '../../../desktop/src/main/maker-ipc/pluginCompanionRemoteCore.js';
import { assertPluginObservableTask, listPluginObserveTasks, listPluginSessionStatuses } from '../../../desktop/src/main/maker-ipc/pluginObserveTasks.js';
import { selectSessionWithCount } from '../../../desktop/src/main/localDb/sessionQueries.js';
import { createPluginTargetStore } from '../../../desktop/src/main/maker-ipc/pluginTargetStore.js';
import { PluginTaskError } from '../../../desktop/src/main/maker-ipc/pluginTaskError.js';
import { hasPluginDelegationApproval, hasPluginTargetApproval } from '../../../desktop/src/main/cindy-brain/taskCapability.js';
import { readPluginTaskConfig } from '../../../desktop/src/main/cindy-brain/pluginTaskPrefsStore.js';
import type { PluginPageBinding, PluginTaskReceipt } from '../../../desktop/src/main/maker-ipc/pluginTaskService.js';
import {
  createHostPluginPipeQueryCore,
  type HostPluginPipeQueries,
  type HostPluginPipeQueryContext,
  type HostPluginPipeTargetsPorts,
  type HostPluginPipeTasksPorts,
} from './pluginPipeQueryCore.js';
import { createHostPluginTargetDelivery, type HostPluginTargetReview } from './pluginTargetDeliveryCore.js';
import { createHostPluginTargetProjects } from './pluginTargetProjectCore.js';
import { createHostPluginTargetWorktrees } from './pluginTargetWorktreeCore.js';
import { pluginTaskDefaultsOf } from './pluginTaskDefaultRouteCore.js';
import { createHostPluginCompanionAnswers, type HostPluginCompanionConfirmPrompt } from './pluginCompanionAnswerCore.js';
import { createHostPluginCompanionDevices } from './pluginCompanionDevicesCore.js';
import { createHostPluginCompanionOpen } from './pluginCompanionOpenCore.js';
import { createHostPluginObserveOpen } from './pluginObserveOpenCore.js';
import { createHostPluginObserveRemoteStatus, type HostPluginObserveDevicePorts } from './pluginObserveRemoteStatusCore.js';
import { createHostPluginHostRequests, type HostPluginHostRequestPorts } from './pluginHostRequestCore.js';
import { createHostPluginCapabilityConsent, type HostPluginCapabilityConsentPorts } from './pluginCapabilityConsentCore.js';
import type { HostPluginInvocationPorts } from './pluginInvocationLedgerCore.js';

export interface HostPluginPipeQueryAssemblyDeps {
  taskOrigins?: PluginTaskOrigins;
  canRecover?(): boolean;
  ownerId: string;
  execution(): HostPluginTaskExecutionPorts | undefined;
  taskControls?(): HostPluginTaskControlPorts | undefined;
  taskWindow?(): HostPluginTaskWindow | undefined;
  imProjects?: HostPluginImProjectPorts;
  remoteDevices?: HostPluginObserveDevicePorts;
  modelRouteSources: RuntimePluginHostPorts['modelRouteSources'];
  ownerRoot(): string;
  getGhost(id: string): InstalledGhost | null;
  availableGhosts(): readonly InstalledGhost[];
  getSession(sessionId: string): (Pick<Session, 'isTurnRunning' | 'instanceId' | 'stablePlanModeState'>
    & Partial<Pick<Session, 'stablePermissionModeState' | 'getTurnControlSnapshot'>>) | undefined;
  setSessionHidden(input: SetSessionHiddenInput): Promise<boolean>;
  sendToPlugin(id: string, payload: GhostPipeCompanionsChanged): boolean;
  readOrgImLane?: typeof readRegisteredOrgImLane;
  interactions?(): HostPluginPipeInteractions | undefined;
  invocations?: HostPluginInvocationPorts;
  confirmCompanionAllow?(id: string, prompt: HostPluginCompanionConfirmPrompt, isCurrent: () => boolean): Promise<boolean>;
  hostRequests: HostPluginHostRequestPorts;
  capabilityConsent?: Omit<HostPluginCapabilityConsentPorts, 'getGhost'>;
  pageViews?(): ((pluginId: string, viewId: string) => PluginPageBinding) | undefined;
}

export interface HostPluginPipeInteractions {
  pending(sessionId: string): ReadonlyArray<{ request: unknown }>;
  respond(sessionId: string | null, requestId: string, decision: unknown): unknown;
}

type StoredPluginTaskRun = PluginTaskRun & {
  acceptedModelGroup?: string;
  imAdmission?: unknown;
  imLaneRevision?: number;
};

function publicRun(run: StoredPluginTaskRun): PluginTaskRun {
  if (run.acceptedModelGroup === undefined && run.imAdmission === undefined && run.imLaneRevision === undefined) {
    return run;
  }
  const { acceptedModelGroup: _modelGroup, imAdmission: _imAdmission, imLaneRevision: _imLaneRevision, ...rest } = run;
  return rest;
}

function ownsTaskReceipt(receipt: PluginTaskReceipt | undefined, pluginId: string): boolean {
  if (!receipt || receipt.pluginId !== pluginId || receipt.operation !== 'create') return false;
  try {
    const parsed = JSON.parse(receipt.payload) as Record<string, unknown> | null;
    return Boolean(parsed && typeof parsed === 'object' && !Array.isArray(parsed) && parsed.ownershipRevoked !== true);
  } catch {
    return false;
  }
}

function coded(code: string): Error & { code: string } {
  return Object.assign(new Error(code), { code });
}

export function createHostPluginPipeQueries(deps: HostPluginPipeQueryAssemblyDeps) {
  const permissions = createTaskPermissionBinding(deps);
  const dispatch = createPluginTaskDispatch();
  let unbind: (() => void) | undefined;
  function availableExecution() {
    const execution = deps.execution();
    if (!execution) return;
    try { execution.capture()(); return execution; }
    catch { return; }
  }
  const readStateLedger = createBotReadStateLedger(() => deps.ownerRoot());
  let writeTail: Promise<unknown> = Promise.resolve();

  const serializeWrite = <T>(run: () => Promise<T>): Promise<T> => {
    const next = writeTail.then(run);
    writeTail = next.catch(() => undefined);
    return next;
  };

  function captureDb(assertAuthorized: () => void): { client: DbClient; check: () => void } {
    assertAuthorized();
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot || snapshot.userId !== deps.ownerId) {
      throw coded('HOST_NOT_READY');
    }
    const check = () => {
      assertAuthorized();
      if (getCurrentDbClientSnapshot() !== snapshot) {
        throw coded('PERMISSION_DENIED');
      }
    };
    check();
    return { client: snapshot.client, check };
  }

  function captureTaskDb(assertAuthorized: () => void): { client: DbClient; check: () => void } {
    assertAuthorized();
    const snapshot = getCurrentDbClientSnapshot();
    if (!snapshot || snapshot.userId !== deps.ownerId) {
      throw new PluginTaskError('HOST_NOT_READY', 'Task storage is unavailable', true);
    }
    const check = () => {
      assertAuthorized();
      if (getCurrentDbClientSnapshot() !== snapshot) {
        throw new PluginTaskError('PERMISSION_DENIED', 'Account changed');
      }
    };
    check();
    return { client: snapshot.client, check };
  }

  async function readLocalBotSources(assertAuthorized: () => void): Promise<BotRemoteResourceSource[]> {
    const { client, check } = captureDb(assertAuthorized);
    const db = client.drizzle;
    const profiles = await db
      .select()
      .from(botProfiles)
      .where(isNull(botProfiles.hiddenAt))
      .orderBy(desc(botProfiles.updatedAt));
    check();
    const hostReadAt = mergeBotReadPositions(
      new Map<string, number>(),
      readStateLedger.load(),
      readStateLedger.loadAcknowledged(),
    );
    const results: BotRemoteResourceSource[] = [];
    for (const profile of profiles) {
      if (profile.status === 'deleting') continue;
      const canonical = await resolveBotCanonicalSession(profile.id, client);
      check();
      const canonicalSessionId = canonical.status === 'resolved' ? canonical.sessionId : null;
      const [sessionRow] = canonicalSessionId
        ? await db
            .select({ clearedAt: sessions.clearedAt, updatedAt: sessions.updatedAt })
            .from(sessions)
            .where(eq(sessions.id, canonicalSessionId))
            .limit(1)
        : [];
      check();
      const running = canonicalSessionId !== null && deps.getSession(canonicalSessionId)?.isTurnRunning() === true;
      const latest = await readBotDirectoryChatPreview(db, canonicalSessionId, sessionRow?.clearedAt ?? null, running, false, check);
      check();
      const reply = latest.role === 'assistant'
        ? latest
        : await readBotDirectoryChatPreview(db, canonicalSessionId, sessionRow?.clearedAt ?? null, running, true, check);
      check();
      const needsAttention = profile.attentionAt !== null
        && BOT_FAILURE_REASONS.includes(profile.attentionReason as BotFailureReason)
        && isBotFailureAttentionWorthy(profile.attentionReason as BotFailureReason);
      results.push({
        id: profile.id,
        name: profile.displayName,
        description: profile.description,
        avatar: profile.avatar,
        avatarColor: profile.avatarColor,
        status: profile.status,
        canonicalSessionId: canonicalSessionId ?? undefined,
        hasPendingChoice: false,
        lastMessagePreview: latest.preview,
        lastMessageAt: latest.createdAt,
        lastMessageRole: latest.role,
        lastReplyAt: reply.createdAt ?? 0,
        lastReadAt: hostReadAt.get(profile.id) ?? 0,
        needsAttention,
        hiddenAt: profile.hiddenAt,
        pinnedAt: profile.pinnedAt,
        activityAt: Math.max(profile.createdAt, latest.createdAt ?? 0, sessionRow?.updatedAt ?? 0),
        currentVersion: profile.currentVersion,
        updatedAt: profile.updatedAt,
      });
    }
    return results;
  }

  async function readCompanionActivities(
    sources: readonly BotRemoteResourceSource[],
  ): Promise<ReadonlyMap<string, ReadonlyArray<SessionActivitySnapshot | undefined>>> {
    const map = new Map<string, ReadonlyArray<SessionActivitySnapshot | undefined>>();
    for (const source of sources) {
      const sessionId = source.canonicalSessionId;
      const waiting = !!sessionId && (deps.interactions?.()?.pending(sessionId).length ?? 0) > 0;
      if (sessionId && (waiting || deps.getSession(sessionId)?.isTurnRunning() === true)) {
        map.set(source.id, [{
          sessionId,
          phase: waiting ? 'needs-interaction' : 'running',
          currentActionSummary: null,
          startedAtMs: null,
          lastActivityAtMs: source.activityAt,
          attention: waiting,
          workflow: null,
          turnGeneration: null,
          gracefulStopState: 'none',
          source: 'live',
        }]);
      } else {
        map.set(source.id, []);
      }
    }
    return map;
  }

  async function listTargetCandidates(
    kind: PluginTargetKind,
    assertAuthorized: () => void,
  ): Promise<PluginTargetCandidate[]> {
    const { client, check } = captureDb(assertAuthorized);
    const db = client.drizzle;
    let result: PluginTargetCandidate[];
    if (kind === 'project') {
      const [workdirs, aliasRows] = await Promise.all([
        listRecentWorkdirs(client),
        listProjectAliases(client).catch(() => []),
      ]);
      check();
      const aliases = new Map<string | null, string>();
      for (const row of aliasRows) {
        const key = projectKeyComparisonKey(row.projectKey, process.platform);
        if (key && !aliases.has(key)) aliases.set(key, row.alias);
      }
      result = workdirs
        .filter(row => row.exists && !isTeammateProjectPath(row.path))
        .map(row => {
          const key = projectKeyComparisonKey(`local:${row.path}`, process.platform);
          const alias = aliases.get(key);
          return {
            id: row.path,
            label: alias || path.basename(row.path) || row.path,
            detail: row.path,
            ...(alias ? { alias } : {}),
          };
        });
    } else if (kind === 'bot') {
      const rows = await db
        .select({
          id: botProfiles.id,
          label: botProfiles.displayName,
          detail: botProfiles.description,
        })
        .from(botProfiles)
        .innerJoin(
          botSessionLinks,
          and(
            eq(botSessionLinks.botId, botProfiles.id),
            eq(botSessionLinks.role, 'canonical'),
            isNull(botSessionLinks.archivedAt),
          ),
        )
        .innerJoin(sessions, eq(sessions.id, botSessionLinks.sessionId))
        .where(
          and(
            eq(botProfiles.status, 'active'),
            isNull(botProfiles.hiddenAt),
            eq(sessions.status, 'active'),
            isNull(sessions.remoteHostId),
          ),
        )
        .orderBy(desc(sessions.userSendAt), desc(sessions.updatedAt));
      check();
      const counts = new Map<string, number>();
      for (const row of rows) counts.set(row.id, (counts.get(row.id) ?? 0) + 1);
      result = rows.filter(row => counts.get(row.id) === 1 && !companionHomes.isShadowed(row.id));
    } else {
      const rows = await db
        .select({ id: sessions.id, label: sessions.title, detail: sessions.workingDir })
        .from(sessions)
        .leftJoin(botSessionLinks, eq(botSessionLinks.sessionId, sessions.id))
        .where(
          and(
            eq(sessions.status, 'active'),
            isNull(sessions.remoteHostId),
            isNull(sessions.hiddenAt),
            isNull(botSessionLinks.id),
            ne(sessions.source, 'bot'),
            ne(sessions.source, 'review'),
            or(isNull(sessions.orcaRole), ne(sessions.orcaRole, 'worker')),
            isNull(sessions.orcaRemoteLead),
          ),
        )
        .orderBy(desc(sessions.userSendAt), desc(sessions.updatedAt));
      check();
      result = rows.map(row => ({ ...row, detail: row.detail || '' }));
    }
    check();
    return result;
  }

  async function getTaskReceipt(client: DbClient, receiptId: string): Promise<PluginTaskReceipt | undefined> {
    const table = pluginTaskRequests;
    const [row] = await client.drizzle
      .select({
        ...getTableColumns(table),
        payload: sql<string>`CASE WHEN length(${table.payload}) <= ${PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS} THEN ${table.payload} ELSE NULL END`,
      })
      .from(table)
      .where(eq(table.id, receiptId))
      .limit(1);
    if (row && (typeof row.payload !== 'string' || row.payload.length > PLUGIN_TASK_RECEIPT_MAX_JSON_CHARS)) {
      throw new PluginTaskError('INVALID_REQUEST', 'Task receipt exceeds the supported size');
    }
    return row as PluginTaskReceipt | undefined;
  }

  async function listTaskReceipts(
    client: DbClient,
    pluginId: string,
    operation: 'create' | 'send',
    targetId: string | null,
    after: string,
    limit: number,
  ): Promise<PluginTaskReceipt[]> {
    const table = pluginTaskRequests;
    const scope = and(
      eq(table.pluginId, pluginId),
      eq(table.operation, operation),
      targetId === null ? undefined : eq(table.targetId, targetId),
    );
    const [cursor] = after
      ? await client.drizzle.select({ createdAt: table.createdAt }).from(table).where(and(scope, eq(table.id, after))).limit(1)
      : [];
    if (after && !cursor) throw new PluginTaskError('INVALID_REQUEST', 'Invalid task cursor');
    const rows = await client.drizzle
      .select({
        ...getTableColumns(table),
        payload: operation === 'create'
          ? sql<string>`CASE WHEN json_valid(${table.payload}) THEN CASE WHEN json_type(${table.payload}) = 'object' AND coalesce(json_type(${table.payload}, '$.ownershipRevoked'), 'null') != 'true' THEN '' ELSE '{"ownershipRevoked":true}' END ELSE '{"ownershipRevoked":true}' END`
          : table.payload,
      })
      .from(table)
      .where(
        and(
          scope,
          cursor
            ? or(
                gt(table.createdAt, cursor.createdAt),
                and(eq(table.createdAt, cursor.createdAt), gt(table.id, after)),
              )
            : undefined,
        ),
      )
      .orderBy(asc(table.createdAt), asc(table.id))
      .limit(limit);
    return rows as PluginTaskReceipt[];
  }

  async function readPluginTaskSession(
    client: DbClient,
    taskId: string,
    check: () => void,
  ): Promise<(PluginTaskView & { hidden: boolean }) | null> {
    check();
    const [row] = await client.drizzle.select().from(sessions).where(eq(sessions.id, taskId)).limit(1);
    check();
    if (
      !row
      || row.source !== 'plugin'
      || row.remoteHostId
      || (row.orcaRole && row.orcaRole !== 'lead')
      || !['cc', 'codex', 'pi', 'acp'].includes(row.agentKind)
    ) {
      return null;
    }
    const resolvedConfig = await readHostPluginTaskRoute(taskId, row, deps.taskControls?.()?.runtime, check);
    const revisionConfig = {
      agentKind: resolvedConfig.agentKind,
      providerId: resolvedConfig.providerId,
      model: resolvedConfig.model,
      effort: resolvedConfig.effort,
      fastMode: resolvedConfig.fastMode,
      ...(resolvedConfig.agentDeviceId ? { agentDeviceId: resolvedConfig.agentDeviceId } : {}),
    };
    const revision = Number.parseInt(
      createHash('sha256')
        .update(JSON.stringify([revisionConfig, row.permissionMode, row.planModeEnabled, row.workingDir, row.status, row.orcaRole]))
        .digest('hex')
        .slice(0, 12),
      16,
    );
    return {
      taskId,
      title: row.title,
      status: row.status,
      revision,
      resolvedConfig,
      workingDir: row.workingDir ?? undefined,
      workspaceKind: row.workspaceKind === 'dialogue' ? 'dialogue' : 'project',
      permissionMode: row.permissionMode,
      planModeEnabled: Boolean(row.planModeEnabled),
      hidden: row.hiddenAt != null,
    };
  }

  async function readOwnedTask(
    client: DbClient,
    pluginId: string,
    taskId: string,
    check: () => void,
  ): Promise<{ view: PluginTaskView & { hidden: boolean }; receipt: PluginTaskReceipt }> {
    const receipt = await getTaskReceipt(client, taskId);
    check();
    if (!ownsTaskReceipt(receipt, pluginId)) {
      throw new PluginTaskError('TASK_NOT_FOUND', 'Task not found');
    }
    const view = await readPluginTaskSession(client, taskId, check);
    if (!view || view.status === 'deleted') {
      throw new PluginTaskError('TASK_NOT_FOUND', 'Task not found');
    }
    const confirmed = await getTaskReceipt(client, taskId);
    check();
    if (!confirmed || !ownsTaskReceipt(confirmed, pluginId)) {
      throw new PluginTaskError('TASK_NOT_FOUND', 'Task not found');
    }
    return { view, receipt: confirmed };
  }

  function readRunPayload(row: PluginTaskReceipt, pluginId: string, taskId: string) {
    if (row.operation !== 'send' || row.pluginId !== pluginId || row.targetId !== taskId) {
      throw new PluginTaskError('TASK_NOT_FOUND', 'Run not found');
    }
    const run = JSON.parse(row.payload) as StoredPluginTaskRun;
    if (run.taskId !== taskId || run.runId !== row.id || run.imAdmission !== undefined) {
      throw new PluginTaskError('TASK_NOT_FOUND', 'Run not found');
    }
    return publicRun(run);
  }

  async function reconcileRun(
    client: DbClient,
    pluginId: string,
    taskId: string,
    row: PluginTaskReceipt,
    check: () => void,
    allowPreview?: () => boolean,
  ): Promise<PluginTaskRun> {
    const run = readRunPayload(row, pluginId, taskId);
    if (taskRunSettled(run)) return run;
    const binding = deps.execution();
    const queue = unbind && binding?.tasks ? binding.tasks.queue() : null;
    const observed = queue ? queue.observe(taskId) : null;
    const latest = await getTaskReceipt(client, row.id);
    check();
    if (!latest) throw new PluginTaskError('TASK_NOT_FOUND', 'Run not found');
    const current = readRunPayload(latest, pluginId, taskId);
    if (taskRunSettled(current) || latest.revision !== row.revision) return current;
    const projected = projectObservedRun(current, deps.execution() === binding && unbind ? observed : null);
    if (!allowPreview || projected.status !== 'running' || !projected.execution) return projected;
    if (!unbind || deps.execution() !== binding || availableExecution() !== binding || !queue?.readLivePreview) return projected;
    if (!allowPreview()) return projected;
    check();
    const live = queue.readLivePreview(taskId);
    check();
    if (!unbind || deps.execution() !== binding || availableExecution() !== binding || !allowPreview()) return projected;
    return attachRunPreview(projected, live);
  }

  async function readOwnedRun(
    client: DbClient,
    pluginId: string,
    runId: string,
    check: () => void,
    allowPreview?: () => boolean,
  ): Promise<PluginTaskRun> {
    const row = await getTaskReceipt(client, runId);
    check();
    if (!row || row.pluginId !== pluginId || row.operation !== 'send') {
      throw new PluginTaskError('TASK_NOT_FOUND', 'Run not found');
    }
    await readOwnedTask(client, pluginId, row.targetId, check);
    const result = await reconcileRun(client, pluginId, row.targetId, row, check, allowPreview);
    await readOwnedTask(client, pluginId, row.targetId, check);
    if (result.preview && allowPreview && !allowPreview()) {
      const { preview: _preview, ...withoutPreview } = result;
      return withoutPreview;
    }
    return result;
  }

  function makeCompanionCore(check: () => void) {
    return createCompanionLiveLocalCore({
      listSources: () => readLocalBotSources(check),
      candidates: sources => readCompanionActivities(sources),
      pending: sessionId => [...(deps.interactions?.()?.pending(sessionId) ?? [])],
      flushMessages: async () => {},
    });
  }

  const targetPorts: HostPluginPipeTargetsPorts = {
    store(assertAuthorized) {
      const { client, check } = captureDb(assertAuthorized);
      return createPluginTargetStore(client, check);
    },
    candidates: listTargetCandidates,
    async targetForSession(sessionId, assertAuthorized): Promise<PluginTargetRef> {
      const { client, check } = captureDb(assertAuthorized);
      const links = await client.drizzle
        .select({ botId: botSessionLinks.botId, role: botSessionLinks.role, archivedAt: botSessionLinks.archivedAt })
        .from(botSessionLinks)
        .where(eq(botSessionLinks.sessionId, sessionId))
        .limit(2);
      check();
      if (links.length === 0) return { kind: 'task', id: sessionId };
      const link = links[0]!;
      if (links.length !== 1 || link.role !== 'canonical' || link.archivedAt !== null || companionHomes.isShadowed(link.botId)) {
        throw coded('TARGET_UNAVAILABLE');
      }
      const canonical = await resolveBotCanonicalSession(link.botId, client);
      check();
      if (canonical.status !== 'resolved' || canonical.sessionId !== sessionId) {
        throw coded('TARGET_UNAVAILABLE');
      }
      return { kind: 'bot', id: link.botId };
    },
    async session(kind, targetId, assertAuthorized) {
      const candidates = await listTargetCandidates(kind, assertAuthorized);
      if (!candidates.some(row => row.id === targetId)) throw coded('TARGET_UNAVAILABLE');
      if (kind === 'task') return targetId;
      const { client, check } = captureDb(assertAuthorized);
      const canonical = await resolveBotCanonicalSession(targetId, client);
      check();
      if (canonical.status !== 'resolved') throw coded('TARGET_UNAVAILABLE');
      return canonical.sessionId;
    },
    async deliverySettled(taskId, _clientId, assertAuthorized) {
      const { check } = captureDb(assertAuthorized);
      check();
      return deps.getSession(taskId)?.isTurnRunning() !== true;
    },
  };

  const targetProjects = createHostPluginTargetProjects({
    getGhost: deps.getGhost,
    execution: deps.execution,
    captureTaskDb,
    serializeWrite,
    modelRouteSources: deps.modelRouteSources,
    readSession: readPluginTaskSession,
    readLiveSession: deps.getSession,
  });

  const targetWorktrees = createHostPluginTargetWorktrees({
    execution: deps.execution,
    captureTaskDb,
    projects: guard => listTargetCandidates('project', guard),
  });

  const targetApproval = (pluginId: string) => {
    const ghost = deps.getGhost(pluginId);
    return hasPluginTargetApproval(ghost) && ghost?.approval.state === 'approved' ? ghost.approval.revision : null;
  };
  const imProjects = deps.imProjects && createHostPluginImProjects({ ...deps.imProjects, approval: targetApproval });
  const targetDelivery = createHostPluginTargetDelivery({
    projects: targetProjects,
    worktrees: targetWorktrees,
    ...(deps.invocations ? { invocations: deps.invocations } : {}),
    store(guard) {
      const { client, check } = captureDb(guard);
      return createPluginTargetStore(client, check);
    },
    approvalRevision: targetApproval,
    delegation: {
      revision(pluginId) {
        const ghost = deps.getGhost(pluginId);
        return hasPluginDelegationApproval(ghost) && ghost?.approval.state === 'approved' ? ghost.approval.revision : null;
      },
      permissionCeiling: pluginId =>
        pluginTaskDefaultsOf(deps.getGhost(pluginId), readPluginTaskConfig(pluginId, { allowMigrate: false }))?.permissionMode,
      owner() {
        const snapshot = getCurrentDbClientSnapshot();
        return snapshot && snapshot.userId === deps.ownerId && unbind && availableExecution() ? snapshot : null;
      },
    },
    candidates: listTargetCandidates,
    targetForSession: targetPorts.targetForSession,
    session: targetPorts.session,
    async acceptsInput(taskId, guard) {
      const { client, check } = captureDb(guard);
      const [row] = await client.drizzle.select({ source: sessions.source }).from(sessions)
        .where(eq(sessions.id, taskId)).limit(1);
      check();
      if (!row) throw coded('TARGET_UNAVAILABLE');
      if (row.source === 'plugin-page') throw coded('UNSUPPORTED_CAPABILITY');
    },
    pluginName: pluginId => deps.getGhost(pluginId)?.manifest.name,
    queue() {
      if (!unbind) return null;
      try { return deps.execution()?.tasks?.queue() ?? null; }
      catch { return null; }
    },
    admit() {
      const execution = deps.execution();
      if (!execution?.tasks || !unbind) throw coded('HOST_NOT_READY');
      const admit = execution.capture();
      return () => {
        admit();
        if (deps.execution() !== execution || !unbind) throw coded('PERMISSION_DENIED');
      };
    },
  });

  const companionRemote = createPluginCompanionRemote({
    ...(deps.remoteDevices ? { remote: createHostPluginCompanionDevices(deps.remoteDevices) } : {}),
    readPosition: async () => null,
    ...(deps.remoteDevices?.now ? { now: deps.remoteDevices.now } : {}),
  });
  const isRemoteCompanion = (companionId: string) => !companionHomes.isHomeHere(companionId) && companionRemote.actor(companionId) !== null;

  const companionAnswers = createHostPluginCompanionAnswers({
    remote: {
      request: (companionId, ref, guard) => companionRemote.request(companionId, ref, guard),
      resolve: (found, decision, guard) => companionRemote.resolve(found, decision, guard),
    },
    view: guard => makeCompanionCore(guard).localView(guard),
    pending: sessionId => deps.interactions?.()?.pending(sessionId) ?? [],
    respond: async (sessionId, requestId, decision) => (await deps.interactions?.()?.respond(sessionId, requestId, decision)) === true,
    pluginName: id => deps.getGhost(id)?.manifest.name,
    confirm(id, prompt, guard) {
      if (!deps.confirmCompanionAllow) throw coded('HOST_NOT_READY');
      return deps.confirmCompanionAllow(id, prompt, () => {
        try { guard(); return true; }
        catch { return false; }
      });
    },
  });

  const companionOpen = createHostPluginCompanionOpen({
    window: () => deps.taskWindow?.(),
    view: guard => makeCompanionCore(guard).localView(guard),
    isHomeHere: companionId => companionHomes.isHomeHere(companionId),
    async isLocalSession(sessionId, guard) {
      const { client, check } = captureDb(guard);
      const [row] = await client.drizzle
        .select({ status: sessions.status, remoteHostId: sessions.remoteHostId })
        .from(sessions)
        .where(eq(sessions.id, sessionId))
        .limit(1);
      check();
      return !!row && row.remoteHostId === null && row.status !== 'deleted';
    },
  });

  const observeOpen = createHostPluginObserveOpen({
    window: () => deps.taskWindow?.(),
    async assertObservableTask(taskId, guard) {
      const { check } = captureDb(guard);
      await assertPluginObservableTask(taskId);
      check();
    },
    async readSession(sessionId, guard) {
      const { client, check } = captureDb(guard);
      const row = await selectSessionWithCount(client.drizzle, sessionId);
      check();
      return row ?? null;
    },
  });
  const remoteStatus = deps.remoteDevices && createHostPluginObserveRemoteStatus(deps.remoteDevices);

  const queries = createHostPluginPipeQueryCore({
    getGhost: deps.getGhost,
    invocationsCarried: () => deps.invocations !== undefined && deps.invocations.carried?.() !== false,
    availableGhosts: deps.availableGhosts,
    readOrgImLane: deps.readOrgImLane ?? readRegisteredOrgImLane,
    sendToPlugin: deps.sendToPlugin,
    hostRequests: createHostPluginHostRequests(deps.hostRequests),
    ...(deps.capabilityConsent
      ? { consent: createHostPluginCapabilityConsent({ ...deps.capabilityConsent, getGhost: deps.getGhost }) }
      : {}),
    observe: {
      ...(remoteStatus ? {
        selfDeviceId: remoteStatus.selfDeviceId,
        remoteSessionStatus: (ids: string[], deviceId: string, guard: () => void) => remoteStatus.read(ids, deviceId, guard),
      } : {}),
      async projectTasks(project, assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        const tasks = await listPluginObserveTasks(project);
        check();
        return tasks;
      },
      async sessionStatus(ids, assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        const statuses = await listPluginSessionStatuses(ids, 'local', requestedIds => {
          const liveFlags = new Map<string, Pick<SessionActivitySnapshot, 'phase' | 'attention'>>();
          for (const sessionId of requestedIds) {
            if (deps.getSession(sessionId)?.isTurnRunning() === true) {
              liveFlags.set(sessionId, { phase: 'running', attention: false });
            }
          }
          return liveFlags;
        });
        check();
        return statuses;
      },
      openTask: (taskId, guard) => observeOpen.openTask(taskId, guard),
      openSession: (sessionId, guard) => observeOpen.openSession(sessionId, guard),
    },
    companions: {
      async list(assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        const local = await makeCompanionCore(check).localView(check);
        check();
        const hostReadAt = mergeBotReadPositions(
          new Map<string, number>(),
          readStateLedger.load(),
          readStateLedger.loadAcknowledged(),
        );
        const homes = await companionRemote.homes(new Set(local.companions.map(companion => companion.id)), check);
        check();
        const remote = await companionRemote.companions(homes);
        check();
        return [...local.companions.map(companion => {
          const readAt = hostReadAt.get(companion.id);
          return {
            ...companion,
            unread: readAt !== undefined && (companion.lastReplyAt ?? 0) > readAt,
          };
        }), ...remote];
      },
      async avatar(companionId, assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        const sources = await readLocalBotSources(check);
        const local = sources.find(source => source.id === companionId && companionHomes.isHomeHere(source.id));
        const actor = !local && isRemoteCompanion(companionId) ? companionRemote.actor(companionId) : null;
        if (!local && !actor) throw coded('TARGET_UNAVAILABLE');
        const avatar = (local?.avatar ?? actor?.avatar ?? '').trim();
        const name = local?.name ?? actor?.name ?? '';
        const fallback = isSingleBotAvatarGrapheme(avatar) ? avatar : Array.from(name.trim())[0] ?? '?';
        check();
        return { src: null, fallback };
      },
      async reply(companionId, assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        if (isRemoteCompanion(companionId)) return await companionRemote.reply(companionId, check);
        const reply = await makeCompanionCore(check).localReply(companionId, check);
        check();
        return reply;
      },
      async history(companionId, limit, assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        if (isRemoteCompanion(companionId)) return await companionRemote.history(companionId, limit, check);
        const history = await makeCompanionCore(check).localHistory(companionId, limit, check);
        check();
        return history;
      },
      async interaction(companionId, ref, assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        return await companionAnswers.interaction(companionId, ref, check);
      },
      async answer(ghostId, companionId, ref, answer, assertWritable) {
        const { check } = captureDb(assertWritable);
        return await companionAnswers.answer(ghostId, companionId, ref, answer, check);
      },
      async open(companionId, ref, assertAuthorized) {
        const { check } = captureDb(assertAuthorized);
        await companionOpen.open(companionId, ref, check);
      },
    },
    targets: {
      ...targetPorts,
      deliver: (pluginId, request, assertAuthorized, canWrite) =>
        targetDelivery.handle(pluginId, request, assertAuthorized, canWrite),
      delegationExecution: () => targetDelivery.delegationExecution(),
    },
    tasks: {
      async list(pluginId, after = '', limit = 50, assertAuthorized) {
        const { client, check } = captureTaskDb(assertAuthorized);
        const rows = await listTaskReceipts(client, pluginId, 'create', null, after, limit);
        check();
        const items: PluginTaskView[] = [];
        for (const row of rows) {
          if (row.payload !== '' && !ownsTaskReceipt(row, pluginId)) continue;
          const view = await readPluginTaskSession(client, row.id, check);
          if (view && view.status !== 'deleted') {
            items.push({ ...view, hidden: view.hidden === true });
          }
        }
        check();
        return { items, nextCursor: rows.length === limit ? rows.at(-1)!.id : null };
      },
      async get(pluginId, taskId, assertAuthorized) {
        const { client, check } = captureTaskDb(assertAuthorized);
        return (await readOwnedTask(client, pluginId, taskId, check)).view;
      },
      async getRun(pluginId, runId, assertAuthorized, allowPreview) {
        const { client, check } = captureTaskDb(assertAuthorized);
        return await readOwnedRun(client, pluginId, runId, check, allowPreview);
      },
      async listRuns(pluginId, taskId, after = '', limit = 50, assertAuthorized) {
        const { client, check } = captureTaskDb(assertAuthorized);
        await readOwnedTask(client, pluginId, taskId, check);
        const rows = await listTaskReceipts(client, pluginId, 'send', taskId, after, limit);
        check();
        const items: PluginTaskRun[] = [];
        for (const row of rows) {
          if ((JSON.parse(row.payload) as StoredPluginTaskRun).imAdmission !== undefined) continue;
          items.push(await reconcileRun(client, pluginId, taskId, row, check));
        }
        await readOwnedTask(client, pluginId, taskId, check);
        return { items, nextCursor: rows.length === limit ? rows.at(-1)!.id : null };
      },
      async readMessages(pluginId, request, assertAuthorized) {
        const { client, check } = captureTaskDb(assertAuthorized);
        await readOwnedTask(client, pluginId, request.taskId, check);
        check();
        let cursor: { createdAt: number; id: string; rowid?: number } | null = null;
        if (request.after) {
          try {
            cursor = JSON.parse(request.after);
            if (
              !cursor
              || typeof cursor.id !== 'string'
              || !Number.isSafeInteger(cursor.createdAt)
              || (cursor.rowid !== undefined && !Number.isSafeInteger(cursor.rowid))
            ) {
              throw new Error('Invalid cursor');
            }
          } catch {
            throw new PluginTaskError('INVALID_REQUEST', 'Invalid message cursor');
          }
        }
        const progressRun = request.progressForRun
          ? await readOwnedRun(client, pluginId, request.progressForRun, check)
          : undefined;
        if (progressRun && progressRun.taskId !== request.taskId) {
          throw new PluginTaskError('TASK_NOT_FOUND', 'Run does not belong to this task');
        }
        check();
        const page = await getMessagesForHistory({
          sessionIds: [request.taskId],
          workdir: null,
          fromMs: progressRun?.acceptedAt ?? null,
          toMs: null,
          pluginProgressInputId: progressRun?.inputMessageId,
          agentKind: null,
          roles: null,
          includeRewound: false,
          limit: request.limit ?? 50,
          cursor,
          order: 'asc',
        });
        await readOwnedTask(client, pluginId, request.taskId, check);
        check();
        return {
          ...(progressRun ? { progressForRun: progressRun.runId } : {}),
          items: page.items.map(({ id, clientId, role, content, createdAt }) => ({
            id: clientId ?? id,
            role,
            content,
            createdAt,
          })),
          nextCursor: page.nextCursor ? JSON.stringify(page.nextCursor) : null,
        };
      },
      canCreate: () => Boolean(availableExecution()),
      createPermissionModes: (pluginId) => pluginTaskCreatePermissionModes(
        deps.getGhost(pluginId)?.manifest.showTaskPreferences,
        pluginTaskDefaultsOf(deps.getGhost(pluginId), readPluginTaskConfig(pluginId, { allowMigrate: false }))?.permissionMode,
      ),
      canAutoTitle: () => Boolean(availableExecution()?.scheduleAutoTitle),
      canDispatch: () => Boolean(availableExecution()?.tasks && unbind),
      dispatch(pluginId, request, assertWritable) {
        const execution = deps.execution();
        if (!execution?.tasks || !unbind) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'No current queue');
        const admit = execution.capture();
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          admit();
          if (deps.execution() !== execution || !unbind) throw new PluginTaskError('PERMISSION_DENIED', 'Task owner changed');
        });
        const run = dispatch.prepare({
          request, pluginId, client, check, queue: execution.tasks.queue(),
          readSession: id => readPluginTaskSession(client, id, check),
          readLiveSession: deps.getSession, modelRouteSources: deps.modelRouteSources,
          getGhost: deps.getGhost, scheduleAutoTitle: execution.scheduleAutoTitle, sessionPatched: execution.sessionPatched,
          ...(deps.invocations ? { invocations: deps.invocations } : {}),
          ...(imProjects ? { imProjects } : {}),
        });
        return serializeWrite(async () => {
          const result = await run();
          if (request.kind !== 'send' || taskRunSettled(result)) return result;
          return readOwnedRun(client, pluginId, result.runId, check);
        });
      },
      canWriteAccess: () => permissions.canWriteAccess(),
      canFullAccessWriteRequest: () => permissions.canFullAccess(),
      requestWriteAccess(pluginId, request, assertWritable) {
        const { client, check } = captureTaskDb(assertWritable);
        return permissions.request(pluginId, request, check,
          async () => (await readOwnedTask(client, pluginId, request.taskId, check)).view);
      },
      canTeam: () => {
        const execution = availableExecution();
        return Boolean(execution?.team && (execution.team.available?.() ?? true) && execution.tasks && unbind);
      },
      canReadTeam: () => {
        const execution = deps.execution();
        return Boolean(execution?.team && (execution.team.available?.() ?? true) && execution.tasks && unbind);
      },
      startTeam(pluginId, request, assertWritable) {
        const execution = deps.execution();
        const team = execution?.team;
        if (!execution || !team || team.available?.() === false || !execution.tasks || !unbind) {
          throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task team orchestration is unavailable');
        }
        const admit = execution.capture();
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          admit();
          if (deps.execution() !== execution || execution.team !== team || team.available?.() === false || !unbind) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Task owner changed');
          }
        });
        return serializeWrite(() => startHostPluginTaskTeam({
          pluginId, request, client, check, team,
          getGhost: deps.getGhost, getSession: deps.getSession,
          readSession: id => readPluginTaskSession(client, id, check),
          readOwnedTask: async taskId => (await readOwnedTask(client, pluginId, taskId, check)).view,
        }));
      },
      setTeamPlan(pluginId, request, assertWritable) {
        const execution = deps.execution();
        const team = execution?.team;
        if (!execution || !team || team.available?.() === false || !execution.tasks || !unbind) {
          throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task team orchestration is unavailable');
        }
        const admit = execution.capture();
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          admit();
          if (deps.execution() !== execution || execution.team !== team || team.available?.() === false || !unbind) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Task owner changed');
          }
        });
        return serializeWrite(() => setHostPluginTaskTeamPlan({
          pluginId, request, client, check, team,
          modelRouteSources: deps.modelRouteSources,
          queue: execution.tasks!.queue(),
          drain: id => execution.tasks!.drain(id),
          getGhost: deps.getGhost, getSession: deps.getSession,
          readSession: id => readPluginTaskSession(client, id, check),
          readOwnedTask: async taskId => (await readOwnedTask(client, pluginId, taskId, check)).view,
        }));
      },
      getTeam(pluginId, request, assertAuthorized) {
        const execution = deps.execution();
        const team = execution?.team;
        if (!execution || !team || team.available?.() === false || !execution.tasks || !unbind) {
          throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task team orchestration is unavailable');
        }
        const queue = execution.tasks.queue();
        const { client, check } = captureTaskDb(() => {
          assertAuthorized();
          if (deps.execution() !== execution || execution.team !== team || team.available?.() === false || !unbind) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Task owner changed');
          }
        });
        return getHostPluginTaskTeam({
          pluginId, request, client, check, team, queue,
          getGhost: deps.getGhost, getSession: deps.getSession,
          readSession: id => readPluginTaskSession(client, id, check),
          readOwnedTask: async taskId => (await readOwnedTask(client, pluginId, taskId, check)).view,
        });
      },
      releaseWorker(pluginId, request, assertWritable) {
        const execution = deps.execution();
        const team = execution?.team;
        if (!execution || !team || team.available?.() === false || !execution.tasks || !unbind) {
          throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task team orchestration is unavailable');
        }
        const admit = execution.capture();
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          admit();
          if (deps.execution() !== execution || execution.team !== team || team.available?.() === false || !unbind) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Task owner changed');
          }
        });
        return serializeWrite(() => releaseHostPluginTaskWorker({
          pluginId, request, client, check, team,
          getGhost: deps.getGhost, getSession: deps.getSession,
          readSession: id => readPluginTaskSession(client, id, check),
          readOwnedTask: async taskId => (await readOwnedTask(client, pluginId, taskId, check)).view,
        }));
      },
      create(pluginId, request, assertWritable) {
        const execution = deps.execution();
        if (!execution) throw new PluginTaskError('HOST_NOT_READY', 'Plugin task execution is unavailable', true);
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          if (execution !== deps.execution()) throw new PluginTaskError('PERMISSION_DENIED', 'Task runtime changed');
        });
        const run = preparePluginTaskCreation({
          pluginId, request, client, check, execution,
          opened: request.callId ? permissions.begin(pluginId, request, check) : undefined,
          modelRouteSources: deps.modelRouteSources,
          readSession: id => readPluginTaskSession(client, id, check),
          getGhost: deps.getGhost,
          ...(imProjects ? { imProjects } : {}),
        });
        return serializeWrite(run);
      },
      setHidden(pluginId, taskId, hidden, assertWritable) {
        const { client, check } = captureTaskDb(assertWritable);
        return serializeWrite(async () => {
          check();
          const task = await readOwnedTask(client, pluginId, taskId, check);
          if (task.view.hidden !== hidden) {
            await deps.setSessionHidden({
              sessionId: taskId,
              hidden,
              db: client,
              assertCurrent: check,
              expectedPluginTask: task.receipt,
            });
          }
          check();
          const { view } = await readOwnedTask(client, pluginId, taskId, check);
          if (view.hidden !== hidden) throw new PluginTaskError('REVISION_CONFLICT', 'Task visibility changed', true);
          return view;
        });
      },
      async models(_pluginId, assertAuthorized) {
        const { check } = captureTaskDb(assertAuthorized);
        const result = await listHostPluginTaskModels(deps.modelRouteSources(), check);
        check();
        return result;
      },
      canSetModel: () => Boolean(deps.taskControls?.()?.runtime),
      canPluginDefaultModel: () => Boolean(deps.taskControls?.()?.runtime && availableExecution()?.defaultRoute),
      canRunPreview: () => {
        const execution = availableExecution();
        if (!execution?.tasks || !unbind) return false;
        try { return typeof execution.tasks.queue().readLivePreview === 'function'; }
        catch { return false; }
      },
      setModel(pluginId, request, assertWritable) {
        const control = deps.taskControls?.()?.runtime;
        if (!control) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
        const execution = deps.execution();
        const defaultRoute = execution?.defaultRoute;
        if (request.route === 'plugin-default' && !defaultRoute) {
          throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'This task operation is unavailable on this Host');
        }
        const admit = execution?.capture();
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          admit?.();
          if (deps.taskControls?.()?.runtime !== control || (execution && deps.execution() !== execution)) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Task runtime changed');
          }
        });
        const run = preparePluginTaskModelChange({
          pluginId, request, client, check, control, modelRouteSources: deps.modelRouteSources,
          defaultRoute, getGhost: deps.getGhost,
          readSession: id => readPluginTaskSession(client, id, check),
        });
        return serializeWrite(run);
      },
      canOpen: () => Boolean(deps.taskWindow?.()),
      async open(pluginId, taskId, assertAuthorized) {
        const window = deps.taskWindow?.();
        if (!window) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
        const { client, check } = captureTaskDb(assertAuthorized);
        return openHostPluginTask({
          pluginId, taskId, check, window,
          getTask: async (owner, id) => (await readOwnedTask(client, owner, id, check)).view,
        });
      },
      canArchive: () => Boolean(deps.taskControls?.()?.archive && availableExecution()?.tasks),
      archive(pluginId, taskId, assertWritable) {
        const archive = deps.taskControls?.()?.archive;
        const execution = deps.execution();
        if (!archive || !execution?.tasks) throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
        const admit = execution.capture();
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          admit();
          if (deps.execution() !== execution || deps.taskControls?.()?.archive !== archive) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Task owner changed');
          }
        });
        const run = preparePluginTaskArchive({
          pluginId, taskId, client, check, archive, tasks: execution.tasks,
          readSession: id => readPluginTaskSession(client, id, check),
        });
        return serializeWrite(run);
      },
      canImProjects: () => Boolean(imProjects && deps.taskControls?.()?.runtime),
      canRestoreImProject: () => Boolean(deps.taskControls?.()?.restore),
      ...(imProjects ? {
        async imProject(pluginId, request, assertAllowed) {
          const following = request.kind === 'followImProject';
          const execution = deps.execution();
          const controls = deps.taskControls?.();
          if (following && (!execution?.tasks || !controls?.runtime)) {
            throw new PluginTaskError('UNSUPPORTED_CAPABILITY', 'Task operation is unavailable');
          }
          const admit = request.kind === 'imProjects' || request.kind === 'imProjectConfig' ? undefined : execution?.capture();
          const { client, check } = captureTaskDb(() => {
            assertAllowed();
            admit?.();
            if (following && (deps.execution() !== execution || deps.taskControls?.() !== controls)) {
              throw new PluginTaskError('PERMISSION_DENIED', 'Task runtime changed');
            }
          });
          if (request.kind === 'imProjects') return imProjects.list(pluginId, check);
          const input = {
            pluginId, client, check, imProjects,
            readSession: (id: string) => readPluginTaskSession(client, id, check),
            ceiling: () => imProjectPermissionCeiling(
              pluginTaskDefaultsOf(deps.getGhost(pluginId), readPluginTaskConfig(pluginId, { allowMigrate: false }))),
          };
          if (request.kind === 'followImProject') {
            return serializeWrite(preparePluginImProjectFollow({
              ...input, request, control: controls!.runtime!, tasks: execution!.tasks!, restore: controls!.restore,
              modelRouteSources: deps.modelRouteSources,
            }));
          }
          const service = createImProjectService(input);
          if (request.kind === 'imProjectConfig') return imProjects.config(pluginId, request.imProject, service);
          return imProjects.confirm({
            ...input, request, service, serialize: serializeWrite,
            pluginName: deps.getGhost(pluginId)?.manifest.name ?? pluginId,
          });
        },
      } satisfies Pick<HostPluginPipeTasksPorts, 'imProject'> : {}),
      canPage: () => Boolean(deps.pageViews?.() && availableExecution()?.sessionPatched),
      page(pluginId, request, assertWritable) {
        const execution = deps.execution();
        const resolve = deps.pageViews?.();
        const sessionPatched = execution?.sessionPatched;
        if (!execution || !resolve || !sessionPatched) {
          throw new PluginTaskError('HOST_NOT_READY', 'Plugin page tasks are unavailable', true);
        }
        const admit = execution.capture();
        const { client, check } = captureTaskDb(() => {
          assertWritable();
          admit();
          if (deps.execution() !== execution || deps.pageViews?.() !== resolve) {
            throw new PluginTaskError('PERMISSION_DENIED', 'Plugin page owner changed');
          }
        });
        const run = preparePluginPageTask({
          pluginId, request, client, check,
          pages: { resolve, sessionCreated: id => execution.sessionCreated(id), sessionPatched },
        });
        return serializeWrite(run);
      },
    },
  });
  return {
    ...queries,
    targetReview: targetDelivery.review,
    bindTaskQueue(ports: HostPluginTaskExecutionPorts) {
      unbind?.();
      dispatch.reset();
      permissions.bind(ports);
      targetDelivery.reset();
      targetWorktrees.interrupt();
      unbind = ports.tasks?.bind({
        ...dispatch.hooks,
        onTargetAccepted: targetDelivery.accepted,
        onSettled(...args) {
          dispatch.hooks.onSettled(...args);
          targetDelivery.settled(...args);
        },
      });
      void targetWorktrees.recover();
    },
    recoverTaskWriteAccess: permissions.recover,
    flushTaskWrites(id) {
      const writes = dispatch.flush(id);
      const pending = permissions.flush();
      const targets = targetDelivery.flush();
      const cleanup = id === undefined ? targetWorktrees.flush() : undefined;
      const all = [writes, pending, targets, cleanup].filter(item => item !== undefined);
      return all.length > 1 ? Promise.all(all) : all[0];
    },
    invalidatePlugin(id?: string) {
      permissions.invalidatePlugin(id);
    },
    pause() {
      dispatch.reset();
      targetDelivery.hold();
      permissions.invalidatePlugin();
      targetWorktrees.interrupt();
      queries.pause();
    },
    resume() {
      targetDelivery.resume();
      void targetWorktrees.recover();
    },
    close() {
      unbind?.();
      unbind = undefined;
      dispatch.reset();
      targetDelivery.reset();
      targetWorktrees.interrupt();
      permissions.reset();
      queries.close();
    },
  } satisfies HostPluginPipeQueries & { bindTaskQueue(ports: HostPluginTaskExecutionPorts): void; recoverTaskWriteAccess: typeof permissions.recover;
    invalidatePlugin(id?: string): void;
    targetReview: HostPluginTargetReview; resume(): void };
}

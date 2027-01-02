import { readImRuntimePorts } from './runtimePorts.js';
import { mayRefineTaskTitle } from '../../maker-ipc/createdTaskTitles.js';
import { createHash, randomUUID } from 'node:crypto';

import { and, desc, eq, sql } from 'drizzle-orm';
import type { IdentityKey } from '@cindy/im';
import type { AgentKind, Effort, EngineKind, PermissionMode } from '@cindy/maker-core';
import type { ProviderView } from '@cindy/model-providers';
import { permissionModeOrAsk } from '@cindy/maker-shared/permission-mode';

import { getDbClient } from '../../localDb/client/current';
import { makerToDbEngineKind } from '../../../shared/agentKindConversion';
import { sessions } from '../../localDb/schema';
import { withSessionRouteLock } from '../../localDb/sessionRouteLock';
import { createLogger, maskPath } from '../../logger';
import { setSessionProvider } from '../../maker-host/session-provider-store';
import {
  getImDefaultEffortFor,
  resolveImSessionDefaults,
  type ResolvedImSessionDefaults,
} from '../defaultSessionSettings';
import {
  buildImDefaultRouteRecord,
  parseImWorkspaceOrigin,
  type ImWorkspaceOrigin,
} from './channelDefaultRoute';
import { captureChannelAccount, openChannelSession } from './openChannelSession';
import { getModelGroupStartBridge } from '../../model-groups/startBridge.js';
import type { ImOrchestratorConfig, ImSessionNamespace } from './types';

const log = createLogger('im:repo');

export function toCoreAgentKind(kind: string): AgentKind {
  return kind === 'codex' || kind === 'pi' ? kind : 'claude-code';
}

export function toCoreEngineKind(kind: string): EngineKind {
  return kind === 'acp' ? 'acp' : toCoreAgentKind(kind);
}

function toDbAgentKind(kind: EngineKind): string {
  return makerToDbEngineKind(kind);
}

export interface ImSessionRow {
  initialTitle?: string;
  agentDeviceId?: string | null;
  id: string;
  agentKind: EngineKind;
  workingDir: string;
  model: string;
  effort: Effort | '';
  permissionMode: PermissionMode;
  fastMode: boolean | 'ultrafast';
  sdkSessionId: string | null;
  remoteHostId?: string | null;
  providerId: string | null;
  workspaceKind?: 'project' | 'dialogue' | null;
  defaultRouteFingerprint?: string;
  laneWorkingDir?: boolean;
  workspaceOrigin?: ImWorkspaceOrigin;
  modelGroupStart?: string;
}

export interface SessionModelRouteSnapshot {
  agentDeviceId?: string | null;
  model: string;
  effort: Effort | '';
  providerId: string | null;
  fastMode?: boolean | 'ultrafast';
}

export interface ImSessionRepo {
  forFeishuGroupMember?(parentId: string, memberId: string): ImSessionRepo;
  sessionIdFor(botContextId: string, userId: string, scopeKey?: string): string;
  findActiveSession(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<ImSessionRow | null>;
  peekSession(botContextId: string, userId: string, scopeKey?: string): Promise<ImSessionRow | null>;
  peekSessionById(sessionId: string): Promise<ImSessionRow | null>;
  prepareNewSession(
    botContextId: string,
    userId: string,
    scopeKey?: string,
    providerSnapshot?: ProviderView[] | null,
  ): Promise<ImSessionRow>;
  createSession(
    botContextId: string,
    userId: string,
    scopeKey?: string,
    prepared?: ImSessionRow,
  ): Promise<ImSessionRow>;
  createFreshSession?(
    botContextId: string,
    userId: string,
    scopeKey?: string,
    prepared?: ImSessionRow,
    detachBinding?: { identity: IdentityKey; targetSessionId: string } | null,
  ): Promise<{ current: ImSessionRow; previous: ImSessionRow | null }>;
  getDefaultEffortFor(modelId: string, agentKind?: AgentKind): Effort;
}

const preparedAccounts = new WeakMap<ImSessionRow, () => void>();

export function createImSessionRepo(
  config: ImOrchestratorConfig,
  ns: ImSessionNamespace,
  options: { projectSwitching?: boolean } = {},
): ImSessionRepo {
  const pathImpliesProject = options.projectSwitching === true;
  function defaultEffortFor(modelId: string, agentKind: AgentKind = config.agentKind): Effort {
    return getImDefaultEffortFor(agentKind, modelId, config.effortOverrides);
  }

  function correctedWorkspaceKind(botContextId: string): Record<string, unknown> {
    if (!ns.workspaceKind) return {};
    if (!pathImpliesProject) return { workspaceKind: ns.workspaceKind };
    const managedDir = ns.ensureWorkingDir(botContextId);
    return {
      workspaceKind: sql`case when ${sessions.workingDir} is null or ${sessions.workingDir} = ${managedDir} then ${ns.workspaceKind} else 'project' end`,
    };
  }

  function readWorkspaceKind(
    workingDir: string | null,
    storedKind: 'project' | 'dialogue' | null,
    botContextId: string,
  ): 'project' | 'dialogue' | null {
    if (!pathImpliesProject) return storedKind;
    if (ns.workspaceKind !== 'dialogue' || !workingDir) return storedKind;
    return workingDir === ns.ensureWorkingDir(botContextId) ? 'dialogue' : 'project';
  }

  function channelRouteWhere(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ) {
    const markers = ns.extraInsertColumns(botContextId, userId, scopeKey);
    if (typeof markers.feishuBotAppId === 'string' && typeof markers.feishuOpenId === 'string') {
      return and(
        eq(sessions.source, ns.source),
        eq(sessions.feishuBotAppId, markers.feishuBotAppId),
        eq(sessions.feishuOpenId, markers.feishuOpenId),
        typeof markers.imUserId === 'string' ? eq(sessions.imUserId, markers.imUserId)
          : markers.feishuOpenId.startsWith('g/')
            ? sql`coalesce(${sessions.imUserId}, '') not like 'feishu-member:%'` : undefined,
        eq(sessions.status, 'active'),
      );
    }
    if (typeof markers.imBotContextId === 'string' && typeof markers.imUserId === 'string') {
      return and(
        eq(sessions.source, ns.source),
        eq(sessions.imBotContextId, markers.imBotContextId),
        eq(sessions.imUserId, markers.imUserId),
        eq(sessions.status, 'active'),
      );
    }
    return null;
  }

  async function selectActiveChannelRow(
    botContextId: string,
    userId: string,
    scopeKey?: string,
  ): Promise<typeof sessions.$inferSelect | null> {
    const db = getDbClient().drizzle;
    const routeWhere = channelRouteWhere(botContextId, userId, scopeKey);
    if (routeWhere) {
      const rows = await db
        .select()
        .from(sessions)
        .where(routeWhere)
        .orderBy(desc(sessions.createdAt), desc(sessions.id))
        .limit(1);
      if (rows[0]?.status === 'active') return rows[0];
    }
    const legacyId = ns.sessionIdFor(botContextId, userId, scopeKey);
    const rows = await db.select().from(sessions).where(eq(sessions.id, legacyId)).limit(1);
    return rows[0]?.status === 'active' ? rows[0] : null;
  }

  return {
    forFeishuGroupMember(parentId, memberId) {
      const key = createHash('sha256').update(JSON.stringify([parentId, memberId])).digest('hex');
      const scoped = Object.create(ns) as ImSessionNamespace;
      scoped.sessionIdFor = () => `feishu_member_${key}`;
      scoped.extraInsertColumns = (bot, user) => ({
        ...ns.extraInsertColumns(bot, user), imUserId: `feishu-member:${key}`,
      });
      return createImSessionRepo(config, scoped, options);
    },
    sessionIdFor: (botContextId, userId, scopeKey) =>
      ns.sessionIdFor(botContextId, userId, scopeKey),
    getDefaultEffortFor: defaultEffortFor,

    async peekSession(botContextId, userId, scopeKey) {
      const row = await selectActiveChannelRow(botContextId, userId, scopeKey);
      if (!row) return null;
      const workspaceOrigin = parseImWorkspaceOrigin(row.imDefaultRoute);
      return {
        id: row.id,
        agentKind: toCoreEngineKind(row.agentKind),
        workingDir: row.workingDir ?? ns.ensureWorkingDir(botContextId, userId),
        model: row.model,
        effort: row.effort,
        permissionMode: row.permissionMode,
        fastMode: row.fastMode,
        sdkSessionId: row.sdkSessionId,
        remoteHostId: row.remoteHostId ?? null,
        providerId: row.providerId ?? null,
        agentDeviceId: row.agentDeviceId ?? null,
        workspaceKind: readWorkspaceKind(row.workingDir, row.workspaceKind ?? null, botContextId),
        ...(workspaceOrigin ? { workspaceOrigin } : {}),
      };
    },

    async findActiveSession(botContextId, userId, scopeKey) {
      const routeId = ns.sessionIdFor(botContextId, userId, scopeKey);
      const db = getDbClient().drizzle;
      const result = await withSessionRouteLock(routeId, async () => {
        const row = await selectActiveChannelRow(botContextId, userId, scopeKey);
        if (!row) return null;
        const workspaceKind = readWorkspaceKind(
          row.workingDir,
          row.workspaceKind ?? null,
          botContextId,
        );
        let workspaceKindCorrected = false;
        if (workspaceKind !== null && workspaceKind !== row.workspaceKind) {
          await db
            .update(sessions)
            .set({ ...correctedWorkspaceKind(botContextId), updatedAt: Date.now() })
            .where(eq(sessions.id, row.id));
          workspaceKindCorrected = true;
        }
        return { row, workspaceKind, workspaceKindCorrected };
      });
      if (!result) return null;
      const { row, workspaceKind } = result;
      if (result.workspaceKindCorrected) {
        log.info(`corrected ${ns.source} session workspaceKind id=${row.id} -> ${workspaceKind}`);
        readImRuntimePorts().sessionCreated(row.id);
      }
      return {
        id: row.id,
        agentKind: toCoreEngineKind(row.agentKind),
        workingDir: row.workingDir ?? ns.ensureWorkingDir(botContextId, userId),
        model: row.model,
        effort: row.effort,
        permissionMode: row.permissionMode,
        fastMode: row.fastMode,
        sdkSessionId: row.sdkSessionId,
        remoteHostId: row.remoteHostId ?? null,
        providerId: row.providerId ?? null,
        agentDeviceId: row.agentDeviceId ?? null,
        workspaceKind,
      };
    },

    async peekSessionById(sessionId) {
      const db = getDbClient().drizzle;
      const rows = await db.select().from(sessions).where(eq(sessions.id, sessionId)).limit(1);
      const row = rows[0];
      if (!row?.workingDir) return null;
      return {
        id: row.id,
        agentKind: toCoreEngineKind(row.agentKind),
        workingDir: row.workingDir,
        model: row.model,
        effort: row.effort,
        permissionMode: row.permissionMode,
        fastMode: row.fastMode,
        sdkSessionId: row.sdkSessionId,
        remoteHostId: row.remoteHostId ?? null,
        providerId: row.providerId ?? null,
        agentDeviceId: row.agentDeviceId ?? null,
        workspaceKind: row.workspaceKind ?? null,
      };
    },

    async prepareNewSession(botContextId, userId, scopeKey, providerSnapshot) {
      const assertAccount = captureChannelAccount();
      const id = ns.sessionIdFor(botContextId, userId, scopeKey);
      const laneWorkingDir = await ns.laneWorkingDirFor?.(botContextId, userId);
      const workingDir = laneWorkingDir ?? ns.ensureWorkingDir(botContextId, userId);
      const routeOverride = ns.routeOverrideFor?.(botContextId, userId) ?? null;
      const laneProject = laneWorkingDir
        ? ns.laneProjectDefaultsFor?.(botContextId, userId, laneWorkingDir) ?? null
        : null;
      const row = rowFromDefaults(
        id,
        workingDir,
        !routeOverride && laneProject
          ? await laneProject.resolve(providerSnapshot, { newTask: true })
          : await resolveImSessionDefaults(config, providerSnapshot, ns.source, routeOverride, { newTask: true }),
      );
      if (laneWorkingDir !== undefined) {
        row.workspaceKind = laneWorkingDir === null ? 'dialogue' : 'project';
        row.laneWorkingDir = true;
      }
      const overridden = ns.permissionModeFor?.(userId, laneProject?.permissionMode ?? null, botContextId) ?? null;
      if (overridden) row.permissionMode = overridden;
      preparedAccounts.set(row, assertAccount);
      return row;
    },

    async createSession(botContextId, userId, scopeKey, prepared) {
      let defaults = prepared ?? (await this.prepareNewSession(botContextId, userId, scopeKey));
      const assertAccount = preparedAccounts.get(defaults) ?? captureChannelAccount();
      assertAccount();
      const db = getDbClient().drizzle;
      const routeId = ns.sessionIdFor(botContextId, userId, scopeKey);
      if (defaults.id === routeId) {
        const priorRows = await db
          .select({ status: sessions.status })
          .from(sessions)
          .where(eq(sessions.id, routeId))
          .limit(1);
        assertAccount();
        if (priorRows[0] && priorRows[0].status !== 'active') {
          defaults = { ...defaults, id: randomUUID() };
        }
      }
      const now = Date.now();
      const initialTitle = ns.defaultTitle(userId);
      let row = defaults;
      const persisted = await openChannelSession(defaults.id, {
        agentKind: defaults.agentKind,
        model: defaults.model,
        providerId: defaults.providerId,
        agentDeviceId: defaults.agentDeviceId ?? null,
        effort: defaults.effort,
        fastMode: defaults.fastMode,
        permissionMode: defaults.permissionMode,
        workingDir: defaults.workingDir,
        ...((defaults.workspaceKind ?? ns.workspaceKind)
          ? { workspaceKind: (defaults.workspaceKind ?? ns.workspaceKind) as 'project' | 'dialogue' }
          : {}),
        title: initialTitle,
      }, (admitted, assertCurrent) => {
        row = { ...defaults, ...admitted };
        return withSessionRouteLock(routeId, async () => {
          assertCurrent();
          const activeRow = await selectActiveChannelRow(botContextId, userId, scopeKey);
          if (activeRow) {
            return { row: activeRow, isFreshInsert: false };
          }
          const priorRows = await db
            .select({ status: sessions.status })
            .from(sessions)
            .where(eq(sessions.id, row.id))
            .limit(1);
          if (priorRows[0] && priorRows[0].status !== 'active') {
            row = { ...row, id: randomUUID() };
          }
          const isFreshInsert = !priorRows[0] || priorRows[0].status !== 'active';
          await db
            .insert(sessions)
            .values({
              id: row.id,
              title: initialTitle,
              ...(row.workspaceKind ?? ns.workspaceKind
                ? { workspaceKind: row.workspaceKind ?? ns.workspaceKind }
                : {}),
              workingDir: row.workingDir,
              model: row.model,
              effort: row.effort as Effort,
              permissionMode: row.permissionMode,
              fastMode: row.fastMode,
              status: 'active',
              agentKind: toDbAgentKind(row.agentKind),
              providerId: row.providerId,
              agentDeviceId: row.agentDeviceId ?? null,
              imDefaultRoute: defaultRouteRecordFor(row, row.workspaceKind ?? ns.workspaceKind),
              source: ns.source,
              ...ns.extraInsertColumns(botContextId, userId, scopeKey),
              createdAt: now,
              updatedAt: now,
              userSendAt: now,
            })
            .onConflictDoUpdate({
              target: sessions.id,
              set: {
                status: 'active',
                source: ns.source,
                ...correctedWorkspaceKind(botContextId),
                ...ns.extraInsertColumns(botContextId, userId, scopeKey),
                updatedAt: now,
                userSendAt: now,
              },
            });
          const persistedRows = await db
            .select()
            .from(sessions)
            .where(eq(sessions.id, row.id))
            .limit(1);
          return { row: persistedRows[0], isFreshInsert };
        });
      }, assertAccount);
      const persistedRow = persisted?.row;
      const result: ImSessionRow = persistedRow
        ? {
            id: persistedRow.id,
            agentKind: toCoreEngineKind(persistedRow.agentKind),
            workingDir: persistedRow.workingDir ?? row.workingDir,
            model: persistedRow.model,
            effort: persistedRow.effort,
            permissionMode: persistedRow.permissionMode,
            fastMode: persistedRow.fastMode,
            sdkSessionId: persistedRow.sdkSessionId,
            remoteHostId: persistedRow.remoteHostId ?? null,
            providerId: persistedRow.providerId ?? null,
            agentDeviceId: persistedRow.agentDeviceId ?? null,
          }
        : row;
      log.info(
        `created ${ns.source} session id=${result.id} workingDir=${maskPath(result.workingDir)} ` +
          `agent=${result.agentKind} model=${result.model} effort=${result.effort} ` +
          `provider=${result.providerId ?? 'default'} permissionMode=${result.permissionMode}`,
      );
      if (persisted?.isFreshInsert && defaults.modelGroupStart) {
        getModelGroupStartBridge()?.attach(result.id, defaults.modelGroupStart);
      }
      readImRuntimePorts().sessionCreated(result.id);
      if (ns.resolveSessionTitle && persisted?.isFreshInsert) {
        try {
          const resolved = await ns.resolveSessionTitle(userId, scopeKey);
          assertAccount();
          if (resolved && mayRefineTaskTitle(result.id)) {
            const updated = await db
              .update(sessions)
              .set({ title: resolved })
              .where(and(eq(sessions.id, result.id), eq(sessions.title, initialTitle)))
              .returning({ id: sessions.id });
            assertAccount();
            if (updated.length) {
              result.initialTitle = resolved;
              readImRuntimePorts().sessionPatched(result.id, { title: resolved });
            }
          }
        } catch (err) {
          const msg = err instanceof Error ? err.message : String(err);
          log.warn(`resolveSessionTitle failed for ${ns.source} session (non-fatal): ${msg}`);
        }
      }
      return result;
    },

    async createFreshSession(botContextId, userId, scopeKey, prepared, detachBinding) {
      if (ns.createTaskOnNew === false) {
        throw new Error(`${ns.source} does not create a new task for /new`);
      }
      const routeId = ns.sessionIdFor(botContextId, userId, scopeKey);
      const assertAccount = (prepared && preparedAccounts.get(prepared)) || captureChannelAccount();
      return withSessionRouteLock(routeId, async () => {
        const previous = await this.peekSession(botContextId, userId, scopeKey);
        const defaults = prepared ?? (await this.prepareNewSession(botContextId, userId, scopeKey));
        const hasConfiguredLaneProject =
          defaults.laneWorkingDir === true && defaults.workspaceKind === 'project';
        const manualWorkspace = pathImpliesProject && previous?.workspaceOrigin === 'manual';
        const useDefaultsWorkspace =
          !manualWorkspace && (
            hasConfiguredLaneProject ||
            !pathImpliesProject ||
            previous?.workspaceOrigin === 'settings'
          );
        const workspaceOrigin: ImWorkspaceOrigin | undefined = manualWorkspace
          ? 'manual'
          : hasConfiguredLaneProject
            ? 'settings'
            : undefined;
        const fresh: ImSessionRow = {
          ...defaults,
          id: randomUUID(),
          workingDir: useDefaultsWorkspace
            ? defaults.workingDir
            : (previous?.workingDir ?? defaults.workingDir),
          workspaceKind: useDefaultsWorkspace
            ? (defaults.workspaceKind ?? ns.workspaceKind)
            : (previous?.workspaceKind ?? defaults.workspaceKind ?? ns.workspaceKind),
          laneWorkingDir: hasConfiguredLaneProject ? true : undefined,
          ...(workspaceOrigin ? { workspaceOrigin } : {}),
          sdkSessionId: null,
        };
        const rotateAdmitted = async (): Promise<{
          current: ImSessionRow;
          previous: ImSessionRow | null;
        }> =>
          openChannelSession(fresh.id, {
            agentKind: fresh.agentKind,
            model: fresh.model,
            providerId: fresh.providerId,
            agentDeviceId: fresh.agentDeviceId ?? null,
            effort: fresh.effort,
            fastMode: fresh.fastMode,
            permissionMode: fresh.permissionMode,
            workingDir: fresh.workingDir,
            workspaceKind: (fresh.workspaceKind ?? ns.workspaceKind ?? 'project') as 'project' | 'dialogue',
            title: ns.defaultTitle(userId),
          }, (admitted, assertCurrent) => {
            Object.assign(fresh, admitted);
            return rotate(assertCurrent);
          }, assertAccount);
        const rotate = async (
          assertCurrent: () => void,
        ): Promise<{
          current: ImSessionRow;
          previous: ImSessionRow | null;
        }> => {
          assertCurrent();
          const client = getDbClient();
          const now = Date.now();
          const markers = ns.extraInsertColumns(botContextId, userId, scopeKey);
          const imBotContextId = typeof markers.imBotContextId === 'string' ? markers.imBotContextId : null;
          const imUserId = typeof markers.imUserId === 'string' ? markers.imUserId : null;
          const feishuBotAppId = typeof markers.feishuBotAppId === 'string' ? markers.feishuBotAppId : null;
          const feishuOpenId = typeof markers.feishuOpenId === 'string' ? markers.feishuOpenId : null;
          if (!(imBotContextId && imUserId) && !(feishuBotAppId && feishuOpenId)) {
            throw new Error(`${ns.source} fresh-task routing markers are invalid`);
          }
          const result = await client.tx('im.rotateSession', {
            previousSessionId: previous?.id ?? null,
            detachBinding: detachBinding
              ? {
                  channel: detachBinding.identity.channel,
                  botContextId: detachBinding.identity.botContextId,
                  userId: detachBinding.identity.userId,
                  scopeKey: detachBinding.identity.scopeKey ?? '',
                  targetSessionId: detachBinding.targetSessionId,
                }
              : null,
            session: {
              id: fresh.id,
              title: ns.defaultTitle(userId),
              workingDir: fresh.workingDir,
              workspaceKind: fresh.workspaceKind ?? ns.workspaceKind ?? 'project',
              model: fresh.model,
              effort: fresh.effort,
              permissionMode: fresh.permissionMode,
              fastMode: fresh.fastMode,
              agentKind: toDbAgentKind(fresh.agentKind),
              providerId: fresh.providerId,
              agentDeviceId: fresh.agentDeviceId ?? null,
              imDefaultRoute: defaultRouteRecordFor(fresh),
              source: ns.source,
              ...(imBotContextId ? { imBotContextId } : {}),
              ...(imUserId ? { imUserId } : {}),
              ...(feishuBotAppId ? { feishuBotAppId } : {}),
              ...(feishuOpenId ? { feishuOpenId } : {}),
            },
            now,
          });
          if (fresh.providerId && fresh.agentKind !== 'acp') setSessionProvider(fresh.id, fresh.providerId);
          if (defaults.modelGroupStart) {
            getModelGroupStartBridge()?.attach(fresh.id, defaults.modelGroupStart);
          }
          log.info(
            `created fresh ${ns.source} session id=${fresh.id} workingDir=${maskPath(fresh.workingDir)} ` +
              `agent=${fresh.agentKind} model=${fresh.model} effort=${fresh.effort} ` +
              `provider=${fresh.providerId ?? 'default'} permissionMode=${fresh.permissionMode}`,
          );
          readImRuntimePorts().sessionCreated(fresh.id);
          if (previous && result.previousStatus !== 'deleted') {
            readImRuntimePorts().sessionPatched(previous.id, { status: 'archived' });
          }
          return { current: fresh, previous };
        };
        if (previous && previous.id !== routeId) {
          return withSessionRouteLock(previous.id, rotateAdmitted);
        }
        return rotateAdmitted();
      });
    },
  };
}

function rowFromDefaults(
  id: string,
  workingDir: string,
  defaults: ResolvedImSessionDefaults,
): ImSessionRow {
  return {
    id,
    agentKind: defaults.agentKind,
    workingDir,
    model: defaults.model,
    effort: defaults.effort as Effort,
    permissionMode: defaults.permissionMode,
    fastMode: defaults.fastMode,
    sdkSessionId: null,
    remoteHostId: null,
    providerId: defaults.providerId,
    agentDeviceId: defaults.agentDeviceId ?? null,
    defaultRouteFingerprint: defaults.fingerprint,
    ...(defaults.modelGroupStart ? { modelGroupStart: defaults.modelGroupStart } : {}),
  };
}

function defaultRouteRecordFor(
  row: ImSessionRow,
  workspaceKind: 'project' | 'dialogue' | null | undefined = row.workspaceKind,
): string | null {
  if (!row.defaultRouteFingerprint) return null;
  const workspaceOrigin: ImWorkspaceOrigin | undefined =
    row.workspaceOrigin ?? (row.laneWorkingDir && workspaceKind === 'project' ? 'settings' : undefined);
  return buildImDefaultRouteRecord(
    row.defaultRouteFingerprint,
    {
      agentKind: row.agentKind,
      model: row.model,
      providerId: row.providerId,
      ...(row.agentDeviceId ? { agentDeviceId: row.agentDeviceId } : {}),
      effort: row.effort,
    },
    undefined,
    workspaceOrigin ? { workspaceOrigin } : undefined,
  );
}

export async function touchUserSent(sessionId: string): Promise<void> {
  const db = getDbClient().drizzle;
  const now = Date.now();
  await db
    .update(sessions)
    .set({ userSendAt: now, updatedAt: now })
    .where(eq(sessions.id, sessionId));
}

export async function clearContext(sessionId: string): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({
      sdkSessionId: null,
      clearedAt: Date.now(),
      updatedAt: Date.now(),
      listPreview: null,
      listPreviewRole: null,
      listMessageCount: null,
    })
    .where(eq(sessions.id, sessionId));
}

export async function resetSessionToDefaults(
  sessionId: string,
  config: ImOrchestratorConfig,
  prepared?: ImSessionRow,
  channel?: ImSessionNamespace['source'],
): Promise<void> {
  const defaults =
    prepared ??
    rowFromDefaults(sessionId, '', await resolveImSessionDefaults(config, undefined, channel));
  const db = getDbClient().drizzle;
  const laneWorkspace = defaults.laneWorkingDir && defaults.workingDir && defaults.workspaceKind
    ? { workingDir: defaults.workingDir, workspaceKind: defaults.workspaceKind }
    : null;
  const previousWorkspace = laneWorkspace
    ? (await db.select({
        workingDir: sessions.workingDir,
        workspaceKind: sessions.workspaceKind,
      }).from(sessions).where(eq(sessions.id, sessionId)).limit(1))[0]
    : undefined;
  await db
    .update(sessions)
    .set({
      agentKind: toDbAgentKind(defaults.agentKind),
      model: defaults.model,
      effort: defaults.effort as Effort,
      providerId: defaults.providerId,
      agentDeviceId: defaults.agentDeviceId ?? null,
      permissionMode: defaults.permissionMode,
      fastMode: defaults.fastMode,
      imDefaultRoute: defaultRouteRecordFor(defaults),
      ...(channel === 'wechat' && defaults.workingDir ? { workingDir: defaults.workingDir } : {}),
      ...laneWorkspace,
      sdkSessionId: null,
      clearedAt: Date.now(),
      updatedAt: Date.now(),
      listPreview: null,
      listPreviewRole: null,
      listMessageCount: null,
    })
    .where(eq(sessions.id, sessionId));
  if (defaults.modelGroupStart) {
    getModelGroupStartBridge()?.attach(sessionId, defaults.modelGroupStart);
  }
  setSessionProvider(sessionId, defaults.providerId);
  if (laneWorkspace && (
    previousWorkspace?.workingDir !== laneWorkspace.workingDir ||
    previousWorkspace?.workspaceKind !== laneWorkspace.workspaceKind
  )) readImRuntimePorts().sessionCreated(sessionId);
}

export async function switchSessionWorkingDir(
  sessionId: string,
  workingDir: string,
  workspaceKind: 'project' | 'dialogue',
): Promise<void> {
  await withSessionRouteLock(sessionId, async () => {
    const db = getDbClient().drizzle;
    await db
      .update(sessions)
      .set({
        workingDir,
        workspaceKind,
        imDefaultRoute: sql`CASE WHEN ${sessions.imDefaultRoute} IS NULL THEN '{"workspaceOrigin":"manual"}' WHEN json_valid(${sessions.imDefaultRoute}) AND json_type(${sessions.imDefaultRoute}) = 'object' THEN json_set(${sessions.imDefaultRoute}, '$.workspaceOrigin', 'manual') ELSE ${sessions.imDefaultRoute} END`,
        sdkSessionId: null,
        clearedAt: Date.now(),
        updatedAt: Date.now(),
        listPreview: null,
        listPreviewRole: null,
        listMessageCount: null,
      })
      .where(eq(sessions.id, sessionId));
  });
  readImRuntimePorts().sessionCreated(sessionId);
}

export async function readModelRouteSnapshot(
  sessionId: string,
): Promise<SessionModelRouteSnapshot | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({
      model: sessions.model,
      effort: sessions.effort,
      providerId: sessions.providerId,
      agentDeviceId: sessions.agentDeviceId,
      fastMode: sessions.fastMode,
    })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  const row = rows[0];
  if (!row) return null;
  return {
    model: row.model,
    effort: row.effort as Effort,
    fastMode: row.fastMode ?? false,
    providerId: row.providerId ?? null,
    agentDeviceId: row.agentDeviceId ?? null,
  };
}

export async function updateModelEffort(
  sessionId: string,
  model: string,
  effort: Effort | '',
  providerId?: string | null,
  fastMode?: boolean | 'ultrafast',
): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({
      model,
      effort: effort as Effort,
      ...(providerId !== undefined ? { providerId } : {}),
      ...(fastMode !== undefined ? { fastMode } : {}),
      updatedAt: Date.now(),
    })
    .where(eq(sessions.id, sessionId));
}

export async function updatePermissionMode(sessionId: string, mode: PermissionMode): Promise<void> {
  const db = getDbClient().drizzle;
  await db
    .update(sessions)
    .set({ permissionMode: mode, updatedAt: Date.now() })
    .where(eq(sessions.id, sessionId));
}

export async function readPermissionMode(sessionId: string): Promise<PermissionMode | null> {
  const db = getDbClient().drizzle;
  const rows = await db
    .select({ permissionMode: sessions.permissionMode })
    .from(sessions)
    .where(eq(sessions.id, sessionId))
    .limit(1);
  return rows[0] ? permissionModeOrAsk(rows[0].permissionMode) : null;
}

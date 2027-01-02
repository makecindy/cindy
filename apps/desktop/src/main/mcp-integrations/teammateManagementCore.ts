import type {
  ControlResult,
  TeammateCapabilityKind,
  TeammateCapabilityOperation,
  TeammateChannelOperation,
  TeammateControlOperation,
  TeammateManagementCallbacks,
  TeammateManagementCaller,
  TeammateMemoryOperation,
  TeammateProfileOperation,
  TeammateVoiceRequest,
} from '@cindy/mcps';
import type { BotLifecycleActionRequest, BotLifecycleActionResult } from '../../shared/botLifecycle.js';
import type { BotModelRoute } from '../../shared/botModelChain.js';
import type { BotProjectRepositoryStatus } from '../../shared/botProjectMode.js';
import type { BotSkillDetail, BotSkillListItem, BotSkillSaveInput } from '../../shared/botSkill.js';
import type { BotMemoryDeleteInput, BotMemoryDetail, BotMemorySummary, BotMemoryUpdateInput } from '../../shared/botMemory.js';
import type { BotImChannel, BotImConnectionGroupsPayload, BotImConnectionLanesPayload, BotImConnectionListPayload, BotImDiscordChannelsPayload, BotImAdoptablePersonalBotsPayload, BotImConnectionAddResult } from '../../shared/botImConnection.js';
import {
  companionCopyIsReadOnly,
  type CompanionCloudActionResult,
  type CompanionCloudSnapshot,
  type CompanionLocalOnly,
} from '../../shared/companionCloud.js';
import type { CompanionWallpaperMap, CompanionWallpaperPatch, CompanionWallpaperSettings } from '../../shared/companionWallpapers.js';
import { extractIpcError } from '../../shared/ipcError.js';
import { readBotProjectMode } from '../../shared/botProjectMode.js';
import { isBotImGroupChatId } from '../../shared/botImConnection.js';

export interface TeammateProfileRecord {
  id: string;
  name: string;
  description: string;
  identitySource: string;
  userContextSource?: string;
  avatar: string;
  avatarColor: string;
  status: string;
  currentVersion: number;
  canonicalSessionId?: string;
  skills: string[];
  capabilities: Record<string, unknown>;
  modelConfig?: Record<string, unknown>;
}

export interface TeammateCapabilityEntry {
  id: string;
  name: string;
  description: string;
  available: boolean;
  joined: boolean;
  cindyOfficial?: boolean;
}

export interface TeammateProjectItem {
  id: string;
  name: string;
  path: string;
  deviceId?: string;
  linked: boolean;
  available: boolean;
}

export interface TeammateManagementCorePorts {
  withAccountDataAccess<T>(
    callerSessionId: string | undefined,
    operation: (assertCurrent: () => Promise<void>) => Promise<T>,
  ): Promise<T>;
  isSharedTask(callerSessionId: string): boolean;
  isCurrentLocalSessionInstance?(callerSessionId: string, callerSessionInstanceId?: string): boolean;
  isChannelLaneNonOwner(callerSessionId: string, callerSessionInstanceId?: string): boolean;
  readCallerBotLink(callerSessionId: string): Promise<{ botId: string; role: string | null } | null>;
  authorizeGroupOwner(callerSessionId: string, botId: string): Promise<{ assertCurrent(): void }>;
  assertTaskActionCurrent(): Promise<void>;
  captureTaskActionSyncGuard(): (() => void) | undefined;

  readProfile(botId: string): Promise<TeammateProfileRecord | null>;
  updateProfile(input: Record<string, unknown>, expectedVersion?: number): Promise<TeammateProfileRecord>;
  retryInvitation(botId: string): Promise<void>;
  runLifecycle(
    request: BotLifecycleActionRequest,
    beforeRun: () => Promise<void>,
    options?: { expectedActorId?: string },
  ): Promise<BotLifecycleActionResult>;
  projectRepository(botId: string, retry: boolean, assertCurrent: () => void): Promise<BotProjectRepositoryStatus>;

  readEffectiveModelChain(config: Record<string, unknown>): Promise<BotModelRoute[]>;
  readExplicitModelChain(config: Record<string, unknown>): BotModelRoute[] | null;
  resolveModelSelections(
    selections: readonly { id: string; effort?: string; fastMode?: boolean | 'ultrafast' }[],
    assertCurrent: () => void,
  ): Promise<{ ok: true; routes: BotModelRoute[] } | { ok: false; message: string }>;

  cloud: {
    snapshot(): CompanionCloudSnapshot;
    isShadowed(botId: string): boolean;
    localOnly(botId: string): CompanionLocalOnly | null;
    deleteCompanion(botId: string, options: { keepLocalProject: boolean }): Promise<CompanionCloudActionResult>;
    setCloudSync(botId: string, enabled: boolean, options: { clearCloud?: boolean }): Promise<CompanionCloudActionResult>;
  };

  wallpaper: {
    read(botId: string): CompanionWallpaperSettings | null;
    patch(botId: string, patch: CompanionWallpaperPatch, assertCurrent: () => void): Promise<CompanionWallpaperMap>;
    reset(botId: string, assertCurrent: () => void): Promise<CompanionWallpaperMap>;
  };

  capabilities: {
    list(canonicalSessionId: string, kind: 'skill' | 'mcp' | 'toolset'): Promise<TeammateCapabilityEntry[]>;
    baselineToolsets: ReadonlySet<string>;
  };

  skills: {
    list(botId: string): Promise<BotSkillListItem[]>;
    read(botId: string, slug: string): Promise<BotSkillDetail | null>;
    save(botId: string, input: BotSkillSaveInput): Promise<void>;
    setEnabled(botId: string, slug: string, enabled: boolean): Promise<void>;
    delete(botId: string, slug: string): Promise<void>;
    restoreStandard(botId: string, displayName: string, assertCurrent: () => void): Promise<boolean>;
  };

  projects: {
    list(botId: string): Promise<TeammateProjectItem[]>;
    set(botId: string, projectId: string, linked: boolean, assertCurrent: () => void): Promise<TeammateProjectItem[]>;
  };

  memory: {
    list(botId: string, query?: string): Promise<BotMemorySummary[]>;
    read(botId: string, filename: string): Promise<BotMemoryDetail>;
    update(input: BotMemoryUpdateInput): Promise<BotMemoryDetail>;
    delete(input: BotMemoryDeleteInput): Promise<void>;
  };

  voice: {
    available(): boolean;
    models(): unknown;
    voices(route: unknown): Promise<unknown>;
    selfPreference(botId: string): Promise<unknown>;
    setPreference(botId: string, selection: unknown, sentencePlayback: unknown, expectedRevision: string): Promise<unknown>;
  };

  channels: {
    im: {
      list(): Promise<BotImConnectionListPayload>;
      remove(id: string): Promise<BotImConnectionListPayload>;
      listGroups(id: string): Promise<BotImConnectionGroupsPayload>;
      setGroupActivation(id: string, chatId: string, mode: 'mention' | 'always'): Promise<BotImConnectionGroupsPayload>;
      listDiscordChannels(id: string): Promise<BotImDiscordChannelsPayload>;
      setDiscordChannelAccess(id: string, access: unknown): Promise<BotImDiscordChannelsPayload>;
      listLanes(id: string): Promise<BotImConnectionLanesPayload>;
      resetLane(id: string, sessionId: string): Promise<BotImConnectionLanesPayload>;
      listAdoptable(): Promise<BotImAdoptablePersonalBotsPayload>;
      adopt(input: { botId: string; channel: BotImChannel }): Promise<BotImConnectionAddResult>;
    };
    wechat(): {
      getState(): unknown;
      getChannelSettings(): { companionBotId?: string | null };
      setCompanion(botId: string | null): Promise<unknown>;
    } | null;
    x: {
      summary(): { available: boolean; visible?: boolean; enabled: boolean; connected: boolean; companionBotId: string | null };
      setCompanion(botId: string | null, expectedBotId: string | null): Promise<unknown>;
    };
  };
}

class TeammateControlError extends Error {
  constructor(
    readonly errorCode: string,
    message: string,
  ) {
    super(message);
  }
}

const PUBLIC_IPC_CODES = new Set([
  'NOT_FOUND',
  'INVALID_PARAMS',
  'PRECONDITION_FAILED',
  'PERMISSION_DENIED',
  'ALREADY_EXISTS',
  'UNSUPPORTED_CAPABILITY',
]);

function toControlError(error: unknown, fallbackCode: string, fallbackMessage: string): ControlResult<never, string> {
  if (error instanceof TeammateControlError) {
    return { ok: false, errorCode: error.errorCode, message: error.message };
  }
  const ipc = extractIpcError(error);
  if (ipc && PUBLIC_IPC_CODES.has(ipc.code)) {
    return { ok: false, errorCode: ipc.code, message: ipc.message.replace(/^\[[A-Z0-9_]+\]\s*/, '') };
  }
  const message = error instanceof Error ? error.message : '';
  if (/TASK_ACTION_AUTHORIZATION/.test(message)) {
    return { ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_REQUIRED', message: '当前操作未获授权或授权已失效，请重新发起。' };
  }
  if (/Account data is unavailable/.test(message)) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: '当前会话无权访问该账号的伙伴数据。' };
  }
  if (/Account changed|OWNER_SCOPE_CHANGED/.test(message)) {
    return { ok: false, errorCode: 'HOST_NOT_READY', message: '当前账号状态已变化，请重试。' };
  }
  return { ok: false, errorCode: fallbackCode, message: message || fallbackMessage };
}

const CAPABILITY_FIELDS: Record<'skill' | 'mcp' | 'toolset', { list: string; mode: string }> = {
  skill: { list: 'skills', mode: 'skillMode' },
  mcp: { list: 'mcpServers', mode: 'mcpMode' },
  toolset: { list: 'toolsets', mode: 'toolsetMode' },
};

function stringArray(value: unknown): string[] {
  return Array.isArray(value) ? value.filter((item): item is string => typeof item === 'string') : [];
}

function normalizeNameForConfirm(value: string): string {
  return value.trim();
}

export function createTeammateManagementCore(ports: TeammateManagementCorePorts): TeammateManagementCallbacks {
  async function runGuarded<T extends Record<string, unknown>>(
    caller: TeammateManagementCaller,
    isWrite: boolean,
    fallbackCode: string,
    fallbackMessage: string,
    work: (ctx: {
      callerBotId: string | null;
      assertCurrent: () => Promise<void>;
      assertSync: () => void;
    }) => Promise<T>,
  ): Promise<ControlResult<T, string>> {
    try {
      return await ports.withAccountDataAccess(caller.callerSessionId, async (assertAccountCurrent) => {
        if (ports.isSharedTask(caller.callerSessionId)) {
          throw new TeammateControlError('PERMISSION_DENIED', '共享任务不支持管理账号下的伙伴。');
        }
        if (ports.isChannelLaneNonOwner(caller.callerSessionId, caller.callerSessionInstanceId)) {
          throw new TeammateControlError('PERMISSION_DENIED', '非账号本人发起的外部渠道会话无权管理伙伴。');
        }
        if (
          caller.callerSessionInstanceId &&
          ports.isCurrentLocalSessionInstance &&
          !ports.isCurrentLocalSessionInstance(caller.callerSessionId, caller.callerSessionInstanceId)
        ) {
          throw new TeammateControlError('PRECONDITION_FAILED', '当前任务实例已切换，请重试。');
        }
        const actionGuard = isWrite ? ports.captureTaskActionSyncGuard() : undefined;
        let assertGroupCurrent: (() => void) | undefined;
        const link = await ports.readCallerBotLink(caller.callerSessionId);
        await assertAccountCurrent();
        if (link?.role === 'group') {
          const auth = await ports.authorizeGroupOwner(caller.callerSessionId, link.botId);
          assertGroupCurrent = auth.assertCurrent;
        }
        const assertSync = () => {
          actionGuard?.();
          assertGroupCurrent?.();
          if (ports.isSharedTask(caller.callerSessionId)) {
            throw new TeammateControlError('PERMISSION_DENIED', '共享任务不支持管理账号下的伙伴。');
          }
          if (ports.isChannelLaneNonOwner(caller.callerSessionId, caller.callerSessionInstanceId)) {
            throw new TeammateControlError('PERMISSION_DENIED', '非账号本人发起的外部渠道会话无权管理伙伴。');
          }
          if (
            caller.callerSessionInstanceId &&
            ports.isCurrentLocalSessionInstance &&
            !ports.isCurrentLocalSessionInstance(caller.callerSessionId, caller.callerSessionInstanceId)
          ) {
            throw new TeammateControlError('PRECONDITION_FAILED', '当前任务实例已切换，请重试。');
          }
        };
        const assertCurrent = async () => {
          await assertAccountCurrent();
          assertSync();
          if (isWrite) await ports.assertTaskActionCurrent();
        };
        await assertCurrent();
        const data = await work({
          callerBotId: link?.botId ?? null,
          assertCurrent,
          assertSync,
        });
        await assertCurrent();
        return { ok: true as const, ...data };
      });
    } catch (error) {
      return toControlError(error, fallbackCode, fallbackMessage);
    }
  }

  function resolveCloudActorTarget(
    snapshot: CompanionCloudSnapshot,
    teammateId: string,
  ): {
    actor: CompanionCloudSnapshot['actors'][number] | null;
    botId: string | null;
    matchedBy: 'externalId' | 'id' | null;
    ambiguousExternalId: boolean;
    conflictingMatch: boolean;
  } {
    if (!snapshot.enabled) {
      return { actor: null, botId: null, matchedBy: null, ambiguousExternalId: false, conflictingMatch: false };
    }
    const externalMatches = snapshot.actors.filter(
      (actor) => typeof actor.externalId === 'string' && actor.externalId.trim().length > 0 && actor.externalId === teammateId,
    );
    const idMatches = snapshot.actors.filter((actor) => actor.id === teammateId);
    const distinctMatches = new Set([...externalMatches, ...idMatches].map((actor) => actor.id));
    const conflictingMatch = distinctMatches.size > 1;
    if (externalMatches.length > 0) {
      const byExternalId = externalMatches[0];
      const count = snapshot.actors.filter(
        (actor) => actor.externalId === byExternalId.externalId || actor.id === byExternalId.externalId,
      ).length;
      return {
        actor: byExternalId,
        botId: byExternalId.externalId,
        matchedBy: 'externalId',
        ambiguousExternalId: count > 1,
        conflictingMatch,
      };
    }
    if (idMatches.length === 0) {
      return { actor: null, botId: null, matchedBy: null, ambiguousExternalId: false, conflictingMatch: false };
    }
    const byId = idMatches[0];
    const externalId = typeof byId.externalId === 'string' && byId.externalId.trim().length > 0 ? byId.externalId : null;
    const count = externalId === null
      ? 0
      : snapshot.actors.filter((actor) => actor.externalId === externalId || actor.id === externalId).length;
    return {
      actor: byId,
      botId: externalId,
      matchedBy: 'id',
      ambiguousExternalId: count > 1,
      conflictingMatch,
    };
  }

  function isSameTeammate(
    callerBotId: string | null,
    teammateId: string,
    snapshot: CompanionCloudSnapshot,
  ): boolean {
    if (!callerBotId) return false;
    if (callerBotId === teammateId) return true;
    const resolvedCaller = resolveCloudActorTarget(snapshot, callerBotId).botId ?? callerBotId;
    const resolvedTarget = resolveCloudActorTarget(snapshot, teammateId).botId ?? teammateId;
    return resolvedCaller === resolvedTarget;
  }

  function isCloudShadowed(botId: string, snapshot: CompanionCloudSnapshot = ports.cloud.snapshot()): boolean {
    return ports.cloud.isShadowed(botId) || companionCopyIsReadOnly(snapshot, botId);
  }

  function assertResolvedAliasCurrent(
    rawId: string,
    botId: string,
    snapshot: CompanionCloudSnapshot,
    expectedActorId?: string,
  ): void {
    if (botId === rawId) return;
    const rechecked = resolveCloudActorTarget(snapshot, rawId);
    if (
      !snapshot.enabled ||
      rechecked.botId !== botId ||
      (expectedActorId && rechecked.actor?.id !== expectedActorId) ||
      rechecked.ambiguousExternalId ||
      rechecked.conflictingMatch
    ) {
      throw new TeammateControlError('PRECONDITION_FAILED', '伙伴云端标识已变化，请重试。');
    }
  }

  async function requireLocalProfile(rawId: string, assertCurrent: () => Promise<void>): Promise<TeammateProfileRecord> {
    const initialResolved = resolveCloudActorTarget(ports.cloud.snapshot(), rawId);
    let botId = rawId;
    let profile = await ports.readProfile(botId);
    await assertCurrent();
    if (!profile) {
      const resolved = resolveCloudActorTarget(ports.cloud.snapshot(), rawId);
      if (resolved.botId && resolved.botId !== rawId && !resolved.ambiguousExternalId && !resolved.conflictingMatch) {
        if (
          initialResolved.actor &&
          (
            initialResolved.ambiguousExternalId ||
            initialResolved.conflictingMatch ||
            initialResolved.botId !== resolved.botId
          )
        ) {
          throw new TeammateControlError('PRECONDITION_FAILED', '伙伴云端标识已变化，请重试。');
        }
        botId = resolved.botId;
        profile = await ports.readProfile(botId);
        await assertCurrent();
        if (profile) {
          const latestSnapshot = ports.cloud.snapshot();
          const rechecked = resolveCloudActorTarget(latestSnapshot, rawId);
          if (
            !latestSnapshot.enabled ||
            rechecked.botId !== botId ||
            rechecked.ambiguousExternalId ||
            rechecked.conflictingMatch
          ) {
            profile = null;
          }
        }
      }
    }
    if (!profile || profile.status === 'deleting') {
      throw new TeammateControlError('NOT_FOUND', '本机未找到该伙伴（可能已被删除或主力电脑在另一台设备）。');
    }
    if (isCloudShadowed(botId)) {
      throw new TeammateControlError('HOME_CONFLICT', '该伙伴当前主力电脑在另一台设备，请先切换主力电脑或在其主力电脑上修改。');
    }
    return profile;
  }

  async function requireOwnedConnection(botId: string, connectionId: string, assertCurrent: () => Promise<void>): Promise<void> {
    const payload = await ports.channels.im.list();
    await assertCurrent();
    const owned = payload.connections.some((conn) => conn.id === connectionId && conn.botId === botId);
    if (!owned) {
      throw new TeammateControlError('NOT_FOUND', '未找到归属于该伙伴的消息平台连接。');
    }
  }

  return {
    deleteTeammate: (params) =>
      runGuarded(params, true, 'DELETE_TEAMMATE_FAILED', '删除伙伴失败。', async ({ callerBotId, assertCurrent }) => {
        const deleteLocalProfile = async (
          botId: string,
          localProfile: TeammateProfileRecord,
          resolvedViaAlias: boolean,
          expectedActorId?: string,
        ) => {
          if (localProfile.status === 'deleting') {
            throw new TeammateControlError('PRECONDITION_FAILED', '该伙伴已在永久删除流程中。');
          }
          if (normalizeNameForConfirm(params.confirmName) !== normalizeNameForConfirm(localProfile.name)) {
            throw new TeammateControlError(
              'CONFIRM_NAME_MISMATCH',
              `confirm_name 与当前伙伴名称「${localProfile.name}」不一致，请核对后重试。`,
            );
          }
          const beforeDelete = async () => {
            await assertCurrent();
            const lockedSnapshot = ports.cloud.snapshot();
            if (callerBotId === botId || isSameTeammate(callerBotId, params.teammateId, lockedSnapshot)) {
              throw new TeammateControlError('CANNOT_DELETE_SELF', '不能删除当前调用任务自身绑定的伙伴。');
            }
            if (isCloudShadowed(botId, lockedSnapshot)) {
              throw new TeammateControlError('HOME_CONFLICT', '该伙伴当前主力电脑在另一台设备，请先切换主力电脑或在其主力电脑上修改。');
            }
            if (resolvedViaAlias) {
              assertResolvedAliasCurrent(params.teammateId, botId, lockedSnapshot, expectedActorId);
            } else if (expectedActorId && lockedSnapshot.enabled) {
              const lockedCloud = resolveCloudActorTarget(lockedSnapshot, botId);
              if (
                lockedCloud.actor &&
                (
                  lockedCloud.actor.id !== expectedActorId ||
                  lockedCloud.ambiguousExternalId ||
                  lockedCloud.conflictingMatch
                )
              ) {
                throw new TeammateControlError('PRECONDITION_FAILED', '伙伴云端标识已变化，请重试。');
              }
            }
          };
          const request: BotLifecycleActionRequest = {
            botId,
            action: 'delete',
            confirmName: localProfile.name,
            keepLocalProject: params.keepLocalProject,
            keepTaskHistory: params.keepLocalProject,
            worktreeDisposition: params.keepLocalProject ? 'retain' : 'recycle',
          };
          const result = expectedActorId
            ? await ports.runLifecycle(request, beforeDelete, { expectedActorId })
            : await ports.runLifecycle(request, beforeDelete);
          return {
            action: 'deleted',
            scope: 'local',
            teammate_id: botId,
            name: localProfile.name,
            keep_local_project: params.keepLocalProject,
            lifecycle: result,
          };
        };

        const initialSnapshot = ports.cloud.snapshot();
        if (isSameTeammate(callerBotId, params.teammateId, initialSnapshot)) {
          throw new TeammateControlError('CANNOT_DELETE_SELF', '不能删除当前调用任务自身绑定的伙伴。');
        }
        const initialCloud = resolveCloudActorTarget(initialSnapshot, params.teammateId);
        let targetBotId = params.teammateId;
        let localProfile = await ports.readProfile(targetBotId);
        await assertCurrent();
        if (
          !localProfile &&
          initialCloud.botId &&
          initialCloud.botId !== params.teammateId &&
          !initialCloud.ambiguousExternalId &&
          !initialCloud.conflictingMatch
        ) {
          targetBotId = initialCloud.botId;
          localProfile = await ports.readProfile(targetBotId);
          await assertCurrent();
        }
        const latestLocalSnapshot = ports.cloud.snapshot();
        if (targetBotId !== params.teammateId) {
          if (isSameTeammate(callerBotId, params.teammateId, latestLocalSnapshot)) {
            throw new TeammateControlError('CANNOT_DELETE_SELF', '不能删除当前调用任务自身绑定的伙伴。');
          }
          const rechecked = resolveCloudActorTarget(latestLocalSnapshot, params.teammateId);
          if (!latestLocalSnapshot.enabled || !rechecked.actor) {
            throw new TeammateControlError('NOT_FOUND', '未找到该伙伴。');
          }
          if (
            rechecked.botId !== targetBotId ||
            rechecked.ambiguousExternalId ||
            rechecked.conflictingMatch
          ) {
            throw new TeammateControlError('PRECONDITION_FAILED', '伙伴云端标识已变化，请重试。');
          }
          if (localProfile && !isCloudShadowed(targetBotId, latestLocalSnapshot)) {
            return deleteLocalProfile(targetBotId, localProfile, true, rechecked.actor.id);
          }
        } else if (localProfile && !isCloudShadowed(targetBotId, latestLocalSnapshot)) {
          const directCloud = resolveCloudActorTarget(latestLocalSnapshot, targetBotId);
          const directActorId =
            directCloud.actor && !directCloud.ambiguousExternalId && !directCloud.conflictingMatch
              ? directCloud.actor.id
              : undefined;
          return deleteLocalProfile(targetBotId, localProfile, false, directActorId);
        }

        let snapshot = ports.cloud.snapshot();
        let cloudMatch = resolveCloudActorTarget(snapshot, params.teammateId);
        if (!snapshot.enabled || !cloudMatch.actor) {
          throw new TeammateControlError('NOT_FOUND', '未找到该伙伴。');
        }
        if (isSameTeammate(callerBotId, params.teammateId, snapshot)) {
          throw new TeammateControlError('CANNOT_DELETE_SELF', '不能删除当前调用任务自身绑定的伙伴。');
        }
        if (cloudMatch.conflictingMatch) {
          throw new TeammateControlError('PRECONDITION_FAILED', '云端存在冲突或重复的伙伴标识，请使用唯一伙伴 ID 重试。');
        }
        if (
          !localProfile &&
          cloudMatch.botId &&
          cloudMatch.botId !== targetBotId &&
          !cloudMatch.ambiguousExternalId
        ) {
          if (
            initialCloud.actor &&
            (
              initialCloud.ambiguousExternalId ||
              initialCloud.conflictingMatch ||
              initialCloud.botId !== cloudMatch.botId
            )
          ) {
            throw new TeammateControlError('PRECONDITION_FAILED', '伙伴云端标识已变化，请重试。');
          }
          const lateBotId = cloudMatch.botId;
          const lateLocalProfile = await ports.readProfile(lateBotId);
          await assertCurrent();
          snapshot = ports.cloud.snapshot();
          cloudMatch = resolveCloudActorTarget(snapshot, params.teammateId);
          if (!snapshot.enabled || !cloudMatch.actor) {
            throw new TeammateControlError('NOT_FOUND', '未找到该伙伴。');
          }
          if (isSameTeammate(callerBotId, params.teammateId, snapshot)) {
            throw new TeammateControlError('CANNOT_DELETE_SELF', '不能删除当前调用任务自身绑定的伙伴。');
          }
          if (
            cloudMatch.botId !== lateBotId ||
            cloudMatch.ambiguousExternalId ||
            cloudMatch.conflictingMatch
          ) {
            throw new TeammateControlError('PRECONDITION_FAILED', '伙伴云端标识已变化，请重试。');
          }
          if (lateLocalProfile && !isCloudShadowed(lateBotId, snapshot)) {
            return deleteLocalProfile(lateBotId, lateLocalProfile, lateBotId !== params.teammateId, cloudMatch.actor.id);
          }
        }
        const cloudActor = cloudMatch.actor;
        if (normalizeNameForConfirm(params.confirmName) !== normalizeNameForConfirm(cloudActor.name)) {
          throw new TeammateControlError(
            'CONFIRM_NAME_MISMATCH',
            `confirm_name 与云端伙伴名称「${cloudActor.name}」不一致，请核对后重试。`,
          );
        }
        const deleteTargetId =
          cloudMatch.matchedBy === 'id'
            ? cloudActor.id
            : (cloudMatch.botId ?? cloudActor.id);
        const cloudResult = await ports.cloud.deleteCompanion(deleteTargetId, {
          keepLocalProject: params.keepLocalProject,
        });
        if (!cloudResult.ok) {
          throw new TeammateControlError(cloudResult.code, `云端删除伙伴失败（${cloudResult.code}）。`);
        }
        return {
          action: 'deleted',
          scope: 'cloud',
          teammate_id: cloudMatch.botId ?? cloudActor.id,
          name: cloudActor.name,
          keep_local_project: params.keepLocalProject,
        };
      }),

    controlTeammate: (params) => {
      const isWrite = !(params.operation.action === 'project_repository' && params.operation.retry !== true);
      return runGuarded(params, isWrite, 'CONTROL_TEAMMATE_FAILED', '执行伙伴控制操作失败。', async ({ callerBotId, assertCurrent, assertSync }) => {
        const op = params.operation;
        if (op.action === 'pause' || op.action === 'restart') {
          if (isSameTeammate(callerBotId, params.teammateId, ports.cloud.snapshot())) {
            throw new TeammateControlError(
              'CANNOT_CONTROL_SELF',
              op.action === 'pause' ? '不能暂停当前调用任务自身绑定的伙伴。' : '不能重启当前调用任务自身绑定的伙伴。',
            );
          }
          const profile = await requireLocalProfile(params.teammateId, assertCurrent);
          if (callerBotId && callerBotId === profile.id) {
            throw new TeammateControlError(
              'CANNOT_CONTROL_SELF',
              op.action === 'pause' ? '不能暂停当前调用任务自身绑定的伙伴。' : '不能重启当前调用任务自身绑定的伙伴。',
            );
          }
          const beforeControl = async () => {
            await assertCurrent();
            const lockedSnapshot = ports.cloud.snapshot();
            if (callerBotId === profile.id || isSameTeammate(callerBotId, params.teammateId, lockedSnapshot)) {
              throw new TeammateControlError(
                'CANNOT_CONTROL_SELF',
                op.action === 'pause' ? '不能暂停当前调用任务自身绑定的伙伴。' : '不能重启当前调用任务自身绑定的伙伴。',
              );
            }
            if (isCloudShadowed(profile.id, lockedSnapshot)) {
              throw new TeammateControlError('HOME_CONFLICT', '该伙伴当前主力电脑在另一台设备，请先切换主力电脑或在其主力电脑上修改。');
            }
            assertResolvedAliasCurrent(params.teammateId, profile.id, lockedSnapshot);
          };
          const result = await ports.runLifecycle({ botId: profile.id, action: op.action }, beforeControl);
          return { action: op.action, teammate_id: profile.id, lifecycle: result };
        }
        if (op.action === 'resume') {
          const profile = await requireLocalProfile(params.teammateId, assertCurrent);
          const beforeResume = async () => {
            await assertCurrent();
            const lockedSnapshot = ports.cloud.snapshot();
            if (isCloudShadowed(profile.id, lockedSnapshot)) {
              throw new TeammateControlError('HOME_CONFLICT', '该伙伴当前主力电脑在另一台设备，请先切换主力电脑或在其主力电脑上修改。');
            }
            assertResolvedAliasCurrent(params.teammateId, profile.id, lockedSnapshot);
          };
          const result = await ports.runLifecycle({ botId: profile.id, action: 'resume' }, beforeResume);
          return { action: 'resume', teammate_id: profile.id, lifecycle: result };
        }
        if (op.action === 'retry_invitation') {
          const profile = await requireLocalProfile(params.teammateId, assertCurrent);
          await ports.retryInvitation(profile.id);
          return { action: 'retry_invitation', teammate_id: profile.id };
        }
        if (op.action === 'set_cloud_sync') {
          const profile = await requireLocalProfile(params.teammateId, assertCurrent);
          const clearCloud = !op.enabled && op.clear_cloud === true;
          const result = await ports.cloud.setCloudSync(profile.id, op.enabled, clearCloud ? { clearCloud: true } : {});
          if (!result.ok) {
            throw new TeammateControlError(result.code, `修改伙伴云同步状态失败（${result.code}）。`);
          }
          return {
            action: 'set_cloud_sync',
            teammate_id: profile.id,
            enabled: op.enabled,
            clear_cloud: clearCloud,
          };
        }
        const profile = await requireLocalProfile(params.teammateId, assertCurrent);
        const repository = await ports.projectRepository(profile.id, op.retry === true, assertSync);
        return { action: 'project_repository', teammate_id: profile.id, repository };
      });
    },

    manageProfile: (params) => {
      const isWrite = params.operation.action !== 'get';
      return runGuarded(params, isWrite, 'MANAGE_PROFILE_FAILED', '读取或修改伙伴资料失败。', async ({ assertCurrent, assertSync }) => {
        const profile = await requireLocalProfile(params.teammateId, assertCurrent);
        if (params.operation.action === 'get') {
          const modelConfig = profile.modelConfig ?? profile.capabilities;
          const explicit = ports.readExplicitModelChain(modelConfig);
          const effective = await ports.readEffectiveModelChain(modelConfig);
          await assertCurrent();
          const cloudSnapshot = ports.cloud.snapshot();
          const actor = cloudSnapshot.enabled ? cloudSnapshot.actors.find((item) => item.externalId === profile.id) : undefined;
          const localOnly = ports.cloud.localOnly(profile.id);
          const wallpaper = ports.wallpaper.read(profile.id);
          return {
            teammate_id: profile.id,
            profile: {
              id: profile.id,
              name: profile.name,
              description: profile.description,
              identity_source: profile.identitySource,
              user_context_source:
                typeof profile.capabilities.userContextSource === 'string'
                  ? profile.capabilities.userContextSource
                  : (profile.userContextSource ?? ''),
              avatar: profile.avatar,
              avatar_color: profile.avatarColor,
              status: profile.status,
              version: profile.currentVersion,
              canonical_session_id: profile.canonicalSessionId ?? null,
            },
            model: {
              source: explicit === null ? 'default' : 'override',
              candidates: effective,
            },
            memory: { enabled: profile.capabilities.memory !== false },
            input_handoff: profile.capabilities.inputHandoff !== false,
            capabilities: {
              project_mode: readBotProjectMode(profile.capabilities),
              skill_mode: profile.capabilities.skillMode ?? 'allowlist',
              skills: profile.skills,
              mcp_mode: profile.capabilities.mcpMode ?? 'inherit',
              mcp_servers: stringArray(profile.capabilities.mcpServers),
              toolset_mode: profile.capabilities.toolsetMode ?? 'inherit',
              toolsets: stringArray(profile.capabilities.toolsets),
            },
            cloud_sync: {
              cloud_enabled: cloudSnapshot.enabled,
              synced: cloudSnapshot.enabled && !localOnly && Boolean(actor),
              local_only: localOnly,
              home_device_id: actor?.homeDeviceId ?? null,
            },
            wallpaper: wallpaper ?? { follow_app: true },
          };
        }

        const op = params.operation;
        if (op.expected_version !== profile.currentVersion) {
          throw new TeammateControlError(
            'PRECONDITION_FAILED',
            `伙伴资料版本已变化（当前版本 ${profile.currentVersion}），请重新 action="get" 后再提交。`,
          );
        }
        const capabilitiesPatch: Record<string, unknown> = {};
        let hasModelSelection = false;
        if (op.model_chain === null) {
          capabilitiesPatch.modelChainOverride = null;
          capabilitiesPatch.modelOverride = null;
          hasModelSelection = true;
        } else if (op.model_chain !== undefined) {
          const resolved = await ports.resolveModelSelections(op.model_chain, assertSync);
          await assertCurrent();
          if (!resolved.ok) {
            throw new TeammateControlError('INVALID_PARAMS', resolved.message);
          }
          capabilitiesPatch.modelChainOverride = resolved.routes;
          capabilitiesPatch.modelOverride = null;
          hasModelSelection = true;
        }
        if (op.memory_enabled !== undefined) {
          capabilitiesPatch.memory = op.memory_enabled;
        }
        if (op.input_handoff !== undefined) {
          capabilitiesPatch.inputHandoff = op.input_handoff;
        }

        const hasProfileFields =
          op.name !== undefined ||
          op.description !== undefined ||
          op.identity_source !== undefined ||
          op.user_context_source !== undefined ||
          op.avatar !== undefined ||
          op.avatar_color !== undefined ||
          Object.keys(capabilitiesPatch).length > 0;

        let updatedVersion = profile.currentVersion;
        if (hasProfileFields) {
          const next = await ports.updateProfile(
            {
              id: profile.id,
              ...(hasModelSelection ? { acceptSavedModelSelectionVersion: op.expected_version } : {}),
              ...(op.name !== undefined ? { name: op.name } : {}),
              ...(op.description !== undefined ? { description: op.description } : {}),
              ...(op.identity_source !== undefined ? { identitySource: op.identity_source } : {}),
              ...(op.user_context_source !== undefined ? { userContextSource: op.user_context_source } : {}),
              ...(op.avatar !== undefined ? { avatar: op.avatar } : {}),
              ...(op.avatar_color !== undefined ? { avatarColor: op.avatar_color } : {}),
              ...(op.expected_avatar !== undefined ? { expectedAvatar: op.expected_avatar } : {}),
              ...(Object.keys(capabilitiesPatch).length > 0 ? { capabilities: capabilitiesPatch } : {}),
            },
            op.expected_version,
          );
          await assertCurrent();
          updatedVersion = next.currentVersion;
        }

        let wallpaperState: CompanionWallpaperSettings | { follow_app: true } | undefined;
        if (op.wallpaper !== undefined) {
          if ('follow_app' in op.wallpaper) {
            await ports.wallpaper.reset(profile.id, assertSync);
            wallpaperState = { follow_app: true };
          } else {
            const patch: CompanionWallpaperPatch = {
              ...(op.wallpaper.wallpaper_id !== undefined ? { wallpaperId: op.wallpaper.wallpaper_id as CompanionWallpaperPatch['wallpaperId'] } : {}),
              ...(op.wallpaper.wallpaper_overlay !== undefined ? { wallpaperOverlay: op.wallpaper.wallpaper_overlay } : {}),
              ...(op.wallpaper.wallpaper_visibility !== undefined ? { wallpaperVisibility: op.wallpaper.wallpaper_visibility } : {}),
              ...(op.wallpaper.desktop_visibility !== undefined ? { desktopVisibility: op.wallpaper.desktop_visibility } : {}),
              ...(op.wallpaper.wallpaper_blur !== undefined ? { wallpaperBlur: op.wallpaper.wallpaper_blur } : {}),
              ...(op.wallpaper.wallpaper_motion !== undefined ? { wallpaperMotion: op.wallpaper.wallpaper_motion } : {}),
            };
            await ports.wallpaper.patch(profile.id, patch, assertSync);
            wallpaperState = ports.wallpaper.read(profile.id) ?? { follow_app: true };
          }
          await assertCurrent();
        }

        return {
          action: 'updated',
          teammate_id: profile.id,
          version: updatedVersion,
          effective: 'next-turn',
          ...(wallpaperState ? { wallpaper: wallpaperState } : {}),
        };
      });
    },

    manageCapabilities: (params) => {
      const readActions = new Set(['list_capabilities', 'list_skills', 'read_skill', 'list_projects']);
      const isWrite = !readActions.has(params.operation.action);
      return runGuarded(params, isWrite, 'MANAGE_CAPABILITIES_FAILED', '管理伙伴能力或技能失败。', async ({ assertCurrent, assertSync }) => {
        const profile = await requireLocalProfile(params.teammateId, assertCurrent);
        const op = params.operation;

        if (op.action === 'list_capabilities') {
          if (op.kind === 'feature') {
            const entries: TeammateCapabilityEntry[] = [
              { id: 'memory', name: '记忆', description: '记住用户的偏好与背景；关闭后不读也不存记忆。', available: true, joined: profile.capabilities.memory !== false },
            ];
            const q = op.query?.trim().toLowerCase() ?? '';
            return {
              teammate_id: profile.id,
              kind: op.kind,
              capabilities: entries.filter((item) => !q || `${item.id} ${item.name} ${item.description}`.toLowerCase().includes(q)),
            };
          }
          if (!profile.canonicalSessionId) {
            throw new TeammateControlError('PRECONDITION_FAILED', '该伙伴尚未初始化主对话，无法读取能力目录。');
          }
          const entries = await ports.capabilities.list(profile.canonicalSessionId, op.kind);
          await assertCurrent();
          const q = op.query?.trim().toLowerCase() ?? '';
          return {
            teammate_id: profile.id,
            kind: op.kind,
            capabilities: entries
              .filter((item) => !q || `${item.id} ${item.name} ${item.description}`.toLowerCase().includes(q))
              .slice(0, 50),
          };
        }

        if (op.action === 'set_capability') {
          if (op.kind === 'feature') {
            if (op.id !== 'memory') {
              throw new TeammateControlError('CAPABILITY_UNAVAILABLE', '没有这项功能；可选 memory。');
            }
            await ports.updateProfile({ id: profile.id, capabilities: { memory: op.joined } }, profile.currentVersion);
            return { teammate_id: profile.id, kind: 'feature', id: 'memory', joined: op.joined, effective: 'next-turn' };
          }
          if (readBotProjectMode(profile.capabilities)) {
            throw new TeammateControlError(
              'CAPABILITY_NOT_SELECTABLE',
              '该伙伴处于项目模式，默认复用本机已启用的工具、MCP 与技能；自有技能请通过 save_skill / set_skill_enabled / delete_skill 管理。',
            );
          }
          if (op.kind === 'toolset' && ports.capabilities.baselineToolsets.has(op.id)) {
            throw new TeammateControlError('CAPABILITY_NOT_SELECTABLE', '该工具集是伙伴固定能力，无需加入且不能移除。');
          }
          if (!profile.canonicalSessionId) {
            throw new TeammateControlError('PRECONDITION_FAILED', '该伙伴尚未初始化主对话，无法修改能力。');
          }
          const catalog = await ports.capabilities.list(profile.canonicalSessionId, op.kind);
          await assertCurrent();
          const target = catalog.find((item) => item.id === op.id);
          if (op.kind === 'skill' && target?.cindyOfficial) {
            throw new TeammateControlError('CAPABILITY_NOT_SELECTABLE', 'Cindy 官方技能跟随本机启停设置，无需为单个伙伴单独加入或移除。');
          }
          if (op.joined && !target?.available) {
            throw new TeammateControlError('CAPABILITY_UNAVAILABLE', '该能力未安装、已停用或当前运行引擎不可用。');
          }
          const field = CAPABILITY_FIELDS[op.kind];
          const previous =
            op.kind !== 'skill' && profile.capabilities[field.mode] === 'inherit'
              ? catalog.filter((item) => item.joined).map((item) => item.id)
              : op.kind === 'skill'
                ? profile.skills
                : stringArray(profile.capabilities[field.list]);
          const selected = op.joined
            ? [...new Set([...previous, op.id])]
            : previous.filter((id) => id !== op.id);
          const patch =
            op.kind === 'skill'
              ? { id: profile.id, skills: selected, capabilities: { skillMode: 'allowlist' } }
              : { id: profile.id, capabilities: { [field.list]: selected, [field.mode]: 'allowlist' } };
          await ports.updateProfile(patch, profile.currentVersion);
          return { teammate_id: profile.id, kind: op.kind, id: op.id, joined: op.joined, effective: 'next-turn' };
        }

        if (op.action === 'list_skills') {
          const skills = await ports.skills.list(profile.id);
          return { teammate_id: profile.id, skills };
        }
        if (op.action === 'read_skill') {
          const skill = await ports.skills.read(profile.id, op.slug);
          if (!skill) throw new TeammateControlError('NOT_FOUND', '未找到该个人技能。');
          return { teammate_id: profile.id, skill };
        }
        if (op.action === 'save_skill') {
          await ports.skills.save(profile.id, {
            slug: op.slug,
            name: op.name,
            description: op.description,
            body: op.body,
            ...(op.expected_updated_at !== undefined ? { expectedUpdatedAt: op.expected_updated_at } : {}),
          });
          return { action: 'saved', teammate_id: profile.id, slug: op.slug, effective: 'next-turn' };
        }
        if (op.action === 'set_skill_enabled') {
          await ports.skills.setEnabled(profile.id, op.slug, op.enabled);
          return { action: 'updated', teammate_id: profile.id, slug: op.slug, enabled: op.enabled, effective: 'next-turn' };
        }
        if (op.action === 'delete_skill') {
          await ports.skills.delete(profile.id, op.slug);
          return { action: 'deleted', teammate_id: profile.id, slug: op.slug, effective: 'next-turn' };
        }
        if (op.action === 'restore_standard_skills') {
          const changed = await ports.skills.restoreStandard(profile.id, profile.name, assertSync);
          return { action: 'restored', teammate_id: profile.id, changed };
        }
        if (op.action === 'list_projects') {
          const all = await ports.projects.list(profile.id);
          return {
            teammate_id: profile.id,
            projects: all
              .filter((item) => item.linked || op.include_available)
              .map((item) => ({
                project_id: item.id,
                name: item.name,
                working_dir: item.path,
                device_id: item.deviceId ?? null,
                linked: item.linked,
                available_locally: item.available,
              })),
          };
        }
        const updated = await ports.projects.set(profile.id, op.project_id, op.linked, assertSync);
        return {
          action: op.linked ? 'linked' : 'unlinked',
          teammate_id: profile.id,
          project_id: op.project_id,
          projects: updated
            .filter((item) => item.linked)
            .map((item) => ({
              project_id: item.id,
              name: item.name,
              working_dir: item.path,
              device_id: item.deviceId ?? null,
              linked: item.linked,
              available_locally: item.available,
            })),
        };
      });
    },

    manageMemory: (params) => {
      const isWrite = params.operation.action === 'update' || params.operation.action === 'delete';
      return runGuarded(params, isWrite, 'MANAGE_MEMORY_FAILED', '读取或修改伙伴记忆失败。', async ({ assertCurrent }) => {
        const profile = await requireLocalProfile(params.teammateId, assertCurrent);
        const op = params.operation;
        if (op.action === 'list') {
          const items = await ports.memory.list(profile.id, op.query);
          return { teammate_id: profile.id, memories: items };
        }
        if (op.action === 'read') {
          const memory = await ports.memory.read(profile.id, op.filename);
          return { teammate_id: profile.id, memory };
        }
        if (op.action === 'update') {
          const memory = await ports.memory.update({
            botId: profile.id,
            filename: op.filename,
            title: op.title,
            body: op.body,
            expectedUpdatedAt: op.expected_updated_at,
          });
          return { action: 'updated', teammate_id: profile.id, memory };
        }
        await ports.memory.delete({
          botId: profile.id,
          filename: op.filename,
          expectedUpdatedAt: op.expected_updated_at,
        });
        return { action: 'deleted', teammate_id: profile.id, filename: op.filename };
      });
    },

    manageVoice: (params) => {
      const isWrite = params.request.action === 'apply';
      return runGuarded(params, isWrite, 'MANAGE_VOICE_FAILED', '读取或配置伙伴音色失败。', async ({ assertCurrent }) => {
        const profile = await requireLocalProfile(params.teammateId, assertCurrent);
        if (!ports.voice.available()) {
          throw new TeammateControlError('UNSUPPORTED_CAPABILITY', '本机语音服务当前不可用。');
        }
        const request = params.request;
        if (request.action === 'voices') {
          const voices = await ports.voice.voices(request.route);
          return { teammate_id: profile.id, voices };
        }
        if (request.action === 'apply') {
          await ports.voice.setPreference(profile.id, request.selection, request.sentencePlayback, request.revision);
          await assertCurrent();
        }
        const preference = await ports.voice.selfPreference(profile.id);
        return {
          teammate_id: profile.id,
          preference,
          models: ports.voice.models(),
        };
      });
    },

    manageChannels: (params) => {
      const readActions = new Set(['list', 'list_groups', 'list_discord_channels', 'list_lanes']);
      const isWrite = !readActions.has(params.operation.action);
      return runGuarded(params, isWrite, 'MANAGE_CHANNELS_FAILED', '读取或管理伙伴渠道失败。', async ({ assertCurrent }) => {
        const profile = await requireLocalProfile(params.teammateId, assertCurrent);
        const op = params.operation;

        if (op.action === 'list') {
          const [imPayload, adoptable] = await Promise.all([
            ports.channels.im.list(),
            ports.channels.im.listAdoptable(),
          ]);
          await assertCurrent();
          const wechatApi = ports.channels.wechat();
          const wechatSettings = wechatApi?.getChannelSettings();
          const xSummary = ports.channels.x.summary();
          return {
            teammate_id: profile.id,
            connections: imPayload.connections.filter((conn) => conn.botId === profile.id),
            adoptable_personal_bots: adoptable,
            wechat: wechatApi
              ? {
                  state: wechatApi.getState(),
                  assigned_to_teammate: wechatSettings?.companionBotId === profile.id,
                  companion_bot_id: wechatSettings?.companionBotId ?? null,
                }
              : null,
            x: {
              ...xSummary,
              assigned_to_teammate: xSummary.companionBotId === profile.id,
            },
          };
        }

        if (op.action === 'list_groups') {
          await requireOwnedConnection(profile.id, op.connection_id, assertCurrent);
          const groups = await ports.channels.im.listGroups(op.connection_id);
          return { teammate_id: profile.id, ...groups };
        }
        if (op.action === 'set_group_activation') {
          await requireOwnedConnection(profile.id, op.connection_id, assertCurrent);
          if (!isBotImGroupChatId(op.chat_id)) {
            throw new TeammateControlError('INVALID_PARAMS', 'chat_id 格式无效。');
          }
          const groups = await ports.channels.im.setGroupActivation(op.connection_id, op.chat_id, op.mode);
          return { action: 'updated', teammate_id: profile.id, ...groups };
        }
        if (op.action === 'list_discord_channels') {
          await requireOwnedConnection(profile.id, op.connection_id, assertCurrent);
          const discord = await ports.channels.im.listDiscordChannels(op.connection_id);
          return { teammate_id: profile.id, ...discord };
        }
        if (op.action === 'set_discord_channel_access') {
          await requireOwnedConnection(profile.id, op.connection_id, assertCurrent);
          const discord = await ports.channels.im.setDiscordChannelAccess(op.connection_id, op.access);
          return { action: 'updated', teammate_id: profile.id, ...discord };
        }
        if (op.action === 'list_lanes') {
          await requireOwnedConnection(profile.id, op.connection_id, assertCurrent);
          const lanes = await ports.channels.im.listLanes(op.connection_id);
          return { teammate_id: profile.id, ...lanes };
        }
        if (op.action === 'reset_lane') {
          await requireOwnedConnection(profile.id, op.connection_id, assertCurrent);
          const lanes = await ports.channels.im.resetLane(op.connection_id, op.session_id);
          return { action: 'reset', teammate_id: profile.id, ...lanes };
        }
        if (op.action === 'adopt_personal_bot') {
          const result = await ports.channels.im.adopt({ botId: profile.id, channel: op.channel });
          return { action: 'adopted', teammate_id: profile.id, result };
        }
        if (op.action === 'remove_connection') {
          await requireOwnedConnection(profile.id, op.connection_id, assertCurrent);
          const result = await ports.channels.im.remove(op.connection_id);
          return {
            action: 'removed',
            teammate_id: profile.id,
            connection_id: op.connection_id,
            connections: result.connections.filter((conn) => conn.botId === profile.id),
          };
        }
        if (op.action === 'set_wechat_companion') {
          const wechatApi = ports.channels.wechat();
          if (!wechatApi) {
            throw new TeammateControlError('PRECONDITION_FAILED', '微信渠道当前不可用。');
          }
          const currentBotId = wechatApi.getChannelSettings()?.companionBotId ?? null;
          if (!op.assigned && currentBotId && currentBotId !== profile.id) {
            throw new TeammateControlError('PRECONDITION_FAILED', '当前微信渠道绑定的是其他伙伴，未执行解绑。');
          }
          const result = await wechatApi.setCompanion(op.assigned ? profile.id : null);
          return { action: 'updated', teammate_id: profile.id, assigned: op.assigned, result };
        }
        const xSummary = ports.channels.x.summary();
        const expectedBotId = op.expected_bot_id !== undefined ? op.expected_bot_id : xSummary.companionBotId;
        if (!op.assigned && xSummary.companionBotId && xSummary.companionBotId !== profile.id) {
          throw new TeammateControlError('PRECONDITION_FAILED', '当前 X 渠道绑定的是其他伙伴，未执行解绑。');
        }
        const result = await ports.channels.x.setCompanion(op.assigned ? profile.id : null, expectedBotId ?? null);
        return { action: 'updated', teammate_id: profile.id, assigned: op.assigned, result };
      });
    },
  };
}

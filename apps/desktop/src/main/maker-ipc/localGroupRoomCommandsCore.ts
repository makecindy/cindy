import { eq, inArray } from 'drizzle-orm';
import type { DataOwnerBroadcastScope } from '../device-link/broadcast-tap.js';
import type { DbClient } from '../localDb/client/DbClient.js';
import { drizzleForWrite } from '../localDb/client/drizzleProxy.js';
import { botProfiles, botGroups } from '../localDb/schema.js';
import {
  BOT_GROUP_MIN_MEMBERS, BOT_GROUP_MAX_MEMBERS, BOT_GROUP_NAME_MAX_CHARS,
  botGroupLaneRouteKey, botGroupPlanRouteKeyPrefix, type BotGroupFailure, type BotGroupErrorCode,
  type BotGroupCreateResult, type BotGroupMutationResult, type BotGroupReplyMode, type BotGroupSpeakingMode,
  type BotGroupMention, type BotGroupChange,
} from '../../shared/botGroupChat.js';
import { noteUserTokenRequest } from '../maker-host/tokenRefreshBackoff.js';
import type { BotGroupChatServiceDeps } from './botGroupChatService.js';

type Scope = DataOwnerBroadcastScope | undefined;
export interface LocalGroupRoomPorts {
  db(): DbClient;
  now(): number;
  createId(): string;
  captureScope(): Scope;
  emit(room: string, change: BotGroupChange, scope: Scope): void;
  serialize<T>(room: string, run: () => Promise<T>): Promise<T>;
  readGroup(room: string): Promise<unknown>;
  readMembers(room: string): Promise<Array<{ botId: string; status: string | null }>>;
  latestMessages(room: string): Promise<{ latest?: { kind: string; mentionsJson: string } | null }>;
  runtime(room: string): { round: { speakers: ReadonlyMap<string, unknown> } | null;
    planning: { organizerBotId: string } | null; step: { botId: string } | null } | undefined;
  forgetRuntime(room: string): void;
  cancelRound(room: string, scope: Scope): Promise<unknown>;
  cancelPlanning(room: string): boolean;
  haltStep(room: string): Promise<unknown>;
  stopPlan(room: string, scope: Scope): Promise<unknown>;
  startRound(input: { groupId: string; responders: string[]; mentions: BotGroupMention; parallelFirstCircle: boolean; scope: Scope }): void;
  validateProjectDir?: BotGroupChatServiceDeps['validateProjectDir'];
  closeLanes?: BotGroupChatServiceDeps['closeLanes'];
  trashGroupFolder?: (room: string, check?: () => void) => Promise<unknown>;
  log?: BotGroupChatServiceDeps['log'];
}

const MAX_ID_CHARS = 128;
const MAX_PROJECT_DIR_CHARS = 4096;

export function failure(errorCode: BotGroupErrorCode, message: string): BotGroupFailure {
  return { ok: false, errorCode, message };
}

export function readId(value: unknown): string | null {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_ID_CHARS ? value : null;
}

function readName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const name = value.replace(/\s+/g, ' ').trim();
  return name && Array.from(name).length <= BOT_GROUP_NAME_MAX_CHARS ? name : null;
}

export function readBotIds(value: unknown): string[] | null {
  if (!Array.isArray(value)) return null;
  const ids: string[] = [];
  for (const item of value) {
    const id = readId(item);
    if (!id) return null;
    if (!ids.includes(id)) ids.push(id);
  }
  return ids;
}

export function parseMentions(json: string): BotGroupMention {
  try {
    const raw = JSON.parse(json) as { all?: unknown; botIds?: unknown };
    return {
      all: raw.all === true,
      botIds: Array.isArray(raw.botIds) ? raw.botIds.filter((id): id is string => typeof id === 'string') : [],
    };
  } catch {
    return { all: false, botIds: [] };
  }
}

export const txFailure = (error: unknown): BotGroupFailure => {
  const code = (error as { code?: unknown } | null)?.code;
  if (code === 'NOT_FOUND') return failure('NOT_FOUND', '群聊不存在');
  if (code === 'MEMBER_UNAVAILABLE') return failure('MEMBER_UNAVAILABLE', '有伙伴已不可用，请刷新后重试');
  return failure('INTERNAL', '群聊操作失败，请重试');
};

export function createLocalGroupRoomCommands(deps: LocalGroupRoomPorts, assertCurrent?: () => void, canFinalize?: () => boolean) {
  let dispatched = false;
  const beforeEffect = () => {
    assertCurrent?.();
    dispatched = true;
  };
  const preSend = assertCurrent && beforeEffect;
  const finalize = canFinalize ?? (() => { assertCurrent?.(); return true; });
  const { now, createId, captureScope, emit, serialize, readGroup, readMembers, latestMessages,
    cancelRound, cancelPlanning, haltStep, stopPlan, startRound } = deps;
  const getDbClient = () => { assertCurrent?.(); return deps.db(); };
  const unavailableBots = async (botIds: string[]): Promise<BotGroupFailure | null> => {
    if (botIds.length === 0) return null;
    const rows = await getDbClient()
      .drizzle.select({ id: botProfiles.id, status: botProfiles.status })
      .from(botProfiles)
      .where(inArray(botProfiles.id, botIds));
    const usable = new Set(rows.filter((row) => row.status === 'active' || row.status === 'paused').map((row) => row.id));
    return botIds.every((id) => usable.has(id)) ? null : failure('MEMBER_UNAVAILABLE', '有伙伴已不可用，请刷新后重试');
  };

  const memberCountFailure = (count: number): BotGroupFailure | null =>
    count < BOT_GROUP_MIN_MEMBERS || count > BOT_GROUP_MAX_MEMBERS
      ? failure('MEMBER_LIMIT', `群聊需要 ${BOT_GROUP_MIN_MEMBERS}–${BOT_GROUP_MAX_MEMBERS} 位伙伴`)
      : null;

  const createGroup = async (input: unknown): Promise<BotGroupCreateResult> => {
    const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const name = readName(raw.name);
    const botIds = readBotIds(raw.botIds);
    if (!name) return failure('INVALID_PARAMS', '请填写群名称');
    if (!botIds) return failure('INVALID_PARAMS', '伙伴列表无效');
    assertCurrent?.();
    const invalid = memberCountFailure(botIds.length) ?? await unavailableBots(botIds);
    if (invalid) return invalid;
    assertCurrent?.();
    const scope = captureScope();
    const groupId = createId();
    try {
      assertCurrent?.();
      await getDbClient().tx('botGroups.create', { groupId, name, botIds, now: now() }, undefined, preSend);
    } catch (error) {
      assertCurrent?.();
      return txFailure(error);
    }
    if (finalize()) emit(groupId, 'created', scope);
    return { ok: true, groupId };
  };

  const updateGroup = async (input: unknown): Promise<BotGroupMutationResult> => {
    const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const groupId = readId(raw.groupId);
    if (!groupId) return failure('INVALID_PARAMS', 'groupId 无效');
    const patch: {
      name?: string;
      replyMode?: BotGroupReplyMode;
      speakingMode?: BotGroupSpeakingMode;
      organizerBotId?: string | null;
      projectDir?: string | null;
      updatedAt: number;
    } = { updatedAt: now() };
    if (raw.name !== undefined) {
      const name = readName(raw.name);
      if (!name) return failure('INVALID_PARAMS', '请填写群名称');
      patch.name = name;
    }
    if (raw.replyMode !== undefined) {
      if (raw.replyMode !== 'all' && raw.replyMode !== 'mentioned') return failure('INVALID_PARAMS', '回复方式无效');
      patch.replyMode = raw.replyMode;
    }
    if (raw.speakingMode !== undefined) {
      if (raw.speakingMode !== 'auto' && raw.speakingMode !== 'sequential') return failure('INVALID_PARAMS', '发言方式无效');
      patch.speakingMode = raw.speakingMode;
    }
    if (raw.organizerBotId !== undefined) {
      if (raw.organizerBotId === null) {
        patch.organizerBotId = null;
      } else {
        const botId = readId(raw.organizerBotId);
        const members = botId ? await readMembers(groupId) : [];
        if (!botId || !members.some((member) => member.botId === botId)) return failure('INVALID_PARAMS', '负责人必须是群成员');
        patch.organizerBotId = botId;
      }
    }
    if (raw.projectDir !== undefined) {
      if (raw.projectDir === null) {
        patch.projectDir = null;
      } else {
        if (typeof raw.projectDir !== 'string' || !raw.projectDir || raw.projectDir.length > MAX_PROJECT_DIR_CHARS) {
          return failure('INVALID_PARAMS', '项目文件夹无效');
        }
        assertCurrent?.();
        const checked = await deps.validateProjectDir?.(raw.projectDir).catch(() => undefined);
        if (!checked?.ok) return failure(checked?.errorCode ?? 'INVALID_PARAMS', checked?.message || '项目文件夹不可用');
        patch.projectDir = checked.dir;
      }
    }
    assertCurrent?.();
    const scope = captureScope();
    const client = getDbClient();
    const update = drizzleForWrite(client, preSend).update(botGroups)
      .set(patch)
      .where(eq(botGroups.id, groupId))
      .returning({ id: botGroups.id });
    if (!client.drizzleWithPreSend) beforeEffect();
    const updated = await update.all();
    if (updated.length === 0) return failure('NOT_FOUND', '群聊不存在');
    if (finalize()) emit(groupId, 'updated', scope);
    return { ok: true };
  };

  const setMembers = async (input: unknown): Promise<BotGroupMutationResult> => {
    const raw = input && typeof input === 'object' ? (input as Record<string, unknown>) : {};
    const groupId = readId(raw.groupId);
    const botIds = readBotIds(raw.botIds);
    if (!groupId || !botIds) return failure('INVALID_PARAMS', '成员列表无效');
    return serialize(groupId, async () => {
      assertCurrent?.();
      const members = await readMembers(groupId);
      const added = botIds.filter((id) => !members.some((member) => member.botId === id));
      const countFailure = memberCountFailure(botIds.length);
      if (countFailure) return countFailure;
      const unavailable = await unavailableBots(added);
      if (unavailable) return unavailable;
      assertCurrent?.();
      const scope = captureScope();
      const removed = members.filter((member) => !botIds.includes(member.botId)).map((member) => member.botId);
      assertCurrent?.();
      const runtime = deps.runtime(groupId);
      const speakers = runtime?.round?.speakers;
      if (speakers && removed.some((botId) => speakers.has(botId))) {
        beforeEffect();
        await cancelRound(groupId, scope);
      }
      assertCurrent?.();
      if (runtime?.planning && removed.includes(runtime.planning.organizerBotId)) {
        beforeEffect();
        cancelPlanning(groupId);
      }
      assertCurrent?.();
      if (runtime?.step && removed.includes(runtime.step.botId)) {
        beforeEffect();
        await stopPlan(groupId, scope);
      }
      let archived: string[];
      try {
        assertCurrent?.();
        archived = (await getDbClient().tx('botGroups.setMembers', {
          groupId,
          botIds,
          routeKey: botGroupLaneRouteKey(groupId),
          planRouteKeyPrefix: botGroupPlanRouteKeyPrefix(groupId),
          now: now(),
        }, undefined, preSend)).archivedSessionIds;
      } catch (error) {
        assertCurrent?.();
        return txFailure(error);
      }
      if (!finalize()) return { ok: true } as const;
      if (archived.length > 0) await deps.closeLanes?.(archived).catch(() => undefined);
      if (!finalize()) return { ok: true } as const;
      emit(groupId, 'updated', scope);
      return { ok: true } as const;
    });
  };

  const deleteGroup = async (groupIdInput: unknown): Promise<BotGroupMutationResult> => {
    const groupId = readId(groupIdInput);
    if (!groupId) return failure('INVALID_PARAMS', 'groupId 无效');
    return serialize(groupId, async () => {
      assertCurrent?.();
      const scope = captureScope();
      beforeEffect();
      await cancelRound(groupId, scope);
      assertCurrent?.();
      cancelPlanning(groupId);
      assertCurrent?.();
      await haltStep(groupId);
      let archived: string[];
      try {
        assertCurrent?.();
        archived = (await getDbClient().tx('botGroups.delete', {
          groupId,
          routeKey: botGroupLaneRouteKey(groupId),
          planRouteKeyPrefix: botGroupPlanRouteKeyPrefix(groupId),
          now: now(),
        }, undefined, preSend)).archivedSessionIds;
      } catch (error) {
        assertCurrent?.();
        return txFailure(error);
      }
      if (!finalize()) return { ok: true } as const;
      deps.forgetRuntime(groupId);
      if (!finalize()) return { ok: true } as const;
      if (archived.length > 0) await deps.closeLanes?.(archived).catch(() => undefined);
      if (!finalize()) return { ok: true } as const;
      await deps.trashGroupFolder?.(groupId, assertCurrent).catch((error) =>
        deps.log?.warn('Bot group folder could not be moved to trash', { groupId, error: String(error) }));
      if (!finalize()) return { ok: true } as const;
      emit(groupId, 'deleted', scope);
      return { ok: true } as const;
    });
  };

  const continueRound = async (groupIdInput: unknown): Promise<BotGroupMutationResult> => {
    const groupId = readId(groupIdInput);
    if (!groupId) return failure('INVALID_PARAMS', 'groupId 无效');
    return serialize(groupId, async () => {
      assertCurrent?.();
      if (deps.runtime(groupId)?.round) return { ok: true } as const;
      const group = await readGroup(groupId);
      if (!group) return failure('NOT_FOUND', '群聊不存在');
      const { latest } = await latestMessages(groupId);
      if (latest?.kind !== 'round-end') return failure('INVALID_PARAMS', '现在没有可以继续的讨论');
      const members = await readMembers(groupId);
      const active = new Set(members.filter((member) => member.status === 'active').map((member) => member.botId));
      const responders = parseMentions(latest.mentionsJson).botIds.filter((id) => active.has(id));
      if (responders.length === 0) return failure('MEMBER_UNAVAILABLE', '上一轮的伙伴都已不可用');
      assertCurrent?.();
      const scope = captureScope();
      beforeEffect();
      noteUserTokenRequest();
      startRound({
        groupId,
        responders,
        mentions: { all: false, botIds: [] },
        parallelFirstCircle: false,
        scope,
      });
      return { ok: true } as const;
    });
  };

  const stopRound = async (groupIdInput: unknown, _scope?: unknown): Promise<BotGroupMutationResult> => {
    const groupId = readId(groupIdInput);
    if (!groupId) return failure('INVALID_PARAMS', 'groupId 无效');
    return serialize(groupId, async () => {
      assertCurrent?.();
      const scope = captureScope();
      beforeEffect();
      await cancelRound(groupId, scope);
      assertCurrent?.();
      if (cancelPlanning(groupId)) emit(groupId, 'round', scope);
      assertCurrent?.();
      if (deps.runtime(groupId)?.step) await stopPlan(groupId, scope);
      return { ok: true } as const;
    });
  };

  return { createGroup, updateGroup, setMembers, deleteGroup, continueRound, stopRound, hasDispatchedEffect: () => dispatched };
}

import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import type { createHostGroupEntry } from '../agent/group-entry.js';
import { ChatOperationReceipts, type RoomAuthority as ChatAuthority } from '../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { asc, desc, eq } from 'drizzle-orm';
import type { DbClient } from '../../../desktop/src/main/localDb/client/DbClient.js';
import { botGroupMembers, botGroupMessages, botGroups, botProfiles } from '../../../desktop/src/main/localDb/schema.js';
import { createLocalGroupRoomCommands, type LocalGroupRoomPorts } from '../../../desktop/src/main/maker-ipc/localGroupRoomCommandsCore.js';
import { createBotLifecycleCore, type BotLifecycleCorePorts } from '../../../desktop/src/main/maker-ipc/botLifecycleCore.js';
import { createGroupThreadWrites, type GroupThreadWritePorts } from '../../../desktop/src/main/maker-ipc/groupThreadWritesCore.js';
import { createCloudGroupRooms, type CloudGroupRoomPorts } from '../../../desktop/src/main/maker-ipc/cloudGroupRoomsCore.js';
import { createChatExecutionPlans } from '../../../desktop/src/main/maker-ipc/chatExecutionPlans.js';
import { createChatGroupManagement, type ChatRequest } from '../../../desktop/src/main/maker-ipc/chatServerGroupCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

interface AdmissionLease {
  readonly profile: string;
  assertCurrent(): void;
  assertDeliveryCurrent?(): void;
}
interface RoomAuthority {
  readonly physicalProfile: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly holdGeneration: number;
  readonly profileHeld?: boolean;
  readonly db: DbClient;
  readonly lease: AdmissionLease | null;
}
export interface GroupRoomAuthoritySource {
  current(): RoomAuthority | null;
  assertWritable(): void;
}

function captureRoomWriter(source: GroupRoomAuthoritySource, admission: 'write' | 'receipt' = 'write') {
  const owner = source.current();
  const lease = owner?.lease;
  if (!owner?.ownerId || !lease || lease.profile !== owner.physicalProfile)
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Group writer handover is required');
  const { db, ownerId, ownerGeneration, holdGeneration, physicalProfile } = owner;
  const readCurrent = () => {
    const next = source.current();
    if (!next || next.db !== db || next.lease !== lease || next.ownerId !== ownerId ||
        next.ownerGeneration !== ownerGeneration ||
        next.physicalProfile !== physicalProfile) throwIpcError('PRECONDITION_FAILED', 'Group writer changed');
    return next;
  };
  const check = () => {
    if (readCurrent().holdGeneration !== holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Group writer changed');
    source.assertWritable();
    lease.assertCurrent();
  };
  const checkReceipt = () => {
    readCurrent();
    if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
    else lease.assertCurrent();
  };
  const canFinalize = () => {
    const live = readCurrent();
    if (live.profileHeld || live.holdGeneration !== holdGeneration) {
      checkReceipt();
      return false;
    }
    check();
    return true;
  };
  if (admission === 'receipt') checkReceipt();
  else check();
  return { db, ownerId, ownerGeneration, physicalProfile, check, checkReceipt, canFinalize };
}

export type LocalRoomRuntime = Omit<LocalGroupRoomPorts, 'db' | 'readGroup' | 'readMembers' | 'latestMessages'>;

export function assembleLocalGroupRooms(source: GroupRoomAuthoritySource, makeRuntime: (check: () => void) => LocalRoomRuntime) {
  const { db, check, canFinalize } = captureRoomWriter(source);
  return createLocalGroupRoomCommands({
    ...makeRuntime(check), db: () => db,
    async readGroup(room) {
      check();
      const [row] = await db.drizzle.select({ id: botGroups.id }).from(botGroups).where(eq(botGroups.id, room)).limit(1);
      return row;
    },
    async readMembers(room) {
      check();
      return db.drizzle.select({ botId: botGroupMembers.botId, status: botProfiles.status }).from(botGroupMembers)
        .innerJoin(botProfiles, eq(botProfiles.id, botGroupMembers.botId)).where(eq(botGroupMembers.groupId, room))
        .orderBy(asc(botGroupMembers.position)).all();
    },
    async latestMessages(room) {
      check();
      const [latest] = await db.drizzle.select({ kind: botGroupMessages.kind, mentionsJson: botGroupMessages.mentionsJson })
        .from(botGroupMessages).where(eq(botGroupMessages.groupId, room)).orderBy(desc(botGroupMessages.sequence)).limit(1);
      return { latest };
    },
  }, check, canFinalize);
}

export function assembleGroupBotLifecycle(source: GroupRoomAuthoritySource, makePorts: (check: () => void) => Omit<BotLifecycleCorePorts, 'db'>) {
  const { db, check } = captureRoomWriter(source);
  return createBotLifecycleCore({ ...makePorts(check), db: () => db }, check);
}

type CloudRoomInputs = Omit<CloudGroupRoomPorts, 'groupManagement' | 'api'> & {
  management: Parameters<typeof createChatGroupManagement>[0];
};

function admittedRequest(request: ChatRequest, check: () => void): ChatRequest {
  return (...args) => { check(); return request(...args); };
}

export function assembleCloudGroupRooms(source: GroupRoomAuthoritySource,
  makePorts: (check: () => void) => CloudRoomInputs) {
  const { check, canFinalize } = captureRoomWriter(source);
  const ports = makePorts(check);
  const api = admittedRequest(ports.management.request, check);
  const groupManagement = createChatGroupManagement({ ...ports.management, request: api });
  return createCloudGroupRooms({ ...ports, api, groupManagement }, { assertCurrent: check, canFinalize });
}

export function assembleGroupThreads(source: GroupRoomAuthoritySource,
  makePorts: (check: () => void) => GroupThreadWritePorts) {
  const { check, canFinalize } = captureRoomWriter(source);
  const ports = makePorts(check);
  return createGroupThreadWrites({ ...ports, api: admittedRequest(ports.api, check) }, { assertCurrent: check, canFinalize });
}

type RoundInputs = {
  planner: Parameters<typeof createChatExecutionPlans>[0];
  cancelLocalRun: Parameters<typeof createChatExecutionPlans>[1];
  beforeStop(room: unknown, scope?: unknown): Promise<void>;
};
export function assembleCloudGroupRounds(source: GroupRoomAuthoritySource,
  makePorts: (check: () => void) => RoundInputs) {
  const { check } = captureRoomWriter(source);
  const { planner, cancelLocalRun, beforeStop } = makePorts(check);
  const { stopRound, continueRound } = createChatExecutionPlans({
    ...planner, request: admittedRequest(planner.request, check),
    replacePlanIntent: room => { check(); return planner.replacePlanIntent(room); },
    changed: room => { check(); planner.changed(room); },
  }, (id, epoch) => { check(); return cancelLocalRun(id, epoch); });
  return {
    async stopRound(room: unknown, scope?: unknown) {
      check();
      await beforeStop(room, scope);
      check();
      return stopRound(room, scope);
    },
    continueRound(room: unknown) { check(); return continueRound(room); },
  };
}

type NativeAuthority = ChatAuthority & { readonly revision?: string; assertDeliveryCurrent?(room?: string): void };
type NativeEntry = Pick<ReturnType<typeof createHostGroupEntry>, 'nativeGroupCommands'>;
type NativeCommand = Exclude<keyof ReturnType<NativeEntry['nativeGroupCommands']>, 'assertReceipt' | 'hasReceipt'>;

const nativeReceipts = new ChatOperationReceipts();

export function assembleNativeGroupRooms(source: GroupRoomAuthoritySource, getEntry: () => NativeEntry | null | undefined) {
  function bind(command: NativeCommand) {
    return async (args: readonly unknown[], ctx: HostIpcHandlerContext, authority: NativeAuthority) => {
      const document = ctx.callerDocument;
      if (ctx.caller !== 'local' || !document || !ctx.assertCallerAuthorized)
        throwIpcError('PERMISSION_DENIED', 'Original group document required');
      const writer = captureRoomWriter(source, 'receipt');
      const entry = getEntry();
      if (!entry) throwIpcError('UNSUPPORTED_CAPABILITY', 'Group service unavailable');
      const [input, scope] = structuredClone(args);
      const room = command === 'createGroup' ? undefined : typeof input === 'string' ? input
        : input && typeof input === 'object' && 'groupId' in input && typeof input.groupId === 'string' ? input.groupId : undefined;
      const { principal, requestId, receiptLifetime } = authority;
      const { signal, assertCallerAuthorized } = ctx;
      const checkReceipt = () => {
        signal.throwIfAborted();
        assertCallerAuthorized();
        if (getEntry() !== entry || ctx.owner.dataOwnerId !== writer.ownerId || ctx.owner.ownerGeneration !== writer.ownerGeneration ||
          ctx.callerDocument !== document || !principal || !requestId || authority.principal !== principal ||
          authority.requestId !== requestId || receiptLifetime.aborted || authority.receiptLifetime !== receiptLifetime)
          throwIpcError('PRECONDITION_FAILED', 'Original group authorization expired');
        authority.assertReadable(room);
        if (typeof authority.assertDeliveryCurrent === 'function') authority.assertDeliveryCurrent(room);
        else authority.assertWritable(room);
        writer.checkReceipt();
      };
      const check = () => {
        if (typeof authority.assertDeliveryCurrent === 'function') authority.assertWritable(room);
        writer.check();
      };
      const commands = entry.nativeGroupCommands({ ...writer, check, signal, checkReceipt });
      ctx.registerReplyCheck?.(() => {
        try { commands.assertReceipt(); return true; } catch { return false; }
      });
      const receiptOwner = { ...authority, receiptLifetime, principal: JSON.stringify([writer.physicalProfile,
        writer.ownerId, writer.ownerGeneration, principal]) };
      const replyClientId = command === 'reply' && input && typeof input === 'object' && 'clientId' in input &&
        typeof input.clientId === 'string' && input.clientId ? input.clientId : null;
      const digestInput = replyClientId ? [command, input, scope, document]
        : [command, input, scope, document, authority.revision];
      const byRequest = nativeReceipts.stages(receiptOwner, requestId, 'native-group', digestInput);
      const stages = replyClientId
        ? nativeReceipts.stages(receiptOwner, replyClientId, 'native-thread-reply', digestInput) : byRequest;
      const clearIfUndispatched = () => {
        if (!commands.hasReceipt()) {
          stages.delete('result');
          if (replyClientId) nativeReceipts.deleteIfEmpty(receiptOwner, replyClientId, 'native-thread-reply', stages);
          nativeReceipts.deleteIfEmpty(receiptOwner, requestId, 'native-group', byRequest);
        }
      };
      let stage = stages.get('result');
      if (!stage) {
        const result = Promise.resolve().then(async () => commands[command](input, scope)).then(value => {
          if (value && typeof value === 'object' && 'ok' in value && value.ok === false) clearIfUndispatched();
          return value;
        }, error => {
          if (!commands.hasReceipt()) clearIfUndispatched();
          else if (stage) stage.uncertain = true;
          throw error;
        });
        stage = { result, uncertain: false };
        stages.set('result', stage);
      }
      try { return structuredClone(await stage.result); }
      finally { commands.assertReceipt(); }
    };
  }
  return {
    'maker:bot-group:create': bind('createGroup'),
    'maker:bot-group:update': bind('updateGroup'),
    'maker:bot-group:set-members': bind('setMembers'),
    'maker:bot-group:delete': bind('deleteGroup'),
    'maker:bot-group:continue': bind('continueRound'),
    'maker:bot-group:stop': bind('stopRound'),
    'maker:bot-group:plan-start': bind('startPlan'),
    'maker:bot-group:plan-dismiss': bind('dismissPlan'),
    'maker:bot-group:plan-continue': bind('continuePlan'),
    'maker:bot-group:plan-retry': bind('retryPlan'),
    'maker:bot-group:plan-edit': bind('editPlanStep'),
    'maker:chat-server:followThread': bind('followThread'),
    'maker:chat-server:reply': bind('reply'),
    'maker:chat-server:reply:v2': bind('reply'),
    'maker:chat-server:shareToMain': bind('shareToMain'),
  };
}

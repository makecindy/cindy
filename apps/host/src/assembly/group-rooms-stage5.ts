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
}
interface RoomAuthority {
  readonly physicalProfile: string;
  readonly ownerId: string;
  readonly ownerGeneration: number;
  readonly holdGeneration: number;
  readonly db: DbClient;
  readonly lease: AdmissionLease | null;
}
export interface GroupRoomAuthoritySource {
  current(): RoomAuthority | null;
  assertWritable(): void;
}

function captureRoomWriter(source: GroupRoomAuthoritySource) {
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
  const canFinalize = () => {
    const { holdGeneration: currentHoldGeneration } = readCurrent();
    lease.assertCurrent();
    if (currentHoldGeneration !== holdGeneration) return false;
    source.assertWritable();
    return true;
  };
  check();
  return { db, check, canFinalize };
}

export type LocalRoomRuntime = Omit<LocalGroupRoomPorts, 'db' | 'readGroup' | 'readMembers' | 'latestMessages'>;

export function assembleLocalGroupRooms(source: GroupRoomAuthoritySource, makeRuntime: (check: () => void) => LocalRoomRuntime) {
  const { db, check } = captureRoomWriter(source);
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
  }, check);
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

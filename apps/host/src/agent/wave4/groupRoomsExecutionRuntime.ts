import { realpathSync } from 'node:fs';
import type { HostIpcHandlerContext } from '@cindy/maker-shared/host-ipc-registry';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../../desktop/src/main/appSessionState.js';
import { getCurrentDbClientSnapshot } from '../../../../desktop/src/main/localDb/client/current.js';
import { ChatOperationReceipts } from '../../../../desktop/src/main/maker-ipc/chatRoomOperationsCore.js';
import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';
import {
  assembleLocalGroupRooms, assembleNativeGroupRooms, type GroupRoomAuthoritySource, type LocalRoomRuntime,
} from '../../assembly/group-rooms-stage5.js';
import type { createHostGroupEntry } from '../group-entry.js';
import type { createHostChatRoomOwnerBridge } from './chatRoomOwnerBridge.js';

type Channel = keyof ReturnType<typeof assembleNativeGroupRooms>;
type Grant = {
  authority: ReturnType<ReturnType<typeof createHostChatRoomOwnerBridge>>['authority'];
  revision: string;
  assertGrantCurrent(): void;
};
interface GroupRoomsPorts {
  profile: string;
  lease(): NonNullable<ReturnType<GroupRoomAuthoritySource['current']>>['lease'];
  profileHeld(): boolean;
  holdGeneration(): number;
  assertWritable(): void;
  groupEntry(): Pick<ReturnType<typeof createHostGroupEntry>, 'nativeGroupCommands' | 'captureConnectionLifetime' | 'readGroupDetail'
    | 'isHiddenGroup' | 'hasChatWorkspace' | 'upgradedRoom' | 'firstGroupPage' | 'watchDepartures'> | null;
  capture(ctx: HostIpcHandlerContext, room: string | undefined): Grant;
  local(check: () => void): LocalRoomRuntime;
}

const localCommands = {
  'maker:bot-group:create': 'createGroup',
  'maker:bot-group:update': 'updateGroup',
  'maker:bot-group:set-members': 'setMembers',
  'maker:bot-group:delete': 'deleteGroup',
  'maker:bot-group:continue': 'continueRound',
  'maker:bot-group:stop': 'stopRound',
} as const satisfies Partial<Record<Channel, keyof ReturnType<typeof assembleLocalGroupRooms>>>;

export function createGroupRoomsExecutionRuntime(ports: GroupRoomsPorts) {
  const physicalProfile = realpathSync.native(ports.profile);
  const lease = ports.lease();
  const database = getCurrentDbClientSnapshot();
  const { mode, generation: ownerGeneration, dataOwnerId: ownerId } = getActiveAppSession();
  if (!ownerId || mode === 'signed-out' || !database || database.userId !== ownerId || lease?.profile !== physicalProfile)
    throwIpcError('UNSUPPORTED_CAPABILITY', 'Original group writer unavailable');
  const localReceipts = new ChatOperationReceipts();
  const current = () => {
    const session = getActiveAppSession();
    if (isAppSessionBoundaryPending() || session.mode !== mode || session.dataOwnerId !== ownerId ||
        session.generation !== ownerGeneration || ports.lease() !== lease || database !== getCurrentDbClientSnapshot() ||
        realpathSync.native(ports.profile) !== physicalProfile)
      throwIpcError('OWNER_CHANGED', 'Group writer retired');
    return { db: database.client, ownerId, ownerGeneration, physicalProfile, lease,
      holdGeneration: ports.holdGeneration(), profileHeld: ports.profileHeld() };
  };
  const source = { current, assertWritable() {
    if (ports.profileHeld()) throwIpcError('PRECONDITION_FAILED', 'Group profile held');
    ports.assertWritable();
  } };
  const cloud = assembleNativeGroupRooms(source, () => ports.groupEntry());

  return async function execute(channel: Channel, args: readonly unknown[], ctx: HostIpcHandlerContext) {
    const { callerDocument, assertCallerAuthorized, signal } = ctx;
    if (!callerDocument || ctx.caller !== 'local' || !assertCallerAuthorized || !ctx.registerReplyCheck ||
        ctx.owner.dataOwnerId !== ownerId || ctx.owner.ownerGeneration !== ownerGeneration)
      throwIpcError('PERMISSION_DENIED', 'Original group document required');
    signal.throwIfAborted();
    assertCallerAuthorized();
    const start = current();
    const [input, scope] = structuredClone(args);
    const room = channel === 'maker:bot-group:create' ? undefined : typeof input === 'string' ? input
      : input && typeof input === 'object' && 'groupId' in input && typeof input.groupId === 'string' ? input.groupId : undefined;
    if (!room && channel !== 'maker:bot-group:create') throwIpcError('INVALID_PARAMS', 'Group id required');
    const grant = ports.capture(ctx, room);
    const { authority, revision } = grant;
    const { receiptLifetime, principal, requestId } = authority;
    const connection = mode === 'cloud' ? ports.groupEntry()?.captureConnectionLifetime() : null;
    if (!revision || !principal || !requestId || (mode === 'cloud' && connection?.signal !== receiptLifetime))
      throwIpcError('PERMISSION_DENIED', 'Group authorization unavailable');
    const delivery = () => {
      signal.throwIfAborted();
      receiptLifetime.throwIfAborted();
      assertCallerAuthorized();
      if (ctx.callerDocument !== callerDocument || ctx.owner.dataOwnerId !== ownerId || ctx.owner.ownerGeneration !== ownerGeneration ||
          authority.principal !== principal || authority.requestId !== requestId || authority.receiptLifetime !== receiptLifetime ||
          grant.revision !== revision)
        throwIpcError('PERMISSION_DENIED', 'Original group authorization expired');
      connection?.assertCurrent();
      grant.assertGrantCurrent();
      current();
    };
    delivery();
    if (mode === 'cloud') {
      if (!Object.hasOwn(cloud, channel)) throwIpcError('UNSUPPORTED_CAPABILITY', 'Unknown group operation');
      return cloud[channel]([input, scope], ctx, {
        ...authority, revision, assertDeliveryCurrent: delivery,
        assertReadable: id => authority.assertReadable(id), assertWritable: id => authority.assertWritable(id),
      });
    }
    if (!Object.hasOwn(localCommands, channel))
      throwIpcError('UNSUPPORTED_CAPABILITY', 'This operation requires a cloud room');
    const receipt = () => {
      delivery();
      authority.assertReadable(room);
      if (typeof lease.assertDeliveryCurrent === 'function') lease.assertDeliveryCurrent();
      else lease.assertCurrent();
    };
    receipt();
    ctx.registerReplyCheck(() => {
      try { receipt(); return true; } catch { return false; }
    });
    const stages = localReceipts.stages(authority, requestId, 'local-group', [channel, input, scope, callerDocument, revision]);
    let result = stages.get('result')?.result;
    if (!result) {
      const commands = assembleLocalGroupRooms({ current, assertWritable() {
        receipt();
        authority.assertWritable(room);
        source.assertWritable();
        if (ports.holdGeneration() !== start.holdGeneration) throwIpcError('PRECONDITION_FAILED', 'Group writer changed');
      } }, check => ports.local(check));
      const method = localCommands[channel as keyof typeof localCommands];
      result = commands[method](input, scope).catch(error => {
        if (!commands.hasDispatchedEffect()) stages.delete('result');
        throw error;
      });
      stages.set('result', { result, uncertain: false });
    }
    try { return structuredClone(await result); }
    finally { receipt(); }
  };
}

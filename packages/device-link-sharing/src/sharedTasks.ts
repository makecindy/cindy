import { createHash, randomBytes, randomUUID } from 'node:crypto';
import { AppError, conflict, invalidParams, notFound, permissionDenied } from './errors.js';

const MAX_SHARED_TASKS = 5;
const MAX_JOINED_SHARED_TASKS = 5;
export const LEGACY_MAX_GUESTS = 2;
export const LEGACY_MAX_SNAPSHOT_GUESTS = 3;
const MAX_GUESTS = 10;
export const SHARED_TASK_EXTENDED_GUESTS_CAPABILITY = 'shared-task-extended-guests-v1';

export interface SharedTaskServiceOptions {
  deviceCapabilities?: (
    accountId: string,
    deviceId: string,
  ) => Promise<readonly string[] | null | undefined> | readonly string[] | null | undefined;
}

export interface SharedTaskActor { accountId: string; deviceId: string }
export interface SharedTaskGuest {
  memberId: string;
  accountId: string;
  displayName: string;
  deviceIds: string[];
  status: 'joined' | 'left' | 'removed';
  version: number;
  joinedAt: number | null;
  blockedThroughInviteSequence: number;
}
export interface StoredSharedTask {
  sharedTaskId: string;
  sessionId: string;
  ownerAccountId: string;
  hostDeviceId: string;
  title: string;
  sessionSource?: string | null;
  status: 'active' | 'closed';
  revision: number;
  inviteSequence: number;
  guests: SharedTaskGuest[];
}
export interface StoredSharedTaskInvitation {
  digest: string;
  sharedTaskId: string;
  ownerAccountId: string;
  sequence: number;
}
export interface SharedTaskTransaction {
  get(sharedTaskId: string): Promise<StoredSharedTask | null>;
  listActive(): Promise<StoredSharedTask[]>;
  countJoinedActive(): Promise<number>;
  save(sharedTask: StoredSharedTask): Promise<void>;
  invite(invitation: StoredSharedTaskInvitation): Promise<void>;
}
export interface SharedTaskRepository {
  listActivePage(afterId: string | undefined, limit: number): Promise<Pick<StoredSharedTask, 'sharedTaskId' | 'ownerAccountId' | 'hostDeviceId'>[]>;
  find(sharedTaskId: string): Promise<StoredSharedTask | null>;
  findInvitation(digest: string): Promise<StoredSharedTaskInvitation | null>;
  listForActor(actor: SharedTaskActor): Promise<StoredSharedTask[]>;
  transaction<T>(ownerAccountId: string, work: (tx: SharedTaskTransaction) => Promise<T>, guestAccountId?: string): Promise<T>;
}

const id = (value: unknown): string => {
  if (typeof value !== 'string' || !/^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/.test(value)) throw invalidParams('Invalid identifier');
  return value;
};
const label = (value: unknown): string => {
  if (typeof value !== 'string' || !value.trim() || value.length > 128 || /[\u0000-\u001f\u007f]/.test(value)) throw invalidParams('Invalid display name');
  return value.trim();
};
function validateActor(actor: SharedTaskActor): void {
  id(actor.accountId);
  if (typeof actor.deviceId !== 'string' || actor.deviceId.length < 1 || actor.deviceId.length > 128) {
    throw invalidParams('Invalid device identifier');
  }
}
const digest = (token: string) => createHash('sha256').update(token).digest('hex');

export function createSharedTaskService(
  repo: SharedTaskRepository,
  now: () => number = Date.now,
  options: SharedTaskServiceOptions = {},
) {
  async function supportsExtendedGuests(accountId: string, deviceId: string): Promise<boolean> {
    if (!options.deviceCapabilities) return true;
    try {
      const capabilities = await options.deviceCapabilities(accountId, deviceId);
      return Array.isArray(capabilities) && capabilities.includes(SHARED_TASK_EXTENDED_GUESTS_CAPABILITY);
    } catch {
      return false;
    }
  }
  async function modify<T>(actor: SharedTaskActor, sharedTaskId: string, work: (sharedTask: StoredSharedTask, tx: SharedTaskTransaction) => Promise<T>, guestAccountId?: string): Promise<T> {
    validateActor(actor);
    const located = await repo.find(id(sharedTaskId));
    if (!located) throw notFound();
    return repo.transaction(located.ownerAccountId, async (tx) => {
      const sharedTask = await tx.get(sharedTaskId);
      if (!sharedTask || sharedTask.status !== 'active') throw notFound();
      return work(sharedTask, tx);
    }, guestAccountId);
  }
  function owner(actor: SharedTaskActor, sharedTask: StoredSharedTask): void {
    if (actor.accountId !== sharedTask.ownerAccountId) throw permissionDenied();
  }
  function attachDevice(member: SharedTaskGuest, deviceId: string): void {
    if (member.deviceIds.includes(deviceId)) return;
    if (member.deviceIds.length >= 64) throw conflict('Too many member devices');
    member.deviceIds.push(deviceId);
    member.version++;
  }
  async function save(tx: SharedTaskTransaction, sharedTask: StoredSharedTask): Promise<void> {
    sharedTask.revision++;
    await tx.save(sharedTask);
  }

  return {
    async create(actor: SharedTaskActor, sessionId: string, title: string, sessionSource?: string | null) {
      validateActor(actor); id(sessionId); label(title);
      if (sessionSource !== undefined && sessionSource !== null && (typeof sessionSource !== 'string' || sessionSource.length > 64 || /[\u0000-\u001f\u007f]/.test(sessionSource))) {
        throw invalidParams('Invalid sessionSource');
      }
      return repo.transaction(actor.accountId, async (tx) => {
        const active = await tx.listActive();
        const existing = active.find((item) => item.sessionId === sessionId && item.hostDeviceId === actor.deviceId);
        if (existing) return existing;
        if (active.length >= MAX_SHARED_TASKS) {
          throw new AppError('SHARED_TASK_HOST_LIMIT', 409, 'Hosted shared task limit reached');
        }
        const sharedTask: StoredSharedTask = {
          sharedTaskId: randomUUID(), sessionId, ownerAccountId: actor.accountId, hostDeviceId: actor.deviceId,
          title: label(title), ...(sessionSource !== undefined ? { sessionSource } : {}),
          status: 'active', revision: 1, inviteSequence: 0, guests: [],
        };
        await tx.save(sharedTask);
        return sharedTask;
      });
    },
    async invite(actor: SharedTaskActor, sharedTaskId: string) {
      return modify(actor, sharedTaskId, async (sharedTask, tx) => {
        owner(actor, sharedTask);
        const token = randomBytes(32).toString('base64url');
        sharedTask.inviteSequence++;
        await tx.invite({ digest: digest(token), sharedTaskId, ownerAccountId: sharedTask.ownerAccountId, sequence: sharedTask.inviteSequence });
        await save(tx, sharedTask);
        return { sharedTaskId, invitation: token };
      });
    },
    async join(actor: SharedTaskActor, invitation: string, displayName: string) {
      validateActor(actor); label(displayName);
      if (typeof invitation !== 'string' || !/^[A-Za-z0-9_-]{43}$/.test(invitation)) throw notFound();
      const invite = await repo.findInvitation(digest(invitation));
      if (!invite) throw notFound();
      const located = await repo.find(id(invite.sharedTaskId));
      if (!located || located.status !== 'active') throw notFound();
      const maxGuests = actor.accountId === located.ownerAccountId
        ? MAX_GUESTS
        : await supportsExtendedGuests(located.ownerAccountId, located.hostDeviceId)
          ? MAX_GUESTS
          : LEGACY_MAX_GUESTS;
      return repo.transaction(located.ownerAccountId, async (tx) => {
        const sharedTask = await tx.get(invite.sharedTaskId);
        if (!sharedTask || sharedTask.status !== 'active') throw notFound();
        if (actor.accountId === sharedTask.ownerAccountId) {
          throw new AppError('SHARED_TASK_SELF_JOIN', 409, 'Use existing same-account device control');
        }
        let member = sharedTask.guests.find((item) => item.accountId === actor.accountId);
        if (member && invite.sequence <= member.blockedThroughInviteSequence) throw permissionDenied('A new invitation is required');
        if (member?.status === 'joined') {
          const version = member.version;
          attachDevice(member, actor.deviceId);
          if (version !== member.version) await save(tx, sharedTask);
          return { sharedTaskId: sharedTask.sharedTaskId, memberId: member.memberId, status: member.status, created: false };
        }
        if (sharedTask.guests.filter((item) => item.status === 'joined').length >= maxGuests) {
          throw new AppError('SHARED_TASK_GUEST_LIMIT', 409, 'Shared task guest limit reached');
        }
        if (await tx.countJoinedActive() >= MAX_JOINED_SHARED_TASKS) {
          throw new AppError('SHARED_TASK_JOIN_LIMIT', 409, 'Joined shared task limit reached');
        }
        const blockedThroughInviteSequence = member?.blockedThroughInviteSequence ?? 0;
        sharedTask.guests = sharedTask.guests.filter((item) => item.accountId !== actor.accountId);
        member = {
          memberId: randomUUID(), accountId: actor.accountId, displayName: label(displayName), deviceIds: [actor.deviceId],
          status: 'joined', version: 1, joinedAt: now(), blockedThroughInviteSequence,
        };
        sharedTask.guests.push(member);
        await save(tx, sharedTask);
        return { sharedTaskId: sharedTask.sharedTaskId, memberId: member.memberId, status: member.status, created: true };
      }, actor.accountId);
    },
    async depart(actor: SharedTaskActor, sharedTaskId: string, memberId?: string) {
      if (memberId !== undefined) id(memberId);
      return modify(actor, sharedTaskId, async (sharedTask, tx) => {
        if (memberId !== undefined) owner(actor, sharedTask);
        const member = sharedTask.guests.find((item) => memberId === undefined ? item.accountId === actor.accountId : item.memberId === memberId);
        if (!member || member.status !== 'joined') throw notFound();
        member.status = memberId === undefined ? 'left' : 'removed';
        member.blockedThroughInviteSequence = sharedTask.inviteSequence;
        member.deviceIds = [];
        member.version++;
        await save(tx, sharedTask);
        return { memberId: member.memberId, status: member.status };
      });
    },
    async close(actor: SharedTaskActor, sharedTaskId: string) {
      validateActor(actor);
      const located = await repo.find(id(sharedTaskId));
      if (!located) throw notFound();
      return repo.transaction(located.ownerAccountId, async (tx) => {
        const sharedTask = await tx.get(sharedTaskId);
        if (!sharedTask) throw notFound();
        owner(actor, sharedTask);
        if (sharedTask.status !== 'closed') {
          sharedTask.status = 'closed';
          await save(tx, sharedTask);
        }
        return { sharedTaskId, status: sharedTask.status };
      });
    },
    async closeHostedByDevice(actor: SharedTaskActor, isOffline: () => Promise<boolean> = async () => true, sharedTaskIds?: readonly string[]) {
      validateActor(actor);
      return repo.transaction(actor.accountId, async (tx) => {
        const hosted = (await tx.listActive()).filter((sharedTask) => sharedTask.hostDeviceId === actor.deviceId
          && (!sharedTaskIds || sharedTaskIds.includes(sharedTask.sharedTaskId)));
        if (hosted.length === 0 || !await isOffline()) return [];
        for (const sharedTask of hosted) {
          sharedTask.status = 'closed';
          await save(tx, sharedTask);
        }
        return hosted.map((sharedTask) => sharedTask.sharedTaskId);
      });
    },
    async get(actor: SharedTaskActor, sharedTaskId: string) {
      validateActor(actor);
      const sharedTask = await repo.find(id(sharedTaskId));
      if (!sharedTask) throw notFound();
      const isOwner = sharedTask.ownerAccountId === actor.accountId;
      const membership = sharedTask.guests.find((item) => item.accountId === actor.accountId);
      if (!isOwner && (sharedTask.status !== 'active' || membership?.status !== 'joined')) throw notFound();
      let visibleGuests: SharedTaskGuest[];
      if (!isOwner) {
        visibleGuests = [membership!];
      } else {
        const joinedGuests = sharedTask.guests.filter((item) => item.status === 'joined');
        if (
          actor.deviceId === sharedTask.hostDeviceId
          || joinedGuests.length <= LEGACY_MAX_SNAPSHOT_GUESTS
          || await supportsExtendedGuests(actor.accountId, actor.deviceId)
        ) {
          visibleGuests = joinedGuests;
        } else {
          visibleGuests = joinedGuests.slice(0, LEGACY_MAX_SNAPSHOT_GUESTS);
        }
      }
      return {
        sharedTaskId: sharedTask.sharedTaskId, sessionId: sharedTask.sessionId, ownerAccountId: sharedTask.ownerAccountId,
        hostDeviceId: sharedTask.hostDeviceId, revision: sharedTask.revision, status: sharedTask.status, title: sharedTask.title,
        ...(sharedTask.sessionSource !== undefined ? { sessionSource: sharedTask.sessionSource } : {}),
        guests: visibleGuests.map((item) => ({
          memberId: item.memberId, accountId: item.accountId, version: item.version, deviceIds: [...item.deviceIds],
          displayName: item.displayName, joinedAt: item.joinedAt,
        })),
      };
    },
    async connectDevice(actor: SharedTaskActor, sharedTaskId: string, memberId: string, hostDeviceId: string) {
      validateActor(actor);
      const located = await repo.find(id(sharedTaskId));
      if (!located) return null;
      return repo.transaction(located.ownerAccountId, async (tx) => {
        const sharedTask = await tx.get(sharedTaskId);
        if (!sharedTask || sharedTask.status !== 'active' || sharedTask.hostDeviceId !== hostDeviceId) return null;
        const member = sharedTask.guests.find((item) => item.accountId === actor.accountId &&
          item.memberId === memberId && item.status === 'joined');
        if (!member) return null;
        if (!member.deviceIds.includes(actor.deviceId)) {
          if (member.deviceIds.length >= 64) return null;
          attachDevice(member, actor.deviceId);
          await save(tx, sharedTask);
        }
        return sharedTask;
      });
    },
    async list(actor: SharedTaskActor) {
      validateActor(actor);
      return (await repo.listForActor(actor)).filter((sharedTask) => sharedTask.status === 'active' && (
        sharedTask.ownerAccountId === actor.accountId || sharedTask.guests.some((member) =>
          member.accountId === actor.accountId && member.status === 'joined')
      )).map((sharedTask) => ({
        sharedTaskId: sharedTask.sharedTaskId, sessionId: sharedTask.sessionId, hostDeviceId: sharedTask.hostDeviceId,
        ownerAccountId: sharedTask.ownerAccountId, title: sharedTask.title, revision: sharedTask.revision,
        ...(sharedTask.sessionSource !== undefined ? { sessionSource: sharedTask.sessionSource } : {}),
      }));
    },
  };
}

export type SharedTaskService = ReturnType<typeof createSharedTaskService>;

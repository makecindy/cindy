import { getCurrentDbClientSnapshot, type CurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { requestDeviceSettlement, type TaskDeviceAdmission } from '../agent/wave4/taskHandoffCore.js';
import type { BatchTwoPorts } from '../agent/wave4/runtimeOwners.js';
import type { TaskMigrationInboundHandler } from '../device-link/taskCopyTransportCore.js';

export interface TaskCopyReceiverLink {
  getSelfDeviceId(): string | null | undefined;
  trackTaskMigrationActivity?(admit: boolean): () => void;
}

interface Receiver {
  current(): TaskCopyReceiverLink | null;
  verify(): void;
  device(): string | null;
  signal: AbortSignal;
  request(raw: unknown, admission: TaskDeviceAdmission): ReturnType<TaskMigrationInboundHandler>;
}

const receivers = new WeakMap<CurrentDbClientSnapshot, Receiver>();

function retired(): never { throw new Error('MIGRATION_OWNER_CHANGED'); }

export function bindTaskCopyReceiver(owner: string, receiver: Receiver) {
  const db = getCurrentDbClientSnapshot();
  receiver.verify();
  if (!db || db.userId !== owner || receiver.signal.aborted || receivers.has(db)) retired();
  receivers.set(db, receiver);
  receiver.signal.addEventListener('abort', () => {
    if (receivers.get(db) === receiver) receivers.delete(db);
  }, { once: true });
}

export function captureTaskCopyReceiver(link: TaskCopyReceiverLink): TaskMigrationInboundHandler | undefined {
  const db = getCurrentDbClientSnapshot();
  const receiver = db && receivers.get(db);
  if (!receiver) return;
  const self = link.getSelfDeviceId();
  const verify = () => {
    receiver.verify();
    if (!self || receiver.signal.aborted || db !== getCurrentDbClientSnapshot() || receivers.get(db) !== receiver ||
        !Object.is(receiver.current(), link) || self !== link.getSelfDeviceId() || receiver.device() !== self) retired();
  };
  verify();
  return async (raw, admission) => {
    const signal = AbortSignal.any([receiver.signal, admission.signal]);
    const deliver = () => { verify(); admission.assertDelivery(); };
    deliver();
    const result = await receiver.request(raw, {
      controllerDeviceId: admission.controllerDeviceId, signal,
      assertDelivery: deliver,
      assertWritable() { verify(); admission.assertWritable(); },
    });
    deliver();
    return result;
  };
}

export function attachTaskCopyReceiver(input: {
  owner: string; profile: string; signal: AbortSignal;
  source: Pick<BatchTwoPorts, 'device' | 'captureDeviceAuthority' | 'taskLink' | 'taskArrival' | 'taskBindings'>;
  verify(): void; captureWritable(): () => void; track(job: Promise<unknown>): void;
}) {
  const { source } = input;
  if (!source.taskLink) return;
  bindTaskCopyReceiver(input.owner, {
    current: source.taskLink, device: source.device, verify: input.verify, signal: input.signal,
    request(raw, admission) {
      input.verify();
      const job = requestDeviceSettlement(raw, admission, {
        profile: input.profile, owner: input.owner, source, verify: input.verify, writable: input.captureWritable(),
        admit: write => source.taskLink?.()?.trackTaskMigrationActivity?.(write),
      });
      input.track(job);
      return job;
    },
  });
}

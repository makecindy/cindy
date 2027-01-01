import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { peekCommittedAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.js';
import { captureTemplateAuthority, templateSender, templateCreateChannel } from '../../../desktop/src/main/maker-ipc/scheduleTemplateCreateCore.js';
import { getDeviceLinkInvokeContext } from '../../../desktop/src/main/device-link/invoke-context.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { captureDomainAdmission, type DomainAdmissionLease } from './domain-admission.js';
import type { createHostScheduler } from '../agent/scheduler.js';

export function assembleScheduleTemplate<Handle>(ports: {
  profileDir: string;
  admission(): DomainAdmissionLease | null;
  scheduler: Pick<ReturnType<typeof createHostScheduler>, 'createFromTemplate'>;
  nativeDocument(handle: Handle): (() => boolean) | null;
}) {
  const pending = new Set<Promise<unknown>>();
  let closing = false;
  async function create(raw: unknown, sender: () => void, signal: AbortSignal, registerReply: (check: () => boolean) => void) {
    const deliver = () => { signal.throwIfAborted(); sender(); };
    const owner = captureTemplateAuthority(deliver, peekCommittedAppSession, getCurrentDbClientSnapshot, isAppSessionBoundaryPending);
    const lease = captureDomainAdmission(ports.profileDir, ports.admission());
    const check = () => {
      owner.check();
      if (closing) throwIpcError('PRECONDITION_FAILED', 'Schedule template writer is draining');
      lease();
    };
    check();
    registerReply(() => { try { owner.deliver(); return true; } catch { return false; } });
    const work = ports.scheduler.createFromTemplate(raw, { check, deliver: owner.deliver });
    pending.add(work);
    try { const answer = await work; owner.deliver(); return answer; } finally { pending.delete(work); }
  }
  return {
    native(handle: Handle, raw: unknown, signal: AbortSignal, reply: (check: () => boolean) => void) {
      const document = ports.nativeDocument(handle);
      return create(raw, templateSender(false, undefined, () => document?.() === true), signal, reply);
    },
    device(raw: unknown, signal: AbortSignal, reply: (check: () => boolean) => void) {
      const context = getDeviceLinkInvokeContext();
      return create(raw, templateSender(true, context?.channel === templateCreateChannel && !context.sharedTask ? context.controllerDeviceId : undefined, () => false), signal, reply);
    },
    async drain() { closing = true; await Promise.allSettled(pending); },
  };
}

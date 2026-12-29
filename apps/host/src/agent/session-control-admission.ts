import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export interface SessionControlAdmission {
  profile: string;
  current(): { readonly profile: string; assertCurrent(): void } | null;
}

export function captureSessionControlLease(admission: SessionControlAdmission | undefined, lease = admission?.current()) {
  if (!admission) throwIpcError('PRECONDITION_FAILED', 'Session writer admission is required');
  const check = () => {
    if (!lease || lease.profile !== admission.profile || lease !== admission.current()) {
      throwIpcError('PRECONDITION_FAILED', 'Session writer admission changed');
    }
    lease.assertCurrent();
  };
  check();
  return check;
}

export function captureProfileReadLease(read: () => SessionControlAdmission | null | undefined, profile: string): () => void {
  const admission = read() ?? null;
  const lease = admission?.current() ?? null;
  const check = () => {
    if ((read() ?? null) !== admission || (admission && (!lease || lease.profile !== profile || admission.current() !== lease)))
      throwIpcError('PRECONDITION_FAILED', 'Host profile ownership changed');
    lease?.assertCurrent();
  };
  check();
  return check;
}

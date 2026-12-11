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

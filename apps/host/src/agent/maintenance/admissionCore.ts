import { throwIpcError } from '../../../../desktop/src/main/utils/ipcValidate.js';

export interface AdmissionLease {
  assertCurrent(): void;
}

export interface DomainAdmission {
  withLease<Result>(channel: string, run: (lease: AdmissionLease) => Promise<Result>): Promise<Result>;
}

export function admittedOperation<Args extends unknown[], Result>(
  admission: DomainAdmission | undefined,
  channel: string,
  operation: (lease: AdmissionLease, ...args: Args) => Promise<Result>,
): (...args: Args) => Promise<Result> {
  return async (...args) => {
    if (!admission) {
      throwIpcError('PRECONDITION_FAILED', 'Exclusive admission unavailable');
    }
    return admission.withLease(channel, async lease => {
      lease.assertCurrent();
      return operation(lease, ...args);
    });
  };
}

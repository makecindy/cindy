import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostOrca } from '../agent/orca.js';
import { admittedOperation, orcaMemberOperations, type OperationAdmissionLease } from './orca-profile-operations.js';

export function createOrcaMemberExecutor(orca: HostOrca, assertAccess: () => void, lease?: OperationAdmissionLease) {
  return orcaMemberOperations<unknown>((operation, target) => {
    if (!lease) throwIpcError('PRECONDITION_FAILED', 'Host admission lease required');
    const checkRequest = orca.captureMemberRequest(assertAccess, target);
    return admittedOperation(lease, check =>
      orca.controllerInvoke(check, () => operation(orca.memberPorts, check)), checkRequest);
  });
}

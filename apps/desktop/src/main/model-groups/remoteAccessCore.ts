import { throwIpcError } from '../utils/ipcValidate.js';

export interface ModelGroupsCallerDeps {
  isDeviceLink: () => boolean;
  origin: () => 'owner' | 'scoped' | undefined;
  assertLocal?: () => void;
}

export function assertModelGroupsCallerCore(deps: ModelGroupsCallerDeps): void {
  if (!deps.isDeviceLink()) {
    deps.assertLocal?.();
    return;
  }
  if (deps.origin() !== 'owner') {
    throwIpcError('PRECONDITION_FAILED', 'remote model groups require an owner controller');
  }
}

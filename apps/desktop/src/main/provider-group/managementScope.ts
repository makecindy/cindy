import fs from 'node:fs';
import path from 'node:path';

import { activeOwnerScopeKey, isAppSessionBoundaryPending, ownerScopedUserDataPath } from '../appSessionState.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function captureProviderManagementScope(ownerKey: () => string = activeOwnerScopeKey): () => void {
  const owner = ownerKey();
  const assertCurrent = () => {
    if (isAppSessionBoundaryPending() || ownerKey() !== owner) {
      throwIpcError('PRECONDITION_FAILED', 'The account changed during provider management');
    }
  };
  assertCurrent();
  return assertCurrent;
}

export async function withProviderGroupMutation<T>(
  task: () => Promise<T>,
  options?: { assertWritable?: () => void },
): Promise<T> {
  const assertCurrent = captureProviderManagementScope();
  const assertWritable = options?.assertWritable;
  const file = ownerScopedUserDataPath('provider-group-mutation.lock');
  assertWritable?.();
  fs.mkdirSync(path.dirname(file), { recursive: true });
  return withCrossProcessLock(file, {
    label: 'provider-group-mutation', waitMs: 12_000, ...(assertWritable ? { beforeAttempt: assertWritable } : {}),
  }, async (status) => {
    if (!status.held) throwIpcError('PRECONDITION_FAILED', 'Provider group settings are busy in another process');
    assertCurrent();
    assertWritable?.();
    return task();
  });
}

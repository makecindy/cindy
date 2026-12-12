import { piPackageCommandDiagnostic } from '../maker-host/pi-package-diagnostic.js';
import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export async function runPiPackageListIpcBoundary<T>(
  operation: () => Promise<T>,
  failureMessage: string,
  onUnexpectedError: (error: unknown) => void,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    onUnexpectedError(error);
    throwIpcError('PI_PACKAGE_LIST_FAILED', failureMessage);
  }
}

export async function runPiPackageMutationIpcBoundary<T>(
  operation: () => Promise<T>,
  failureMessage: string | ((error: unknown) => string),
  onUnexpectedError: (error: unknown) => void,
): Promise<T> {
  try {
    return await operation();
  } catch (error) {
    if (
      isIpcError(error)
      && (error.code === 'MUTATION_CANCELLED' || error.code === 'PRECONDITION_FAILED' || error.code === 'OWNER_CHANGED')
    ) throw error;
    onUnexpectedError(error);
    const message = typeof failureMessage === 'function' ? failureMessage(error) : failureMessage;
    const diagnostic = piPackageCommandDiagnostic(error);
    throwIpcError(
      'PI_PACKAGE_MUTATION_FAILED',
      diagnostic ? `${message} ${JSON.stringify(diagnostic)}` : message,
    );
  }
}

import { isIpcErrorCode } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';
import { CompanionImportError } from './types.js';

export function throwCompanionImportIpcError(error: unknown): never {
  const code = error instanceof CompanionImportError && isIpcErrorCode(error.code) ? error.code : 'IMPORT_FAILED';
  throwIpcError(code, code);
}

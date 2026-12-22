import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export function rethrowChatEmbeddingPersistError(error: unknown, message: string): never {
  if (isIpcError(error)) throw error;
  throwIpcError('INTERNAL', message);
}

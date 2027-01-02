import { createIpcError, type IpcErrorCode } from '../../shared/ipc-errors.js';

const contextUsageUnknownErrors = new WeakSet<object>();

export function throwContextUsageUnknownError(code: IpcErrorCode, message: string): never {
  const error = createIpcError(code, message);
  contextUsageUnknownErrors.add(error);
  throw error;
}

export function isContextUsageUnknownError(error: unknown): boolean {
  return typeof error === 'object' && error !== null && contextUsageUnknownErrors.has(error);
}

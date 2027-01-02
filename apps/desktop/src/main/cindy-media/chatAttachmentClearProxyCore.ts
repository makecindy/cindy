import { isIpcError } from '../../shared/ipc-errors.js';
import { throwIpcError } from '../utils/ipcValidate.js';

export interface HostChatAttachmentsClearPorts {
  check(): void;
  confirm(): Promise<boolean>;
  invoke(): Promise<{ cleared: boolean }>;
  onError?(error: unknown): void;
}

export async function runHostChatAttachmentsClear(
  args: readonly unknown[],
  ports: HostChatAttachmentsClearPorts,
): Promise<{ cleared: boolean }> {
  try {
    if (args.length !== 0) {
      throwIpcError('INVALID_PARAMS', 'Expected a chat attachments clear request');
    }
    ports.check();
    const confirmed = await ports.confirm();
    if (!confirmed) return { cleared: false };
    ports.check();
    const result = await ports.invoke();
    ports.check();
    return result;
  } catch (error) {
    if (isIpcError(error)) throw error;
    if ((error as { name?: unknown } | null)?.name === 'AbortError') {
      throwIpcError('CONNECTION_CANCELLED', 'Window changed');
    }
    ports.onError?.(error);
    throwIpcError('INTERNAL', 'fixed cache directory action failed');
  }
}

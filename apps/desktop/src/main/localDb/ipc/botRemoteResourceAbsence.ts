import { isIpcError } from '../../../shared/ipc-errors.js';

export async function collectPresentBotRemoteResourceSources<T>(
  ids: readonly string[],
  read: (id: string) => Promise<T>,
  beforeEach?: () => void,
): Promise<T[]> {
  const sources: T[] = [];
  for (const id of ids) {
    beforeEach?.();
    try {
      sources.push(await read(id));
    } catch (error) {
      if (!isIpcError(error) || error.code !== 'NOT_FOUND') throw error;
    }
  }
  return sources;
}

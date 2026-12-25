import { tryReadJsonSync, writeJsonSync } from '../_generated/vendor/fs-safe/dist/json.js';

export function loadJsonFile<T = unknown>(filePath: string): T | undefined {
  return (tryReadJsonSync(filePath) as T | undefined) ?? undefined;
}

export const saveJsonFile = writeJsonSync;

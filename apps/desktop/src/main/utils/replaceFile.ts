import { atomicReplaceWindowsDirectoryEntry } from '../windowsAtomicRename.js';
import { rename } from 'node:fs/promises';
import path from 'node:path';

export async function replaceFile(source: string, destination: string): Promise<void> {
  try {
    await rename(source, destination);
  } catch (error) {
    const code = (error as NodeJS.ErrnoException).code;
    if (process.platform !== 'win32' || (code !== 'EEXIST' && code !== 'EPERM')) throw error;
    await atomicReplaceWindowsDirectoryEntry(path.resolve(source), path.resolve(destination));
  }
}

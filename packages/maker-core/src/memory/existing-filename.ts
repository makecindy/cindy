import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isSafeMemoryMarkdownFilename } from './storage.js';

export async function resolveExistingMemoryFilename(directory: string, filename: string): Promise<string | undefined> {
  if (!isSafeMemoryMarkdownFilename(filename, { allowIndex: true })) return;
  try {
    const names = await fs.readdir(directory);
    if (names.includes(filename)) return filename;
    const statEntry = (name: string) => fs.lstat(path.join(directory, name), { bigint: true }).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return undefined;
    });
    const requested = await statEntry(filename);
    if (!requested || requested.ino === 0n) return;
    let match: string | undefined;
    for (const name of names) {
      const entry = await statEntry(name);
      if (entry?.dev !== requested.dev || entry.ino !== requested.ino) continue;
      if (match !== undefined) return;
      match = name;
    }
    if (match && isSafeMemoryMarkdownFilename(match, { allowIndex: true })) return match;
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

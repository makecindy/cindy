import { promises as fs } from 'node:fs';
import path from 'node:path';
import { isSafeMemoryMarkdownFilename } from './storage.js';

export async function resolveExistingMemoryFilename(directory: string, filename: string): Promise<string | undefined> {
  if (!isSafeMemoryMarkdownFilename(filename, { allowIndex: true })) return;
  try {
    const names = await fs.readdir(directory);
    if (names.includes(filename)) return filename;
    const folded = filename.toLowerCase();
    const aliases = names.filter(name => name.toLowerCase() === folded);
    if (aliases.length !== 1 || !isSafeMemoryMarkdownFilename(aliases[0], { allowIndex: true })) return;
    const requested = await fs.lstat(path.join(directory, filename), { bigint: true });
    const enumerated = await fs.lstat(path.join(directory, aliases[0]), { bigint: true });
    if (requested.dev === enumerated.dev && requested.ino === enumerated.ino) return aliases[0];
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
}

import { isUtf8 } from 'node:buffer';
import { promises as fs } from 'node:fs';

export type WorkspaceText = { state: 'missing' | 'not-utf8' } | { state: 'text'; text: string };

export async function readWorkspaceText(file: string): Promise<WorkspaceText> {
  const bytes = await fs.readFile(file).catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (!bytes) return { state: 'missing' };
  if (!isUtf8(bytes) || bytes.includes(0)) return { state: 'not-utf8' };
  return { state: 'text', text: bytes.toString('utf8') };
}

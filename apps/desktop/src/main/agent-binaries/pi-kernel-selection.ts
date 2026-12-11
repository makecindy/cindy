import { promises as fs } from 'node:fs';
import path from 'node:path';
import type { PiKernelSource } from '../../shared/piKernel.js';
import { readAtomicFileSync } from '../utils/atomicWriteFile.js';

export const VERSION = /^\d+\.\d+\.\d+$/;
export const PI_SELECTION_VERIFIED_MARKER = '.pi-selection-verified';
export interface Selection { schema: 1; source: PiKernelSource; version: string; directory: string }
export class PiKernelError extends Error {
  constructor(readonly reason: 'busy' | 'version-changed' | 'not-newer' | 'version-unknown' | 'install-failed' | 'selection-invalid') {
    super(reason);
  }
}

function selectionFile(root: string): string { return path.join(root, 'selected.json'); }

export function readPiKernelSelection(root: string, { repair = true }: { repair?: boolean } = {}): Selection | null {
  const raw = readAtomicFileSync(selectionFile(root), { repair });
  if (raw === null) return null;
  try {
    const s = JSON.parse(raw) as Selection;
    if (s.schema !== 1 || !['official', 'upstream'].includes(s.source) || !VERSION.test(s.version)
      || typeof s.directory !== 'string' || !s.directory.startsWith(`${s.version}-`)
      || !/^\d+\.\d+\.\d+-[a-f0-9-]{36}$/.test(s.directory)) throw new Error();
    return s;
  } catch { throw new PiKernelError('selection-invalid'); }
}

export async function resolveSelectedPiBinary(
  root: string,
  probe: (binary: string, signal?: AbortSignal) => Promise<string | null>,
  signal?: AbortSignal,
  options?: { repair?: boolean; selection?: Selection | null },
): Promise<string | null> {
  const selection = options && 'selection' in options ? options.selection ?? null : readPiKernelSelection(root, options);
  if (!selection) return null;
  const directory = path.join(root, selection.directory);
  const executable = process.platform === 'win32' ? 'pi.exe' : 'pi';
  const binary = path.join(directory, executable);
  try {
    if (!(await fs.lstat(directory)).isDirectory() || (await fs.lstat(binary)).isSymbolicLink()) throw new Error();
    await fs.access(path.join(directory, PI_SELECTION_VERIFIED_MARKER)).catch(error => {
      if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
      return fs.access(path.join(directory, '.verified'));
    });
    if (!await probe(binary, signal)) throw new Error();
    return binary;
  } catch { throw new PiKernelError('selection-invalid'); }
}

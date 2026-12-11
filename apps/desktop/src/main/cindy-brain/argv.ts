import { fileURLToPath } from 'node:url';

import { CINDY_FILE_EXT } from '../../shared/ghost.js';

function normalizeArgvFilePath(arg: string): string | null {
  if (!arg || arg.startsWith('-')) return null;
  if (arg.toLowerCase().startsWith('file://')) {
    try {
      const url = new URL(arg);
      if (url.hostname && url.hostname.toLowerCase() !== 'localhost') return null;
      return fileURLToPath(url);
    } catch {
      return null;
    }
  }
  return arg;
}

export function findCindyFileInArgv(argv: readonly string[]): string | null {
  for (let i = argv.length - 1; i >= 1; i--) {
    const normalized = normalizeArgvFilePath(argv[i] ?? '');
    if (!normalized) continue;
    if (normalized.toLowerCase().endsWith(CINDY_FILE_EXT)) return normalized;
  }
  return null;
}

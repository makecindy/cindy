import { createHostSshCodex } from './codex.js';
import { createHostCodexInstaller } from './codex-install.js';
import { createHostSshPool } from './pool.js';

export function createHostSshRuntime(ports: Parameters<typeof createHostSshPool>[0]) {
  const pool = createHostSshPool(ports);
  return { pool, codex: createHostSshCodex(pool), installCodex: createHostCodexInstaller(pool), close: pool.close };
}

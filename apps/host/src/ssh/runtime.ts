import { createHostSshCodex } from './codex.js';
import { createHostSshPool } from './pool.js';

/** The SSH pool and Codex ports share the same owner lifetime. */
export function createHostSshRuntime(ports: Parameters<typeof createHostSshPool>[0]) {
  const pool = createHostSshPool(ports);
  return { pool, codex: createHostSshCodex(pool), close: pool.close };
}

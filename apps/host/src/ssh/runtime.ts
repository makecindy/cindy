import { createHostSshCodex } from './codex.js';
import { createHostCodexInstaller } from './codex-install.js';
import { createHostSshPool } from './pool.js';

import { createOwnedSshRuntime, type SshOwnerServices } from './owned-runtime.js';
import type { DomainAdmissionLease } from '../assembly/domain-admission.js';

export function createHostSshRuntime(ports: Parameters<typeof createHostSshPool>[0], services?: SshOwnerServices) {
  const pool = createHostSshPool(ports);
  let management: ReturnType<typeof createOwnedSshRuntime> | undefined;
  let closed = false;
  return { pool,
    get management() { return management; },
    takeOwnership(lease: DomainAdmissionLease, retired: AbortSignal) {
      if (!services || closed || management) throw new Error('SSH runtime ownership unavailable');
      management = createOwnedSshRuntime(pool, services, lease, retired);
      return management;
    },
    codex: createHostSshCodex(pool),
    installCodex: createHostCodexInstaller(pool),
    async close() {
      closed = true;
      try { await management?.close(); } finally { await pool.close(); }
    },
  };
}

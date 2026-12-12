import assert from 'node:assert/strict';
import type { createHostOrca } from '../agent/orca.js';

export async function assertTeamStartCancelledDuringPermissionReload(
  orca: Pick<ReturnType<typeof createHostOrca>, 'startTeam' | 'endTeam'>,
  lead: string,
  releaseReload: () => void,
): Promise<void> {
  await Promise.all([
    assert.rejects(orca.startTeam(lead), {
      code: 'PRECONDITION_FAILED',
      message: '[PRECONDITION_FAILED] Collaboration ended before the Worker permission change',
    }),
    orca.endTeam(lead).then(result => assert.equal(result.ok, true)).finally(releaseReload),
  ]);
}

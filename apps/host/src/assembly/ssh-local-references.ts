import { getCurrentDbClientSnapshot } from '../../../desktop/src/main/localDb/client/current.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { hostPackagedReleaseIdentity } from '../runtime-layout.mjs';
import { createReleasedSshLaunchFence } from '../ssh/sshLaunchFenceCore.js';

export const releasedSshLaunchFence = createReleasedSshLaunchFence(hostPackagedReleaseIdentity);

type Snapshot = NonNullable<ReturnType<typeof getCurrentDbClientSnapshot>>;

export function assertNoSshSessionReferences(database: Snapshot | null | undefined, id: string, missing: () => never) {
  if (!database || database !== getCurrentDbClientSnapshot() || !database.client.withMemberDatabase) missing();
  const row = database.client.withMemberDatabase(db => db.prepare(
    "SELECT 1 FROM sessions WHERE remote_host_id=? AND status != 'deleted' LIMIT 1").get(id));
  if (row) throwIpcError('PRECONDITION_FAILED', 'SSH host still in use');
}

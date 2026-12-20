import { lstatSync } from 'node:fs';
import { userInfo } from 'node:os';
import { dirname } from 'node:path';
import { isHostProfileAdopted } from '@cindy/maker-core/handover-gate';
import { desktopProfileForService, type BootIdentity } from '../../../desktop/src/main/unattendedHostCore.js';
import { linuxCutoverPaths } from '../../../desktop/src/main/linuxCutoverBinding.js';
import { createDesktopScanner } from '../agent/profile-coexistence.js';

export async function assertUnattendedDesktopIdle(
  id: BootIdentity,
  home = userInfo().homedir,
  scan = (profile: string) => createDesktopScanner(profile, undefined, undefined, { includeClients: true, readOnly: true })(),
) {
  const desktop = desktopProfileForService(id, home);
  if (isHostProfileAdopted(desktop) || (id.platform === 'linux' &&
    lstatSync(linuxCutoverPaths(dirname(desktop), id.region).receipt, { throwIfNoEntry: false })))
    throw new Error('This desktop is already managed by another Host. Keep its current profile and finish that handover first.');
  if (lstatSync(desktop, { throwIfNoEntry: false }) && (await scan(desktop)).length)
    throw new Error('Quit Cindy Desktop before the first setup. Running tasks were left untouched.');
}

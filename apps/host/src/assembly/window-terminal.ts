import path from 'node:path';
import type { DataOwnerPushStamp } from '../../../desktop/src/shared/dataOwnerPush.js';
import { createHostWindowTerminal, type HostWindowTerminalDeps } from '../ipc-bindings/terminal.js';

/** The window terminal is served by the dedicated HTTP routes in ipc-bindings/terminal.ts. */
export function assembleWindowTerminal(ports: {
  profileDir: string;
  readOwnerStamp: () => DataOwnerPushStamp;
  isAppSessionBoundaryPending: () => boolean;
  isHeldForDesktop: () => boolean;
  profileHoldGeneration: () => number;
  environmentForCwd: NonNullable<HostWindowTerminalDeps['environmentForCwd']>;
  publish: HostWindowTerminalDeps['publish'];
}) {
  return {
    windowTerminal: createHostWindowTerminal({
      currentOwner: () => ports.readOwnerStamp().dataOwnerId,
      currentRevision: () => String(ports.readOwnerStamp().ownerGeneration),
      held: () => ports.isAppSessionBoundaryPending() || ports.isHeldForDesktop(),
      holdGeneration: ports.profileHoldGeneration,
      defaultCwd: () => ports.profileDir,
      environmentForCwd: ports.environmentForCwd,
      prefsFile: path.join(ports.profileDir, 'terminal-prefs.json'),
      publish: ports.publish,
    }),
  };
}

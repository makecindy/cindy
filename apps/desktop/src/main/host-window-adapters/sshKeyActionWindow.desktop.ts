import path from 'node:path';
import { defaultSshConfigPath } from '@cindy/maker-remote-ssh';
import type { IpcMainInvokeEvent } from 'electron';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import { addKeyToAgent, generateNewKey, listLocalSshKeys } from '../remote-ssh/ssh-keys.js';
import { captureSshAgentSession, createSshKeyOperations } from '../remote-ssh/sshKeyOperationsCore.js';
import { isTrustedAppRendererEvent } from '../security/trustedAppRenderer.js';
import { createSshKeyActionWindowCore } from './sshKeyActionWindowCore.js';

export { isSshKeyAction } from './sshKeyActionWindowCore.js';

type Auth = {
  mode: string;
  dataOwnerId: string | null;
  ownerGeneration: number;
  ownerBoundaryPending?: boolean;
  canEnterApp: boolean;
  deviceId: string;
  user: { id: string } | null;
};

export function createSshKeyActionWindow(ports: Pick<Parameters<typeof createSshKeyActionWindowCore<IpcMainInvokeEvent>>[0],
  'owner' | 'connection' | 'invoke'> & { auth(): Auth }) {
  return createSshKeyActionWindowCore<IpcMainInvokeEvent>({
    ...ports,
    trusted: event => isTrustedAppRendererEvent(event),
    session() {
      const auth = ports.auth();
      if (!auth.canEnterApp || auth.ownerBoundaryPending || isAppSessionBoundaryPending() || !auth.dataOwnerId) return null;
      return JSON.stringify([auth.mode, auth.dataOwnerId, auth.ownerGeneration, auth.user?.id ?? null, auth.deviceId]);
    },
    captureAgent: () => captureSshAgentSession(() => process.env.SSH_AUTH_SOCK),
    createOperations: createSshKeyOperations,
    keys: {
      directory: path.dirname(defaultSshConfigPath()),
      list: listLocalSshKeys, generate: generateNewKey, load: addKeyToAgent,
    },
  });
}

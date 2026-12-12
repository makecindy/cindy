import type { MakerMemoryHostContext } from '@cindy/maker-core';

import { dataOwnerStorageKey } from '../../../desktop/src/main/dataOwnerPath.ts';
import { createBetterSqliteDatabase } from '../../../desktop/src/main/localDb/betterSqliteFactory.ts';
import { getActiveAppSession, isAppSessionBoundaryPending } from '../../../desktop/src/main/appSessionState.ts';
import { teammateProjectMemoryStorageDir } from '../../../desktop/src/main/maker-ipc/botProjectMemory.ts';
import { isDialogueWorkdir } from '../../../desktop/src/main/dialogue-workspace-settings.ts';
import { botProfileMemoryDir } from '../../../desktop/src/main/maker-ipc/botProfileFolder.js';
import { explicitPorts } from './explicit-ports.ts';
import { LOGGER } from './runtime.ts';

const sqliteFactory: MakerMemoryHostContext['sqliteFactory'] = (filePath) => {
  const db = createBetterSqliteDatabase(filePath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  return db;
};

export interface HostMemoryManagerPortInput {
  userDataDir: string;
  ownerId: string;
  generation: number;
  readEnabled: MakerMemoryHostContext['readEnabled'];
  review?: Required<Pick<MakerMemoryHostContext, 'isOneShotRouteDisabled' | 'reviewOneShot'>>;
}

export function hostMemoryManagerPorts({ userDataDir, ownerId, generation, readEnabled, review }: HostMemoryManagerPortInput): MakerMemoryHostContext {
  return explicitPorts<MakerMemoryHostContext>({
    userDataDir,
    readSession: () => {
      const current = getActiveAppSession();
      const invalid = current.dataOwnerId !== ownerId || current.generation !== generation;
      return { dataOwnerId: invalid ? null : ownerId, generation: current.generation,
        mode: current.mode, boundaryPending: invalid || isAppSessionBoundaryPending() };
    },
    ownerSegment: (id) => dataOwnerStorageKey(id),
    readEnabled,
    sqliteFactory,
    logger: LOGGER.child('maker-memory'),
    botMemoryDir: (botId, ownerRoot) => botProfileMemoryDir(ownerRoot, botId),
    isProjectlessScope: isDialogueWorkdir,
    projectMemoryDir: (scopeKey, ownerRoot) => teammateProjectMemoryStorageDir(scopeKey, ownerRoot),
    isOneShotRouteDisabled: review?.isOneShotRouteDisabled ?? (async () => true),
    reviewOneShot: review?.reviewOneShot,
    reviewAgentOneShot: undefined,
    reviewAgent: 'claude-code',
  });
}

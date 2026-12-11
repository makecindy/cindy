import {
  attachAgentsToMakerMemory as attachSharedAgents,
  createMakerMemoryManagerForHost,
  type MakerMemoryManager,
  type AgentKind,
  type BaseAgent,
  type MakerMemoryManagerDeps,
  type SqliteFactory,
} from '@cindy/maker-core';


import { app } from 'electron';

import { desktopMakerLogger } from './logger-adapter.js';
import { isAgentOneShotRouteDisabled } from './model-route-guard-live.js';
import { readMemorySettings } from './memory-settings-store.js';
import { createBetterSqliteDatabase } from '../localDb/betterSqliteFactory.js';
import {
  dataOwnerStorageKey,
  getActiveAppSession,
  isAppSessionBoundaryPending,
} from '../appSessionState.js';
import { botProfileMemoryDir } from '../maker-ipc/botProfileFolder.js';
import { teammateProjectMemoryStorageDir } from '../maker-ipc/botProjectMemory.js';
import { isDialogueWorkdir } from '../dialogue-workspace-settings.js';

const sqliteFactory: SqliteFactory = (filePath) => {
  const db = createBetterSqliteDatabase(filePath);
  db.pragma('journal_mode = WAL');
  db.pragma('busy_timeout = 5000');
  return db;
};

export function createDesktopMakerMemoryManager(
  options: { reviewOneShot?: MakerMemoryManagerDeps['reviewOneShot'] } = {},
): MakerMemoryManager {
  return createMakerMemoryManagerForHost({
    userDataDir: app.getPath('userData'),
    readSession: () => {
      const session = getActiveAppSession();
      return {
        dataOwnerId: session.dataOwnerId,
        generation: session.generation,
        mode: session.mode,
        boundaryPending: isAppSessionBoundaryPending(),
      };
    },
    ownerSegment: (ownerId) => dataOwnerStorageKey(ownerId),
    readEnabled: (ownerRoot) => readMemorySettings({ rootPath: ownerRoot ?? undefined }).maker,
    projectMemoryDir: (scopeKey, ownerRoot) => teammateProjectMemoryStorageDir(scopeKey, ownerRoot),
    sqliteFactory,
    logger: desktopMakerLogger.child('maker-memory'),
    botMemoryDir: botProfileMemoryDir,
    isProjectlessScope: isDialogueWorkdir,
    isOneShotRouteDisabled: (agent) => isAgentOneShotRouteDisabled(agent),
    reviewAgent: 'claude-code',
    ...(options.reviewOneShot ? { reviewOneShot: options.reviewOneShot } : {}),
  });
}

export function attachAgentsToMakerMemory(
  manager: MakerMemoryManager,
  agents: Partial<Record<AgentKind, BaseAgent>>,
): void {
  attachSharedAgents(manager, agents);
}

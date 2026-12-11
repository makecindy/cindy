import fs from 'node:fs';
import path from 'node:path';
import type { LiveCcSessionBridge } from '../../../desktop/src/main/maker-host/claude-transcript-relocation.ts';
import type { SessionWorktreeBindingLookup } from '../../../desktop/src/main/localDb/ipc/sessionWorkingDirMove.ts';
import { withRehydrateCloseSuppressed } from '../../../desktop/src/main/maker-host/rehydrateCloseSuppression.ts';

const WORKTREE_REGISTRY_FILE = 'worktrees.json';

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function createHostWorktreeBindingLookup(profileDir: string): SessionWorktreeBindingLookup {
  const file = path.join(profileDir, WORKTREE_REGISTRY_FILE);
  return sessionId => {
    if (!sessionId) return null;
    let text: string;
    try {
      text = fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
      throw error;
    }
    const registry: unknown = JSON.parse(text);
    if (!isPlainObject(registry)) throw new Error('invalid worktree registry');
    if (!Object.hasOwn(registry, 'worktrees')) return null;
    const worktrees = registry.worktrees;
    if (!isPlainObject(worktrees)) throw new Error('invalid worktree registry');
    if (!Object.hasOwn(worktrees, sessionId)) return null;
    const entry = worktrees[sessionId];
    if (!isPlainObject(entry) || typeof entry.path !== 'string' || entry.path.length === 0) {
      throw new Error('invalid worktree registry entry');
    }
    return entry.path;
  };
}

export const RECENT_WORKDIRS_CHANGED_CHANNEL = 'local-db:recent-workdirs:changed';

export function createRecentWorkdirsChangedPush(publish: (event: Record<string, unknown>) => void): (path: string) => void {
  return path => publish({ type: 'plugin_push', channel: RECENT_WORKDIRS_CHANGED_CHANNEL, payload: { path } });
}

interface MoveMaker {
  getSession(sessionId: string): { isTurnRunning(): boolean } | null | undefined;
  listActiveSessions(): readonly { id: string; sdkSessionId?: string | null }[];
  closeSession(sessionId: string): Promise<void>;
}

export function createHostSessionMovePorts(deps: {
  profileDir: string;
  getMakerIfReady(): MoveMaker | null;
  isTurnRunning(sessionId: string): boolean;
  closeRuntime(sessionId: string): Promise<void>;
  publish(event: Record<string, unknown>): void;
}): {
  move: {
    lookupSessionWorktreeBinding: SessionWorktreeBindingLookup;
    closeIdleSessionForMove(sessionId: string, storedAgentKind: string): Promise<boolean>;
    broadcastRecentWorkdirsChanged(path: string): void;
  };
  liveCcSessionBridge: LiveCcSessionBridge;
} {
  return {
    move: {
      lookupSessionWorktreeBinding: createHostWorktreeBindingLookup(deps.profileDir),
      closeIdleSessionForMove: async (sessionId, storedAgentKind) => {
        const maker = deps.getMakerIfReady();
        const live = maker?.getSession(sessionId);
        if (deps.isTurnRunning(sessionId) || live?.isTurnRunning()) return false;
        if (maker && storedAgentKind !== 'cc') {
          await withRehydrateCloseSuppressed(sessionId, () => deps.closeRuntime(sessionId));
        }
        return true;
      },
      broadcastRecentWorkdirsChanged: createRecentWorkdirsChangedPush(deps.publish),
    },
    liveCcSessionBridge: {
      resolveSdkSessionId: sessionId =>
        deps.getMakerIfReady()?.listActiveSessions().find(session => session.id === sessionId)?.sdkSessionId ?? null,
      closeSession: async sessionId => {
        await deps.getMakerIfReady()?.closeSession(sessionId);
      },
    },
  };
}

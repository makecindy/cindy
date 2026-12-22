import path from 'node:path';
import { realpathSync } from 'node:fs';
import { isAppSessionBoundaryPending } from '../appSessionState.js';
import type { activeOwnerScopeKey } from '../appSessionState.js';
import type { CodexThreadLocations } from './codex-thread-locations.js';
import type { createCodexLocalSessions } from './codexLocalSessionsCore.js';

type LocalSessions = ReturnType<typeof createCodexLocalSessions>;
export interface CodexThreadStoragePorts {
  activeOwnerScopeKey: typeof activeOwnerScopeKey;
  getActiveAppSession(): { dataOwnerId: string | null };
  codexAccountHome(providerId: string): string;
  CodexThreadLocations: typeof CodexThreadLocations;
  getCodexHome(): string;
  locateDamagedCodexIndex: LocalSessions['locateDamagedCodexIndex'];
  readCodexThreadStorageForArchiveAsync: LocalSessions['readCodexThreadStorageForArchiveAsync'];
  prepareCodexRolloutForResume: LocalSessions['prepareCodexRolloutForResume'];
  prepareExternalCodexSessionForResume: LocalSessions['prepareExternalCodexSessionForResume'];
}

export function createCodexThreadStorage(ports: CodexThreadStoragePorts) {
  function ownerCodexThreadLocations(): CodexThreadLocations {
    const owner = ports.activeOwnerScopeKey();
    const ownerId = ports.getActiveAppSession().dataOwnerId;
    const indexHome = ports.codexAccountHome('thread-index');
    const check = () => {
      if (isAppSessionBoundaryPending() || ports.activeOwnerScopeKey() !== owner || ports.codexAccountHome('thread-index') !== indexHome) {
        throw new Error('Codex history owner changed');
      }
    };
    const directory = path.join(indexHome, 'locations');
    return new ports.CodexThreadLocations(directory, ports.prepareCodexRolloutForResume, {
      locate: async id => ownerId ? ports.locateDamagedCodexIndex(id, ownerId, path.dirname(indexHome)) : undefined,
      check,
      checkHistoryHome: home => {
        check();
        const accounts = path.dirname(indexHome);
        const relative = path.relative(accounts, home);
        const shared = path.relative(ports.getCodexHome(), home) === '';
        if (!shared && (!/^[a-z0-9_-]{1,40}$/.test(relative) || relative === path.basename(indexHome))) {
          throw new Error('Codex history belongs to another storage scope');
        }
        const profile = path.dirname(ports.getCodexHome());
        const fromProfile = path.relative(profile, home);
        if (!fromProfile || fromProfile === '..' || fromProfile.startsWith('..' + path.sep) ||
            path.isAbsolute(fromProfile) ||
            path.relative(path.join(realpathSync.native(profile), fromProfile), realpathSync.native(home)) !== '') {
          throw new Error('Codex history directory has changed');
        }
      },
      checkDirectory: () => {
        check();
        const profile = path.dirname(ports.getCodexHome());
        const relative = path.relative(profile, directory);
        if (path.isAbsolute(relative) || relative.startsWith('..') ||
            path.relative(path.join(realpathSync.native(profile), relative), realpathSync.native(directory)) !== '') {
          throw new Error('Codex history index directory has changed');
        }
      },
    });
  }

  async function readCodexThreadStorageReadOnly(threadId: string): Promise<
    { historyHome: string; sqliteHome: string; rolloutPath?: string } | undefined
  > {
    const owner = ports.activeOwnerScopeKey();
    const indexed = ports.getActiveAppSession().dataOwnerId
      ? await ownerCodexThreadLocations().readStorage(threadId) : undefined;
    if (owner !== ports.activeOwnerScopeKey()) throw new Error('Codex history owner changed');
    const storage = indexed ?? await ports.readCodexThreadStorageForArchiveAsync(threadId);
    if (owner !== ports.activeOwnerScopeKey()) throw new Error('Codex history owner changed');
    return storage;
  }

  async function prepareCodexResumeSession(
    threadId: string, context?: { codexHome: string; sourceCodexHome?: string },
  ) {
    if (context?.sourceCodexHome) {
      const owner = ports.activeOwnerScopeKey();
      const prepared = await ports.prepareExternalCodexSessionForResume(threadId, {
        codexHome: context.codexHome, sourceCodexHome: context.sourceCodexHome,
      });
      if (owner !== ports.activeOwnerScopeKey() || isAppSessionBoundaryPending()) {
        throw new Error('Codex history owner changed during preparation');
      }
      return prepared;
    }
    if (!ports.getActiveAppSession().dataOwnerId) return ports.prepareExternalCodexSessionForResume(threadId);
    return ownerCodexThreadLocations().prepareResume(threadId, ports.prepareExternalCodexSessionForResume);
  }

  async function resolveCodexThreadStorage(threadId: string, options?: { readOnly?: boolean; skipLegacyDiscovery?: boolean }) {
    if (!ports.getActiveAppSession().dataOwnerId) return options?.readOnly ? readCodexThreadStorageReadOnly(threadId) : undefined;
    const ownerScope = ports.activeOwnerScopeKey();
    const storage = options?.readOnly
      ? await readCodexThreadStorageReadOnly(threadId)
      : await ownerCodexThreadLocations().readStorage(threadId, {
      home: ports.getCodexHome(),
      prepare: options?.skipLegacyDiscovery
        ? (id) => ports.prepareExternalCodexSessionForResume(id, { skipExternalDiscovery: true })
        : ports.prepareExternalCodexSessionForResume,
    });
    if (ports.activeOwnerScopeKey() !== ownerScope) throw new Error('Codex history owner changed during preparation');
    return storage;
  }

  async function recordCodexThreadLocation(threadId: string, storageHome: string, rolloutPath?: string) {
    if (!rolloutPath || !ports.getActiveAppSession().dataOwnerId) return;
    await ownerCodexThreadLocations().record(threadId, rolloutPath, storageHome);
  }

  return { ownerCodexThreadLocations, readCodexThreadStorageReadOnly,
    prepareCodexResumeSession, resolveCodexThreadStorage, recordCodexThreadLocation };
}

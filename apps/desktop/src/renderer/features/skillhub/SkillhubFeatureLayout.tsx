import { useEffect, useEffectEvent, useMemo, useRef } from 'react';
import { Outlet, useMatch } from 'react-router-dom';
import { skillhubCatalogKey } from '../../../shared/skillhubCatalog';

import { useCCSessions } from '@/hooks/useCCSessions';
import { useRegisterCCAgentSidebar } from '@/features/cc-agent/useRegisterCCAgentSidebar';
import { createLogger } from '@/lib/logger';

const log = createLogger('SkillhubFeatureLayout');
import {
  bootstrapSkillhub,
  refresh as refreshSkillhub,
  setSkillhubDataOwner,
  syncProjects,
  useSkillhub,
  type SkillhubProject,
} from './hooks/useSkillhub';
import { useSkillSync } from './hooks/useSkillSync';
import { groupSkillhubSessions, selectSkillhubScanRoots } from './lib/groupSkillhubSessions';
import { useAuth } from '@/contexts/AuthContext';
import { useCatalogDevice } from '@/features/plugin/useCatalogDevice';

export function LocalSkillhubStoreSync() {
  useSkillhubStoreSync();
  return null;
}

export function useSkillhubStoreSync(): void {
  const { dataOwnerId, mode } = useAuth();
  const cloudSyncEnabled = mode === 'cloud';

  const { skills, marketSyncSkills, syncResults, bootstrapped } = useSkillhub();
  useSkillSync(marketSyncSkills, cloudSyncEnabled);

  const reconciledKeysRef = useRef(new Set<string>());
  const reconcileMine = useEffectEvent(() => {
    const items: Array<{
      name: string;
      absolutePath: string;
      version: string;
      authorId: string;
      folderHash?: string;
    }> = [];
    const itemKeys: Array<{ name: string; key: string }> = [];
    for (const s of skills) {
      if (s.kind !== 'skill') continue;
      const name = s.registrySkillName ?? s.name;
      const catalogKey = skillhubCatalogKey(name, s.registryEntry?.catalogScope);
      const sync = syncResults.get(catalogKey);
      if (!sync?.exists || !sync.isMine) continue;
      const serverAuthorId = sync.authorId ?? '';
      if (!serverAuthorId) continue;
      const latestVersion = typeof sync.latestVersion === 'string' ? sync.latestVersion : '';
      const reg = s.registryEntry;
      if (reg !== null) {
        const needsAuthorId = reg.authorId !== serverAuthorId;
        const needsOrigin = !(
          reg.origin === 'published' ||
          reg.origin === 'installed' ||
          reg.origin === 'learned' ||
          reg.origin === 'imported'
        );
        if (!needsAuthorId && !needsOrigin) continue;
      }
      const key = `${catalogKey}\u0000${s.absolutePath}\u0000${serverAuthorId}`;
      if (reconciledKeysRef.current.has(key)) continue;
      items.push({
        name,
        absolutePath: s.absolutePath,
        version: latestVersion,
        authorId: serverAuthorId,
        ...(typeof sync.folderHash === 'string' && sync.folderHash
          ? { folderHash: sync.folderHash }
          : {}),
      });
      itemKeys.push({ name, key });
    }
    if (items.length === 0) {
      return;
    }
    void window.electronAPI.skillhub
      .reconcileMineRegistry(items)
      .then((res) => {
        const failedNames = new Set(res.failures.map((f) => f.name));
        for (const item of itemKeys) {
          if (!failedNames.has(item.name)) reconciledKeysRef.current.add(item.key);
        }
        if (res.added > 0 || res.flipped > 0) void refreshSkillhub();
      })
      .catch((err) => {
        log.warn('reconcileMineRegistry failed:', err);
      });
  });
  useEffect(() => {
    if (cloudSyncEnabled && bootstrapped && syncResults.size > 0) reconcileMine();
  }, [bootstrapped, cloudSyncEnabled, marketSyncSkills, syncResults]);

  const { sessions, isLoading: sessionsLoading } = useCCSessions();
  const localPlatform = window.electronAPI?.platform ?? '';

  const skillhubProjects = useMemo<SkillhubProject[] | null>(() => {
    if (sessionsLoading) return null;
    const { projects } = groupSkillhubSessions(sessions, {
      includePinnedInProjects: true, includeDraftsInProjects: true, localPlatform,
    });
    return selectSkillhubScanRoots(projects, { windows: localPlatform === 'win32' });
  }, [sessions, sessionsLoading, localPlatform]);

  useEffect(() => {
    setSkillhubDataOwner(dataOwnerId);
    if (dataOwnerId === null || skillhubProjects === null) return;
    syncProjects(skillhubProjects);
    bootstrapSkillhub();
  }, [dataOwnerId, skillhubProjects]);
}

export function SkillhubFeatureLayout() {
  useRegisterCCAgentSidebar();
  const { device } = useCatalogDevice();
  const showingCatalog = useMatch({ path: '/skillhub/local', end: true }) !== null;

  return (
    <div className="flex h-full w-full flex-col">
      {!device || !showingCatalog ? <LocalSkillhubStoreSync /> : null}
      <Outlet />
    </div>
  );
}

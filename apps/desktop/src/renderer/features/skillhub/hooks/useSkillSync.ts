import { useEffect, useRef } from 'react';
import { skillhubCatalogKey } from '../../../../shared/skillhubCatalog';

type SyncSetters = {
  setSyncResults: (results: SkillhubSyncResult[], availableUninstalledCount?: number) => void;
  mergeSyncResults: (results: SkillhubSyncResult[]) => void;
  setSyncError: (err: string | null) => void;
};

let storeSetters: SyncSetters | null = null;
let fullSyncRequestId = 0;
let incrementalSyncRequestId = 0;

export function invalidateSkillSyncRequests(): void {
  fullSyncRequestId += 1;
  incrementalSyncRequestId += 1;
}

export function registerSyncStoreSetters(setters: SyncSetters): void {
  storeSetters = setters;
}

function isSyncableSlug(slug: string): boolean {
  return slug.length > 0 && slug.length <= 128;
}

function uniqueSkillRefs(skills: SkillhubSkill[]): Array<{ slug: string; catalogScope?: 'market' | 'team' }> {
  const byKey = new Map<string, { slug: string; catalogScope?: 'market' | 'team' }>();
  for (const skill of skills) {
    if (skill.kind !== 'skill') continue;
    const catalogScope = skill.registryEntry?.catalogScope;
    const slug = skill.registrySkillName ?? skill.name;
    if (!isSyncableSlug(slug)) continue;
    byKey.set(skillhubCatalogKey(slug, catalogScope), {
      slug,
      ...(catalogScope ? { catalogScope } : {}),
    });
  }
  return [...byKey.values()];
}

export function globalInstalledSkills(skills: SkillhubSkill[]): Array<{ slug: string; version: string }> {
  const bySlug = new Map<string, string>();
  for (const skill of skills) {
    if (skill.kind !== 'skill') continue;
    if (skill.scope !== 'global') continue;
    const frontmatterVersion = typeof skill.frontmatter?.version === 'string'
      ? skill.frontmatter.version.trim()
      : '';
    const version = skill.registryEntry?.version?.trim() || frontmatterVersion;
    bySlug.set(skill.name, version);
  }
  return [...bySlug.entries()].map(([slug, version]) => ({ slug, version }));
}

async function doSync(skills: SkillhubSkill[]): Promise<void> {
  const requestId = ++fullSyncRequestId;
  try {
    const res = await window.electronAPI.skillhub.sync({
      skills: uniqueSkillRefs(skills),
    });
    if (requestId !== fullSyncRequestId) return;
    if (res.success && res.results) {
      storeSetters?.setSyncResults(res.results, res.availableUninstalledCount);
    } else {
      storeSetters?.setSyncError(res.error ?? 'sync failed');
    }
  } catch (err) {
    if (requestId !== fullSyncRequestId) return;
    storeSetters?.setSyncError(err instanceof Error ? err.message : String(err));
  }
}

export function useSkillSync(skills: SkillhubSkill[], enabled = true): void {
  const skillsRef = useRef<SkillhubSkill[]>(skills);
  skillsRef.current = skills;

  useEffect(() => {
    if (!enabled) return;
    void doSync(skillsRef.current);
  }, [enabled, skills]);
}

export async function triggerIncrementalSync(
  slugs: string[],
): Promise<void> {
  const requestId = ++incrementalSyncRequestId;
  try {
    const res = await window.electronAPI.skillhub.sync({
      skills: [...new Set(slugs)].filter(isSyncableSlug).map((slug) => ({ slug })),
    });
    if (requestId !== incrementalSyncRequestId) return;
    if (res.success && res.results) {
      storeSetters?.mergeSyncResults(res.results);
    }
  } catch {
  }
}

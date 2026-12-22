import type { SkillhubCatalogScope } from '../../../../shared/skillhubCatalog';

const inFlight = new Map<string, Promise<SkillhubInfoResult | null>>();
const lastResults = new Map<string, SkillhubInfoResult | null>();
const lastDeleted = new Map<string, boolean>();

function cacheKey(name: string, catalogScope?: SkillhubCatalogScope): string {
  return `${catalogScope ?? 'default'}:${name}`;
}

function fetchInfo(name: string, catalogScope?: SkillhubCatalogScope): Promise<SkillhubInfoResult | null> {
  const key = cacheKey(name, catalogScope);
  const p = window.electronAPI.skillhub
    .info(name, catalogScope)
    .then((res) => {
      if (res.success && res.info && 'isMine' in res.info) {
        const info = res.info as SkillhubInfoResult;
        lastResults.set(key, info);
        lastDeleted.set(key, false);
        return info;
      }
      if (res.success && res.deleted) {
        lastResults.set(key, null);
        lastDeleted.set(key, true);
        return null;
      }
      return lastResults.get(key) ?? null;
    })
    .catch(() => {
      return lastResults.get(key) ?? null;
    })
    .finally(() => {
      if (inFlight.get(key) === p) inFlight.delete(key);
    });

  inFlight.set(key, p);
  return p;
}

export function getInfo(name: string, catalogScope?: SkillhubCatalogScope): Promise<SkillhubInfoResult | null> {
  const existing = inFlight.get(cacheKey(name, catalogScope));
  if (existing) return existing;

  return fetchInfo(name, catalogScope);
}

export function refreshInfo(name: string, catalogScope?: SkillhubCatalogScope): Promise<SkillhubInfoResult | null> {
  return fetchInfo(name, catalogScope);
}

export function getCachedInfo(name: string, catalogScope?: SkillhubCatalogScope): SkillhubInfoResult | null {
  return lastResults.get(cacheKey(name, catalogScope)) ?? null;
}

export function isMarketDeleted(name: string, catalogScope?: SkillhubCatalogScope): boolean {
  return lastDeleted.get(cacheKey(name, catalogScope)) ?? false;
}

export function invalidate(name: string, catalogScope?: SkillhubCatalogScope): void {
  const key = cacheKey(name, catalogScope);
  inFlight.delete(key);
  lastResults.delete(key);
  lastDeleted.delete(key);
}

export const PROJECT_CATALOG_AUTO_REFRESH_BASE_MS = 30_000;
export const PROJECT_CATALOG_AUTO_REFRESH_MAX_MS = 5 * 60_000;
export const PROJECT_CATALOG_MANUAL_RETRY_MIN_MS = 3_000;

export interface ProjectCatalogReadPacing {
  lastStartedAt: number | null;
  lastManualAt: number | null;
  consecutiveFailures: number;
}

export function createProjectCatalogReadPacing(): ProjectCatalogReadPacing {
  return { lastStartedAt: null, lastManualAt: null, consecutiveFailures: 0 };
}

export function projectCatalogAutoRefreshIntervalMs(consecutiveFailures: number): number {
  const failures = Math.max(0, Math.floor(consecutiveFailures));
  return Math.min(PROJECT_CATALOG_AUTO_REFRESH_BASE_MS * 2 ** failures, PROJECT_CATALOG_AUTO_REFRESH_MAX_MS);
}

function elapsedSince(since: number | null, now: number): number {
  if (since === null) return Number.POSITIVE_INFINITY;
  const elapsed = now - since;
  return elapsed < 0 ? Number.POSITIVE_INFINITY : elapsed;
}

export function canAutoRefreshProjectCatalog(pacing: ProjectCatalogReadPacing, now: number): boolean {
  return elapsedSince(pacing.lastStartedAt, now) >= projectCatalogAutoRefreshIntervalMs(pacing.consecutiveFailures);
}

export function canManuallyRetryProjectCatalog(pacing: ProjectCatalogReadPacing, now: number): boolean {
  return elapsedSince(pacing.lastManualAt, now) >= PROJECT_CATALOG_MANUAL_RETRY_MIN_MS;
}

export function noteProjectCatalogReadSettled(pacing: ProjectCatalogReadPacing, ok: boolean): void {
  pacing.consecutiveFailures = ok ? 0 : pacing.consecutiveFailures + 1;
}

import { describe, expect, it } from 'vitest';
import {
  PROJECT_CATALOG_AUTO_REFRESH_BASE_MS,
  PROJECT_CATALOG_AUTO_REFRESH_MAX_MS,
  PROJECT_CATALOG_MANUAL_RETRY_MIN_MS,
  canAutoRefreshProjectCatalog,
  canManuallyRetryProjectCatalog,
  createProjectCatalogReadPacing,
  noteProjectCatalogReadSettled,
  projectCatalogAutoRefreshIntervalMs,
} from './projectCatalogReadPacing';

describe('project catalog read pacing', () => {
  it('doubles the automatic refresh interval per consecutive failure and caps it at five minutes', () => {
    expect(PROJECT_CATALOG_AUTO_REFRESH_BASE_MS).toBe(30_000);
    expect(PROJECT_CATALOG_AUTO_REFRESH_MAX_MS).toBe(300_000);
    expect([0, 1, 2, 3, 4, 5, 50].map(projectCatalogAutoRefreshIntervalMs)).toEqual([
      30_000, 60_000, 120_000, 240_000, 300_000, 300_000, 300_000,
    ]);
    expect(projectCatalogAutoRefreshIntervalMs(-3)).toBe(30_000);
  });

  it('allows at most one automatic refresh per interval measured from the last read start', () => {
    const pacing = createProjectCatalogReadPacing();
    expect(canAutoRefreshProjectCatalog(pacing, 1_000)).toBe(true);
    pacing.lastStartedAt = 1_000;
    expect(canAutoRefreshProjectCatalog(pacing, 1_000 + 29_999)).toBe(false);
    expect(canAutoRefreshProjectCatalog(pacing, 1_000 + 30_000)).toBe(true);
    noteProjectCatalogReadSettled(pacing, false);
    noteProjectCatalogReadSettled(pacing, false);
    expect(canAutoRefreshProjectCatalog(pacing, 1_000 + 119_999)).toBe(false);
    expect(canAutoRefreshProjectCatalog(pacing, 1_000 + 120_000)).toBe(true);
  });

  it('resets the backoff after a successful read', () => {
    const pacing = createProjectCatalogReadPacing();
    for (let i = 0; i < 6; i += 1) noteProjectCatalogReadSettled(pacing, false);
    expect(pacing.consecutiveFailures).toBe(6);
    noteProjectCatalogReadSettled(pacing, true);
    expect(pacing.consecutiveFailures).toBe(0);
    pacing.lastStartedAt = 0;
    expect(canAutoRefreshProjectCatalog(pacing, 30_000)).toBe(true);
  });

  it('spaces manual retries apart regardless of the automatic backoff', () => {
    const pacing = createProjectCatalogReadPacing();
    for (let i = 0; i < 4; i += 1) noteProjectCatalogReadSettled(pacing, false);
    expect(canManuallyRetryProjectCatalog(pacing, 0)).toBe(true);
    pacing.lastManualAt = 0;
    expect(canManuallyRetryProjectCatalog(pacing, PROJECT_CATALOG_MANUAL_RETRY_MIN_MS - 1)).toBe(false);
    expect(canManuallyRetryProjectCatalog(pacing, PROJECT_CATALOG_MANUAL_RETRY_MIN_MS)).toBe(true);
  });

  it('does not lock itself out when the clock moves backwards', () => {
    const pacing = createProjectCatalogReadPacing();
    pacing.lastStartedAt = 50_000;
    pacing.lastManualAt = 50_000;
    expect(canAutoRefreshProjectCatalog(pacing, 10_000)).toBe(true);
    expect(canManuallyRetryProjectCatalog(pacing, 10_000)).toBe(true);
  });
});

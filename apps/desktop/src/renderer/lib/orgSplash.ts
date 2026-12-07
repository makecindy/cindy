import type { DesktopActiveOrgSplash } from '../../shared/orgSplash';

let cachedSplash: DesktopActiveOrgSplash | null | undefined;

export function readInitialDesktopOrgSplash(): DesktopActiveOrgSplash | null {
  if (cachedSplash !== undefined) return cachedSplash;
  try {
    cachedSplash = window.electronAPI?.authGetOrgSplashSync?.() ?? null;
  } catch {
    cachedSplash = null;
  }
  return cachedSplash;
}

export function resetDesktopOrgSplashCacheForTest(): void {
  cachedSplash = undefined;
}

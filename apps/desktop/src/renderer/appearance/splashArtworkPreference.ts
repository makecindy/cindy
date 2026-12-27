const STORAGE_KEY = 'appearance.followThemeSplashArtwork';

export function followsThemeSplashArtwork(): boolean {
  try {
    return localStorage.getItem(STORAGE_KEY) === 'on';
  } catch {
    return false;
  }
}

export function saveThemeSplashArtworkPreference(enabled: boolean): boolean {
  try {
    if (enabled) localStorage.setItem(STORAGE_KEY, 'on');
    else localStorage.removeItem(STORAGE_KEY);
    return enabled;
  } catch {
    return followsThemeSplashArtwork();
  }
}

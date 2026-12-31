import type { DisplayLanguageApp } from './i18n.js';

let desktopApp: (() => DisplayLanguageApp | null | undefined) | null = null;
let desktopProfileDirs: (() => readonly (string | null | undefined)[]) | null = null;

export function configureDesktopDisplayLanguageContext(context: {
  app?: DisplayLanguageApp | (() => DisplayLanguageApp | null | undefined) | null;
  profileDirs?: (() => readonly (string | null | undefined)[]) | null;
}): void {
  const configuredApp = context.app;
  desktopApp = typeof configuredApp === 'function'
    ? configuredApp
    : configuredApp ? () => configuredApp : null;
  desktopProfileDirs = context.profileDirs ?? null;
}

export function getDesktopDisplayLanguageContext(): {
  app: DisplayLanguageApp | null;
  profileDirs: readonly (string | null | undefined)[];
} {
  let app: DisplayLanguageApp | null = null;
  try {
    app = desktopApp?.() ?? null;
  } catch {
  }
  let profileDirs: readonly (string | null | undefined)[] = [];
  try {
    profileDirs = desktopProfileDirs?.() ?? [];
  } catch {
  }
  return { app, profileDirs };
}

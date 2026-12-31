import type { DisplayLanguageApp } from './i18n.js';

let desktopApp: DisplayLanguageApp | null = null;
let desktopProfileDirs: (() => readonly (string | null | undefined)[]) | null = null;

export function configureDesktopDisplayLanguageContext(context: {
  app?: DisplayLanguageApp | null;
  profileDirs?: (() => readonly (string | null | undefined)[]) | null;
}): void {
  desktopApp = context.app ?? null;
  desktopProfileDirs = context.profileDirs ?? null;
}

export function getDesktopDisplayLanguageContext(): {
  app: DisplayLanguageApp | null;
  profileDirs: readonly (string | null | undefined)[];
} {
  let profileDirs: readonly (string | null | undefined)[] = [];
  try {
    profileDirs = desktopProfileDirs?.() ?? [];
  } catch {
  }
  return { app: desktopApp, profileDirs };
}

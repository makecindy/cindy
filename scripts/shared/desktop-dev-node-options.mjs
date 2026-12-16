import { createRequire } from 'node:module';

const desktopRequire = createRequire(new URL('../../apps/desktop/package.json', import.meta.url));
export const FORGE_DEV_MAX_OLD_SPACE = 4096;
export const DESKTOP_DEV_MAX_OLD_SPACE = 12288;

const MAX_OLD_SPACE_OPTION = /(?:^|\s)--max[-_]old[-_]space[-_]size(?:=|\s)/;

export function withDesktopDevNodeOptions(env = process.env) {
  const next = { ...env };
  const existing = next.NODE_OPTIONS?.trim() ?? '';
  if (!MAX_OLD_SPACE_OPTION.test(existing)) {
    next.NODE_OPTIONS = [existing, `--max-old-space-size=${DESKTOP_DEV_MAX_OLD_SPACE}`]
      .filter(Boolean)
      .join(' ');
  }
  return next;
}

export function desktopDevLaunch(command, args, env = process.env) {
  if (command !== 'electron-forge' || args[0] !== 'start' || MAX_OLD_SPACE_OPTION.test(env.NODE_OPTIONS ?? '')) {
    return { command, args };
  }
  return {
    command: process.execPath,
    args: [
      `--max-old-space-size=${FORGE_DEV_MAX_OLD_SPACE}`,
      desktopRequire.resolve('@electron-forge/cli/dist/electron-forge.js'),
      ...args,
    ],
  };
}

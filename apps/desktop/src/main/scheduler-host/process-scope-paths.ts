import path from 'node:path';

let posixLauncher: string | undefined;
export function configurePreRunPosixLauncher(launcher: string | undefined): void { posixLauncher = launcher; }
export function getPosixLauncher(): string | undefined {
  return posixLauncher && path.isAbsolute(posixLauncher) ? posixLauncher : undefined;
}
export function requirePosixLauncher(): string {
  if (!posixLauncher || !path.isAbsolute(posixLauncher)) throw new Error('POSIX process launcher is not configured');
  return posixLauncher;
}

let windowsJobAddon: string | undefined;
export function configurePreRunWindowsJobAddon(addon: string | undefined): void { windowsJobAddon = addon; }
export function getWindowsJobAddon(): string | undefined {
  return windowsJobAddon && path.isAbsolute(windowsJobAddon) ? windowsJobAddon : undefined;
}
export function requireWindowsJobAddon(): string {
  if (!windowsJobAddon || !path.isAbsolute(windowsJobAddon)) throw new Error('Windows process Job is not configured');
  return windowsJobAddon;
}

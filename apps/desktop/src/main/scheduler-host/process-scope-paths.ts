import path from 'node:path';

let posixLauncher: string | undefined;
export function configurePreRunPosixLauncher(launcher: string | undefined): void { posixLauncher = launcher; }
export function peekPosixLauncher(): string | undefined { return posixLauncher && path.isAbsolute(posixLauncher) ? posixLauncher : undefined; }

let windowsJobAddon: string | undefined;
export function configurePreRunWindowsJobAddon(addon: string | undefined): void { windowsJobAddon = addon; }
export function peekWindowsJobAddon(): string | undefined { return windowsJobAddon && path.isAbsolute(windowsJobAddon) ? windowsJobAddon : undefined; }

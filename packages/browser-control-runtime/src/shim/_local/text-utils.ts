import os from 'node:os';
import path from 'node:path';

export function escapeRegExp(value: string): string {
  return value.replace(/[.*+?^${}()|[\]\\]/g, '\\$&');
}

export function resolveUserPath(
  input: string,
  _env: NodeJS.ProcessEnv = process.env,
  homedir: () => string = os.homedir,
): string {
  if (!input) return '';
  if (input === '~') return homedir();
  if (input.startsWith('~/') || input.startsWith('~\\')) {
    return path.join(homedir(), input.slice(2));
  }
  return input;
}

export function shortenHomePath(input: string): string {
  if (!input) return input;
  const home = os.homedir();
  if (input === home) return '~';
  if (input.startsWith(`${home}/`) || input.startsWith(`${home}\\`)) {
    return `~${input.slice(home.length)}`;
  }
  return input;
}

function defaultBrowserRuntimeConfigDir(): string {
  return path.join(os.homedir(), '.xdt-maker', 'browser-runtime');
}

export function resolveBrowserRuntimeConfigDir(): string {
  return process.env.XDT_BROWSER_RUNTIME_DIR?.trim() || defaultBrowserRuntimeConfigDir();
}

export let CONFIG_DIR: string = resolveBrowserRuntimeConfigDir();

export function refreshBrowserRuntimeConfigDir(): void {
  CONFIG_DIR = resolveBrowserRuntimeConfigDir();
}

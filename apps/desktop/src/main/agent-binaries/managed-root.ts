import fs from 'node:fs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { app } from 'electron';

const settingsFile = () => path.join(app.getPath('userData'), 'managed-engine-root.json');
const reserved = ['claude-code', 'codex-package', 'agent-binary-downloads', 'agent-runtime'];
const marker = '.cindy-managed-engines';

function normalize(value: unknown): string {
  if (value === '') return '';
  if (typeof value !== 'string' || !path.isAbsolute(value) || value.includes('\0')
    || (process.platform === 'win32' && !/^[a-z]:[\\/]/i.test(value))) {
    throw new Error('Invalid engine directory');
  }
  return path.resolve(value);
}

export function configuredEngineRoot(): string {
  try {
    return normalize(JSON.parse(fs.readFileSync(settingsFile(), 'utf8')).root);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') console.warn('Cannot read managed engine directory setting');
    return '';
  }
}

function checkOwnership(root: string): boolean {
  const ownership = path.join(root, marker);
  const owned = fs.lstatSync(ownership, { throwIfNoEntry: false })?.isFile();
  for (const name of reserved) {
    const entry = fs.lstatSync(path.join(root, name), { throwIfNoEntry: false });
    if (entry && (!owned || !entry.isDirectory())) throw new Error('Directory conflict');
  }
  return !!owned;
}

export function isOwnedCustomEngineRoot(root: string): boolean {
  if (!root) return false;
  try {
    return checkOwnership(root);
  } catch {
    return false;
  }
}

let active: string | undefined;
export function usesCustomEngineRoot(): boolean {
  active ??= configuredEngineRoot();
  return !!active;
}

export function activeEngineRoot(): string {
  active ??= configuredEngineRoot();
  return active;
}

export function engineRoot(kind?: string): string {
  if (kind === 'pi') return app.getPath('userData');
  active ??= configuredEngineRoot();
  if (!active) return app.getPath('userData');
  if (!checkOwnership(active)) throw new Error('Managed engine directory marker missing');
  return active;
}

export function saveEngineRoot(directory: string): void {
  const root = normalize(directory);
  if (root) {
    fs.accessSync(root, fs.constants.W_OK | fs.constants.X_OK);
    if (!checkOwnership(root)) fs.writeFileSync(path.join(root, marker), '', { flag: 'wx' });
  }
  const file = settingsFile();
  const temp = file + '.' + randomUUID();
  try {
    fs.writeFileSync(temp, JSON.stringify({ root }), { flag: 'wx' });
    fs.renameSync(temp, file);
  } finally {
    fs.rmSync(temp, { force: true });
  }
}

export function needsInitialEngineChoice(): boolean {
  return !fs.existsSync(settingsFile()) && !reserved.some(name =>
    fs.existsSync(path.join(app.getPath('userData'), name)));
}

export function selectInitialEngineRoot(directory: string): void {
  saveEngineRoot(directory);
  active = configuredEngineRoot();
}

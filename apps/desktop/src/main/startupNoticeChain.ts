import { lstatSync, mkdirSync, readFileSync, realpathSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { isWindowsUpdateRunning } from './windowsUpdateLock.js';

export const NOTICE_SHOW_AFTER_MS = 3000;
export const NOTICE_MAX_MS = 300_000;
const CHAIN_STALE_MS = 600_000;
const CHAIN_GAP_MS = 20_000;

export interface UpdateProbe { source: string; appData: string; region: string }
export interface ChainEnvironment {
  root: string;
  uid: number | undefined;
  now: () => number;
  alive: (pid: number) => boolean;
  updating: (probe: UpdateProbe) => boolean;
}
export interface JoinedChain { done(): void }
export interface StartupNoticeChainState { directory: string; startedAt: number; text: string; update?: UpdateProbe }
export type ChainOutcome = 'done' | 'closed' | 'gone' | 'timeout' | 'updating';

export const ignoreFailure = (): void => undefined;
export const processAlive = (pid: number): boolean => {
  try { process.kill(pid, 0); return true; } catch (error) { return (error as NodeJS.ErrnoException).code === 'EPERM'; }
};
export const defaultChainEnvironment = (): ChainEnvironment => ({
  root: realpathSync(tmpdir()), uid: process.getuid?.(), now: () => Date.now(), alive: processAlive, updating: isWindowsUpdateRunning,
});
export const chainDirectory = (root: string, region: string, uid: number | undefined): string =>
  join(root, `cindy-startup-notice-${region}-${uid ?? 'user'}`);
export const hasChainMarker = (directory: string, name: string): boolean =>
  !!lstatSync(join(directory, name), { throwIfNoEntry: false });

export function isTrustedChainDirectory(directory: string, uid: number | undefined): boolean {
  try {
    const stat = lstatSync(directory);
    return stat.isDirectory() && !stat.isSymbolicLink() && (uid === undefined || (stat.uid === uid && (stat.mode & 0o077) === 0));
  } catch { return false; }
}

const readNumber = (file: string) => {
  try { const n = Number(readFileSync(file, 'utf8')); return Number.isFinite(n) && n > 0 ? n : 0; } catch { return 0; }
};

export function readUpdateProbe(directory: string): UpdateProbe | undefined {
  try {
    const value = JSON.parse(readFileSync(join(directory, 'update.json'), 'utf8')) as Partial<UpdateProbe>;
    return typeof value.source === 'string' && typeof value.appData === 'string' && typeof value.region === 'string'
      ? { source: value.source, appData: value.appData, region: value.region } : undefined;
  } catch { return undefined; }
}

function writeDoneMarker(directory: string, uid: number | undefined): void {
  try {
    if (!isTrustedChainDirectory(directory, uid)) return;
    writeFileSync(join(directory, 'done'), '');
    if (!hasChainMarker(directory, 'spawned')) rmSync(directory, { recursive: true, force: true });
  } catch { ignoreFailure(); }
}

const NOOP: JoinedChain = { done: ignoreFailure };
let current: JoinedChain = NOOP;
export function startupNoticeDone(): void { const chain = current; current = NOOP; chain.done(); }
export function detachStartupNoticeChain(): void { current = NOOP; }
export function markStartupNoticeDone(region: string, platform: NodeJS.Platform, env = defaultChainEnvironment()): void {
  if (platform !== 'darwin' && platform !== 'win32') return;
  try { writeDoneMarker(chainDirectory(env.root, region, env.uid), env.uid); } catch { ignoreFailure(); }
}

function chainIsLive(directory: string, env: ChainEnvironment): boolean {
  if (hasChainMarker(directory, 'done')) return false;
  const start = readNumber(join(directory, 'start'));
  const age = env.now() - start;
  if (!start || age > CHAIN_STALE_MS) return false;
  if (age <= CHAIN_GAP_MS || hasChainMarker(directory, 'closed')) return true;
  const notice = readNumber(join(directory, 'notice'));
  return notice > 0 && env.alive(notice);
}

export function markStartupNoticeStart(options: {
  region: string; platform: NodeJS.Platform; text: string | (() => string);
  update?: UpdateProbe; startedAt?: number; environment?: ChainEnvironment;
}): JoinedChain {
  if (options.platform !== 'darwin' && options.platform !== 'win32') return NOOP;
  try {
    const env = options.environment ?? defaultChainEnvironment();
    const directory = chainDirectory(env.root, options.region, env.uid);
    if (lstatSync(directory, { throwIfNoEntry: false })) {
      if (!isTrustedChainDirectory(directory, env.uid)) return NOOP;
      if (!chainIsLive(directory, env)) { rmSync(directory, { recursive: true, force: true }); mkdirSync(directory, { mode: 0o700 }); }
    } else mkdirSync(directory, { mode: 0o700 });
    try { writeFileSync(join(directory, 'start'), String(options.startedAt ?? env.now()), { flag: 'wx' }); } catch { ignoreFailure(); }
    const label = (typeof options.text === 'function' ? options.text() : options.text).trim().slice(0, 256);
    if (label) writeFileSync(join(directory, 'text'), label);
    if (options.platform === 'win32' && options.update) writeFileSync(join(directory, 'update.json'), JSON.stringify(options.update));
    const chain: JoinedChain = { done() { writeDoneMarker(directory, env.uid); } };
    current = chain;
    return chain;
  } catch { return NOOP; }
}

export function readStartupNoticeChain(region: string, env = defaultChainEnvironment()): StartupNoticeChainState | undefined {
  try {
    const directory = chainDirectory(env.root, region, env.uid);
    if (!isTrustedChainDirectory(directory, env.uid) || hasChainMarker(directory, 'done') || hasChainMarker(directory, 'closed')) return undefined;
    const startedAt = readNumber(join(directory, 'start'));
    if (!startedAt || env.now() - startedAt > CHAIN_STALE_MS) return undefined;
    const text = readFileSync(join(directory, 'text'), 'utf8').trim().slice(0, 256);
    return text ? { directory, startedAt, text, update: readUpdateProbe(directory) } : undefined;
  } catch { return undefined; }
}

export function isStartupNoticeEnded(directory: string, env: ChainEnvironment, startedAt: number, update?: UpdateProbe): ChainOutcome | undefined {
  if (!isTrustedChainDirectory(directory, env.uid)) return 'gone';
  if (hasChainMarker(directory, 'done')) return 'done';
  if (hasChainMarker(directory, 'closed')) return 'closed';
  if (env.now() - startedAt > NOTICE_MAX_MS) return 'timeout';
  if (update && env.updating(update)) return 'updating';
  return undefined;
}

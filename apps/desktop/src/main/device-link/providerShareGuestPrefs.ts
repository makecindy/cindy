import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { withSecurityBoundaryLock } from './crossProcessLock.js';

const log = createLogger('provider-share:guest-prefs');

type Region = 'cn' | 'global';

interface GuestPrefRecord {
  region: Region;
  skipCredentialConsent: true;
}

interface StoredPrefs {
  version: 1;
  shares: Record<string, GuestPrefRecord>;
}

const SHARE_ID = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,121}$/;

interface PendingSetting {
  file: string | null;
  shareId: string;
  region: Region;
  cancelled: boolean;
}

let resolvePath: (() => string) | null = null;
let cache: { file: string | null; shares: Map<string, GuestPrefRecord> } | null = null;
let writes: Promise<void> = Promise.resolve();
let pendingWrites = 0;
let generation = 0;
const pendingSettings = new Set<PendingSetting>();
const revokedShares = new Map<string | null, Map<string, { generation: number }>>();

export function configureProviderShareGuestPrefs(options: { resolvePath: (() => string) | null }): void {
  resolvePath = options.resolvePath;
  invalidateProviderShareGuestPrefsCache();
}

export function invalidateProviderShareGuestPrefsCache(): void {
  generation += 1;
  cache = null;
}

function currentFile(quiet = false): string | null {
  try {
    return resolvePath ? resolvePath() : null;
  } catch (error) {
    if (!quiet) log.warn('guest prefs path unavailable', { error: error instanceof Error ? error.message : String(error) });
    return null;
  }
}

function parse(raw: string): Map<string, GuestPrefRecord> {
  const shares = new Map<string, GuestPrefRecord>();
  const parsed = JSON.parse(raw) as Partial<StoredPrefs> | null;
  if (!parsed || parsed.version !== 1 || !parsed.shares || typeof parsed.shares !== 'object') return shares;
  for (const [shareId, value] of Object.entries(parsed.shares as Record<string, unknown>)) {
    if (!SHARE_ID.test(shareId) || !value || typeof value !== 'object') continue;
    const record = value as Partial<GuestPrefRecord>;
    if ((record.region !== 'cn' && record.region !== 'global') || record.skipCredentialConsent !== true) continue;
    shares.set(shareId, { region: record.region, skipCredentialConsent: true });
  }
  return shares;
}

function readFile(file: string | null, quiet = false): Map<string, GuestPrefRecord> {
  let shares = new Map<string, GuestPrefRecord>();
  if (file) {
    try {
      shares = parse(fs.readFileSync(file, 'utf8'));
    } catch (error) {
      if (!quiet && (error as NodeJS.ErrnoException).code !== 'ENOENT') {
        log.warn('guest prefs unreadable; treating as none', { error: error instanceof Error ? error.message : String(error) });
      }
    }
  }
  return shares;
}

function load(file = currentFile(), quiet = false): Map<string, GuestPrefRecord> {
  if (cache && cache.file === file) return cache.shares;
  const shares = readFile(file, quiet);
  if (currentFile(quiet) === file) cache = { file, shares };
  return shares;
}

function persist(file: string | null, update: (shares: Map<string, GuestPrefRecord>) => boolean): Promise<void> {
  const expectedGeneration = generation;
  const assertCurrent = () => {
    if (generation !== expectedGeneration) throw new Error('Provider share preferences changed during save');
  };
  pendingWrites += 1;
  const write = writes.then(async () => {
    assertCurrent();
    const commit = async () => {
      assertCurrent();
      const shares = new Map(file ? readFile(file) : load(file));
      if (update(shares) && file) {
        await writeFile(file, { version: 1, shares: Object.fromEntries(shares) }, assertCurrent);
      }
      assertCurrent();
      if (currentFile() === file) cache = { file, shares };
    };
    if (!file) return commit();
    await fsp.mkdir(path.dirname(file), { recursive: true });
    await withSecurityBoundaryLock(`${file}.lock`, { label: 'provider-share-guest-prefs' }, async (status) => {
      if (!status.held) throw new Error('Provider share preferences lock is busy or unavailable');
      await commit();
    });
  });
  writes = write.catch((error) => {
    log.warn('guest prefs write failed', { error: error instanceof Error ? error.message : String(error) });
  }).finally(() => {
    pendingWrites -= 1;
  });
  return write;
}

async function writeFile(file: string, snapshot: StoredPrefs, assertCurrent: () => void): Promise<void> {
  const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
  try {
    await fsp.writeFile(tmp, JSON.stringify(snapshot), { encoding: 'utf8', mode: 0o600 });
    assertCurrent();
    await fsp.rename(tmp, file);
  } finally {
    await fsp.rm(tmp, { force: true }).catch(() => undefined);
  }
}

export function isProviderShareCredentialConsentSkipped(shareId: string, mode?: 'quiet' | 'diagnostic'): boolean {
  const quiet = mode !== undefined;
  const file = currentFile(quiet);
  if (revokedShares.get(file)?.has(shareId) || (quiet && !file)) return false;
  const shares = mode === 'diagnostic'
    ? (cache?.file === file ? cache.shares : readFile(file, true))
    : load(file, quiet);
  return shares.get(shareId)?.skipCredentialConsent === true;
}

export async function setProviderShareCredentialConsent(shareId: string, region: Region, skip: boolean): Promise<void> {
  if (!SHARE_ID.test(shareId)) throw new Error('Invalid provider share id');
  const file = currentFile();
  const setting: PendingSetting = { file, shareId, region, cancelled: false };
  pendingSettings.add(setting);
  try {
    await persist(file, (shares) => {
      if (setting.cancelled) return false;
      if (!skip) return shares.delete(shareId);
      if (shares.get(shareId)?.region === region) return false;
      shares.set(shareId, { region, skipCredentialConsent: true });
      return true;
    });
    if (!setting.cancelled) revokedShares.get(file)?.delete(shareId);
  } finally {
    pendingSettings.delete(setting);
  }
}

function removePrefs(file: string | null, matches: (shareId: string, region: Region) => boolean, retry?: ReadonlySet<string>): Promise<void> {
  const revoked = revokedShares.get(file) ?? new Map();
  revokedShares.set(file, revoked);
  const removal = { generation };
  for (const shareId of retry ?? []) revoked.set(shareId, removal);
  for (const setting of pendingSettings) {
    if (setting.file === file && matches(setting.shareId, setting.region)) {
      setting.cancelled = true;
      revoked.set(setting.shareId, removal);
    }
  }
  for (const [shareId, record] of load(file)) {
    if (matches(shareId, record.region)) revoked.set(shareId, removal);
  }
  return persist(file, (shares) => {
    const previousSize = shares.size;
    for (const [shareId, record] of shares) {
      if (matches(shareId, record.region)) shares.delete(shareId);
    }
    return shares.size !== previousSize;
  }).then(() => {
    for (const [shareId, token] of revoked) {
      if (token === removal) revoked.delete(shareId);
    }
    if (revoked.size === 0 && revokedShares.get(file) === revoked) revokedShares.delete(file);
  });
}

export function captureProviderShareGuestPrefsRemoval(shareId: string): () => Promise<void> {
  const file = currentFile();
  return () => removePrefs(file, (id) => id === shareId);
}

export function forgetProviderShareGuestPrefs(shareId: string): Promise<void> {
  return captureProviderShareGuestPrefsRemoval(shareId)();
}

export function pruneProviderShareGuestPrefs(present: ReadonlySet<string>, confirmedRegions: readonly Region[]): Promise<void> | void {
  if (confirmedRegions.length === 0) return;
  const file = currentFile();
  const retry = pendingWrites === 0 ? new Set([...revokedShares.get(file) ?? []]
    .filter(([, removal]) => removal.generation === generation).map(([shareId]) => shareId)) : undefined;
  const matches = (shareId: string, region: Region) => retry?.has(shareId) === true || (confirmedRegions.includes(region) && !present.has(shareId));
  if (pendingWrites === 0 && !retry?.size && ![...load(file)].some(([shareId, record]) => matches(shareId, record.region))) return;
  return removePrefs(file, matches, retry).catch(() => undefined);
}

export function flushProviderShareGuestPrefs(): Promise<void> {
  return writes;
}

export function resetProviderShareGuestPrefsForTests(): void {
  resolvePath = null;
  invalidateProviderShareGuestPrefsCache();
  writes = Promise.resolve();
  pendingWrites = 0;
  pendingSettings.clear();
  revokedShares.clear();
}

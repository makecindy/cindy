import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { createLogger } from '../logger.js';
import { clearRemoteModelContextPrefs } from '../maker-host/model-context-limit-store.js';
import { PROVIDER_SHARE_AGENT_DEVICE_PREFIX } from '../../shared/providerShare.js';
import { withSecurityBoundaryLock } from './crossProcessLock.js';
import { ProviderShareGuestLeaves } from './providerShareGuestLeaveCore.js';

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
  cancelled: boolean;
}

let resolvePath: (() => string) | null = null;
let cache: { file: string | null; shares: Map<string, GuestPrefRecord> } | null = null;
let writes: Promise<void> = Promise.resolve();
let pendingWrites = 0;
let generation = 0;
const pendingSettings = new Set<PendingSetting>();
const pendingLeaves = new ProviderShareGuestLeaves();
const revokedShares = new Map<string, Map<string, symbol>>();

export function configureProviderShareGuestPrefs(options: { resolvePath: (() => string) | null }): void {
  resolvePath = options.resolvePath;
  invalidateProviderShareGuestPrefsCache();
}

export function invalidateProviderShareGuestPrefsCache(): void {
  generation += 1;
  cache = null;
}

export function dropProviderShareGuestPrefsReadCache(): void {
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
  if (!parsed || parsed.version !== 1 || !parsed.shares || typeof parsed.shares !== 'object' || Array.isArray(parsed.shares)) {
    throw new Error('Invalid provider share preferences');
  }
  for (const [shareId, value] of Object.entries(parsed.shares as Record<string, unknown>)) {
    if (!SHARE_ID.test(shareId) || !value || typeof value !== 'object') continue;
    const record = value as Partial<GuestPrefRecord>;
    if ((record.region !== 'cn' && record.region !== 'global') || record.skipCredentialConsent !== true) continue;
    shares.set(shareId, { region: record.region, skipCredentialConsent: true });
  }
  return shares;
}

function readFileStrict(file: string): Map<string, GuestPrefRecord> {
  try {
    return parse(fs.readFileSync(file, 'utf8'));
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
    return new Map();
  }
}

function readFile(file: string | null, quiet = false): Map<string, GuestPrefRecord> {
  if (file) {
    try {
      return readFileStrict(file);
    } catch (error) {
      if (!quiet) log.warn('guest prefs unreadable; treating as none', { error: error instanceof Error ? error.message : String(error) });
    }
  }
  return new Map();
}

function load(file = currentFile(), quiet = false): Map<string, GuestPrefRecord> {
  if (cache && cache.file === file) return cache.shares;
  const shares = readFile(file, quiet);
  if (currentFile(quiet) === file) cache = { file, shares };
  return shares;
}

function persist(
  file: string | null,
  update: (shares: Map<string, GuestPrefRecord>) => boolean,
  guard?: () => void,
  afterCommit?: () => void,
): Promise<void> {
  const expectedGeneration = generation;
  const assertCurrent = () => {
    if (generation !== expectedGeneration) throw new Error('Provider share preferences changed during save');
  };
  const assertWritable = () => {
    assertCurrent();
    guard?.();
  };
  pendingWrites += 1;
  const write = writes.then(async () => {
    assertWritable();
    const commit = async () => {
      assertWritable();
      const shares = file ? readFileStrict(file) : new Map(load(file));
      if (update(shares) && file) {
        await writeFile(file, { version: 1, shares: Object.fromEntries(shares) }, assertWritable);
      }
      assertCurrent();
      afterCommit?.();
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
  if (file ? revokedShares.get(file)?.has(shareId) : quiet) return false;
  const shares = mode === 'diagnostic'
    ? (cache?.file === file ? cache.shares : readFile(file, true))
    : load(file, quiet);
  return shares.get(shareId)?.skipCredentialConsent === true;
}

export async function setProviderShareCredentialConsent(shareId: string, region: Region, skip: boolean, guard?: () => void): Promise<void> {
  if (!SHARE_ID.test(shareId)) throw new Error('Invalid provider share id');
  const file = currentFile();
  return pendingLeaves.setConsent(file, shareId, skip, () => saveConsent(file, shareId, region, skip, guard));
}

async function saveConsent(file: string | null, shareId: string, region: Region, skip: boolean, guard?: () => void): Promise<void> {
  const setting: PendingSetting = { file, shareId, cancelled: false };
  pendingSettings.add(setting);
  try {
    await persist(file, (shares) => {
      if (setting.cancelled) return false;
      if (!skip) return shares.delete(shareId);
      if (shares.get(shareId)?.region === region) return false;
      shares.set(shareId, { region, skipCredentialConsent: true });
      return true;
    }, guard);
    if (file && !setting.cancelled) revokedShares.get(file)?.delete(shareId);
  } finally {
    pendingSettings.delete(setting);
  }
}

function removePrefs(file: string, shareIds: ReadonlySet<string>, guard?: () => void): Promise<void> {
  const revoked = revokedShares.get(file) ?? new Map();
  revokedShares.set(file, revoked);
  const removal = Symbol();
  for (const shareId of shareIds) revoked.set(shareId, removal);
  for (const setting of pendingSettings) {
    if (setting.file === file && shareIds.has(setting.shareId)) {
      setting.cancelled = true;
    }
  }
  return persist(file, (shares) => {
    const previousSize = shares.size;
    for (const shareId of shareIds) shares.delete(shareId);
    return shares.size !== previousSize;
  }, guard, () => {
    for (const shareId of shareIds) {
      try {
        clearRemoteModelContextPrefs(`${PROVIDER_SHARE_AGENT_DEVICE_PREFIX}${shareId}`);
      } catch (error) {
        log.warn('remote model context prefs clear failed', {
          shareId,
          error: error instanceof Error ? error.message : String(error),
        });
      }
    }
  }).then(() => {
    for (const [shareId, token] of revoked) {
      if (token === removal) revoked.delete(shareId);
    }
    if (revoked.size === 0 && revokedShares.get(file) === revoked) revokedShares.delete(file);
  });
}

export function withProviderShareGuestLeave(shareId: string, leave: () => Promise<void>): Promise<void> {
  return pendingLeaves.run(currentFile(), shareId, leave);
}

export function forgetProviderShareGuestPrefs(shareId: string, guard?: () => void): Promise<void> {
  const file = currentFile();
  if (!file) return Promise.reject(new Error('Provider share preferences path is unavailable'));
  return removePrefs(file, new Set([shareId]), guard);
}

export function retryProviderShareGuestPrefsRemovals(guard?: () => void): Promise<void> | void {
  if (pendingWrites > 0) return;
  const file = currentFile();
  if (!file) return;
  const retry = new Set(revokedShares.get(file)?.keys());
  if (retry.size > 0) return removePrefs(file, retry, guard).catch(() => undefined);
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
  pendingLeaves.clear();
  revokedShares.clear();
}

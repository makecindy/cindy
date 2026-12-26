import { createHash } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { PROVIDER_METADATA_TRUST_MS, isProviderAccessDeniedError, type ProviderShareReceived } from '@cindy/device-link';

import type { ProviderShareRegionBudget } from '../../shared/providerShare.js';
import { getPowerSleepTime } from '../sleepAware.js';
import { providerListElapsed, providerListTime, type ProviderListTime } from './providerShareListAuthority.js';

export type CrossRegion = 'cn' | 'global';

export const CROSS_REGION_MARKER_FILE = 'provider-share-regions.json';
export const CROSS_REGION_MARKER_VERSION = 1;

export function crossRegionAccountKey(realm: CrossRegion, userId: string): string {
  return createHash('sha256').update(`${realm}:${userId}`, 'utf8').digest('hex');
}

export function crossRegionMarkerPath(userDataDir: string | null): string | null {
  return userDataDir ? path.join(userDataDir, 'remote-agent', CROSS_REGION_MARKER_FILE) : null;
}

export interface CrossRegionMarkerFs {
  readText(file: string): string | null;
  mkdirp(dir: string): Promise<void>;
  writeFile(file: string, text: string): Promise<void>;
  rename(from: string, to: string): Promise<void>;
  remove(file: string): Promise<void>;
}

export const nodeCrossRegionMarkerFs: CrossRegionMarkerFs = {
  readText(file) {
    try {
      return fs.readFileSync(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException)?.code === 'ENOENT') return null;
      throw error;
    }
  },
  mkdirp: async dir => { await fsp.mkdir(dir, { recursive: true }); },
  writeFile: (file, text) => fsp.writeFile(file, text, { encoding: 'utf8', mode: 0o600 }),
  rename: (from, to) => fsp.rename(from, to),
  remove: async file => { await fsp.rm(file, { force: true }); },
};

export class CrossRegionMarkerUnreadableError extends Error {
  readonly code = 'CROSS_REGION_MARKER_UNREADABLE';
  constructor(reason: string) {
    super(`The cross-region marker file cannot be read (${reason}); it was left untouched`);
  }
}

type MarkerField = 'accounts' | 'emptyAccounts';
type MarkerRecords = Record<string, unknown>;

export type CrossRegionMarkerInspection =
  | { kind: 'missing' }
  | { kind: 'unreadable'; reason: string }
  | { kind: 'ok'; accounts: MarkerRecords; emptyAccounts: MarkerRecords; extras: Record<string, unknown> };

const isPlainObject = (value: unknown): value is Record<string, unknown> =>
  typeof value === 'object' && value !== null && !Array.isArray(value);

export function inspectCrossRegionMarkerText(text: string | null): CrossRegionMarkerInspection {
  if (text === null) return { kind: 'missing' };
  let parsed: unknown;
  try { parsed = JSON.parse(text); } catch { return { kind: 'unreadable', reason: 'invalid JSON' }; }
  if (!isPlainObject(parsed)) return { kind: 'unreadable', reason: 'not an object' };
  if (parsed.version !== CROSS_REGION_MARKER_VERSION) return { kind: 'unreadable', reason: 'unsupported version' };
  const { version: _version, accounts, emptyAccounts, ...extras } = parsed;
  if (accounts !== undefined && !isPlainObject(accounts)) return { kind: 'unreadable', reason: 'accounts is not an object' };
  if (emptyAccounts !== undefined && !isPlainObject(emptyAccounts)) return { kind: 'unreadable', reason: 'emptyAccounts is not an object' };
  return { kind: 'ok', accounts: accounts ?? {}, emptyAccounts: emptyAccounts ?? {}, extras };
}

export function parseCrossRegionMarkerRecords(text: string | null, field: MarkerField = 'accounts'): Record<string, CrossRegion[]> {
  if (text === null) return {};
  try {
    const parsed = JSON.parse(text) as { version?: unknown; accounts?: unknown; emptyAccounts?: unknown };
    const records = parsed[field];
    if (parsed.version !== CROSS_REGION_MARKER_VERSION || !records || typeof records !== 'object') return {};
    const out: Record<string, CrossRegion[]> = {};
    for (const [key, value] of Object.entries(records as Record<string, unknown>)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(value)) continue;
      out[key] = value.filter((item): item is CrossRegion => item === 'cn' || item === 'global');
    }
    return out;
  } catch {
    return {};
  }
}

export interface CrossRegionMarkerState {
  present: CrossRegion[];
  confirmedEmpty: CrossRegion[];
}

export interface CrossRegionMarkerStorePorts {
  file(): string | null;
  fs: CrossRegionMarkerFs;
  preserve: boolean;
  assertWritable?(): void;
}

function accountRegions(records: MarkerRecords, account: string): unknown[] | null {
  const value = records[account];
  if (value === undefined) return [];
  return Array.isArray(value) ? value : null;
}

export function createCrossRegionMarkerStore(ports: CrossRegionMarkerStorePorts) {
  let queue: Promise<void> = Promise.resolve();

  function inspect(file: string): CrossRegionMarkerInspection {
    return inspectCrossRegionMarkerText(ports.fs.readText(file));
  }

  function read(account: string): CrossRegionMarkerState | null {
    const file = ports.file();
    if (!file) return null;
    let inspected: CrossRegionMarkerInspection;
    try { inspected = inspect(file); } catch { return null; }
    if (inspected.kind === 'unreadable') return null;
    if (inspected.kind === 'missing') return { present: [], confirmedEmpty: [] };
    const present = accountRegions(inspected.accounts, account);
    const empty = accountRegions(inspected.emptyAccounts, account);
    if (!present || !empty) return null;
    const regions = (items: unknown[]) => items.filter((item): item is CrossRegion => item === 'cn' || item === 'global');
    return { present: regions(present), confirmedEmpty: regions(empty) };
  }

  async function writeFile(file: string, account: string, region: CrossRegion, present: boolean, confirmedEmpty: boolean, isCurrent: () => boolean): Promise<void> {
    if (!isCurrent()) return;
    ports.assertWritable?.();
    let text: string | null = null;
    try {
      text = ports.fs.readText(file);
    } catch {
      if (ports.preserve) throw new CrossRegionMarkerUnreadableError('read failed');
    }
    let inspected = inspectCrossRegionMarkerText(text);
    if (inspected.kind === 'unreadable' && ports.preserve) throw new CrossRegionMarkerUnreadableError(inspected.reason);
    if (inspected.kind !== 'ok') inspected = { kind: 'ok', accounts: {}, emptyAccounts: {}, extras: {} };
    let accounts: MarkerRecords;
    let emptyAccounts: MarkerRecords;
    if (ports.preserve) {
      accounts = { ...inspected.accounts };
      emptyAccounts = { ...inspected.emptyAccounts };
    } else {
      accounts = parseCrossRegionMarkerRecords(text, 'accounts');
      emptyAccounts = parseCrossRegionMarkerRecords(text, 'emptyAccounts');
    }
    const empty = accountRegions(emptyAccounts, account);
    const marked = accountRegions(accounts, account);
    if (!empty || !marked) throw new CrossRegionMarkerUnreadableError('account entry is not a list');
    const withRegion = (items: unknown[], on: boolean) => on ? (items.includes(region) ? items : [...items, region]) : items.filter(item => item !== region);
    const nextEmpty = withRegion(empty, confirmedEmpty && !present);
    const nextMarked = withRegion(marked, present);
    if (nextEmpty.length > 0) emptyAccounts[account] = nextEmpty; else delete emptyAccounts[account];
    if (nextMarked.length > 0) accounts[account] = nextMarked; else delete accounts[account];
    const body = JSON.stringify({
      version: CROSS_REGION_MARKER_VERSION, accounts, emptyAccounts, ...(ports.preserve ? inspected.extras : {}),
    });
    const tmp = `${file}.${process.pid}.${Date.now()}.tmp`;
    await ports.fs.mkdirp(path.dirname(file));
    try {
      await ports.fs.writeFile(tmp, body);
      if (isCurrent()) {
        ports.assertWritable?.();
        await ports.fs.rename(tmp, file);
      }
    } finally {
      await ports.fs.remove(tmp).catch(() => undefined);
    }
  }

  function write(account: string, region: CrossRegion, present: boolean, confirmedEmpty = false, isCurrent: () => boolean = () => true): Promise<void> {
    const file = ports.file();
    if (!file) return Promise.resolve();
    const next = queue.then(() => writeFile(file, account, region, present, confirmedEmpty, isCurrent));
    queue = next.catch(() => undefined);
    return next;
  }

  return { read, write };
}

export type CrossRegionMarkerStore = ReturnType<typeof createCrossRegionMarkerStore>;

export interface CrossRegionViewAnchor {
  id: string;
  order: number;
  region: CrossRegion;
  wall: number;
  mono: number;
  suspendedMs?: number;
  awakeView?: { id: string; order: number; suspendedMs: number; expired?: true };
}

export interface CrossRegionListState {
  region: CrossRegion;
  shares: ProviderShareReceived[];
  loaded: boolean;
  listConfirmed: boolean;
  viewAnchor: CrossRegionViewAnchor | null;
}

export function createCrossRegionViewAnchors(clock?: { wall(): number; mono(): number }) {
  let sequence = 0;
  return {
    make(region: CrossRegion, wall: number, mono: number, suspendedMs?: number): CrossRegionViewAnchor {
      const order = ++sequence;
      return { id: 'cross:' + region + ':' + wall + ':' + mono + ':' + order, order, region, wall, mono,
        ...(suspendedMs === undefined ? {} : { suspendedMs }) };
    },
    budget(anchor: CrossRegionViewAnchor): ProviderShareRegionBudget {
      const at: ProviderListTime = clock ? { wall: clock.wall(), mono: clock.mono() } : providerListTime(true);
      if (anchor.suspendedMs === undefined || at.suspendedMs === undefined) {
        const generatedAt = at.wall;
        const remainingMs = Math.max(0, Math.min(
          PROVIDER_METADATA_TRUST_MS - Math.max(0, generatedAt - anchor.wall),
          PROVIDER_METADATA_TRUST_MS - Math.max(0, at.mono - anchor.mono),
        ));
        return { id: anchor.id, order: anchor.order, remainingMs, generatedAt };
      }
      const view = anchor.awakeView ??= { id: anchor.id, order: anchor.order, suspendedMs: anchor.suspendedMs };
      const remainingMs = view.expired ? 0 : Math.max(0, PROVIDER_METADATA_TRUST_MS - providerListElapsed(anchor, at));
      if (remainingMs === 0) {
        view.expired = true;
      } else if (at.suspendedMs > view.suspendedMs && !getPowerSleepTime(at.mono).suspended) {
        view.order = ++sequence;
        view.id = anchor.id + ':awake:' + view.order;
        view.suspendedMs = at.suspendedMs;
      }
      return { id: view.id, order: view.order, remainingMs, generatedAt: at.wall };
    },
  };
}

export function isAuthoritativeCrossRegionListDenial(error: unknown): boolean {
  const row = error && typeof error === 'object'
    ? error as { code?: unknown; message?: unknown; status?: unknown; statusCode?: unknown } : {};
  if (row.code === 'PROVIDER_SHARE_CROSS_REGION_DISABLED'
    || (typeof row.message === 'string' && row.message.startsWith('[PROVIDER_SHARE_CROSS_REGION_DISABLED]'))) {
    return false;
  }
  const status = row.statusCode ?? row.status;
  return isProviderAccessDeniedError(error) || status === 401 || status === 403;
}

export function applyCrossRegionListSuccess(state: CrossRegionListState, shares: ProviderShareReceived[]): void {
  state.shares = shares;
  state.listConfirmed = true;
  state.loaded = true;
}

export function applyCrossRegionListFailure(state: CrossRegionListState, authoritativeDenial: boolean): { wasConfirmed: boolean } {
  const wasConfirmed = state.listConfirmed;
  state.listConfirmed = false;
  if (authoritativeDenial) {
    state.shares = [];
    state.loaded = true;
  }
  return { wasConfirmed };
}

export function loadedCrossRegions(states: Iterable<CrossRegionListState>): CrossRegion[] {
  return [...states].filter(state => state.loaded).map(state => state.region);
}

export function membershipConfirmedCrossRegions(states: Iterable<CrossRegionListState>): CrossRegion[] {
  return [...states].filter(state => state.loaded && state.listConfirmed).map(state => state.region);
}

export function hasUnconfirmedCrossRegionList(states: Iterable<CrossRegionListState>): boolean {
  return [...states].some(state => !state.listConfirmed);
}

export function unavailableCrossRegionShareIds(states: Iterable<CrossRegionListState>): string[] {
  return [...states].flatMap(state => state.listConfirmed ? [] : state.shares.map(share => share.shareId));
}

export function fullRegionConfirmedShareIds(
  membershipConfirmed: readonly CrossRegion[],
  regionShareIds: Readonly<Record<CrossRegion, Iterable<string>>>,
): ReadonlySet<string> | null {
  if (!membershipConfirmed.includes('cn') || !membershipConfirmed.includes('global')) return null;
  return new Set([...regionShareIds.cn, ...regionShareIds.global]);
}

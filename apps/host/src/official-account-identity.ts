import fs from 'node:fs';
import path from 'node:path';
import { dataOwnerStorageKey } from '../../desktop/src/main/dataOwnerPath.js';
import { officialAccountFingerprint } from '../../desktop/src/main/hook-control/accountFingerprint.js';
import { HOOK_REQUEST_LEDGER_LIMITS, isTerminalRecord } from '../../desktop/src/main/hook-control/requestLedger.js';
import {
  readAtomicFileSync, renameSyncWithRetry, stageExclusiveFileSync,
} from '../../desktop/src/main/utils/atomicWriteFile.js';
import { knownHostPackageRegion, type HostRegion } from './auth/region-policy.js';
import { HOST_PREVIEW_OFFICIAL_SETTINGS_FILE } from './official-settings-file.js';

export const OFFICIAL_IDENTITY_FILE = 'official-hook-identity.json';

export interface HostOfficialAccount {
  accountFingerprint: string;
  previousAccountFingerprint?: string;
}

export function resolveHostOfficialAccount(
  ownerId: string, admitted: boolean, region: HostRegion | null = knownHostPackageRegion(),
): HostOfficialAccount | null {
  const previousAccountFingerprint = dataOwnerStorageKey(ownerId);
  if (!admitted) return { accountFingerprint: previousAccountFingerprint };
  return region && { accountFingerprint: officialAccountFingerprint(region, ownerId), previousAccountFingerprint };
}

type Row = Record<string, unknown>;

interface AdoptionInput {
  ownerRoot: string;
  settingsFile: string;
  from: string;
  to: string;
  assertCurrent(): void;
}

const isRow = (value: unknown): value is Row => value !== null && typeof value === 'object' && !Array.isArray(value);
const time = (value: unknown) => typeof value === 'number' && Number.isFinite(value) ? value : 0;
const dictionary = (value: unknown): Row => Object.assign(Object.create(null) as Row, isRow(value) ? value : {});

function readIfPresent(file: string): string | null {
  try {
    return fs.readFileSync(file, 'utf8');
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return null;
    throw error;
  }
}

export function adoptPreviousOfficialAccount({ ownerRoot, settingsFile, from, to, assertCurrent }: AdoptionInput) {
  const read = (file: string, load = readIfPresent): Row | null => {
    assertCurrent();
    const raw = load(file);
    if (raw === null) return null;
    try {
      const value: unknown = JSON.parse(raw);
      return isRow(value) ? value : null;
    } catch (error) {
      if (error instanceof SyntaxError) return null;
      throw error;
    }
  };
  const publish = (file: string, value: unknown, indent?: number) => {
    assertCurrent();
    const staged = stageExclusiveFileSync(file, JSON.stringify(value, null, indent) + '\n', 0o600);
    try {
      renameSyncWithRetry(staged, file, true, assertCurrent);
    } catch (error) {
      fs.rmSync(staged, { force: true });
      throw error;
    }
  };
  const renamed = (connectionId: unknown) => {
    const prefix = `slack:${from}:`;
    return typeof connectionId === 'string' && connectionId.startsWith(prefix)
      ? `slack:${to}:${connectionId.slice(prefix.length)}` : null;
  };

  const progressFile = path.join(ownerRoot, OFFICIAL_IDENTITY_FILE);
  const saved = read(progressFile);
  const resumed = saved?.version === 1 && saved.from === from && saved.to === to ? saved : null;
  const conversationsAfter = resumed ? time(resumed.conversationsThrough) : -1;
  const requestsAfter = resumed ? time(resumed.requestsThrough) : -1;

  function supersededAccount(): unknown {
    const prefix = `${HOST_PREVIEW_OFFICIAL_SETTINGS_FILE}.superseded-`;
    const latest = Math.max(...fs.readdirSync(ownerRoot, { withFileTypes: true })
      .filter(entry => entry.isFile() && entry.name.startsWith(prefix) && /^\d+$/.test(entry.name.slice(prefix.length)))
      .map(entry => Number(entry.name.slice(prefix.length))));
    const accounts = Number.isFinite(latest) ? read(path.join(ownerRoot, `${prefix}${latest}`))?.accounts : undefined;
    return isRow(accounts) ? accounts[from] : undefined;
  }

  function adoptSettings(): boolean {
    const settings = read(settingsFile);
    if (settings?.version !== 2 || settings.legacyAccount !== undefined || !isRow(settings.accounts)) return false;
    if (Object.hasOwn(settings.accounts, to)) return false;
    const previous = settings.accounts[from] ?? supersededAccount();
    if (!isRow(previous)) return false;
    publish(settingsFile, { ...settings, accounts: { ...settings.accounts, [to]: previous } }, 2);
    return true;
  }

  function adoptConversations() {
    const file = path.join(ownerRoot, 'hook-bindings.json');
    const bindings = read(file);
    let through = conversationsAfter;
    let count = 0;
    for (const [connectionId, rows] of Object.entries(bindings ?? {})) {
      const target = renamed(connectionId);
      if (!target || !isRow(rows)) continue;
      const merged = dictionary(bindings![target]);
      for (const [conversation, row] of Object.entries(rows)) {
        if (!isRow(row) || typeof row.sessionId !== 'string') continue;
        const updatedAt = time(row.updatedAt);
        through = Math.max(through, updatedAt);
        const current = merged[conversation];
        if (updatedAt <= conversationsAfter || (isRow(current) && time(current.updatedAt) >= updatedAt)) continue;
        merged[conversation] = row;
        count += 1;
      }
      bindings![target] = merged;
    }
    if (count > 0) publish(file, bindings, 2);
    return { count, through };
  }

  function adoptRequests() {
    const file = path.join(ownerRoot, 'hook-request-ledger.json');
    const ledger = read(file, target => readAtomicFileSync(target, { repair: false }));
    let through = requestsAfter;
    if (ledger?.version !== 1 || !Array.isArray(ledger.entries)) return { count: 0, through };
    const entries = ledger.entries.filter(isRow).filter(isTerminalRecord);
    const previous = entries.filter(entry => renamed(entry.connectionId));
    const key = (connectionId: unknown, requestId: unknown) => JSON.stringify([connectionId, requestId]);
    const current = new Map(entries.filter(entry => !renamed(entry.connectionId))
      .map(entry => [key(entry.connectionId, entry.requestId), entry]));
    let count = 0;
    for (const entry of previous) {
      const completedAt = time(entry.completedAt);
      through = Math.max(through, completedAt);
      const connectionId = renamed(entry.connectionId);
      const id = key(connectionId, entry.requestId);
      const twin = current.get(id);
      if (twin ? twin.delivery !== 'pending' || entry.delivery !== 'sent' : completedAt <= requestsAfter) continue;
      current.set(id, twin ? { ...twin, delivery: 'sent' } : { ...entry, connectionId });
      count += 1;
    }
    if (count > 0) publish(file, { ...ledger, entries: withinLedgerLimits(previous, [...current.values()]) });
    return { count, through };
  }

  const settings = adoptSettings();
  const conversations = adoptConversations();
  const requests = adoptRequests();
  if (conversations.through > conversationsAfter || requests.through > requestsAfter) {
    publish(progressFile, {
      version: 1, from, to, conversationsThrough: conversations.through, requestsThrough: requests.through,
    }, 2);
  }
  return { settings, conversations: conversations.count, requests: requests.count };
}

function withinLedgerLimits(previous: Row[], current: Row[]): Row[] {
  const weigh = (row: Row) => Buffer.byteLength(JSON.stringify(row)) + 1 + (Array.isArray(row.media) ? row.media : [])
    .reduce<number>((sum, ref) => sum + Math.ceil(time(isRow(ref) ? ref.bytes : 0) / 3) * 4, 0);
  const weights = new Map([...previous, ...current].map(row => [row, weigh(row)]));
  let bytes = [...weights.values()].reduce((sum, weight) => sum + weight, 64);
  const dropOldest = (rows: Row[]) => {
    for (const row of [...rows].sort((a, b) => time(a.completedAt) - time(b.completedAt))) {
      if (weights.size <= HOOK_REQUEST_LEDGER_LIMITS.entries && bytes <= HOOK_REQUEST_LEDGER_LIMITS.fileBytes) return;
      if (!weights.has(row)) continue;
      bytes -= weights.get(row)!;
      weights.delete(row);
    }
  };
  dropOldest(previous);
  dropOldest(current.filter(row => row.delivery === 'sent'));
  dropOldest(current);
  return [...weights.keys()];
}

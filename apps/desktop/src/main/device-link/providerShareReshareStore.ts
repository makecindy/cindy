import { randomUUID } from 'node:crypto';

import {
  REMOTE_AGENT_RELAY_KEY_PATTERN,
  REMOTE_AGENT_RESHARE_STATES,
  type RemoteAgentReshareEntry,
  type RemoteAgentReshareResult,
  type RemoteAgentReshareState,
} from '@cindy/device-link';

import { activeOwnerScopeKey, ownerScopedUserDataPath } from '../appSessionState.js';
import { createLogger } from '../logger.js';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';

const log = createLogger('provider-share:reshare');

export interface ProviderShareResharePeer {
  shareId: string;
  memberId: string;
  deviceId: string;
}

export interface ProviderShareReshareRecord extends ProviderShareResharePeer {
  id: string;
  key: string;
  name: string;
  avatar: string | null;
  state: RemoteAgentReshareState;
  requestedAt: number;
  decidedAt?: number;
}

interface ReshareFile {
  records: ProviderShareReshareRecord[];
}

const RESHARE_STORE_MAX_BYTES = 4 * 1024 * 1024;
const ID_PATTERN = /^[A-Za-z0-9_.:-]{1,128}$/;
const RECORD_ID = /^[0-9a-f-]{36}$/;

function text(value: unknown, max: number): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  // eslint-disable-next-line no-control-regex -- 控制字符是显式拒绝目标
  return trimmed && trimmed.length <= max && !/[\u0000-\u001f\u007f]/.test(trimmed) ? trimmed : null;
}

function avatar(value: unknown): string | null {
  if (typeof value !== 'string' || !value || value.length > 2048) return null;
  try {
    return new URL(value).protocol === 'https:' ? value : null;
  } catch {
    return null;
  }
}

function normalizeRecord(raw: unknown): ProviderShareReshareRecord | null {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return null;
  const value = raw as Record<string, unknown>;
  const name = text(value.name, 128);
  if (
    typeof value.id !== 'string' || !RECORD_ID.test(value.id)
    || typeof value.shareId !== 'string' || !ID_PATTERN.test(value.shareId)
    || typeof value.memberId !== 'string' || !ID_PATTERN.test(value.memberId)
    || typeof value.deviceId !== 'string' || !ID_PATTERN.test(value.deviceId)
    || typeof value.key !== 'string' || !REMOTE_AGENT_RELAY_KEY_PATTERN.test(value.key)
    || !name
    || !(REMOTE_AGENT_RESHARE_STATES as readonly unknown[]).includes(value.state)
    || typeof value.requestedAt !== 'number' || !Number.isFinite(value.requestedAt)
  ) return null;
  return {
    id: value.id,
    shareId: value.shareId,
    memberId: value.memberId,
    deviceId: value.deviceId,
    key: value.key,
    name,
    avatar: avatar(value.avatar),
    state: value.state as RemoteAgentReshareState,
    requestedAt: value.requestedAt,
    ...(typeof value.decidedAt === 'number' && Number.isFinite(value.decidedAt) ? { decidedAt: value.decidedAt } : {}),
  };
}

export function normalizeProviderShareReshareFile(raw: unknown): ReshareFile {
  const source = (raw as Partial<ReshareFile> | null)?.records;
  if (!Array.isArray(source)) return { records: [] };
  const records: ProviderShareReshareRecord[] = [];
  const seen = new Set<string>();
  for (const entry of source) {
    const record = normalizeRecord(entry);
    if (!record) continue;
    const scope = `${providerShareReshareScopeOf(record)}\0${record.key}`;
    if (seen.has(record.id) || seen.has(scope)) continue;
    seen.add(record.id);
    seen.add(scope);
    records.push(record);
  }
  return { records };
}

export function providerShareReshareScopeOf(peer: ProviderShareResharePeer): string {
  return `${peer.shareId}\0${peer.memberId}\0${peer.deviceId}`;
}

export function sameProviderShareResharePeer(record: ProviderShareResharePeer, peer: ProviderShareResharePeer): boolean {
  return record.shareId === peer.shareId && record.memberId === peer.memberId && record.deviceId === peer.deviceId;
}

const store = createOverrideSettingsFile<ReshareFile>({
  filePath: () => ownerScopedUserDataPath('provider-share-reshare.json'),
  scopeKey: activeOwnerScopeKey,
  defaults: { records: [] },
  normalize: normalizeProviderShareReshareFile,
  log,
  label: 'provider-share-reshare',
  maxBytes: RESHARE_STORE_MAX_BYTES,
  logLoadedValue: false,
});

export function readProviderShareReshares(): ProviderShareReshareRecord[] {
  store.invalidateIfChanged();
  return store.read().records;
}

export interface ProviderShareReshareSyncResult {
  result: RemoteAgentReshareResult;
  added: ProviderShareReshareRecord[];
  droppedApproved: ProviderShareReshareRecord[];
  changed: boolean;
}

export async function syncProviderShareReshare(
  peer: ProviderShareResharePeer,
  entries: readonly RemoteAgentReshareEntry[],
  now = Date.now(),
): Promise<ProviderShareReshareSyncResult> {
  const added: ProviderShareReshareRecord[] = [];
  const droppedApproved: ProviderShareReshareRecord[] = [];
  let changed = false;
  const next = await store.updateAtomic(({ value }) => {
    const wanted = new Map(entries.map((entry) => [entry.key, entry]));
    const records: ProviderShareReshareRecord[] = [];
    for (const record of value.records) {
      if (!sameProviderShareResharePeer(record, peer)) {
        records.push(record);
        continue;
      }
      const entry = wanted.get(record.key);
      if (!entry) {
        changed = true;
        if (record.state === 'approved') droppedApproved.push(record);
        continue;
      }
      wanted.delete(record.key);
      const nextRecord = { ...record, name: entry.name, avatar: entry.avatar ?? null };
      if (nextRecord.name !== record.name || nextRecord.avatar !== record.avatar) changed = true;
      records.push(nextRecord);
    }
    for (const entry of wanted.values()) {
      const record: ProviderShareReshareRecord = {
        id: randomUUID(),
        ...peer,
        key: entry.key,
        name: entry.name,
        avatar: entry.avatar ?? null,
        state: 'pending',
        requestedAt: now,
      };
      added.push(record);
      changed = true;
      records.push(record);
    }
    return { records };
  });
  const states = new Map(next.records.filter((record) => sameProviderShareResharePeer(record, peer)).map((record) => [record.key, record.state]));
  return {
    result: {
      entries: entries.flatMap((entry) => {
        const state = states.get(entry.key);
        return state ? [{ key: entry.key, state }] : [];
      }),
    },
    added,
    droppedApproved,
    changed,
  };
}

export function isProviderShareReshareApproved(peer: ProviderShareResharePeer, key: string | undefined): boolean {
  if (!key) return false;
  return readProviderShareReshares().some((record) => sameProviderShareResharePeer(record, peer) && record.key === key && record.state === 'approved');
}

export async function decideProviderShareReshare(
  id: string,
  decision: 'approve' | 'reject',
  now = Date.now(),
  assertCurrent: () => void = () => undefined,
): Promise<{ record: ProviderShareReshareRecord; previous: RemoteAgentReshareState } | null> {
  assertCurrent();
  let changed: { record: ProviderShareReshareRecord; previous: RemoteAgentReshareState } | null = null;
  await store.updateAtomic(({ value }) => {
    assertCurrent();
    return {
      records: value.records.map((record) => {
        if (record.id !== id) return record;
        const next: ProviderShareReshareRecord = {
          ...record,
          state: decision === 'approve' ? 'approved' : 'rejected',
          decidedAt: now,
        };
        changed = { record: next, previous: record.state };
        return next;
      }),
    };
  });
  return changed;
}

export function listProviderShareReshares(): readonly ProviderShareReshareRecord[] {
  return readProviderShareReshares();
}

export async function pruneProviderShareReshares(
  match: (record: ProviderShareReshareRecord) => boolean,
): Promise<ProviderShareReshareRecord[]> {
  if (!readProviderShareReshares().some(match)) return [];
  const removed: ProviderShareReshareRecord[] = [];
  await store.updateAtomic(({ value }) => ({
    records: value.records.filter((record) => {
      if (!match(record)) return true;
      removed.push(record);
      return false;
    }),
  }));
  return removed;
}

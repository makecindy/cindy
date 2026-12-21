import type { DeviceLinkAvailabilityState } from '@/device-link/deviceLinkStateStore';
import { isScopedPeer } from '@cindy/device-link';
import { getMobileAuthOwner, isMobileAuthOwnerCurrent } from '@/auth/authOwnerGeneration';
import { File, Paths } from 'expo-file-system';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';
import { sha256 } from '@noble/hashes/sha256';
import { isRecapComputer, synchronize, type Snapshot, type Library, type Reader } from './history';
import { gunzipBase64OffThread } from '@/utils/gunzipOffThread';
import { getSelfHostedRelayRouteGeneration } from '@/device-link/selfHostedRelayRouting';

export const digest = (text: string) => bytesToHex(sha256(utf8ToBytes(text)));
export type PhoneLibrary = Library & { online: string[] };
const pending = new Map<string, Promise<PhoneLibrary>>();
let sequence = 0;
const latest = new Map<string, number>();
const store = (key: string) => new File(Paths.cache, 'usage-days-' + key + '.json');

async function cached(key: string): Promise<Snapshot[]> {
  try {
    const file = store(key);
    if (!file.exists || !file.size || file.size > 32 * 1024 * 1024) return [];
    const saved = JSON.parse(await file.text());
    if (saved?.key !== key || !Array.isArray(saved.items)) return [];
    return saved.items.filter(
      (s: Snapshot) =>
        typeof s.id === 'string' &&
        Array.isArray(s.rows) &&
        s.rows.every(
          (r) =>
            typeof r?.day === 'string' &&
            typeof r.model === 'string' &&
            Number.isSafeInteger(r.tokens) &&
            r.tokens > 0,
        ),
    );
  } catch {
    return [];
  }
}

export function refreshLibrary(
  key: string,
  generation: number,
  route: number,
  availability: DeviceLinkAvailabilityState,
  reader: Pick<Reader, 'list' | 'request'> & { device?: string; current?: () => boolean },
) {
  const auth = getMobileAuthOwner();
  const scope = JSON.stringify([key, generation, auth.generation, route, availability, reader.device]);
  const inflight = pending.get(scope);
  if (inflight && !reader.current) return inflight;
  const id = ++sequence;
  latest.set(key, id);
  const current = () =>
    (reader.current?.() ?? true) &&
    isMobileAuthOwnerCurrent(auth) && latest.get(key) === id && getSelfHostedRelayRouteGeneration() === route;
  const task = (async () => {
    const saved = await cached(key);
    const target = reader.device ? digest(reader.device) : null;
    const items = target ? saved.filter((item) => item.id === target) : saved;
    if (!current()) throw new Error('Expired');
    let result: Library;
    const peers = new Set<string>();
    async function list() {
      if (availability.status !== 'online') throw new Error('Offline');
      const roster = await reader.list();
      const devices = roster.devices.filter((d) =>
        (!reader.device || d.deviceId === reader.device) && !isScopedPeer(d.deviceId) && !d.deviceId.startsWith('share:'),
      );
      for (const d of devices) if (d.online && isRecapComputer(d)) peers.add(d.deviceId);
      return { ...roster, devices };
    }
    try {
      result = await synchronize(
        { ...reader, list, current, identity: digest, inflate: gunzipBase64OffThread },
        items,
      );
    } catch {
      if (!current()) throw new Error('Expired');
      return { snapshots: items, partial: true, online: [] };
    }
    if (!current()) throw new Error('Expired');
    const library = { ...result, online: [...peers] };
    try {
      const file = store(key);
      const snapshots = target ? [...saved.filter((item) => item.id !== target), ...result.snapshots] : result.snapshots;
      if (!snapshots.length) {
        if (file.exists) file.delete();
      } else file.write(JSON.stringify({ key, items: snapshots }));
    } catch {
      return library;
    }
    return library;
  })().finally(() => {
    if (pending.get(scope) === task) pending.delete(scope);
    if (latest.get(key) === id) latest.delete(key);
  });
  pending.set(scope, task);
  return task;
}

export function clearRecapCache() {
  latest.clear();
  pending.clear();
  try {
    for (const file of Paths.cache.list()) {
      if (file instanceof File && /^usage-days-[a-f0-9]{64}\.json$/.test(file.name)) file.delete();
    }
  } catch {
    return;
  }
}

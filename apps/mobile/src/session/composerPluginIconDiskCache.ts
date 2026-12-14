import { sha256 } from '@noble/hashes/sha256';
import { bytesToHex, utf8ToBytes } from '@noble/hashes/utils';

export const COMPOSER_ICON_REF_RE = /^[0-9a-f]{32}$/;
export const MAX_COMPOSER_KNOWN_ICONS = 512;
export const COMPOSER_ICON_DISK_MAX_REFS = 256;
export const COMPOSER_ICON_DISK_MAX_DATA_URL_CHARS = 256_000;
export const COMPOSER_ICON_DISK_MAX_TOTAL_CHARS = 4 * 1024 * 1024;
export const COMPOSER_ICON_DISK_MAX_DEVICES = 32;
const DISK_MAX_FILE_BYTES = 5 * 1024 * 1024;
const DISK_VERSION = 1;
const DISK_DIR_NAME = 'composer-plugin-icons';
const DISK_INDEX_NAME = 'index.json';
const DISK_TMP_NAME = 'index.json.tmp';
const ICON_DATA_URL_RE = /^data:image\/(?:png|jpeg|webp|gif|svg\+xml);base64,[A-Za-z0-9+/=]+$/;

export interface PersistedComposerIconEntry { dataUrl: string; lastUsedAt: number; }
export interface PersistedComposerIconCacheData { version: 1; icons: Record<string, PersistedComposerIconEntry>; deviceRefs: Record<string, string[]>; }

const loadedDiskDataByOwner = new Map<string, PersistedComposerIconCacheData>();
const diskQueuesByOwner = new Map<string, Promise<void>>();
const activeDiskTasks = new Set<Promise<void>>();
let diskClearAllEpoch = 0;
let expoFsPromise: Promise<typeof import('expo-file-system') | null> | null = null;
const emptyPersistedData = (): PersistedComposerIconCacheData => ({ version: DISK_VERSION, icons: {}, deviceRefs: {} });

async function openDiskDir(ownerKey?: string) {
  const fs = await (expoFsPromise ??= import('expo-file-system').catch(() => null));
  if (!fs?.Directory || !fs?.File || !fs?.Paths?.cache) return null;
  const root = new fs.Directory(fs.Paths.cache, DISK_DIR_NAME);
  return ownerKey ? { fs, dir: new fs.Directory(root, `owner-${bytesToHex(sha256(utf8ToBytes(ownerKey)))}`) } : { fs, dir: root };
}

export function isValidPersistedComposerIconDataUrl(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= COMPOSER_ICON_DISK_MAX_DATA_URL_CHARS && ICON_DATA_URL_RE.test(value);
}

function pruneAndDropOrphans(rawIcons: Record<string, PersistedComposerIconEntry>, deviceRefs: Record<string, string[]>): PersistedComposerIconCacheData {
  const kept: Record<string, PersistedComposerIconEntry> = {};
  let totalChars = 0; let count = 0;
  for (const [ref, entry] of Object.entries(rawIcons).sort((a, b) => b[1].lastUsedAt - a[1].lastUsedAt)) {
    if (count >= COMPOSER_ICON_DISK_MAX_REFS) break;
    if (totalChars + entry.dataUrl.length > COMPOSER_ICON_DISK_MAX_TOTAL_CHARS) continue;
    kept[ref] = entry; totalChars += entry.dataUrl.length; count += 1;
  }
  const cleanDeviceRefs: Record<string, string[]> = {};
  const referenced = new Set<string>();
  for (const [deviceId, refs] of Object.entries(deviceRefs)) {
    const clean = refs.filter((ref) => Object.hasOwn(kept, ref)).slice(0, MAX_COMPOSER_KNOWN_ICONS);
    if (clean.length > 0) { cleanDeviceRefs[deviceId] = clean; for (const ref of clean) referenced.add(ref); }
  }
  const icons: Record<string, PersistedComposerIconEntry> = {};
  for (const [ref, entry] of Object.entries(kept)) if (referenced.has(ref)) icons[ref] = entry;
  return { version: DISK_VERSION, icons, deviceRefs: cleanDeviceRefs };
}

function normalizePersistedData(raw: unknown): PersistedComposerIconCacheData {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return emptyPersistedData();
  const record = raw as { version?: unknown; icons?: unknown; deviceRefs?: unknown };
  if (record.version !== DISK_VERSION) return emptyPersistedData();
  const rawIcons: Record<string, PersistedComposerIconEntry> = {};
  if (record.icons && typeof record.icons === 'object' && !Array.isArray(record.icons)) {
    for (const [ref, entry] of Object.entries(record.icons as Record<string, unknown>)) {
      if (!COMPOSER_ICON_REF_RE.test(ref) || !entry || typeof entry !== 'object') continue;
      const item = entry as { dataUrl?: unknown; lastUsedAt?: unknown };
      if (!isValidPersistedComposerIconDataUrl(item.dataUrl)) continue;
      rawIcons[ref] = { dataUrl: item.dataUrl, lastUsedAt: typeof item.lastUsedAt === 'number' && Number.isFinite(item.lastUsedAt) ? item.lastUsedAt : 0 };
    }
  }
  const deviceRefs: Record<string, string[]> = {};
  if (record.deviceRefs && typeof record.deviceRefs === 'object' && !Array.isArray(record.deviceRefs)) {
    for (const [deviceId, refs] of Object.entries(record.deviceRefs as Record<string, unknown>).slice(0, COMPOSER_ICON_DISK_MAX_DEVICES)) {
      const trimmed = deviceId.trim();
      if (!trimmed || trimmed.length > 200 || !Array.isArray(refs)) continue;
      const clean = [...new Set(refs.filter((ref): ref is string => typeof ref === 'string' && COMPOSER_ICON_REF_RE.test(ref)))];
      if (clean.length > 0) deviceRefs[trimmed] = clean;
    }
  }
  return pruneAndDropOrphans(rawIcons, deviceRefs);
}

async function writeDiskText(ownerKey: string, text: string): Promise<boolean> {
  try {
    const opened = await openDiskDir(ownerKey);
    if (!opened) return false;
    opened.dir.create({ intermediates: true, idempotent: true });
    const tmp = new opened.fs.File(opened.dir, DISK_TMP_NAME);
    try { tmp.writeSync(text); tmp.moveSync(new opened.fs.File(opened.dir, DISK_INDEX_NAME), { overwrite: true }); return true; }
    catch { try { if (tmp.exists) tmp.delete(); } catch {} return false; }
  } catch { return false; }
}

async function deleteDiskDir(ownerKey?: string): Promise<boolean> {
  try { const opened = await openDiskDir(ownerKey); if (!opened) return false; if (opened.dir.exists) opened.dir.delete(); return true; }
  catch { return false; }
}

function trackDiskTask<T>(ownerKey: string, runner: () => Promise<T>): Promise<T> {
  const task = (diskQueuesByOwner.get(ownerKey) ?? Promise.resolve()).catch(() => undefined).then(runner);
  const settled = task.then(() => undefined, () => undefined);
  diskQueuesByOwner.set(ownerKey, settled); activeDiskTasks.add(settled);
  void settled.finally(() => { if (diskQueuesByOwner.get(ownerKey) === settled) diskQueuesByOwner.delete(ownerKey); activeDiskTasks.delete(settled); });
  return task;
}

async function loadOwnerDiskData(ownerKey: string): Promise<PersistedComposerIconCacheData> {
  const startEpoch = diskClearAllEpoch;
  const existing = loadedDiskDataByOwner.get(ownerKey);
  if (existing) return existing;
  let data = emptyPersistedData();
  try {
    const opened = await openDiskDir(ownerKey);
    const file = opened ? new opened.fs.File(opened.dir, DISK_INDEX_NAME) : null;
    if (file?.exists && (file.size ?? 0) <= DISK_MAX_FILE_BYTES) {
      const text = await file.text();
      if (text) data = normalizePersistedData(JSON.parse(text));
    }
  } catch {}
  if (diskClearAllEpoch !== startEpoch) return emptyPersistedData();
  loadedDiskDataByOwner.set(ownerKey, data);
  return data;
}

export const getComposerIconDiskClearAllEpoch = () => diskClearAllEpoch;
export const resetLoadedComposerIconDiskCache = () => { loadedDiskDataByOwner.clear(); };
export const readOwnerComposerIconsFromDisk = (ownerKey: string) => trackDiskTask(ownerKey, () => loadOwnerDiskData(ownerKey));
export function enqueueDeleteComposerIconOwnerFromDisk(ownerKey: string): void {
  loadedDiskDataByOwner.delete(ownerKey);
  void trackDiskTask(ownerKey, async () => { loadedDiskDataByOwner.delete(ownerKey); await deleteDiskDir(ownerKey); });
}

export function enqueueEvictComposerIconDeviceFromDisk(ownerKey: string, deviceId: string): void {
  const trimmed = deviceId.trim();
  if (!trimmed) return;
  const startEpoch = diskClearAllEpoch;
  void trackDiskTask(ownerKey, async () => {
    if (diskClearAllEpoch !== startEpoch) return;
    const current = await loadOwnerDiskData(ownerKey);
    if (diskClearAllEpoch !== startEpoch || !Object.hasOwn(current.deviceRefs, trimmed)) return;
    const nextDeviceRefs = { ...current.deviceRefs }; delete nextDeviceRefs[trimmed];
    const next = pruneAndDropOrphans(current.icons, nextDeviceRefs);
    const ok = Object.keys(next.deviceRefs).length === 0 ? await deleteDiskDir(ownerKey) : await writeDiskText(ownerKey, JSON.stringify(next));
    if (ok && diskClearAllEpoch === startEpoch) loadedDiskDataByOwner.set(ownerKey, next); else loadedDiskDataByOwner.delete(ownerKey);
  });
}

export function enqueuePersistComposerIconsToDisk(params: {
  ownerKey: string; deviceId: string; refs: readonly string[]; newIcons: Readonly<Record<string, string>>; isStillValid: () => boolean;
}): void {
  const trimmedDeviceId = params.deviceId.trim();
  if (!params.ownerKey || !trimmedDeviceId || trimmedDeviceId.length > 200) return;
  const validRefs = [...new Set(params.refs.filter((ref) => COMPOSER_ICON_REF_RE.test(ref)))].slice(0, MAX_COMPOSER_KNOWN_ICONS);
  const validNewIcons: Record<string, string> = {};
  for (const [ref, dataUrl] of Object.entries(params.newIcons)) {
    if (COMPOSER_ICON_REF_RE.test(ref) && isValidPersistedComposerIconDataUrl(dataUrl)) validNewIcons[ref] = dataUrl;
  }
  if (validRefs.length === 0 && Object.keys(validNewIcons).length === 0) return;
  const startEpoch = diskClearAllEpoch;
  void trackDiskTask(params.ownerKey, async () => {
    if (diskClearAllEpoch !== startEpoch || !params.isStillValid()) return;
    const current = await loadOwnerDiskData(params.ownerKey);
    if (diskClearAllEpoch !== startEpoch || !params.isStillValid()) return;
    const existingRefs = current.deviceRefs[trimmedDeviceId] ?? [];
    const existingSet = new Set(existingRefs);
    const hasNewIcon = Object.entries(validNewIcons).some(([ref, url]) => current.icons[ref]?.dataUrl !== url);
    const hasNewRef = validRefs.some((ref) => !existingSet.has(ref) && (Object.hasOwn(current.icons, ref) || Object.hasOwn(validNewIcons, ref)));
    if (!hasNewIcon && !hasNewRef) return;
    const now = Date.now();
    const nextIcons: Record<string, PersistedComposerIconEntry> = { ...current.icons };
    for (const [ref, dataUrl] of Object.entries(validNewIcons)) nextIcons[ref] = { dataUrl, lastUsedAt: now };
    for (const ref of validRefs) if (nextIcons[ref]) nextIcons[ref] = { ...nextIcons[ref]!, lastUsedAt: now };
    const nextDeviceRefs: Record<string, string[]> = { ...current.deviceRefs };
    delete nextDeviceRefs[trimmedDeviceId];
    nextDeviceRefs[trimmedDeviceId] = [...new Set([...validRefs, ...existingRefs])].slice(0, MAX_COMPOSER_KNOWN_ICONS);
    const deviceKeys = Object.keys(nextDeviceRefs);
    if (deviceKeys.length > COMPOSER_ICON_DISK_MAX_DEVICES) {
      for (const oldKey of deviceKeys.slice(0, deviceKeys.length - COMPOSER_ICON_DISK_MAX_DEVICES)) if (oldKey !== trimmedDeviceId) delete nextDeviceRefs[oldKey];
    }
    const next = pruneAndDropOrphans(nextIcons, nextDeviceRefs);
    const ok = await writeDiskText(params.ownerKey, JSON.stringify(next));
    if (ok && diskClearAllEpoch === startEpoch && params.isStillValid()) loadedDiskDataByOwner.set(params.ownerKey, next); else loadedDiskDataByOwner.delete(params.ownerKey);
  });
}

export async function clearComposerPluginIconDiskCache(): Promise<void> {
  diskClearAllEpoch += 1; loadedDiskDataByOwner.clear();
  while (activeDiskTasks.size > 0) await Promise.all([...activeDiskTasks]);
  loadedDiskDataByOwner.clear(); await deleteDiskDir();
}
export async function flushComposerPluginIconDiskCacheForTests(): Promise<void> {
  while (activeDiskTasks.size > 0) await Promise.all([...activeDiskTasks]);
}

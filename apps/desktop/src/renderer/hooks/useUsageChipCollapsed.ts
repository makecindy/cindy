import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'usageChip.collapsed';
const CHANGE_EVENT = 'usage-chip-collapsed-changed';

interface PreferenceRevision {
  t: number;
  w: string;
  c: number;
}

interface PersistedPreferenceRecord {
  value: boolean;
  revision: PreferenceRevision;
}

const WINDOW_ID = Math.random().toString(36).slice(2);
let memoryPreference: boolean | null = null;
let canPersistPreference = true;
let revCounter = 0;
let revDurable = true;
let latestChoice: PreferenceRevision | null = null;
let latestValue: boolean | null = null;

function parseRevision(raw: unknown): PreferenceRevision | null {
  if (typeof raw === 'string') {
    const match = /^(\d+)-([0-9a-z]+)-(\d+)$/.exec(raw);
    return match ? { t: Number(match[1]), w: match[2], c: Number(match[3]) } : null;
  }
  if (
    typeof raw === 'object'
    && raw !== null
    && typeof (raw as PreferenceRevision).t === 'number'
    && typeof (raw as PreferenceRevision).w === 'string'
    && typeof (raw as PreferenceRevision).c === 'number'
  ) {
    return raw as PreferenceRevision;
  }
  return null;
}

function compareRevisions(a: PreferenceRevision, b: PreferenceRevision): number {
  return a.t - b.t
    || (a.w < b.w ? -1 : a.w > b.w ? 1 : 0)
    || a.c - b.c;
}

function parseRecord(raw: string | null): PersistedPreferenceRecord | null {
  if (raw === null) return null;
  try {
    const parsed: unknown = JSON.parse(raw);
    if (typeof parsed !== 'object' || parsed === null) return null;
    const value = (parsed as { value?: unknown }).value;
    const revision = parseRevision((parsed as { revision?: unknown }).revision);
    if (typeof value !== 'boolean' || revision === null) return null;
    return { value, revision };
  } catch {
    return null;
  }
}

function encodeRecord(value: boolean, revision: PreferenceRevision): string {
  return JSON.stringify({ value, revision });
}

function readPersistedRecord(): PersistedPreferenceRecord | null {
  try {
    return parseRecord(localStorage.getItem(STORAGE_KEY));
  } catch {
    return null;
  }
}

function refreshDurableChoice(): void {
  const durable = readPersistedRecord();
  const durableRevision = durable?.revision ?? null;
  if (durableRevision === null) return;
  const before = latestChoice;
  noteAdopted(durableRevision);
  if (latestChoice !== before) {
    revDurable = true;
    latestValue = durable!.value;
  }
}

function nextLocalRevision(): PreferenceRevision {
  refreshDurableChoice();
  revCounter += 1;
  const now = Date.now();
  const behind = latestChoice !== null && latestChoice.t >= now;
  const bump = behind && latestChoice!.w !== WINDOW_ID;
  return { t: behind ? latestChoice!.t + (bump ? 1 : 0) : now, w: WINDOW_ID, c: revCounter };
}

function shouldAdoptExternal(revision: PreferenceRevision | null): boolean {
  if (latestChoice === null) return true;
  if (revision === null) return false;
  return compareRevisions(revision, latestChoice) > 0;
}

function noteAdopted(revision: PreferenceRevision | null): void {
  if (revision !== null && (latestChoice === null || compareRevisions(revision, latestChoice) > 0)) {
    latestChoice = revision;
  }
}

function syncRevDurable(revision: PreferenceRevision): void {
  const record = readPersistedRecord();
  revDurable = record !== null && compareRevisions(record.revision, revision) === 0;
}

function repairDurableRecord(): void {
  if (!canPersistPreference) return;
  if (latestChoice === null || latestValue === null) return;
  try {
    const disk = readPersistedRecord();
    if (disk === null) return;
    const order = compareRevisions(disk.revision, latestChoice);
    if (order === 0) {
      revDurable = true;
      return;
    }
    if (order > 0) return;
    localStorage.setItem(STORAGE_KEY, encodeRecord(latestValue, latestChoice));
    revDurable = true;
  } catch {
    revDurable = false;
  }
}

export function getUsageChipCollapsed(): boolean {
  if (!canPersistPreference) return memoryPreference ?? true;
  try {
    const raw = localStorage.getItem(STORAGE_KEY);
    if (raw === null) return latestValue ?? true;
    const record = parseRecord(raw);
    if (record === null) return raw !== 'false';
    if (
      latestValue !== null
      && latestChoice !== null
      && compareRevisions(record.revision, latestChoice) < 0
    ) {
      return latestValue;
    }
    return record.value;
  } catch {
    return memoryPreference ?? true;
  }
}

export function __resetUsageChipCollapsedForTests(): void {
  memoryPreference = null;
  canPersistPreference = true;
  latestChoice = null;
  latestValue = null;
  revDurable = true;
}

function adoptExternalPreferenceWrite(): void {
  memoryPreference = null;
  canPersistPreference = true;
}

type MemorySnapshotReply =
  | { type: 'memory'; value: boolean; revision: PreferenceRevision }
  | { type: 'persisted'; value: boolean; revision: PreferenceRevision };

function buildMemorySnapshotReply(): MemorySnapshotReply | null {
  if (latestChoice === null) return null;
  if (!canPersistPreference) {
    if (memoryPreference === null) return null;
    return { type: 'memory', value: memoryPreference, revision: latestChoice };
  }
  if (!revDurable) {
    return { type: 'persisted', value: getUsageChipCollapsed(), revision: latestChoice };
  }
  return null;
}

function handleExternalSignal(data: unknown): void {
  if (data === 'persisted') {
    if (!shouldAdoptExternal(null)) return;
    adoptExternalPreferenceWrite();
    window.dispatchEvent(new Event(CHANGE_EVENT));
    return;
  }
  if (typeof data !== 'object' || data === null) return;
  const type = (data as { type?: unknown }).type;
  if (type === 'snapshot-request') {
    const reply = buildMemorySnapshotReply();
    if (reply !== null) preferenceChannel?.postMessage(reply);
    return;
  }
  const revision = parseRevision((data as { revision?: unknown }).revision);
  const value = (data as { value?: unknown }).value;
  if (type === 'persisted') {
    if (revision === null) return;
    if (!shouldAdoptExternal(revision)) {
      if (latestChoice !== null && compareRevisions(revision, latestChoice) === 0) {
        syncRevDurable(revision);
        repairDurableRecord();
        return;
      }
      revDurable = false;
      repairDurableRecord();
      return;
    }
    noteAdopted(revision);
    latestValue = typeof value === 'boolean' ? value : null;
    syncRevDurable(revision);
    adoptExternalPreferenceWrite();
    repairDurableRecord();
    window.dispatchEvent(
      typeof value === 'boolean'
        ? new CustomEvent<boolean>(CHANGE_EVENT, { detail: value })
        : new Event(CHANGE_EVENT),
    );
    return;
  }
  if (type === 'memory' && typeof value === 'boolean') {
    if (!shouldAdoptExternal(revision)) return;
    noteAdopted(revision);
    revDurable = false;
    canPersistPreference = false;
    memoryPreference = value;
    window.dispatchEvent(new CustomEvent<boolean>(CHANGE_EVENT, { detail: value }));
  }
}

function consumeExternalStorageEvent(event: StorageEvent): boolean {
  if (event.key === STORAGE_KEY) {
    const record = event.newValue === null ? null : parseRecord(event.newValue);
    const revision = record?.revision ?? null;
    if (!shouldAdoptExternal(revision)) {
      if (revision !== null && latestChoice !== null && compareRevisions(revision, latestChoice) === 0) {
        return true;
      }
      if (revision !== null && latestChoice !== null) {
        revDurable = false;
        repairDurableRecord();
      }
      return false;
    }
    noteAdopted(revision);
    adoptExternalPreferenceWrite();
    if (revision !== null) {
      latestValue = record!.value;
      syncRevDurable(revision);
      repairDurableRecord();
    }
    return true;
  }
  if (event.key !== null) return false;
  adoptExternalPreferenceWrite();
  return true;
}

let preferenceChannel: BroadcastChannel | null = null;
if (typeof window !== 'undefined') {
  const seeded = readPersistedRecord();
  if (seeded !== null) {
    latestChoice = seeded.revision;
    latestValue = seeded.value;
    revDurable = true;
  }
  try {
    if (typeof window.BroadcastChannel === 'function') {
      preferenceChannel = new window.BroadcastChannel('usage-chip-collapsed');
      preferenceChannel.addEventListener('message', (event: MessageEvent) => {
        handleExternalSignal(event.data);
      });
      try {
        preferenceChannel.postMessage({ type: 'snapshot-request' });
      } catch {
      }
    }
  } catch {
  }
  window.addEventListener('storage', (event: StorageEvent) => {
    consumeExternalStorageEvent(event);
  });
}

export function __receiveExternalPreferenceSignalForTests(data: unknown): void {
  handleExternalSignal(data);
}

export function __snapshotReplyForTests(): MemorySnapshotReply | null {
  return buildMemorySnapshotReply();
}

export function useUsageChipCollapsed() {
  const [collapsed, setCollapsedState] = useState(getUsageChipCollapsed);

  const setCollapsed = useCallback((next: boolean) => {
    setCollapsedState(next);
    const revision = nextLocalRevision();
    latestChoice = revision;
    latestValue = next;
    let durableWrite = true;
    try {
      localStorage.setItem(STORAGE_KEY, encodeRecord(next, revision));
      canPersistPreference = true;
      memoryPreference = null;
    } catch {
      durableWrite = false;
      canPersistPreference = false;
      memoryPreference = next;
    }
    revDurable = durableWrite;
    try {
      if (durableWrite) {
        preferenceChannel?.postMessage({ type: 'persisted', value: next, revision });
      } else {
        preferenceChannel?.postMessage({ type: 'memory', value: next, revision });
      }
    } catch {
    }
    window.dispatchEvent(new CustomEvent<boolean>(CHANGE_EVENT, { detail: next }));
  }, []);

  useEffect(() => {
    const sync = () => {
      setCollapsedState(getUsageChipCollapsed());
    };
    const onChange = (event: Event) => {
      if (event instanceof CustomEvent && typeof event.detail === 'boolean') {
        setCollapsedState(event.detail);
      } else {
        sync();
      }
    };
    const onStorage = (event: StorageEvent) => {
      if (!consumeExternalStorageEvent(event)) return;
      sync();
    };
    window.addEventListener('storage', onStorage);
    window.addEventListener(CHANGE_EVENT, onChange);
    sync();
    return () => {
      window.removeEventListener('storage', onStorage);
      window.removeEventListener(CHANGE_EVENT, onChange);
    };
  }, []);

  return { collapsed, setCollapsed };
}

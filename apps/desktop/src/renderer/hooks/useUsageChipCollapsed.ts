import { useCallback, useEffect, useState } from 'react';

const STORAGE_KEY = 'usageChip.collapsed';
const STORAGE_REV_KEY = 'usageChip.collapsed.rev';
const CHANGE_EVENT = 'usage-chip-collapsed-changed';

interface PreferenceRevision {
  t: number;
  w: string;
  c: number;
}

const WINDOW_ID = Math.random().toString(36).slice(2);
let memoryPreference: boolean | null = null;
let canPersistPreference = true;
let revCounter = 0;
let revDurable = true;
let latestChoice: PreferenceRevision | null = null;

function encodeRevision(revision: PreferenceRevision): string {
  return `${revision.t}-${revision.w}-${revision.c}`;
}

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

function refreshDurableChoice(): void {
  try {
    const durable = parseRevision(localStorage.getItem(STORAGE_REV_KEY));
    if (durable === null) return;
    const before = latestChoice;
    noteAdopted(durable);
    if (latestChoice !== before) revDurable = true;
  } catch {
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
  try {
    revDurable = localStorage.getItem(STORAGE_REV_KEY) === encodeRevision(revision);
  } catch {
    revDurable = false;
  }
}

export function getUsageChipCollapsed(): boolean {
  if (!canPersistPreference) return memoryPreference ?? true;
  try {
    return localStorage.getItem(STORAGE_KEY) !== 'false';
  } catch {
    return memoryPreference ?? true;
  }
}

export function __resetUsageChipCollapsedForTests(): void {
  memoryPreference = null;
  canPersistPreference = true;
  latestChoice = null;
  revDurable = true;
}

function adoptExternalPreferenceWrite(): void {
  memoryPreference = null;
  canPersistPreference = true;
}

type MemorySnapshotReply =
  | { type: 'memory'; value: boolean; revision: PreferenceRevision }
  | { type: 'persisted'; revision: PreferenceRevision };

function buildMemorySnapshotReply(): MemorySnapshotReply | null {
  if (latestChoice === null) return null;
  if (!canPersistPreference) {
    if (memoryPreference === null) return null;
    return { type: 'memory', value: memoryPreference, revision: latestChoice };
  }
  if (!revDurable) return { type: 'persisted', revision: latestChoice };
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
  if (type === 'persisted') {
    if (revision === null || !shouldAdoptExternal(revision)) return;
    noteAdopted(revision);
    syncRevDurable(revision);
    adoptExternalPreferenceWrite();
    window.dispatchEvent(new Event(CHANGE_EVENT));
    return;
  }
  if (type === 'memory' && typeof (data as { value?: unknown }).value === 'boolean') {
    if (!shouldAdoptExternal(revision)) return;
    noteAdopted(revision);
    revDurable = false;
    canPersistPreference = false;
    memoryPreference = (data as { value: boolean }).value;
    window.dispatchEvent(new CustomEvent<boolean>(CHANGE_EVENT, { detail: (data as { value: boolean }).value }));
  }
}

function consumeExternalStorageEvent(event: StorageEvent): boolean {
  if (event.key === STORAGE_REV_KEY) {
    const revision = parseRevision(event.newValue);
    if (!shouldAdoptExternal(revision)) {
      if (
        revision !== null
        && latestChoice !== null
        && compareRevisions(revision, latestChoice) === 0
      ) {
        return true;
      }
      return false;
    }
    noteAdopted(revision);
    revDurable = true;
    adoptExternalPreferenceWrite();
    return true;
  }
  if (event.key === STORAGE_KEY) {
    if (!shouldAdoptExternal(null)) return false;
    adoptExternalPreferenceWrite();
    return true;
  }
  if (event.key !== null) return false;
  adoptExternalPreferenceWrite();
  return true;
}

let preferenceChannel: BroadcastChannel | null = null;
if (typeof window !== 'undefined') {
  try {
    const seeded = parseRevision(localStorage.getItem(STORAGE_REV_KEY));
    if (seeded !== null) {
      latestChoice = seeded;
      revDurable = true;
    }
  } catch {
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
    try {
      localStorage.setItem(STORAGE_KEY, String(next));
      canPersistPreference = true;
      memoryPreference = null;
    } catch {
      canPersistPreference = false;
      memoryPreference = next;
    }
    if (canPersistPreference) {
      try {
        localStorage.setItem(STORAGE_REV_KEY, encodeRevision(revision));
        revDurable = true;
      } catch {
        revDurable = false;
      }
      try {
        preferenceChannel?.postMessage({ type: 'persisted', revision });
      } catch {
      }
    } else {
      try {
        preferenceChannel?.postMessage({ type: 'memory', value: next, revision });
      } catch {
      }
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

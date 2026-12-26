import { MAX_FRAME_BYTES } from '@cindy/device-link';
import type {
  MobileVoiceDictionaryMutateRequest,
  MobileVoiceDictionaryMutateResult,
  MobileVoiceDictionarySnapshotResult,
} from '@cindy/maker-shared/device-link-contract';
import { isCindyApp } from '@cindy/maker-shared/device-list';
import {
  buildStateVersionVector,
  dictionaryTermKey,
  type VoiceDictionarySyncState,
} from '@cindy/voice-input-core';

import {
  MAX_VOICE_INPUT_DICTIONARY_ALIASES,
  MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS,
} from '../../shared/voiceInputData.js';
import { isDesktopPlatform } from '../device-link/controllerPlatform.js';
import { createLogger } from '../logger.js';
import { voiceDictionarySyncStore } from './VoiceDictionarySyncStore.js';
import { voiceInputDataStore } from './VoiceInputDataStore.js';

export { isDesktopPlatform };

const log = createLogger('voice-input:dictionary-sync-driver');

export const DL_VOICE_DICTIONARY_SYNC_CHANNEL = 'device-link:voice:dictionary:sync-state';

const BROADCAST_DEBOUNCE_MS = 8_000;
const BROADCAST_INTERVAL_MS = 30 * 60 * 1000;
const MAX_STATE_FRAME_BYTES = Math.floor(MAX_FRAME_BYTES * 0.9);

export interface DictionarySyncFramePayload {
  frameVersion: 1;
  state: VoiceDictionarySyncState;
  requestReply?: boolean;
}

export interface DictionarySyncTransport {
  sendState(deviceId: string, payload: DictionarySyncFramePayload): void;
  listOnlineDesktopDevices(): string[];
  sendMobileSnapshot(deviceId: string, payload: MobileVoiceDictionarySnapshotResult): void;
  listOnlineMobileDevices(): string[];
}

let transport: DictionarySyncTransport | null = null;
let debounceTimer: NodeJS.Timeout | null = null;
let intervalTimer: NodeJS.Timeout | null = null;
let lastEmittedAt = 0;

export function shouldExchangeDictionaryWith(device: {
  online: boolean;
  platform: string | undefined | null;
  app?: string;
  revoked: boolean;
}): boolean {
  return device.online && !device.revoked && isCindyApp(device.app) && isDesktopPlatform(device.platform);
}

export function initVoiceDictionarySync(next: DictionarySyncTransport): void {
  transport = next;
  if (intervalTimer) clearInterval(intervalTimer);
  intervalTimer = setInterval(() => broadcastToAllPeers('interval'), BROADCAST_INTERVAL_MS);
  intervalTimer.unref?.();
}

export function stopVoiceDictionarySync(): void {
  transport = null;
  if (debounceTimer) clearTimeout(debounceTimer);
  if (intervalTimer) clearInterval(intervalTimer);
  debounceTimer = null;
  intervalTimer = null;
  lastEmittedAt = 0;
}

export function handleDesktopPeerOnline(deviceId: string): void {
  if (!isSyncEnabled()) return;
  sendStateTo(deviceId, 'peer-online', { requestReply: true });
}

export function handleMobilePeerOnline(deviceId: string): void {
  sendMobileSnapshotTo(deviceId, 'mobile-online');
}

export function broadcastDictionaryNow(): void {
  if (debounceTimer) {
    clearTimeout(debounceTimer);
    debounceTimer = null;
  }
  broadcastMobileSnapshots('sync-setting-changed');
  broadcastToAllPeers('sync-enabled', { requestReply: true });
}

export function notifyLocalDictionaryChanged(): void {
  if (!isSyncEnabled()) return;
  if (debounceTimer) clearTimeout(debounceTimer);
  debounceTimer = setTimeout(() => {
    debounceTimer = null;
    broadcastToAllPeers('local-change');
    broadcastMobileSnapshots('local-change');
  }, BROADCAST_DEBOUNCE_MS);
  debounceTimer.unref?.();
}

export function handleIncomingDictionaryState(src: string, payload: unknown): void {
  if (!isSyncEnabled()) return;
  const frame = payload as Partial<DictionarySyncFramePayload> | undefined;
  if (!frame || frame.frameVersion !== 1 || !frame.state) return;

  let changed = false;
  try {
    changed = voiceInputDataStore.mergeRemoteDictionaryState(frame.state);
  } catch (error) {
    log.warn('merging remote dictionary state failed', {
      error: error instanceof Error ? error.message : String(error),
    });
    return;
  }
  if (changed || frame.requestReply === true) {
    if (changed) log.info(`merged dictionary state from ${src.slice(0, 8)}`);
    sendStateTo(src, changed ? 'merge-reply' : 'reply-requested');
  }
}

export function readDictionaryProjectionForMobile(): {
  entries: Array<{
    text: string;
    frequency: number;
    aliases: Array<{ text: string; count: number }>;
  }>;
  stateVector?: Record<string, string>;
} {
  if (!voiceInputDataStore.isDataAvailable()) throw new Error('voice input data is unavailable');
  const vector = buildStateVersionVector(voiceDictionarySyncStore.getState());
  const stateVector = Object.keys(vector).length > 0 ? vector : undefined;
  if (!isSyncEnabled()) {
    return stateVector ? { entries: [], stateVector } : { entries: [] };
  }
  const entries = voiceDictionarySyncStore.materialize().entries.map((entry) => ({
    text: entry.text,
    frequency: entry.frequency,
    aliases: entry.aliases.map((alias) => ({ text: alias.text, count: alias.count })),
  }));
  return stateVector ? { entries, stateVector } : { entries };
}

function broadcastMobileSnapshots(reason: string): void {
  if (!transport) return;
  const peers = transport.listOnlineMobileDevices();
  if (peers.length === 0) return;
  const payload = buildMobileSnapshot();
  if (!payload) return;
  for (const deviceId of peers) sendMobileSnapshotTo(deviceId, reason, payload);
}

function sendMobileSnapshotTo(
  deviceId: string,
  reason: string,
  payload?: MobileVoiceDictionarySnapshotResult | null,
): void {
  if (!transport) return;
  const snapshot = payload === undefined ? buildMobileSnapshot() : payload;
  if (!snapshot) return;
  try {
    transport.sendMobileSnapshot(deviceId, snapshot);
  } catch (error) {
    log.warn(`mobile dictionary snapshot push failed (${reason}) to ${deviceId.slice(0, 8)}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

export function buildMobileDictionarySnapshot(): MobileVoiceDictionarySnapshotResult {
  lastEmittedAt = Math.max(Date.now(), lastEmittedAt + 1);
  return {
    ok: true,
    emittedAt: lastEmittedAt,
    ...readDictionaryProjectionForMobile(),
  };
}

function normalizeMobileMutateTerm(value: unknown): string {
  if (typeof value !== 'string') return '';
  return value.trim().slice(0, MAX_VOICE_INPUT_DICTIONARY_ENTRY_CHARS).trim();
}

function normalizeMobileMutateAliases(raw: unknown, primaryKey: string): string[] {
  if (!Array.isArray(raw)) return [];
  const seen = new Set<string>([primaryKey]);
  const aliases: string[] = [];
  for (const item of raw) {
    const cleaned = normalizeMobileMutateTerm(item);
    const key = dictionaryTermKey(cleaned);
    if (!cleaned || !key || seen.has(key)) continue;
    seen.add(key);
    aliases.push(cleaned);
    if (aliases.length >= MAX_VOICE_INPUT_DICTIONARY_ALIASES) break;
  }
  return aliases;
}

export function mutateMobileDictionary(raw: unknown): MobileVoiceDictionaryMutateResult {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) {
    return { ok: false, error: 'Invalid dictionary mutation payload.' };
  }
  const req = raw as Partial<MobileVoiceDictionaryMutateRequest>;
  if (req.action === 'add') {
    const text = normalizeMobileMutateTerm(req.text);
    const key = dictionaryTermKey(text);
    if (!text || !key) {
      return { ok: false, error: 'Dictionary term cannot be empty.' };
    }
    const aliases = normalizeMobileMutateAliases(req.aliases, key);
    voiceInputDataStore.importManualDictionaryEntries([{ text, aliases }]);
    return { ok: true, snapshot: buildMobileDictionarySnapshot() };
  }

  if (req.action === 'edit') {
    const originalText = normalizeMobileMutateTerm(req.originalText);
    const originalKey = dictionaryTermKey(originalText);
    const nextText = normalizeMobileMutateTerm(req.text);
    const nextKey = dictionaryTermKey(nextText);
    if (!originalKey || !nextText || !nextKey) {
      return { ok: false, error: 'Dictionary term cannot be empty.' };
    }
    const existing = voiceInputDataStore
      .getSettings()
      .dictionaryEntries.find((entry) => dictionaryTermKey(entry.text) === originalKey);
    if (!existing) {
      return { ok: false, error: 'Dictionary entry not found.' };
    }
    const aliases = normalizeMobileMutateAliases(req.aliases, nextKey);
    voiceInputDataStore.editDictionaryEntry(existing.id, nextText, aliases);
    return { ok: true, snapshot: buildMobileDictionarySnapshot() };
  }

  if (req.action === 'delete') {
    const text = normalizeMobileMutateTerm(req.text);
    const key = dictionaryTermKey(text);
    if (!key) {
      return { ok: false, error: 'Dictionary term cannot be empty.' };
    }
    const existing = voiceInputDataStore
      .getSettings()
      .dictionaryEntries.find((entry) => dictionaryTermKey(entry.text) === key);
    if (existing) {
      voiceInputDataStore.deleteDictionaryEntries([existing.id]);
    }
    return { ok: true, snapshot: buildMobileDictionarySnapshot() };
  }

  return { ok: false, error: 'Unsupported dictionary mutation action.' };
}

function buildMobileSnapshot(): MobileVoiceDictionarySnapshotResult | null {
  if (!voiceInputDataStore.isDataAvailable()) return null;
  const payload = buildMobileDictionarySnapshot();
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes <= MAX_STATE_FRAME_BYTES) return payload;
  log.error(
    `mobile dictionary snapshot is too large to push (${bytes} bytes > ${MAX_STATE_FRAME_BYTES}); ` +
      'phones will keep their last cache until the dictionary shrinks',
  );
  return null;
}

function broadcastToAllPeers(reason: string, options?: { requestReply?: boolean }): void {
  if (!isSyncEnabled() || !transport) return;
  const peers = transport.listOnlineDesktopDevices();
  if (peers.length === 0) return;
  const payload = buildFrame(options);
  if (!payload) return;
  for (const deviceId of peers) {
    try {
      transport.sendState(deviceId, payload);
    } catch (error) {
      log.warn(`dictionary state push failed (${reason}) to ${deviceId.slice(0, 8)}`, {
        error: error instanceof Error ? error.message : String(error),
      });
    }
  }
}

function sendStateTo(deviceId: string, reason: string, options?: { requestReply?: boolean }): void {
  if (!transport) return;
  const payload = buildFrame(options);
  if (!payload) return;
  try {
    transport.sendState(deviceId, payload);
  } catch (error) {
    log.warn(`dictionary state push failed (${reason}) to ${deviceId.slice(0, 8)}`, {
      error: error instanceof Error ? error.message : String(error),
    });
  }
}

function buildFrame(options?: { requestReply?: boolean }): DictionarySyncFramePayload | null {
  const state = voiceDictionarySyncStore.getState();
  const payload: DictionarySyncFramePayload = { frameVersion: 1, state };
  if (options?.requestReply) payload.requestReply = true;
  const bytes = Buffer.byteLength(JSON.stringify(payload), 'utf8');
  if (bytes <= MAX_STATE_FRAME_BYTES) return payload;
  log.error(
    `dictionary state frame is too large to sync (${bytes} bytes > ${MAX_STATE_FRAME_BYTES}); ` +
      'peers will not receive updates until the dictionary shrinks',
  );
  return null;
}

function isSyncEnabled(): boolean {
  try {
    return voiceInputDataStore.getSettings().dictionarySyncEnabled;
  } catch {
    return false;
  }
}

export const __testing = {
  reset(): void {
    stopVoiceDictionarySync();
  },
  flushDebounce(): void {
    if (!debounceTimer) return;
    clearTimeout(debounceTimer);
    debounceTimer = null;
    broadcastToAllPeers('test-flush');
    broadcastMobileSnapshots('test-flush');
  },
};

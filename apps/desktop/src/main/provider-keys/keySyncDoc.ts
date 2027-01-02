import { createHash, randomBytes, timingSafeEqual } from 'node:crypto';
import { isProviderDeviceId, isProviderEntryKey } from '@cindy/model-providers/provider-use';
import type { CustomProviderConfig } from '@cindy/model-providers';
import {
  decryptDeviceSyncBytes,
  encryptDeviceSyncBytes,
  generateDeviceSyncIdentity,
  isValidDeviceSyncPublicKey,
  publicKeyFromPrivate,
} from '../device-sync-keys/crypto.js';

export const PROVIDER_KEY_SYNC_KEY = 'providers.keys.v1';
export const PROVIDER_KEY_SYNC_MAX_BOX = 1_400_000;
export const PROVIDER_KEY_SYNC_PULL_BATCH = 8;
const MAX_MEMBERS = 64;
const MAX_ENTRIES = 256;
const CODE_LABEL = 'cindy:provider-keys:approve:v1';
const COMMIT_LABEL = 'cindy:provider-keys:commit:v1';
const NONCE_BYTES = 32;
const ID_PATTERN = /^[a-f0-9-]{36}$/;
const MAX_KEY_LENGTH = 16_384;
const MAX_RUNTIMES = 8;

export interface KeyStamp {
  at: number;
  by: string;
}

export interface KeySyncDoc {
  on: boolean;
  members: Map<string, { on: boolean; at: number }>;
  entries: Map<string, KeyStamp>;
  excluded: Set<string>;
}

export interface KeySyncPeer {
  publicKey: string;
  at: number;
}

export interface KeySyncEntryState extends KeyStamp {
  digest: string;
  own?: true;
  gone?: 'left' | 'off';
}

export interface KeySyncVault {
  publicKey: string;
  privateKey: string;
  peers: Map<string, KeySyncPeer>;
  entries: Map<string, KeySyncEntryState>;
}

export interface KeySyncPayload {
  config: CustomProviderConfig;
  keys: Record<string, string>;
}

export interface KeySyncItem extends KeySyncPayload, KeyStamp {
  entryKey: string;
}

export type KeySyncRequest =
  | { v: 1; action: 'hello'; publicKey: string; commit: string }
  | { v: 1; action: 'reveal'; id: string; nonce: string }
  | { v: 1; action: 'pull' | 'offer' | 'give'; id: string; box: string };

export class KeySyncError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'KeySyncError';
  }
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isTime(value: unknown): value is number {
  return Number.isSafeInteger(value) && (value as number) > 0;
}

function stampOf(value: unknown): KeyStamp | null {
  return isRecord(value) && isTime(value.at) && isProviderDeviceId(value.by) ? { at: value.at, by: value.by } : null;
}

export function parseKeyStamps(raw: unknown): Map<string, KeyStamp> {
  const stamps = new Map<string, KeyStamp>();
  for (const [entryKey, value] of Object.entries(isRecord(raw) ? raw : {}).slice(0, MAX_ENTRIES)) {
    const stamp = stampOf(value);
    if (stamp && isSyncableKeyEntry(entryKey)) stamps.set(entryKey, stamp);
  }
  return stamps;
}

export function isNewerKeyStamp(a: KeyStamp, b: KeyStamp): boolean {
  return a.at !== b.at ? a.at > b.at : a.by > b.by;
}

export function isSyncableKeyEntry(entryKey: string): boolean {
  return isProviderEntryKey(entryKey) && /^[a-f0-9]+$/.test(entryKey);
}

export function emptyKeySyncDoc(): KeySyncDoc {
  return { on: false, members: new Map(), entries: new Map(), excluded: new Set() };
}

export function parseKeySyncDoc(raw: unknown): { status: 'ok'; value: KeySyncDoc } | { status: 'unsupported' } {
  const doc = emptyKeySyncDoc();
  if (raw === null || raw === undefined) return { status: 'ok', value: doc };
  if (!isRecord(raw) || raw.v !== 1) return { status: 'unsupported' };
  doc.on = raw.on === true;
  for (const [deviceId, member] of Object.entries(isRecord(raw.members) ? raw.members : {})) {
    if (isProviderDeviceId(deviceId) && isRecord(member) && isTime(member.at)) {
      doc.members.set(deviceId, { on: member.on === true, at: member.at });
    }
  }
  for (const [entryKey, value] of Object.entries(isRecord(raw.entries) ? raw.entries : {})) {
    const stamp = stampOf(value);
    if (stamp && isSyncableKeyEntry(entryKey)) doc.entries.set(entryKey, stamp);
  }
  for (const entryKey of Array.isArray(raw.excluded) ? raw.excluded : []) {
    if (typeof entryKey === 'string' && isSyncableKeyEntry(entryKey)) doc.excluded.add(entryKey);
  }
  return { status: 'ok', value: doc };
}

export function keySyncDocValue(doc: KeySyncDoc): Record<string, unknown> {
  const members = [...doc.members].sort(([, a], [, b]) => Number(b.on) - Number(a.on) || b.at - a.at).slice(0, MAX_MEMBERS);
  const entries = [...doc.entries].sort(([, a], [, b]) => b.at - a.at).slice(0, MAX_ENTRIES);
  return {
    v: 1,
    on: doc.on,
    members: Object.fromEntries(members),
    entries: Object.fromEntries(entries),
    excluded: [...doc.excluded].sort().slice(0, MAX_ENTRIES),
  };
}

export function createKeySyncVault(): KeySyncVault {
  return { ...generateDeviceSyncIdentity(), peers: new Map(), entries: new Map() };
}

export function parseKeySyncVault(raw: unknown): KeySyncVault | null {
  if (!isRecord(raw) || raw.v !== 1 || typeof raw.privateKey !== 'string' || !isValidDeviceSyncPublicKey(raw.publicKey)) return null;
  try {
    if (publicKeyFromPrivate(raw.privateKey) !== raw.publicKey) return null;
  } catch {
    return null;
  }
  const vault: KeySyncVault = { publicKey: raw.publicKey, privateKey: raw.privateKey, peers: parsePeers(raw.peers), entries: new Map() };
  for (const [entryKey, value] of Object.entries(isRecord(raw.entries) ? raw.entries : {})) {
    const stamp = stampOf(value);
    if (!stamp || !isSyncableKeyEntry(entryKey) || !isRecord(value) || typeof value.digest !== 'string') continue;
    vault.entries.set(entryKey, {
      ...stamp,
      digest: value.digest,
      ...(value.own === true ? { own: true as const } : {}),
      ...(value.gone === 'left' || value.gone === 'off' ? { gone: value.gone } : {}),
    });
  }
  return vault;
}

export function keySyncVaultValue(vault: KeySyncVault): Record<string, unknown> {
  return {
    v: 1,
    publicKey: vault.publicKey,
    privateKey: vault.privateKey,
    peers: Object.fromEntries(vault.peers),
    entries: Object.fromEntries(vault.entries),
  };
}

export function parsePeers(raw: unknown): Map<string, KeySyncPeer> {
  const peers = new Map<string, KeySyncPeer>();
  for (const [deviceId, peer] of Object.entries(isRecord(raw) ? raw : {}).slice(0, MAX_MEMBERS)) {
    if (isProviderDeviceId(deviceId) && isRecord(peer) && isTime(peer.at) && isValidDeviceSyncPublicKey(peer.publicKey)) {
      peers.set(deviceId, { publicKey: peer.publicKey, at: peer.at });
    }
  }
  return peers;
}

export function createKeySyncNonce(): string {
  return randomBytes(NONCE_BYTES).toString('base64url');
}

function nonceBytes(nonce: string): Buffer {
  const bytes = Buffer.from(nonce, 'base64url');
  if (bytes.length !== NONCE_BYTES || bytes.toString('base64url') !== nonce) throw new KeySyncError('KEY_SYNC_INVALID');
  return bytes;
}

export function keySyncCommit(publicKey: string, nonce: string): string {
  return createHash('sha256').update(JSON.stringify([COMMIT_LABEL, publicKey])).update(nonceBytes(nonce)).digest('base64url');
}

export function matchesKeySyncCommit(commit: string, publicKey: string, nonce: string): boolean {
  const expected = Buffer.from(keySyncCommit(publicKey, nonce));
  const given = Buffer.from(commit);
  return expected.length === given.length && timingSafeEqual(expected, given);
}

export interface KeySyncApprovalSide {
  deviceId: string;
  publicKey: string;
  nonce: string;
}

export function keySyncApprovalCode(source: KeySyncApprovalSide, requester: KeySyncApprovalSide): string {
  const side = (value: KeySyncApprovalSide) => [value.deviceId, value.publicKey, nonceBytes(value.nonce).toString('base64url')];
  const digest = createHash('sha256').update(JSON.stringify([CODE_LABEL, side(source), side(requester)])).digest();
  return String(digest.readUIntBE(0, 6) % 1_000_000).padStart(6, '0');
}

export function parseKeySyncRequest(raw: unknown): KeySyncRequest {
  if (isRecord(raw) && raw.v === 1) {
    if (raw.action === 'hello' && isValidDeviceSyncPublicKey(raw.publicKey) && typeof raw.commit === 'string' && raw.commit.length === 43) {
      return { v: 1, action: 'hello', publicKey: raw.publicKey, commit: raw.commit };
    }
    if (typeof raw.id === 'string' && ID_PATTERN.test(raw.id)) {
      if (raw.action === 'reveal' && typeof raw.nonce === 'string' && raw.nonce.length === 43) {
        return { v: 1, action: 'reveal', id: raw.id, nonce: raw.nonce };
      }
      if ((raw.action === 'pull' || raw.action === 'offer' || raw.action === 'give')
        && typeof raw.box === 'string' && raw.box.length <= PROVIDER_KEY_SYNC_MAX_BOX) {
        return { v: 1, action: raw.action, id: raw.id, box: raw.box };
      }
    }
  }
  throw new KeySyncError('KEY_SYNC_INVALID');
}

export function parseKeySyncHelloReply(raw: unknown): { id: string; publicKey: string; nonce: string } {
  if (isRecord(raw) && typeof raw.id === 'string' && ID_PATTERN.test(raw.id) && isValidDeviceSyncPublicKey(raw.publicKey)
    && typeof raw.nonce === 'string') {
    nonceBytes(raw.nonce);
    return { id: raw.id, publicKey: raw.publicKey, nonce: raw.nonce };
  }
  throw new KeySyncError('KEY_SYNC_INVALID');
}

export interface KeySyncBoxRoute {
  ownPrivateKey: string;
  peerPublicKey: string;
  from: string;
  to: string;
  id: string;
  kind: 'request' | 'reply' | 'offer' | 'offer-reply' | 'give' | 'give-reply';
}

const boxContext = (route: KeySyncBoxRoute) => ({
  srcDeviceId: route.from,
  dstDeviceId: route.to,
  transferId: `provider-keys:${route.kind}:${route.id}`,
  totalChunks: 1,
});

export function sealKeySyncBox(value: unknown, route: KeySyncBoxRoute): string {
  const plain = Buffer.from(JSON.stringify(value), 'utf8');
  try {
    const { iv, tag, ciphertext } = encryptDeviceSyncBytes(plain, route.ownPrivateKey, route.peerPublicKey, boxContext(route));
    const box = Buffer.concat([Buffer.from(iv, 'base64'), Buffer.from(tag, 'base64'), ciphertext]).toString('base64url');
    if (box.length > PROVIDER_KEY_SYNC_MAX_BOX) throw new KeySyncError('KEY_SYNC_TOO_LARGE');
    return box;
  } finally {
    plain.fill(0);
  }
}

export function openKeySyncBox(box: unknown, route: KeySyncBoxRoute): Record<string, unknown> {
  try {
    if (typeof box !== 'string' || box.length > PROVIDER_KEY_SYNC_MAX_BOX) throw new Error('box');
    const bytes = Buffer.from(box, 'base64url');
    const plain = decryptDeviceSyncBytes({
      iv: bytes.subarray(0, 12).toString('base64'),
      tag: bytes.subarray(12, 28).toString('base64'),
      ciphertext: bytes.subarray(28),
    }, route.ownPrivateKey, route.peerPublicKey, boxContext(route));
    try {
      const value: unknown = JSON.parse(plain.toString('utf8'));
      if (!isRecord(value)) throw new Error('value');
      return value;
    } finally {
      plain.fill(0);
    }
  } catch {
    throw new KeySyncError('KEY_SYNC_INVALID');
  }
}

export function parseKeySyncItems(raw: unknown, wanted: ReadonlySet<string>): KeySyncItem[] {
  const items: KeySyncItem[] = [];
  for (const item of (Array.isArray(raw) ? raw : []).slice(0, PROVIDER_KEY_SYNC_PULL_BATCH)) {
    const stamp = stampOf(item);
    if (!stamp || !isRecord(item) || typeof item.entryKey !== 'string' || !wanted.has(item.entryKey)) continue;
    const { config, keys } = item;
    if (!isRecord(config) || typeof config.id !== 'string' || !isRecord(config.runtimes) || !isRecord(keys)) continue;
    const pairs = Object.entries(keys);
    if (pairs.length === 0 || pairs.length > MAX_RUNTIMES) continue;
    if (!pairs.every(([, key]) => typeof key === 'string' && key.length > 0 && key.length <= MAX_KEY_LENGTH)) continue;
    items.push({
      entryKey: item.entryKey,
      ...stamp,
      config: config as unknown as CustomProviderConfig,
      keys: Object.fromEntries(pairs) as Record<string, string>,
    });
  }
  return items;
}

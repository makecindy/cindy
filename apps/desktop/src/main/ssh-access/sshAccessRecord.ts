import { createHash, randomBytes } from 'node:crypto';
import fs from 'node:fs/promises';
import path from 'node:path';
import { parseSshEd25519PublicKey } from '@cindy/device-link';
import { SSH_ACCESS_MAX_MANUAL_KEYS } from '../../shared/sshAccess.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';

export { SSH_ACCESS_MAX_MANUAL_KEYS };
export const SSH_ACCESS_MAX_DEVICES = 64;
export const SSH_ACCESS_MAX_LABEL_CHARS = 64;
const MAX_RECORD_BYTES = 256 * 1024;
const DEVICE_ID = /^[A-Za-z0-9._:-]{1,128}$/;

export interface SshAccessDeviceKey {
  publicKey: string;
  fingerprint: string;
  enrolledAt: number;
}

export interface SshAccessManualKey {
  publicKey: string;
  fingerprint: string;
  label: string;
  addedAt: number;
}

export interface SshAccessRecord {
  version: 1;
  devices: Record<string, SshAccessDeviceKey>;
  manualKeys: SshAccessManualKey[];
}

export type SshAccessRecordRead = { status: 'ready'; record: SshAccessRecord } | { status: 'unreadable'; record: null };

export class SshAccessRecordError extends Error {
  constructor(readonly code: 'UNREADABLE' | 'BUSY', message: string) {
    super(message);
    this.name = 'SshAccessRecordError';
  }
}

export const emptySshAccessRecord = (): SshAccessRecord => ({ version: 1, devices: {}, manualKeys: [] });

export function sshKeyFingerprint(publicKey: string): string {
  const blob = Buffer.from(publicKey.split(' ')[1] ?? '', 'base64');
  return `SHA256:${createHash('sha256').update(blob).digest('base64').replace(/=+$/, '')}`;
}

export function isSshAccessDeviceId(value: unknown): value is string {
  return typeof value === 'string' && DEVICE_ID.test(value);
}

export function normalizeSshKeyLabel(value: unknown): string {
  // eslint-disable-next-line no-control-regex
  const label = typeof value === 'string' ? value.replace(/[\u0000-\u001f\u007f]/g, ' ').replace(/\s+/g, ' ').trim() : '';
  return [...label].slice(0, SSH_ACCESS_MAX_LABEL_CHARS).join('');
}

function normalizeKey(raw: unknown): { publicKey: string; fingerprint: string } | null {
  const key = raw && typeof raw === 'object' ? parseSshEd25519PublicKey((raw as { publicKey?: unknown }).publicKey) : null;
  return key && key.comment === null ? { publicKey: key.publicKey, fingerprint: sshKeyFingerprint(key.publicKey) } : null;
}

const timestamp = (value: unknown): number => (typeof value === 'number' && Number.isFinite(value) && value > 0 ? value : 0);

export function normalizeSshAccessRecord(raw: unknown): SshAccessRecord {
  const record = emptySshAccessRecord();
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return record;
  const seen = new Set<string>();
  const devices = (raw as { devices?: unknown }).devices;
  if (devices && typeof devices === 'object' && !Array.isArray(devices)) {
    for (const [deviceId, value] of Object.entries(devices as Record<string, unknown>)) {
      const key = normalizeKey(value);
      if (!isSshAccessDeviceId(deviceId) || !key || seen.has(key.fingerprint)) continue;
      if (Object.keys(record.devices).length >= SSH_ACCESS_MAX_DEVICES) break;
      seen.add(key.fingerprint);
      record.devices[deviceId] = { ...key, enrolledAt: timestamp((value as { enrolledAt?: unknown }).enrolledAt) };
    }
  }
  const manual = (raw as { manualKeys?: unknown }).manualKeys;
  for (const value of Array.isArray(manual) ? manual : []) {
    const key = normalizeKey(value);
    if (!key || seen.has(key.fingerprint)) continue;
    if (record.manualKeys.length >= SSH_ACCESS_MAX_MANUAL_KEYS) break;
    seen.add(key.fingerprint);
    record.manualKeys.push({ ...key, label: normalizeSshKeyLabel((value as { label?: unknown }).label),
      addedAt: timestamp((value as { addedAt?: unknown }).addedAt) });
  }
  return record;
}

export async function readSshAccessRecord(file: string): Promise<SshAccessRecordRead> {
  let bytes: Buffer;
  try {
    const stat = await fs.stat(file);
    if (!stat.isFile() || stat.size > MAX_RECORD_BYTES) return { status: 'unreadable', record: null };
    bytes = await fs.readFile(file);
  } catch (error) {
    if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { status: 'ready', record: emptySshAccessRecord() };
    return { status: 'unreadable', record: null };
  }
  try {
    return { status: 'ready', record: normalizeSshAccessRecord(JSON.parse(bytes.toString('utf8'))) };
  } catch {
    return { status: 'unreadable', record: null };
  }
}

export async function updateSshAccessRecord(
  file: string,
  mutate: (record: SshAccessRecord) => SshAccessRecord | null,
  assertCurrent: () => void = () => undefined,
): Promise<SshAccessRecord> {
  assertCurrent();
  await fs.mkdir(path.dirname(file), { recursive: true, mode: 0o700 });
  return withCrossProcessLock(`${file}.lock`, { label: 'ssh-access-record', waitMs: 12_000, beforeAttempt: assertCurrent }, async (lock) => {
    if (!lock.held) throw new SshAccessRecordError('BUSY', 'SSH access record is busy in another process');
    assertCurrent();
    const current = await readSshAccessRecord(file);
    assertCurrent();
    if (current.status !== 'ready') throw new SshAccessRecordError('UNREADABLE', 'SSH access record is unreadable');
    const next = mutate(current.record);
    if (!next) return current.record;
    const normalized = normalizeSshAccessRecord(next);
    const temp = `${file}.${process.pid}-${randomBytes(6).toString('hex')}.tmp`;
    try {
      assertCurrent();
      await fs.writeFile(temp, JSON.stringify(normalized, null, 2), { flag: 'wx', mode: 0o600 });
      assertCurrent();
      await fs.rename(temp, file);
    } catch (error) {
      await fs.unlink(temp).catch(() => undefined);
      throw error;
    }
    return normalized;
  });
}

import { randomUUID } from 'node:crypto';
import { mkdir, readFile, rename, rm, writeFile } from 'node:fs/promises';
import path from 'node:path';
import type { DeviceInfo } from '@cindy/device-link-protocol';
import { nodeRelayAuthCrypto } from '@cindy/device-link/node-relay-crypto';
import { isRelayPublicKey, verifyRelayDeviceCert, type RelayDeviceCert } from '@cindy/device-link/relay-auth';
import { createSecret, hashSecret, isSha256Hex } from './credentials';
import { RelayError } from './errors';

export const STATE_FILE = 'relay-state.json';
const STATE_SCHEMA = 2;

export const DEVICE_ID_PATTERN = /^[A-Za-z0-9][A-Za-z0-9._:-]{0,127}$/;
export const RELAY_ID_PATTERN = /^[0-9a-f]{8}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{4}-[0-9a-f]{12}$/;
export const MAX_NAME_LENGTH = 64;
const MAX_USER_ID_LENGTH = 128;

export type DeviceRole = 'owner' | 'member';

export interface StoredDevice {
  deviceId: string;
  role: DeviceRole;
  credentialHash: string;
  cert: RelayDeviceCert;
  reportedName: string;
  customName: string | null;
  platform: string | null;
  appVersion: string | null;
  deviceInfo: DeviceInfo | null;
  pairedAt: number;
  lastSeenAt: number | null;
}

interface RelayStateFile {
  schema: typeof STATE_SCHEMA;
  relayId: string;
  name: string;
  ownerUserId: string;
  ownerPublicKey: string;
  mediaSigningKey: string;
  devices: StoredDevice[];
}

export interface InitializeRelayInput {
  dataDir: string;
  name: string;
  ownerUserId: string;
  ownerDeviceId: string;
  ownerDeviceName: string;
  ownerCredentialHash: string;
  relayId: string;
  ownerPublicKey: string;
  ownerCert: unknown;
  now?: number;
}

export function normalizeName(value: unknown): string | null {
  if (typeof value !== 'string') return null;
  const trimmed = value.trim();
  if (!trimmed || trimmed.length > MAX_NAME_LENGTH) return null;
  return trimmed;
}

function isValidUserId(value: unknown): value is string {
  return typeof value === 'string' && value.length > 0 && value.length <= MAX_USER_ID_LENGTH;
}

export async function initializeRelay(input: InitializeRelayInput): Promise<{ relayId: string }> {
  const name = normalizeName(input.name);
  const ownerDeviceName = normalizeName(input.ownerDeviceName);
  if (!name || !ownerDeviceName) throw new RelayError('BAD_REQUEST', 'invalid relay or device name');
  if (!isValidUserId(input.ownerUserId)) throw new RelayError('BAD_REQUEST', 'invalid owner account');
  if (!DEVICE_ID_PATTERN.test(input.ownerDeviceId)) throw new RelayError('BAD_REQUEST', 'invalid owner device id');
  if (!isSha256Hex(input.ownerCredentialHash)) throw new RelayError('BAD_REQUEST', 'invalid owner credential hash');
  if (!RELAY_ID_PATTERN.test(input.relayId)) throw new RelayError('BAD_REQUEST', 'invalid relay id');
  if (!isRelayPublicKey(input.ownerPublicKey)) throw new RelayError('BAD_REQUEST', 'invalid owner public key');
  const ownerCert = verifyRelayDeviceCert(nodeRelayAuthCrypto, input.ownerPublicKey, input.relayId, input.ownerCert);
  if (!ownerCert || ownerCert.role !== 'owner' || ownerCert.deviceId !== input.ownerDeviceId) {
    throw new RelayError('BAD_REQUEST', 'invalid owner certificate');
  }

  await mkdir(input.dataDir, { recursive: true, mode: 0o700 });
  const file = path.join(input.dataDir, STATE_FILE);
  const existing = await readFile(file, 'utf8').catch((error: NodeJS.ErrnoException) => {
    if (error.code === 'ENOENT') return null;
    throw error;
  });
  if (existing !== null) throw new RelayError('ALREADY_INITIALIZED', 'relay data directory is already initialized');

  const state: RelayStateFile = {
    schema: STATE_SCHEMA,
    relayId: input.relayId,
    name,
    ownerUserId: input.ownerUserId,
    ownerPublicKey: input.ownerPublicKey,
    mediaSigningKey: createSecret(),
    devices: [
      {
        deviceId: input.ownerDeviceId,
        role: 'owner',
        credentialHash: input.ownerCredentialHash,
        cert: ownerCert,
        reportedName: ownerDeviceName,
        customName: null,
        platform: null,
        appVersion: null,
        deviceInfo: null,
        pairedAt: input.now ?? Date.now(),
        lastSeenAt: null,
      },
    ],
  };
  await writeStateAtomically(input.dataDir, state);
  return { relayId: state.relayId };
}

async function writeStateAtomically(dataDir: string, state: RelayStateFile): Promise<void> {
  const file = path.join(dataDir, STATE_FILE);
  const tmp = `${file}.${randomUUID()}.tmp`;
  try {
    await writeFile(tmp, JSON.stringify(state, null, 2), { mode: 0o600, flag: 'wx' });
    await rename(tmp, file);
  } catch (error) {
    await rm(tmp, { force: true }).catch(() => undefined);
    throw error;
  }
}

function parseStoredDevice(raw: unknown, relayId: string, ownerPublicKey: string): StoredDevice | null {
  if (!raw || typeof raw !== 'object') return null;
  const d = raw as Record<string, unknown>;
  if (typeof d.deviceId !== 'string' || !DEVICE_ID_PATTERN.test(d.deviceId)) return null;
  if (d.role !== 'owner' && d.role !== 'member') return null;
  if (!isSha256Hex(d.credentialHash)) return null;
  const cert = verifyRelayDeviceCert(nodeRelayAuthCrypto, ownerPublicKey, relayId, d.cert);
  if (!cert || cert.deviceId !== d.deviceId || cert.role !== d.role) return null;
  if (typeof d.reportedName !== 'string') return null;
  if (typeof d.pairedAt !== 'number') return null;
  return {
    deviceId: d.deviceId,
    role: d.role,
    credentialHash: d.credentialHash,
    cert,
    reportedName: d.reportedName,
    customName: typeof d.customName === 'string' ? d.customName : null,
    platform: typeof d.platform === 'string' ? d.platform : null,
    appVersion: typeof d.appVersion === 'string' ? d.appVersion : null,
    deviceInfo: d.deviceInfo && typeof d.deviceInfo === 'object' ? (d.deviceInfo as DeviceInfo) : null,
    pairedAt: d.pairedAt,
    lastSeenAt: typeof d.lastSeenAt === 'number' ? d.lastSeenAt : null,
  };
}

const SAVE_RETRY_MS = 1_000;
const SAVE_RETRIES = 5;

export class RelayStore {
  readonly relayId: string;
  readonly ownerUserId: string;
  readonly ownerPublicKey: string;
  readonly mediaSigningKey: string;
  private name: string;
  private readonly devices = new Map<string, StoredDevice>();
  private readonly deviceIdByHash = new Map<string, string>();
  private saveTimer: ReturnType<typeof setTimeout> | null = null;
  private retryTimer: ReturnType<typeof setTimeout> | null = null;
  private saving: Promise<void> = Promise.resolve();
  private dirty = false;
  private saveFailures = 0;
  private explicitFlushes = 0;

  private constructor(
    private readonly dataDir: string,
    state: RelayStateFile,
    private readonly onSaveError: (error: unknown) => void,
  ) {
    this.relayId = state.relayId;
    this.ownerUserId = state.ownerUserId;
    this.ownerPublicKey = state.ownerPublicKey;
    this.mediaSigningKey = state.mediaSigningKey;
    this.name = state.name;
    for (const device of state.devices) this.index(device);
  }

  static async open(dataDir: string, onSaveError: (error: unknown) => void): Promise<RelayStore> {
    const file = path.join(dataDir, STATE_FILE);
    let text: string;
    try {
      text = await readFile(file, 'utf8');
    } catch (error) {
      if ((error as NodeJS.ErrnoException).code === 'ENOENT') {
        throw new RelayError('NOT_INITIALIZED', 'relay data directory is not initialized');
      }
      throw error;
    }
    let raw: Record<string, unknown>;
    try {
      raw = JSON.parse(text) as Record<string, unknown>;
    } catch {
      throw new RelayError('STATE_INVALID', 'relay state file is not valid JSON');
    }
    if (raw.schema !== STATE_SCHEMA) {
      throw new RelayError('STATE_INVALID', `relay state schema ${String(raw.schema)} is not supported`);
    }
    const relayId = typeof raw.relayId === 'string' ? raw.relayId : '';
    const ownerPublicKey = isRelayPublicKey(raw.ownerPublicKey) ? raw.ownerPublicKey : '';
    const devices = Array.isArray(raw.devices) && relayId && ownerPublicKey
      ? raw.devices.map((device) => parseStoredDevice(device, relayId, ownerPublicKey))
      : null;
    if (
      typeof raw.relayId !== 'string' ||
      typeof raw.name !== 'string' ||
      !isValidUserId(raw.ownerUserId) ||
      typeof raw.mediaSigningKey !== 'string' ||
      raw.mediaSigningKey.length < 32 ||
      !devices ||
      devices.some((device) => device === null) ||
      devices.filter((device) => device!.role === 'owner').length !== 1
    ) {
      throw new RelayError('STATE_INVALID', 'relay state file has an unexpected shape');
    }
    return new RelayStore(
      dataDir,
      {
        schema: STATE_SCHEMA,
        relayId: raw.relayId,
        name: raw.name,
        ownerUserId: raw.ownerUserId,
        ownerPublicKey,
        mediaSigningKey: raw.mediaSigningKey,
        devices: devices as StoredDevice[],
      },
      onSaveError,
    );
  }

  get relayName(): string {
    return this.name;
  }

  private index(device: StoredDevice): void {
    this.devices.set(device.deviceId, device);
    this.deviceIdByHash.set(device.credentialHash, device.deviceId);
  }

  findByCredential(credential: string): StoredDevice | undefined {
    const deviceId = this.deviceIdByHash.get(hashSecret(credential));
    return deviceId ? this.devices.get(deviceId) : undefined;
  }

  get(deviceId: string): StoredDevice | undefined {
    return this.devices.get(deviceId);
  }

  list(): StoredDevice[] {
    return [...this.devices.values()];
  }

  certificates(): RelayDeviceCert[] {
    return this.list().map((device) => device.cert);
  }

  admitMember(input: {
    deviceId: string;
    credentialHash: string;
    cert: RelayDeviceCert;
    reportedName: string;
    platform: string | null;
    appVersion: string | null;
    now: number;
  }): StoredDevice {
    const existing = this.devices.get(input.deviceId);
    if (existing?.role === 'owner') throw new RelayError('FORBIDDEN', 'owner device cannot re-pair');
    if (existing) this.deviceIdByHash.delete(existing.credentialHash);
    const device: StoredDevice = {
      deviceId: input.deviceId,
      role: 'member',
      credentialHash: input.credentialHash,
      cert: input.cert,
      reportedName: input.reportedName,
      customName: existing?.customName ?? null,
      platform: input.platform,
      appVersion: input.appVersion,
      deviceInfo: existing?.deviceInfo ?? null,
      pairedAt: input.now,
      lastSeenAt: existing?.lastSeenAt ?? null,
    };
    this.index(device);
    this.markDirty();
    return device;
  }

  remove(deviceId: string): StoredDevice | undefined {
    const device = this.devices.get(deviceId);
    if (!device) return undefined;
    this.devices.delete(deviceId);
    this.deviceIdByHash.delete(device.credentialHash);
    this.markDirty();
    return device;
  }

  update(
    deviceId: string,
    patch: Partial<Pick<StoredDevice, 'reportedName' | 'customName' | 'platform' | 'appVersion' | 'deviceInfo' | 'lastSeenAt'>>,
  ): StoredDevice | undefined {
    const device = this.devices.get(deviceId);
    if (!device) return undefined;
    Object.assign(device, patch);
    this.markDirty();
    return device;
  }

  private markDirty(): void {
    this.dirty = true;
    if (this.saveTimer) return;
    this.saveTimer = setTimeout(() => {
      this.saveTimer = null;
      void this.save(true);
    }, 200);
    this.saveTimer.unref?.();
  }

  flush(): Promise<void> {
    this.explicitFlushes++;
    return this.save(false);
  }

  private save(automatic: boolean): Promise<void> {
    if (this.saveTimer) {
      clearTimeout(this.saveTimer);
      this.saveTimer = null;
    }
    if (!automatic && this.retryTimer) {
      clearTimeout(this.retryTimer);
      this.retryTimer = null;
    }
    if (!this.dirty) return this.saving;
    this.dirty = false;
    const snapshot: RelayStateFile = {
      schema: STATE_SCHEMA,
      relayId: this.relayId,
      name: this.name,
      ownerUserId: this.ownerUserId,
      ownerPublicKey: this.ownerPublicKey,
      mediaSigningKey: this.mediaSigningKey,
      devices: this.list().map((device) => ({ ...device })),
    };
    const explicit = this.explicitFlushes;
    this.saving = this.saving
      .then(() => writeStateAtomically(this.dataDir, snapshot))
      .then(() => { this.saveFailures = 0; })
      .catch((error) => {
        this.dirty = true;
        this.onSaveError(error);
        if (automatic && explicit === this.explicitFlushes) this.scheduleRetry();
      });
    return this.saving;
  }

  private scheduleRetry(): void {
    if (this.retryTimer || this.saveFailures >= SAVE_RETRIES) return;
    const delay = SAVE_RETRY_MS * 2 ** this.saveFailures++;
    this.retryTimer = setTimeout(() => {
      this.retryTimer = null;
      void this.save(true);
    }, delay);
    this.retryTimer.unref?.();
  }
}

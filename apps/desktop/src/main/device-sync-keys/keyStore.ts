import { safeStorage } from 'electron';
import { randomUUID } from 'node:crypto';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import path from 'node:path';

import { getActiveAppSession, ownerScopedUserDataPath } from '../appSessionState.js';
import { withCrossProcessLock } from '../device-link/crossProcessLock.js';
import {
  generateDeviceSyncIdentity,
  isValidDeviceSyncPublicKey,
  publicKeyFromPrivate,
  type DeviceSyncExportedIdentity,
} from './crypto.js';

const STORE_VERSION = 1;
const FILE_NAME = 'contacts-device-sync-key.v1.enc';
const DEVICE_ID_PATTERN = /^[A-Za-z0-9._:-]{1,160}$/;
const LOCK_WAIT_MS = 12_000;
const MAX_PEER_PINS = 1_000;

interface StoredDeviceSyncKeys extends DeviceSyncExportedIdentity {
  version: typeof STORE_VERSION;
  peers: Record<string, string>;
}

export interface DeviceSyncKeyStoreDeps {
  filePath(): string | null;
  isEncryptionAvailable(): boolean;
  encrypt(plaintext: string): Buffer;
  decrypt(ciphertext: Buffer): string;
}

export class DeviceSyncKeyStore {
  private loadedPath: string | null = null;
  private data: StoredDeviceSyncKeys | null = null;
  private generation = 0;

  constructor(private readonly deps: DeviceSyncKeyStoreDeps = desktopDeps) {}

  async prepare(): Promise<void> {
    const file = this.requireFile();
    const generation = this.selectFile(file);
    if (this.data) return;
    await withKeyFileLock(file, () => {
      this.assertOperationCurrent(file, generation);
      const data = this.readOrCreateLocked(file);
      this.loadedPath = file;
      this.data = data;
    });
    this.assertOperationCurrent(file, generation);
  }

  getIdentity(): DeviceSyncExportedIdentity {
    const data = this.requireLoaded();
    return { publicKey: data.publicKey, privateKey: data.privateKey };
  }

  getPeerPublicKey(deviceId: string): string | null {
    assertDeviceId(deviceId);
    const file = this.deps.filePath();
    if (!file || !this.deps.isEncryptionAvailable()) return null;
    this.selectFile(file);
    return this.data?.peers[deviceId] ?? null;
  }

  async pinPeerPublicKey(deviceId: string, publicKey: string): Promise<boolean> {
    assertDeviceId(deviceId);
    if (!isValidDeviceSyncPublicKey(publicKey)) {
      throw new Error('invalid device sync peer public key');
    }
    const file = this.requireFile();
    const generation = this.selectFile(file);
    const result = await withKeyFileLock(file, () => {
      this.assertOperationCurrent(file, generation);
      const data = this.readOrCreateLocked(file);
      this.loadedPath = file;
      this.data = data;
      const current = data.peers[deviceId];
      if (current === publicKey) return false;
      if (current) throw new Error('device sync peer identity changed');
      if (Object.keys(data.peers).length >= MAX_PEER_PINS) {
        throw new Error('device sync peer limit exceeded');
      }
      const next: StoredDeviceSyncKeys = {
        ...data,
        peers: { ...data.peers, [deviceId]: publicKey },
      };
      this.persistLocked(file, next);
      this.loadedPath = file;
      this.data = next;
      return true;
    });
    this.assertOperationCurrent(file, generation);
    return result;
  }

  resetMemory(): void {
    this.generation += 1;
    this.loadedPath = null;
    this.data = null;
  }

  private requireLoaded(): StoredDeviceSyncKeys {
    const file = this.requireFile();
    this.selectFile(file);
    if (!this.data) throw new Error('device sync device key is not prepared');
    return this.data;
  }

  private selectFile(file: string): number {
    if (this.loadedPath !== file) {
      this.generation += 1;
      this.loadedPath = file;
      this.data = null;
    }
    return this.generation;
  }

  private assertOperationCurrent(file: string, generation: number): void {
    if (
      this.generation !== generation ||
      this.deps.filePath() !== file ||
      !this.deps.isEncryptionAvailable()
    ) {
      throw new Error('device sync key operation was invalidated');
    }
  }

  private requireFile(): string {
    const file = this.deps.filePath();
    if (!file) throw new Error('device sync requires an authenticated owner');
    if (!this.deps.isEncryptionAvailable()) {
      throw new Error('secure storage is unavailable for device sync');
    }
    return file;
  }

  private readOrCreateLocked(file: string): StoredDeviceSyncKeys {
    if (!fs.existsSync(file)) {
      const identity = generateDeviceSyncIdentity();
      const created: StoredDeviceSyncKeys = {
        version: STORE_VERSION,
        ...identity,
        peers: {},
      };
      this.persistLocked(file, created);
      return created;
    }
    try {
      const encoded = fs.readFileSync(file, 'utf8');
      const plaintext = this.deps.decrypt(Buffer.from(encoded, 'base64'));
      const parsed: unknown = JSON.parse(plaintext);
      if (!isStoredKeys(parsed)) throw new Error('invalid device sync key document');
      if (publicKeyFromPrivate(parsed.privateKey) !== parsed.publicKey) {
        throw new Error('device sync public/private key mismatch');
      }
      return parsed;
    } catch (error) {
      throw new Error('stored device sync device key is unreadable', { cause: error });
    }
  }

  private persistLocked(file: string, data: StoredDeviceSyncKeys): void {
    const temp = `${file}.${process.pid}.${randomUUID()}.tmp`;
    fs.mkdirSync(path.dirname(file), { recursive: true });
    try {
      fs.writeFileSync(temp, this.deps.encrypt(JSON.stringify(data)).toString('base64'), {
        encoding: 'utf8',
        mode: 0o600,
      });
      fs.renameSync(temp, file);
    } finally {
      try {
        fs.unlinkSync(temp);
      } catch {
      }
    }
  }
}

async function withKeyFileLock<T>(file: string, task: () => T): Promise<T> {
  await fsp.mkdir(path.dirname(file), { recursive: true });
  return withCrossProcessLock(
    `${file}.lock`,
    { label: 'device-sync-key', waitMs: LOCK_WAIT_MS },
    async (status) => {
      if (!status.held) {
        throw new Error(`device sync key lock ${status.reason}`);
      }
      return task();
    },
  );
}

function isStoredKeys(value: unknown): value is StoredDeviceSyncKeys {
  if (!isRecord(value) || value.version !== STORE_VERSION) return false;
  if (
    !isValidDeviceSyncPublicKey(value.publicKey) ||
    typeof value.privateKey !== 'string' ||
    value.privateKey.length > 512 ||
    !isRecord(value.peers)
  ) {
    return false;
  }
  const peers = Object.entries(value.peers);
  return (
    peers.length <= MAX_PEER_PINS &&
    peers.every(
      ([deviceId, publicKey]) =>
        DEVICE_ID_PATTERN.test(deviceId) && isValidDeviceSyncPublicKey(publicKey),
    )
  );
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function assertDeviceId(deviceId: string): void {
  if (!DEVICE_ID_PATTERN.test(deviceId)) throw new Error('invalid device sync device id');
}

const desktopDeps: DeviceSyncKeyStoreDeps = {
  filePath: () => (getActiveAppSession().dataOwnerId ? ownerScopedUserDataPath(FILE_NAME) : null),
  isEncryptionAvailable: isDesktopDeviceSyncSecureStorageAvailable,
  encrypt: (plaintext) => safeStorage.encryptString(plaintext),
  decrypt: (ciphertext) => safeStorage.decryptString(ciphertext),
};

export const deviceSyncKeyStore = new DeviceSyncKeyStore();

function isDesktopDeviceSyncSecureStorageAvailable(): boolean {
  try {
    return isDeviceSyncSecureStorageAvailable({
      platform: process.platform,
      encryptionAvailable: safeStorage.isEncryptionAvailable(),
      backend:
        process.platform === 'linux' ? safeStorage.getSelectedStorageBackend() : undefined,
    });
  } catch {
    return false;
  }
}

export function isDeviceSyncSecureStorageAvailable(options: {
  platform: NodeJS.Platform;
  encryptionAvailable: boolean;
  backend?: string;
}): boolean {
  return (
    options.encryptionAvailable &&
    (options.platform !== 'linux' || options.backend !== 'basic_text')
  );
}

import { createHash } from 'node:crypto';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import type { ProviderSyncStorage } from './providerSyncCore.js';
import type { ProviderSyncSwitchStorage } from './providerSyncSwitchCore.js';
import type { ProviderUseRecorderStorage } from './providerUseRecorderCore.js';

const MAX_FILE_BYTES = 8 * 1024 * 1024;

interface StoredFile {
  v: number;
  rows: Record<string, unknown>;
  queue: unknown[];
}

const DEFAULTS: StoredFile = { v: 1, rows: {}, queue: [] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function normalize(raw: unknown): StoredFile {
  const source = isRecord(raw) ? raw : {};
  return {
    v: typeof source.v === 'number' ? source.v : 1,
    rows: isRecord(source.rows) ? source.rows : {},
    queue: Array.isArray(source.queue) ? source.queue : [],
  };
}

export function providerSyncFileName(chatEndpoint: string | null | undefined): string {
  const endpoint = chatEndpoint?.replace(/\/+$/, '');
  if (!endpoint) return 'none.json';
  return `${createHash('sha256').update(endpoint).digest('hex').slice(0, 16)}.json`;
}

export function providerUseRecordFileName(chatEndpoint: string | null | undefined): string {
  return `record-${providerSyncFileName(chatEndpoint)}`;
}

interface RecordFile {
  v: number;
  devices: Record<string, unknown>;
}

const RECORD_DEFAULTS: RecordFile = { v: 1, devices: {} };

function normalizeRecord(raw: unknown): RecordFile {
  const source = isRecord(raw) ? raw : {};
  return {
    v: typeof source.v === 'number' ? source.v : 1,
    devices: isRecord(source.devices) ? source.devices : {},
  };
}

export function providerSyncSwitchFileName(chatEndpoint: string | null | undefined): string {
  return `switch-${providerSyncFileName(chatEndpoint)}`;
}

interface SwitchFile {
  v: number;
  on?: boolean;
}

const SWITCH_DEFAULTS: SwitchFile = { v: 1 };

function normalizeSwitch(raw: unknown): SwitchFile {
  const source = isRecord(raw) ? raw : {};
  return {
    v: typeof source.v === 'number' ? source.v : 1,
    ...(typeof source.on === 'boolean' ? { on: source.on } : {}),
  };
}

export function modelGroupSyncFileName(chatEndpoint: string | null | undefined): string {
  return `model-groups-${providerSyncFileName(chatEndpoint)}`;
}

interface ModelGroupSyncFile {
  v: number;
  joined: boolean;
  units: Record<string, unknown>;
  order: Record<string, unknown>;
  before?: Record<string, unknown>;
}

const MODEL_GROUP_SYNC_DEFAULTS: ModelGroupSyncFile = { v: 1, joined: false, units: {}, order: {} };

function normalizeModelGroupSync(raw: unknown): ModelGroupSyncFile {
  const source = isRecord(raw) ? raw : {};
  return {
    v: typeof source.v === 'number' ? source.v : 1,
    joined: source.joined === true,
    units: isRecord(source.units) ? source.units : {},
    order: isRecord(source.order) ? source.order : {},
    ...(isRecord(source.before) ? { before: source.before } : {}),
  };
}

export function providerKeySyncFileName(chatEndpoint: string | null | undefined): string {
  return `keys-${providerSyncFileName(chatEndpoint)}`;
}

interface ProviderKeySyncFile {
  v: number;
  box?: string;
}

const PROVIDER_KEY_SYNC_DEFAULTS: ProviderKeySyncFile = { v: 1 };

function normalizeProviderKeySync(raw: unknown): ProviderKeySyncFile {
  const source = isRecord(raw) ? raw : {};
  return {
    v: typeof source.v === 'number' ? source.v : 1,
    ...(typeof source.box === 'string' ? { box: source.box } : {}),
  };
}

export interface ProviderSyncFilePorts {
  account(): string | null;
  filePath(): string;
  assertWritable?: () => void;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export function createProviderSyncFileStorage(ports: ProviderSyncFilePorts): ProviderSyncStorage {
  return createAccountFile(ports, { label: 'provider-sync', defaults: DEFAULTS, normalize });
}

export function createProviderUseRecordFileStorage(ports: ProviderSyncFilePorts): ProviderUseRecorderStorage {
  return createAccountFile(ports, { label: 'provider-use-record', defaults: RECORD_DEFAULTS, normalize: normalizeRecord });
}

export function createProviderSyncSwitchFileStorage(ports: ProviderSyncFilePorts): ProviderSyncSwitchStorage {
  return createAccountFile(ports, { label: 'provider-sync-switch', defaults: SWITCH_DEFAULTS, normalize: normalizeSwitch });
}

export function createModelGroupSyncFileStorage(ports: ProviderSyncFilePorts): ProviderSyncStorage {
  return createAccountFile(ports, { label: 'model-group-sync', defaults: MODEL_GROUP_SYNC_DEFAULTS, normalize: normalizeModelGroupSync });
}

export function createProviderKeySyncFileStorage(ports: ProviderSyncFilePorts): ProviderSyncStorage {
  return createAccountFile(ports, { label: 'provider-key-sync', defaults: PROVIDER_KEY_SYNC_DEFAULTS, normalize: normalizeProviderKeySync });
}

function createAccountFile<T extends object>(
  ports: ProviderSyncFilePorts,
  shape: { label: string; defaults: T; normalize(raw: unknown): T },
): ProviderSyncStorage {
  const file = createOverrideSettingsFile<T>({
    filePath: ports.filePath,
    defaults: shape.defaults,
    normalize: shape.normalize,
    log: ports.log,
    label: shape.label,
    scopeKey: () => ports.account() ?? '',
    maxBytes: MAX_FILE_BYTES,
    preserveUnreadableFile: true,
    logLoadedValue: false,
    logReadErrorDetails: false,
    ...(ports.assertWritable ? { assertWritable: ports.assertWritable } : {}),
  });

  function assertAccount(account: string): void {
    if (ports.account() !== account) throw new Error('provider sync account changed');
  }

  return {
    async load(account) {
      assertAccount(account);
      return file.readStrict();
    },
    async update(account, change) {
      assertAccount(account);
      await file.updateAtomic((current) => {
        assertAccount(account);
        return shape.normalize(change(current.value));
      });
    },
  };
}

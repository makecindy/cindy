import { createHash } from 'node:crypto';
import { createOverrideSettingsFile } from '../maker-host/override-settings-file.js';
import type { ProviderSyncStorage } from './providerSyncCore.js';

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

export function createProviderSyncFileStorage(ports: {
  account(): string | null;
  filePath(): string;
  assertWritable?: () => void;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}): ProviderSyncStorage {
  const file = createOverrideSettingsFile<StoredFile>({
    filePath: ports.filePath,
    defaults: DEFAULTS,
    normalize,
    log: ports.log,
    label: 'provider-sync',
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
        return normalize(change(current.value));
      });
    },
  };
}

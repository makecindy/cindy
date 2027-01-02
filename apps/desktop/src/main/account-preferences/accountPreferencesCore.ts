import { randomUUID } from 'node:crypto';

const MAX_WRITE_ATTEMPTS = 4;

export class AccountPreferenceError extends Error {
  constructor(readonly code: string, readonly status?: number) {
    super(code);
    this.name = 'AccountPreferenceError';
  }
}

export type AccountPreferenceRequest = (
  path: string,
  init: { method: 'GET' | 'POST'; body?: unknown; assertCurrent?: () => void },
) => Promise<unknown>;

export interface AccountPreferenceRow {
  value: unknown;
  revision: number;
}

export interface AccountPreferences {
  read(key: string, assertCurrent?: () => void): Promise<AccountPreferenceRow>;
  write(key: string, value: unknown, expectedRevision: number, assertCurrent?: () => void): Promise<number>;
  update(key: string, update: (value: unknown) => unknown, assertCurrent?: () => void): Promise<void>;
}

export function isAccountPreferenceConflict(error: unknown): boolean {
  return error instanceof AccountPreferenceError && error.code === 'REVISION_CONFLICT';
}

export function invalidAccountPreferenceResponse(): AccountPreferenceError {
  return new AccountPreferenceError('INVALID_RESPONSE');
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function isPreferenceRow(row: unknown): row is AccountPreferenceRow & { key: string } {
  return isRecord(row) && typeof row.key === 'string' && row.key.length > 0 && row.value !== undefined
    && Number.isSafeInteger(row.revision) && (row.revision as number) >= 0;
}

function selectPreferenceRow(response: unknown, key: string): AccountPreferenceRow {
  const rows = isRecord(response) && Object.keys(response).length === 0 ? [] : response;
  if (!Array.isArray(rows) || !rows.every(isPreferenceRow)) throw invalidAccountPreferenceResponse();
  const row = rows.find((item) => item.key === key);
  return row ? { value: row.value, revision: row.revision } : { value: null, revision: 0 };
}

export function createAccountPreferences(ports: {
  request: AccountPreferenceRequest;
  operationPrefix: string;
}): AccountPreferences {
  async function read(key: string, assertCurrent?: () => void): Promise<AccountPreferenceRow> {
    const response = await ports.request(`/preferences?key=${encodeURIComponent(key)}`, { method: 'GET', assertCurrent });
    return selectPreferenceRow(response, key);
  }

  async function write(key: string, value: unknown, expectedRevision: number, assertCurrent?: () => void): Promise<number> {
    const result = await ports.request('/preferences', {
      method: 'POST',
      body: { operationId: `${ports.operationPrefix}.${randomUUID()}`, key, expectedRevision, value },
      assertCurrent,
    });
    const revision = (result as { revision?: unknown } | null)?.revision;
    return typeof revision === 'number' ? revision : expectedRevision + 1;
  }

  async function update(key: string, change: (value: unknown) => unknown, assertCurrent?: () => void): Promise<void> {
    for (let attempt = 0; attempt < MAX_WRITE_ATTEMPTS; attempt += 1) {
      const { value, revision } = await read(key, assertCurrent);
      assertCurrent?.();
      const next = change(value);
      if (next === undefined) return;
      try {
        await write(key, next, revision, assertCurrent);
        return;
      } catch (error) {
        if (isAccountPreferenceConflict(error)) continue;
        throw error;
      }
    }
    throw new AccountPreferenceError('REVISION_CONFLICT');
  }

  return { read, write, update };
}

export interface AccountPreferenceChanges {
  subscribe(listener: (key: string) => void): () => void;
  notify(key: string): void;
}

export function createAccountPreferenceChanges(ports: {
  onListenerError(error: unknown): void;
}): AccountPreferenceChanges {
  const listeners = new Set<(key: string) => void>();
  return {
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notify(key) {
      for (const listener of [...listeners]) {
        try { listener(key); } catch (error) { ports.onListenerError(error); }
      }
    },
  };
}

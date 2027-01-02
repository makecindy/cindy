import {
  PROVIDER_SYNC_SWITCH_KEY,
  parseProviderSyncSwitch,
  providerSyncSwitchValue,
} from '@cindy/model-providers/provider-use';
import { AccountPreferenceError, type AccountPreferences } from '../account-preferences/accountPreferencesCore.js';

export const PROVIDER_SYNC_SWITCH_RETRY_MS = 30_000;
export const PROVIDER_SYNC_SWITCH_MAX_RETRY_MS = 10 * 60_000;
export const PROVIDER_SYNC_SWITCH_CHANGE_DEBOUNCE_MS = 1_000;

export type ProviderSyncForced = 'on' | 'off' | null;

export function providerSyncForcedByEnv(value: string | undefined): ProviderSyncForced {
  if (value === '1') return 'on';
  if (value === '0') return 'off';
  return null;
}

export interface ProviderSyncSwitchStorage {
  load(account: string): Promise<unknown>;
  update(account: string, change: (current: unknown) => unknown): Promise<void>;
}

export interface ProviderSyncSwitchPorts {
  preferences: AccountPreferences;
  storage: ProviderSyncSwitchStorage;
  account(): string | null;
  deviceId(): string | null;
  forced(): ProviderSyncForced;
  now(): number;
  log: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface ProviderSyncSwitchState {
  signedIn: boolean;
  on: boolean;
  known: boolean;
  forced: ProviderSyncForced;
}

export interface ProviderSyncSwitch {
  start(): void;
  stop(): void;
  state(): ProviderSyncSwitchState;
  subscribe(listener: () => void): () => void;
  notifyPreferenceChanged(key: string): void;
  check(): void;
  set(on: boolean, assertAllowed?: () => void): Promise<ProviderSyncSwitchState>;
}

function isRecord(value: unknown): value is Record<string, unknown> {
  return typeof value === 'object' && value !== null && !Array.isArray(value);
}

function cachedOn(raw: unknown): boolean | null {
  return isRecord(raw) && raw.v === 1 && typeof raw.on === 'boolean' ? raw.on : null;
}

function errorCode(error: unknown): string {
  const code = (error as { code?: unknown } | null)?.code;
  return typeof code === 'string' && /^[A-Z0-9_]{1,40}$/.test(code) ? code : 'UNKNOWN';
}

export function createProviderSyncSwitch(ports: ProviderSyncSwitchPorts): ProviderSyncSwitch {
  let started = false;
  let epoch = 0;
  let account: string | null = null;
  let on = false;
  let known = false;
  let reading: Promise<void> | null = null;
  let written = 0;
  let retryTimer: ReturnType<typeof setTimeout> | null = null;
  let changeTimer: ReturnType<typeof setTimeout> | null = null;
  let failures = 0;
  let lastFailure: string | null = null;
  let lastEmitted = '';
  const listeners = new Set<() => void>();

  function state(): ProviderSyncSwitchState {
    const forced = ports.forced();
    if (forced) return { signedIn: account !== null, on: forced === 'on' && account !== null, known: true, forced };
    return { signedIn: account !== null, on: account !== null && on, known: account === null || known, forced: null };
  }

  function emit(): void {
    const next = JSON.stringify(state());
    if (next === lastEmitted) return;
    lastEmitted = next;
    for (const listener of [...listeners]) {
      try { listener(); } catch { ports.log.warn('provider sync switch listener failed'); }
    }
  }

  function clearTimers(): void {
    if (retryTimer) clearTimeout(retryTimer);
    retryTimer = null;
    if (changeTimer) clearTimeout(changeTimer);
    changeTimer = null;
  }

  function adopt(): boolean {
    const next = started ? ports.account() : null;
    if (next === account) return account !== null;
    epoch += 1;
    account = next;
    on = false;
    known = false;
    reading = null;
    written = 0;
    failures = 0;
    lastFailure = null;
    clearTimers();
    if (account !== null && !ports.forced()) {
      const at = epoch;
      const owner = account;
      void ports.storage.load(owner).then((raw) => {
        if (at !== epoch || known) return;
        const kept = cachedOn(raw);
        if (kept === null) return;
        on = kept;
        emit();
      }, () => undefined);
      void read(at);
    }
    emit();
    return account !== null;
  }

  function current(at: number): boolean {
    adopt();
    return at === epoch;
  }

  async function remember(owner: string, value: boolean): Promise<void> {
    try {
      const kept = cachedOn(await ports.storage.load(owner));
      if (kept === value || (kept === null && !value)) return;
      await ports.storage.update(owner, () => ({ v: 1, on: value }));
    } catch {
      ports.log.warn('provider sync switch could not be kept on this computer');
    }
  }

  function settle(at: number, value: boolean): void {
    if (!current(at) || account === null) return;
    const owner = account;
    const changed = !known || on !== value;
    on = value;
    known = true;
    failures = 0;
    lastFailure = null;
    if (changed) {
      ports.log.info('provider sync switch read', { on: value });
      void remember(owner, value);
    }
    emit();
  }

  function retry(at: number): void {
    if (retryTimer || at !== epoch) return;
    failures += 1;
    const wait = Math.min(PROVIDER_SYNC_SWITCH_MAX_RETRY_MS, PROVIDER_SYNC_SWITCH_RETRY_MS * 2 ** Math.min(failures - 1, 8));
    retryTimer = setTimeout(() => {
      retryTimer = null;
      if (current(at)) void read(at);
    }, wait);
  }

  function read(at: number): Promise<void> {
    if (reading) return reading;
    const wrote = written;
    let stale = false;
    const task = (async () => {
      try {
        const row = await ports.preferences.read(PROVIDER_SYNC_SWITCH_KEY, () => {
          if (!current(at)) throw new AccountPreferenceError('ACCOUNT_CHANGED');
        });
        if (written !== wrote) {
          stale = true;
          return;
        }
        settle(at, parseProviderSyncSwitch(row.value)?.on === true);
      } catch (error) {
        if (!current(at)) return;
        const code = errorCode(error);
        if (code !== lastFailure) ports.log.warn('provider sync switch read failed', { code });
        lastFailure = code;
        retry(at);
      }
    })().finally(() => {
      if (reading === task) reading = null;
      if (stale && current(at)) void read(at);
    });
    if (at === epoch) reading = task;
    return task;
  }

  return {
    start() {
      if (started) return;
      started = true;
      adopt();
    },
    stop() {
      started = false;
      adopt();
    },
    state() {
      adopt();
      return state();
    },
    subscribe(listener) {
      listeners.add(listener);
      return () => { listeners.delete(listener); };
    },
    notifyPreferenceChanged(key) {
      if (key !== PROVIDER_SYNC_SWITCH_KEY || !adopt() || changeTimer || ports.forced()) return;
      const at = epoch;
      changeTimer = setTimeout(() => {
        changeTimer = null;
        if (current(at)) void read(at);
      }, PROVIDER_SYNC_SWITCH_CHANGE_DEBOUNCE_MS);
    },
    check() {
      if (!adopt() || ports.forced()) return;
      if (retryTimer) {
        clearTimeout(retryTimer);
        retryTimer = null;
      }
      void read(epoch);
    },
    async set(value, assertAllowed) {
      if (!adopt()) throw new AccountPreferenceError('AUTH_REQUIRED');
      const at = epoch;
      const by = ports.deviceId();
      const assertCurrent = () => {
        if (!current(at)) throw new AccountPreferenceError('ACCOUNT_CHANGED');
        assertAllowed?.();
      };
      await ports.preferences.update(PROVIDER_SYNC_SWITCH_KEY, (raw) => {
        const existing = parseProviderSyncSwitch(raw);
        if (existing?.on === value) return undefined;
        return providerSyncSwitchValue(value, Math.max(ports.now(), (existing?.updatedAt ?? 0) + 1), by);
      }, assertCurrent);
      if (current(at)) written += 1;
      settle(at, value);
      ports.log.info('provider sync switch changed', { on: value });
      return state();
    },
  };
}

import { PROVIDER_LIST_INDEX_KEY, PROVIDER_USE_HEADER_KEY } from '@cindy/model-providers/provider-use';
import {
  AccountPreferenceError,
  type AccountPreferenceRequest,
} from '../../account-preferences/accountPreferencesCore.js';
import type { ProviderSyncStorage } from '../providerSyncCore.js';

export interface Call { account: string; method: 'GET' | 'POST'; key: string }
export interface Session { account: string | null; online: boolean; deviceId: string | null; appVersion?: string }

export function label(key: string): string {
  if (key === PROVIDER_LIST_INDEX_KEY) return 'list';
  if (key === PROVIDER_USE_HEADER_KEY) return 'header';
  return key.startsWith(`${PROVIDER_USE_HEADER_KEY}:`) ? `column:${key.slice(PROVIDER_USE_HEADER_KEY.length + 1)}` : key;
}

export function chatServer() {
  const accounts = new Map<string, Map<string, { value: unknown; revision: number }>>();
  const log: string[] = [];
  let hook: ((call: Call) => void | Promise<void>) | undefined;
  let leaving: ((call: Omit<Call, 'account'>) => void) | undefined;
  let replying: ((call: Call) => void | Promise<void>) | undefined;
  let loseReply = false;
  const wire = <T>(value: T): T => JSON.parse(JSON.stringify(value)) as T;
  const rows = (account = 'alice') => {
    let found = accounts.get(account);
    if (!found) accounts.set(account, (found = new Map()));
    return found;
  };
  return {
    log,
    rows,
    value: (key: string, account = 'alice'): unknown => rows(account).get(key)?.value,
    put(key: string, value: unknown, account = 'alice') {
      rows(account).set(key, { value: wire(value), revision: (rows(account).get(key)?.revision ?? 0) + 1 });
    },
    intercept(next: typeof hook) { hook = next; },
    onLeaving(next: typeof leaving) { leaving = next; },
    onReply(next: typeof replying) { replying = next; },
    loseNextReply() { loseReply = true; },
    client(session: Session): AccountPreferenceRequest {
      return async (path, init) => {
        const key = init.method === 'GET'
          ? decodeURIComponent(path.slice(path.indexOf('key=') + 4))
          : (init.body as { key: string }).key;
        leaving?.({ method: init.method, key });
        const account = session.account;
        init.assertCurrent?.();
        if (!account) throw new AccountPreferenceError('AUTH_REQUIRED');
        log.push(`${init.method} ${label(key)}`);
        await hook?.({ account, method: init.method, key });
        if (!session.online) throw new TypeError('fetch failed');
        const row = rows(account).get(key);
        if (init.method === 'GET') {
          const answer = wire(row ? [{ key, ...row }] : []);
          await replying?.({ account, method: init.method, key });
          return answer;
        }
        const body = init.body as { expectedRevision: number; value: unknown };
        const revision = row?.revision ?? 0;
        if (body.expectedRevision !== revision) throw new AccountPreferenceError('REVISION_CONFLICT', 409);
        rows(account).set(key, { value: wire(body.value), revision: revision + 1 });
        if (loseReply) {
          loseReply = false;
          throw new TypeError('fetch failed');
        }
        return { key, revision: revision + 1 };
      };
    },
  };
}

export function disk() {
  const files = new Map<string, string>();
  let touched = 0;
  let writable = true;
  return {
    touched: () => touched,
    breakWrites(broken = true) { writable = !broken; },
    peek(account = 'alice'): { queue: unknown[]; [part: string]: unknown } {
      const text = files.get(account);
      return { queue: [], ...(text ? (JSON.parse(text) as Record<string, unknown>) : {}) };
    },
    seed(value: unknown, account = 'alice') { files.set(account, JSON.stringify(value)); },
    open(session: Session): ProviderSyncStorage {
      const check = (account: string) => {
        touched += 1;
        if (session.account !== account) throw new Error('account changed');
      };
      const read = (account: string): unknown => {
        const text = files.get(account);
        return text ? JSON.parse(text) : null;
      };
      return {
        async load(account) {
          check(account);
          return read(account);
        },
        async update(account, change) {
          check(account);
          if (!writable) throw new Error('disk is not writable');
          files.set(account, JSON.stringify(change(read(account))));
        },
      };
    },
  };
}

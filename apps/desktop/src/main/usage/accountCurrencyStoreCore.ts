import { promises as fs } from 'node:fs';
import path from 'node:path';

import type { MoneyCurrency } from '../../shared/regionalMoney.js';
import { getCurrentDbClientUserId } from '../localDb/client/current.js';
import { createLogger } from '../logger.js';
import {
  hydrateLastKnownLedgerCurrency,
  resetLedgerCurrencyForAccountSwitch,
} from './ledgerCurrency.js';

const log = createLogger('accountCurrencyStore');

const STORE_VERSION = 1;
const STORE_FILE = 'ledger-currency.json';

interface StorePayload {
  version: number;
  entries: Record<string, MoneyCurrency>;
}

export interface AccountCurrencyStorePorts {
  app: { getPath(name: 'userData'): string };
}

export function createAccountCurrencyStore(ports: AccountCurrencyStorePorts) {
const { app } = ports;

let memo: Record<string, MoneyCurrency> | null = null;
let writeChain: Promise<void> = Promise.resolve();
let hydratedUserId: string | null = null;
let accountGeneration = 0;
let closed = false;

function storePath(): string {
  return path.join(app.getPath('userData'), 'cache', STORE_FILE);
}

function isCurrency(value: unknown): value is MoneyCurrency {
  return value === 'CNY' || value === 'USD';
}

function parseEntries(raw: unknown): Record<string, MoneyCurrency> {
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return {};
  const payload = raw as Partial<StorePayload>;
  if (payload.version !== STORE_VERSION) return {};
  if (!payload.entries || typeof payload.entries !== 'object' || Array.isArray(payload.entries)) {
    return {};
  }
  const out: Record<string, MoneyCurrency> = {};
  for (const [userId, currency] of Object.entries(payload.entries)) {
    if (userId && isCurrency(currency)) out[userId] = currency;
  }
  return out;
}

async function readEntries(): Promise<Record<string, MoneyCurrency>> {
  if (memo) return memo;
  try {
    memo = parseEntries(JSON.parse(await fs.readFile(storePath(), 'utf8')));
  } catch (err) {
    const code =
      typeof err === 'object' && err && 'code' in err ? String((err as { code?: unknown }).code) : '';
    if (code !== 'ENOENT') {
      log.debug('read ledger currency store failed:', err instanceof Error ? err.message : String(err));
    }
    memo = {};
  }
  return memo;
}

function rememberAccountCurrency(
  userId: string | null | undefined,
  currency: MoneyCurrency | null,
): void {
  if (closed || !userId || !currency) return;
  writeChain = writeChain.then(async () => {
    if (closed) return;
    const entries = await readEntries();
    if (closed || entries[userId] === currency) return;
    const next = { ...entries, [userId]: currency };
    const file = storePath();
    const tmp = `${file}.${process.pid}.${Math.random().toString(36).slice(2, 8)}.tmp`;
    try {
      await fs.mkdir(path.dirname(file), { recursive: true });
      const payload: StorePayload = { version: STORE_VERSION, entries: next };
      await fs.writeFile(tmp, JSON.stringify(payload), 'utf8');
      await fs.rename(tmp, file);
      memo = next;
      log.info(`ledger currency remembered: user=${userId} currency=${currency}`);
    } catch (err) {
      log.warn(
        'persist ledger currency failed:',
        err instanceof Error ? err.message : String(err),
      );
      await fs.rm(tmp, { force: true }).catch(() => undefined);
    }
  });
}

function noteActiveAccount(userId: string | null | undefined): void {
  if (!userId) return;
  if (hydratedUserId === userId) return;
  if (hydratedUserId) {
    resetLedgerCurrencyForAccountSwitch();
    log.info(`ledger currency reset for account switch: ${hydratedUserId} -> ${userId}`);
  }
  hydratedUserId = userId;
  accountGeneration += 1;
}

async function hydrateAccountCurrency(userId?: string): Promise<MoneyCurrency | null> {
  const resolved = userId ?? getCurrentDbClientUserId();
  if (!resolved) return null;
  noteActiveAccount(resolved);
  const generation = accountGeneration;
  const entries = await readEntries();
  if (accountGeneration !== generation) {
    log.info(
      `ledger currency hydrate discarded: account changed during read (user=${resolved}, ` +
        `generation ${generation} -> ${accountGeneration})`,
    );
    return null;
  }
  const currency = entries[resolved] ?? null;
  if (currency) {
    hydrateLastKnownLedgerCurrency(currency);
    log.info(`ledger currency hydrated: user=${resolved} currency=${currency}`);
  }
  return currency;
}

function open(): void {
  closed = false;
}

async function drain(): Promise<void> {
  closed = true;
  await writeChain;
}

function __resetAccountCurrencyStoreForTesting(): void {
  accountGeneration = 0;
  memo = null;
  writeChain = Promise.resolve();
  hydratedUserId = null;
  closed = false;
}

async function __flushAccountCurrencyStoreForTesting(): Promise<void> {
  await writeChain;
}

return {
  rememberAccountCurrency, noteActiveAccount, hydrateAccountCurrency, open, drain,
  __resetAccountCurrencyStoreForTesting, __flushAccountCurrencyStoreForTesting,
};
}

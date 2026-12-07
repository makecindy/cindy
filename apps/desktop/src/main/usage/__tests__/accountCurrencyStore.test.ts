import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { mkdtemp, readdir, readFile, rm, writeFile, mkdir } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

const mocks = vi.hoisted(() => ({
  getCurrentDbClientUserId: vi.fn(() => 'user-a' as string | null),
  electronAppGetPath: vi.fn(() => ''),
}));

vi.mock('electron', () => ({
  app: { getPath: mocks.electronAppGetPath },
}));
vi.mock('../../logger', () => ({
  createLogger: () => ({
    info: vi.fn(),
    debug: vi.fn(),
    warn: vi.fn(),
    error: vi.fn(),
  }),
}));
vi.mock('../../localDb/client/current', () => ({
  getCurrentDbClientUserId: mocks.getCurrentDbClientUserId,
}));

import {
  __flushAccountCurrencyStoreForTesting,
  __resetAccountCurrencyStoreForTesting,
  hydrateAccountCurrency,
  noteActiveAccount,
  rememberAccountCurrency,
} from '../accountCurrencyStore';
import {
  __resetActiveLedgerCurrencyForTesting,
  currentLedgerCurrency,
  isLedgerCurrencyKnown,
} from '../ledgerCurrency';

let tempUserDataDir: string | null = null;

function storeFile(): string {
  if (!tempUserDataDir) throw new Error('temp userData is not initialized');
  return path.join(tempUserDataDir, 'cache', 'ledger-currency.json');
}

async function writeStore(entries: Record<string, string>): Promise<void> {
  const file = storeFile();
  await mkdir(path.dirname(file), { recursive: true });
  await writeFile(file, JSON.stringify({ version: 1, entries }), 'utf8');
}

async function flushWrites(): Promise<void> {
  await __flushAccountCurrencyStoreForTesting();
}

beforeEach(async () => {
  tempUserDataDir = await mkdtemp(path.join(os.tmpdir(), 'cindy-ledger-currency-'));
  mocks.electronAppGetPath.mockReturnValue(tempUserDataDir);
  mocks.getCurrentDbClientUserId.mockReturnValue('user-a');
  __resetAccountCurrencyStoreForTesting();
  __resetActiveLedgerCurrencyForTesting();
});

afterEach(async () => {
  vi.restoreAllMocks();
  if (tempUserDataDir) {
    await rm(tempUserDataDir, { recursive: true, force: true, maxRetries: 5, retryDelay: 100 });
    tempUserDataDir = null;
  }
});

describe('hydrate across an account switch', () => {
  const interleavings: Array<{ name: string; during: string[]; committed: boolean }> = [
    { name: '期间无任何账号事件', during: [], committed: true },
    { name: '期间重复 note 同一账号', during: ['user-a', 'user-a'], committed: true },
    { name: '切走未回 (A→B)', during: ['user-b'], committed: false },
    { name: '切走又切回 (A→B→A)', during: ['user-b', 'user-a'], committed: false },
    { name: '绕一圈再回 (A→B→C→A)', during: ['user-b', 'user-c', 'user-a'], committed: false },
  ];

  for (const { name, during, committed } of interleavings) {
    it(`${committed ? 'commits' : 'discards'} the hydrate — ${name}`, async () => {
      await writeStore({ 'user-a': 'CNY', 'user-b': 'USD', 'user-c': 'USD' });

      const pending = hydrateAccountCurrency('user-a');
      for (const userId of during) noteActiveAccount(userId);

      await expect(pending).resolves.toBe(committed ? 'CNY' : null);
      if (committed) {
        expect(currentLedgerCurrency()).toBe('CNY');
      } else {
        expect(isLedgerCurrencyKnown()).toBe(false);
        expect(currentLedgerCurrency()).toBe('USD');
      }
    });
  }

  it('hydrates normally when the account stays put', async () => {
    await writeStore({ 'user-a': 'CNY' });
    await expect(hydrateAccountCurrency('user-a')).resolves.toBe('CNY');
    expect(currentLedgerCurrency()).toBe('CNY');
  });

  it('drops the previous account currency on switch', async () => {
    await writeStore({ 'user-a': 'CNY' });
    await hydrateAccountCurrency('user-a');
    expect(currentLedgerCurrency()).toBe('CNY');

    noteActiveAccount('user-b');
    expect(isLedgerCurrencyKnown()).toBe(false);
    expect(currentLedgerCurrency()).toBe('USD');
  });

  it('returns null without touching the ledger when no user is known', async () => {
    mocks.getCurrentDbClientUserId.mockReturnValue(null);
    await expect(hydrateAccountCurrency()).resolves.toBeNull();
    expect(isLedgerCurrencyKnown()).toBe(false);
  });
});

describe('persistence durability', () => {
  it('writes atomically and leaves no temp file behind', async () => {
    rememberAccountCurrency('user-a', 'CNY');
    await flushWrites();

    const raw = await readFile(storeFile(), 'utf8');
    expect(JSON.parse(raw)).toEqual({ version: 1, entries: { 'user-a': 'CNY' } });

    const leftovers = (await readdir(path.dirname(storeFile()))).filter((name) =>
      name.endsWith('.tmp'),
    );
    expect(leftovers).toEqual([]);
  });

  it('retries after a transient write failure instead of giving up for the process', async () => {
    const fsp = await import('node:fs/promises');
    const renameSpy = vi
      .spyOn(fsp.default, 'rename')
      .mockRejectedValueOnce(new Error('EBUSY: transient'));

    rememberAccountCurrency('user-a', 'CNY');
    await flushWrites();
    expect(renameSpy).toHaveBeenCalledTimes(1);
    await expect(readFile(storeFile(), 'utf8').catch(() => null)).resolves.toBeNull();

    renameSpy.mockRestore();
    rememberAccountCurrency('user-a', 'CNY');
    await flushWrites();
    expect(JSON.parse(await readFile(storeFile(), 'utf8')).entries).toEqual({
      'user-a': 'CNY',
    });
  });

  it('keeps other accounts when appending a new one', async () => {
    await writeStore({ 'user-b': 'USD' });
    rememberAccountCurrency('user-a', 'CNY');
    await flushWrites();

    expect(JSON.parse(await readFile(storeFile(), 'utf8')).entries).toEqual({
      'user-b': 'USD',
      'user-a': 'CNY',
    });
  });

  it('treats a truncated store as empty instead of throwing', async () => {
    const file = storeFile();
    await mkdir(path.dirname(file), { recursive: true });
    await writeFile(file, '{"version":1,"entr', 'utf8');

    await expect(hydrateAccountCurrency('user-a')).resolves.toBeNull();
    expect(isLedgerCurrencyKnown()).toBe(false);
  });

  it('ignores a store written by a future version', async () => {
    await mkdir(path.dirname(storeFile()), { recursive: true });
    await writeFile(
      storeFile(),
      JSON.stringify({ version: 99, entries: { 'user-a': 'CNY' } }),
      'utf8',
    );
    await expect(hydrateAccountCurrency('user-a')).resolves.toBeNull();
  });
});

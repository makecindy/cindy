import { readFileSync } from 'node:fs';
import path from 'node:path';
import {
  codexAccountHome,
  codexAccountState,
  isCodexAccountProvider,
  parseCodexAccountIdentity,
} from '../maker-host/codex-account-auth.desktop.js';
import { readNativeAccountUsage, type NativeAccountUsageRead } from './nativeCli.js';
import { NEAR_RESERVE_USAGE_TTL_MS, poolQuotaCurrent, poolReserveHold, type PoolReserveHold } from './poolSchedulingCore.js';

const FAILED_READ_TTL_MS = 3_000;
const MAX_ACCOUNT_CHANGES = 3;

interface SignedInAccount {
  home: string;
  principal: string;
}

interface Reading {
  principal: string;
  usage?: NativeAccountUsageRead;
  attemptedAt?: number;
  pending?: Promise<void>;
}

const readings = new Map<string, Reading>();

function signedInAccount(providerId: string): SignedInAccount | null {
  if (!codexAccountState(providerId).authenticated) return null;
  const home = codexAccountHome(providerId);
  const identity = parseCodexAccountIdentity(readFileSync(path.join(home, 'auth.json'), 'utf8'));
  return identity && { home, principal: identity.principal };
}

function sameAccount(a: SignedInAccount, b: SignedInAccount | null): boolean {
  return a.home === b?.home && a.principal === b.principal;
}

async function refresh(reading: Reading, account: SignedInAccount, providerId: string): Promise<void> {
  for (let attempt = 0; attempt < 2; attempt += 1) {
    const usage = await readNativeAccountUsage('openai', account.home).catch(() => undefined);
    if (!sameAccount(account, signedInAccount(providerId))) return;
    if (usage) reading.usage = usage;
    reading.attemptedAt = Date.now();
    if (poolQuotaCurrent('openai', reading.usage, Date.now())) return;
  }
}

async function readUsage(account: SignedInAccount, providerId: string): Promise<NativeAccountUsageRead | undefined> {
  let reading = readings.get(account.home);
  if (reading?.principal !== account.principal) {
    reading = { principal: account.principal };
    readings.set(account.home, reading);
  }
  const current = reading;
  const now = Date.now();
  const ttl = poolQuotaCurrent('openai', current.usage, now) ? NEAR_RESERVE_USAGE_TTL_MS : FAILED_READ_TTL_MS;
  const age = current.attemptedAt === undefined ? ttl : now - current.attemptedAt;
  if (!current.pending && (age < 0 || age >= ttl)) {
    current.pending = refresh(current, account, providerId).finally(() => { current.pending = undefined; });
  }
  await current.pending;
  return current.usage;
}

export async function readStandaloneCodexReserveHold(
  providerId: string, model: string, reservePercent: number,
): Promise<PoolReserveHold | null> {
  if (reservePercent <= 0 || !isCodexAccountProvider(providerId)) return null;
  for (let attempt = 0; attempt < MAX_ACCOUNT_CHANGES; attempt += 1) {
    const account = signedInAccount(providerId);
    if (!account) return null;
    const usage = await readUsage(account, providerId);
    if (sameAccount(account, signedInAccount(providerId)))
      return poolReserveHold('openai', usage, model, reservePercent, Date.now());
  }
  return 'quotaUnreadable';
}

import { existsSync, readFileSync } from 'node:fs';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { parseCodexAccountIdentity } from '../maker-host/codex-auth-identity.js';
import { NEAR_RESERVE_USAGE_TTL_MS, poolQuotaCurrent, poolReserveHold, type PoolReserveHold } from './poolSchedulingCore.js';

const FAILED_READ_TTL_MS = 3_000;
const MAX_ACCOUNT_CHANGES = 3;
const MAX_READINGS = 32;
const SIGN_IN_REREAD_DELAY_MS = 100;
const SLOWEST_NATIVE_READ_MS = 15_000 + 150 + 15_000;
const QUOTA_WAIT_LIMIT_MS = 2 * SLOWEST_NATIVE_READ_MS + 4_700;
const FAILURE_REPORT_INTERVAL_MS = 60_000;

type AccountUsage = NonNullable<Parameters<typeof poolQuotaCurrent>[1]>;

export interface StandaloneCodexReservePorts {
  isCodexAccountProvider(providerId: string): boolean;
  codexAccountHome(providerId: string): string;
  readUsage(account: { providerId: string; home: string }): Promise<AccountUsage>;
}

type SignInFailure = 'READ_FAILED' | 'INCOMPLETE' | 'ACCOUNT_MISMATCH';
export type ReportReserveFailure = (
  ...failure: ['sign-in', SignInFailure | 'KEEPS_CHANGING'] | ['quota', 'READ_FAILED' | 'OUTDATED' | 'TIMED_OUT']
) => void;

export function throttleReserveFailures(warn: (failure: { stage: string; code: string }) => void): (stage: string, code: string) => void {
  const loggedAt = new Map<string, number>();
  return (stage, code) => {
    const key = `${stage}:${code}`;
    const now = Date.now();
    const last = loggedAt.get(key);
    if (last !== undefined && now >= last && now - last < FAILURE_REPORT_INTERVAL_MS) return;
    loggedAt.set(key, now);
    warn({ stage, code });
  };
}

interface SignedInAccount {
  state: 'signed-in';
  home: string;
  principal: string;
}
type SignIn = SignedInAccount | { state: 'not-checked' } | { state: 'unreadable'; code: SignInFailure };

interface Reading {
  principal: string;
  usage?: AccountUsage;
  attemptedAt?: number;
  pending?: Promise<void>;
}

function parseSignIn(home: string, auth: string): SignIn {
  const login = JSON.parse(auth) as { auth_mode?: unknown; OPENAI_API_KEY?: unknown; tokens?: { access_token?: unknown } | null } | null;
  const hasApiKey = typeof login?.OPENAI_API_KEY === 'string' && login.OPENAI_API_KEY.trim().length > 0;
  if (hasApiKey && (login?.auth_mode === 'apikey' || (login?.auth_mode == null && !login?.tokens?.access_token)))
    return { state: 'not-checked' };
  const identity = parseCodexAccountIdentity(auth);
  if (!identity) return { state: 'unreadable', code: 'INCOMPLETE' };
  const saved = JSON.parse(readFileSync(path.join(home, 'account.json'), 'utf8')) as { principal?: unknown } | null;
  return saved?.principal === identity.principal
    ? { state: 'signed-in', home, principal: identity.principal }
    : { state: 'unreadable', code: 'ACCOUNT_MISMATCH' };
}

function sameAccount(a: SignedInAccount, b: SignIn): boolean {
  return b.state === 'signed-in' && a.home === b.home && a.principal === b.principal;
}

async function finishesWithin(work: Promise<void>, ms: number): Promise<boolean> {
  let timer: NodeJS.Timeout | undefined;
  try {
    return await Promise.race([
      work.then(() => true),
      new Promise<false>(resolve => { timer = setTimeout(() => resolve(false), ms); }),
    ]);
  } finally {
    clearTimeout(timer);
  }
}

export function createStandaloneCodexReserve(ports: StandaloneCodexReservePorts) {
  const readings = new Map<string, Reading>();

  function readSignInOnce(providerId: string): SignIn {
    try {
      const home = ports.codexAccountHome(providerId);
      if (['disconnected', 'invalidated'].some(marker => existsSync(path.join(home, marker)))) return { state: 'not-checked' };
      const authFile = path.join(home, 'auth.json');
      let auth: string;
      try {
        auth = readFileSync(authFile, 'utf8');
      } catch (error) {
        if ((error as NodeJS.ErrnoException).code === 'ENOENT') return { state: 'not-checked' };
        throw error;
      }
      return parseSignIn(home, auth);
    } catch (error) {
      return { state: 'unreadable', code: error instanceof SyntaxError ? 'INCOMPLETE' : 'READ_FAILED' };
    }
  }

  async function readSignIn(providerId: string): Promise<SignIn> {
    const signIn = readSignInOnce(providerId);
    if (signIn.state !== 'unreadable') return signIn;
    await delay(SIGN_IN_REREAD_DELAY_MS);
    return readSignInOnce(providerId);
  }

  async function refresh(
    reading: Reading, account: SignedInAccount, providerId: string, report: ReportReserveFailure, abandoned: AbortSignal,
  ): Promise<void> {
    for (let attempt = 0; attempt < 2; attempt += 1) {
      const usage = await ports.readUsage({ providerId, home: account.home }).catch(() => undefined);
      const signIn = await readSignIn(providerId);
      if (abandoned.aborted || !sameAccount(account, signIn)) return;
      if (usage) reading.usage = usage;
      reading.attemptedAt = Date.now();
      const current = poolQuotaCurrent('openai', reading.usage, Date.now());
      if (!usage) report('quota', 'READ_FAILED');
      else if (!current) report('quota', 'OUTDATED');
      if (current) return;
    }
  }

  async function refreshOrAbandon(
    reading: Reading, account: SignedInAccount, providerId: string, report: ReportReserveFailure,
  ): Promise<void> {
    const abandon = new AbortController();
    if (await finishesWithin(refresh(reading, account, providerId, report, abandon.signal), QUOTA_WAIT_LIMIT_MS)) return;
    abandon.abort();
    reading.attemptedAt = Date.now();
    report('quota', 'TIMED_OUT');
  }

  function trimReadings(limit: number): void {
    for (const [home, reading] of readings) {
      if (readings.size <= limit) return;
      if (!reading.pending) readings.delete(home);
    }
  }

  function readingFor(account: SignedInAccount): Reading {
    const known = readings.get(account.home);
    if (known?.principal === account.principal) return known;
    const reading: Reading = { principal: account.principal };
    readings.delete(account.home);
    trimReadings(MAX_READINGS - 1);
    readings.set(account.home, reading);
    return reading;
  }

  async function readUsage(
    account: SignedInAccount, providerId: string, report: ReportReserveFailure, waitMs: number,
  ): Promise<AccountUsage | undefined> {
    const reading = readingFor(account);
    const now = Date.now();
    const ttl = poolQuotaCurrent('openai', reading.usage, now) ? NEAR_RESERVE_USAGE_TTL_MS : FAILED_READ_TTL_MS;
    const age = reading.attemptedAt === undefined ? ttl : now - reading.attemptedAt;
    if (!reading.pending && (age < 0 || age >= ttl)) {
      reading.pending = refreshOrAbandon(reading, account, providerId, report).finally(() => {
        reading.pending = undefined;
        trimReadings(MAX_READINGS);
      });
    }
    if (reading.pending) await finishesWithin(reading.pending, waitMs);
    return reading.usage;
  }

  async function readStandaloneCodexReserveHold(
    providerId: string, model: string, reservePercent: number, report: ReportReserveFailure,
  ): Promise<PoolReserveHold | null> {
    if (reservePercent <= 0 || !ports.isCodexAccountProvider(providerId)) return null;
    const startedAt = performance.now();
    let signIn = await readSignIn(providerId);
    for (let attempt = 0; attempt < MAX_ACCOUNT_CHANGES && signIn.state === 'signed-in'; attempt += 1) {
      const account = signIn;
      const waitMs = Math.max(0, QUOTA_WAIT_LIMIT_MS - (performance.now() - startedAt));
      const usage = await readUsage(account, providerId, report, waitMs);
      signIn = await readSignIn(providerId);
      if (sameAccount(account, signIn)) return poolReserveHold('openai', usage, model, reservePercent, Date.now());
    }
    if (signIn.state === 'not-checked') return null;
    report('sign-in', signIn.state === 'unreadable' ? signIn.code : 'KEEPS_CHANGING');
    return 'quotaUnreadable';
  }

  return { readStandaloneCodexReserveHold };
}

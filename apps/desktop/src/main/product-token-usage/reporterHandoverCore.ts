import { createServerApiClient, type ServerApiClientPorts } from '../serverApiClient.js';
import { randomUUID } from 'node:crypto';
import { realpathSync } from 'node:fs';
import type { AnalyticsSettingsPayload } from '../../shared/analyticsSettings.js';
import type { CurrentDbClientSnapshot } from '../localDb/client/current.js';
import { reportingWindowId, type TokenEnrollment } from './enrollmentCore.js';
import { captureProfileDirectory } from './revocationCore.js';

type Check = () => void;
type Action = 'enable' | 'disable' | 'accept' | 'reset';
type Owner = { dataOwnerId: string | null; ownerGeneration: number };
type Receipt = { ticket: string; settings: AnalyticsSettingsPayload };

function refuse(): never { throw new Error('Statistics handover is not current'); }

export async function sendReportingBatch(ports: ServerApiClientPorts, baseUrl: string, body: object,
  lifetime: AbortSignal, guard: Check) {
  const deadline = new AbortController();
  const signal = AbortSignal.any([lifetime, deadline.signal]);
  const timer = setTimeout(() => deadline.abort(), 15_000);
  try {
    const request = createServerApiClient({
      ...ports,
      async fetch(url, init) {
        guard();
        signal.throwIfAborted();
        const response = await ports.fetch(url, { ...init, signal });
        if (signal.aborted) {
          await response.body?.cancel();
          signal.throwIfAborted();
        }
        return response;
      },
    });
    const response = await request<{ accepted: boolean }>('/api/model-access/product-token-usage', {
      method: 'POST', body, baseUrl: () => baseUrl, beforeHop: guard,
      redactErrorDetails: true, skipAutoRefresh: true, skipSessionInvalidation: true,
    });
    signal.throwIfAborted();
    guard();
    if (response?.accepted !== true) throw new Error('Unacknowledged batch');
  } finally { clearTimeout(timer); }
}

export function createReportingTasks() {
  const pending = new Set<Promise<void>>();
  let closed = false;
  async function run<T>(start: () => Promise<T>) {
    if (closed) refuse();
    const done = Promise.withResolvers<void>();
    pending.add(done.promise);
    try { return await start(); }
    finally { pending.delete(done.promise); done.resolve(); }
  }
  const stop = async (interrupt: Check) => {
    closed = true;
    interrupt();
    await Promise.all(pending);
  };
  return { run, stop, closed: () => closed };
}

export interface ReporterAuthority {
  readonly profile: string;
  readonly generation: object;
  owner(): Owner;
  database(): CurrentDbClientSnapshot | null;
  assertExclusive(): void;
  assertPeer(peer: string): void;
  acceptTerms(check: Check): void;
  notify(peer: string, settings: AnalyticsSettingsPayload, deliver: Check): void;
}

export interface ProductReporter {
  prepare(): void;
  interrupt(): void;
  revokeAll(): void;
  report: (() => Promise<void>) & { control?: {
    matches(source: ProductReporter): boolean;
    stop(): Promise<void>;
    attach?(): void;
    resume?(check: Check): void;
    dispatch?(call: () => Promise<void>, check: Check): Promise<void>;
    profile(): string;
    identity(): string | null;
    matchesAccount(user: string | null, db: CurrentDbClientSnapshot | null): boolean;
    clean(): boolean;
    revoked(): boolean;
    requireRevocation(): void;
    completeRevocation(): void;
    baseline(owner: string): string | null;
    save(owner: string, enrollment: TokenEnrollment, check: Check): void;
  } };
}

interface Operation {
  ticket: string;
  peer: string;
  action: Action;
  prepared?: { ticket: string; baseline: string | null };
  applied?: AnalyticsSettingsPayload;
  receipt?: Receipt;
}

export function createReporterHandoverCore(authority: ReporterAuthority, source: ProductReporter, ports: {
  suspend(): void;
  active(): boolean;
  apply(action: Action, check: Check): Promise<void>;
  settings(): AnalyticsSettingsPayload;
  permission(enabled: boolean, explicit: boolean | undefined, check: Check): void;
}) {
  const tokens = source.report.control ?? refuse();
  if (!tokens.matches(source)) refuse();
  const { generation, profile } = authority;
  const root = realpathSync.native(profile), physical = captureProfileDirectory(root).identity;
  const owner = { ...authority.owner() }, db = authority.database(), account = tokens.identity();
  const version = randomUUID(), tasks = createReportingTasks();
  const tickets = new Set<string>();
  let ready = false, busy = false, operation: Operation | undefined;
  const matches = (stamp?: Owner) => stamp?.dataOwnerId === owner.dataOwnerId && stamp.ownerGeneration === owner.ownerGeneration;
  const current = () => {
    if (!ports.active() || tasks.closed() || !generation || typeof generation !== 'object' || authority.generation !== generation ||
        !tokens.matchesAccount(owner.dataOwnerId, db) || !matches(authority.owner()) || authority.database() !== db || tokens.identity() !== account ||
        (owner.dataOwnerId === null ? !!db || !!account : !owner.dataOwnerId || db?.userId !== owner.dataOwnerId) ||
        source.report.control !== tokens || !tokens.matches(source) || realpathSync.native(tokens.profile()) !== root ||
        realpathSync.native(authority.profile) !== root || captureProfileDirectory(root).identity !== physical) refuse();
    authority.assertExclusive();
  };
  function exclusive<T>(fn: () => Promise<T>) {
    return tasks.run(async () => {
      if (busy) refuse();
      busy = true;
      try { return await fn(); } finally { busy = false; }
    });
  }
  function drainPrevious(ticket: string, signal: AbortSignal, check: Check) {
    return exclusive(async () => {
      if (!ticket || operation) refuse();
      current(); signal.throwIfAborted(); check();
      ports.suspend();
      await tokens.stop();
      current(); signal.throwIfAborted(); check();
      ready = true;
      return ticket;
    });
  }
  function call(peer: string, raw: Record<string, unknown>, signal: AbortSignal, check: Check) {
    return exclusive(async () => {
      const { ticket, action, step } = raw;
      const deliver = () => {
        current();
        signal.throwIfAborted();
        authority.assertPeer(peer);
      };
      const write = () => { deliver(); check(); };
      if (!ready || !peer.trim() || typeof ticket !== 'string' || !ticket.trim() ||
          raw.method !== 'analytics.apply' || raw.version !== version || !matches(raw.owner as Owner) ||
          (action !== 'enable' && action !== 'disable' && action !== 'accept' && action !== 'reset') ||
          (!db && action !== 'accept')) refuse();
      deliver();
      if (step === 'drain') {
        write();
        if (tickets.has(ticket) || tickets.size >= 4096 || (tokens.revoked() && action !== 'disable')) refuse();
        tickets.add(ticket);
        operation = { ticket, action, peer };
        return ticket;
      }
      const op = operation;
      if (!op || op.ticket !== ticket || op.peer !== peer || op.action !== action) refuse();
      if (op.receipt) {
        if (step !== 'finish' || JSON.stringify(ports.settings()) !== JSON.stringify(op.receipt.settings)) refuse();
        return op.receipt;
      }
      write();
      if (step === 'apply') {
        if (op.prepared) return op.prepared;
        if (action === 'disable') tokens.requireRevocation();
        await ports.apply(action, write);
        write();
        if (action === 'accept') { authority.acceptTerms(write); write(); }
        const settings = ports.settings();
        if ((action === 'disable' && (settings.allowed || settings.analyticsEnabled)) ||
            (action === 'enable' && !settings.analyticsEnabled) ||
            (action === 'reset' && settings.analyticsEnabledCustomized) ||
            (action === 'accept' && (!settings.privacyConsentAccepted || settings.legalTermsUpdateRequired))) refuse();
        if (!settings.allowed) ports.permission(false, action === 'disable' ? false : undefined, write);
        const baseline = settings.allowed && db && account ? tokens.baseline(account) ?? 'new' : null;
        write();
        op.applied = settings;
        op.prepared = Object.freeze({ ticket, baseline });
        return op.prepared;
      }
      if (step !== 'finish' || !op.prepared) refuse();
      const { baseline } = op.prepared;
      if (action === 'disable') {
        const row = await db!.client.queryOne<{ remaining: number }>(
          'SELECT (EXISTS (SELECT 1 FROM token_reporting_window) OR EXISTS (SELECT 1 FROM token_reporting_first_day)) AS remaining');
        write();
        if (row?.remaining !== 0 || !tokens.clean()) refuse();
      }
      if (baseline) {
        const next = raw.enrollment as TokenEnrollment | undefined;
        if (!account || !db || !ports.settings().allowed ||
            (baseline === 'new' ? !next?.account || !next.legacy ||
              !/^[a-f0-9]{64}$/.test(next.account.secret) || !/^[a-f0-9]{64}$/.test(next.legacy.secret) ||
              next.legacy.day !== next.account.day || !Number.isSafeInteger(next.account.startsAt) : next !== undefined)) refuse();
        const expected = next ? reportingWindowId(next.account.secret) : baseline;
        const row = await db.client.queryOne<{ generation: string; day: string; starts_at: number }>('SELECT generation,day,starts_at FROM token_reporting_window WHERE id=1');
        write();
        if (row?.generation !== expected || !ports.settings().allowed ||
            next && (row.day !== next.account.day || row.starts_at !== next.account.startsAt)) refuse();
        const stored = tokens.baseline(account);
        if (stored && stored !== expected) refuse();
        if (next && !stored) tokens.save(account, next, write);
        if (tokens.baseline(account) !== expected) refuse();
      } else if (raw.enrollment !== undefined) refuse();
      const settings = ports.settings();
      if (JSON.stringify(settings) !== JSON.stringify(op.applied) ||
          action === 'disable' && (settings.allowed || settings.analyticsEnabled) ||
          Boolean(baseline) !== Boolean(settings.allowed && account && db)) refuse();
      write();
      if (settings.allowed) ports.permission(true, action === 'enable' ? true : undefined, write);
      deliver();
      if (action === 'disable') tokens.completeRevocation();
      op.receipt = Object.freeze({ ticket, settings: Object.freeze({ ...settings }) });
      deliver();
      authority.notify(peer, op.receipt.settings, deliver);
      deliver();
      return op.receipt;
    });
  }
  async function stopAndDrain(ticket: string) {
    if (!ticket) refuse();
    await Promise.all([tasks.stop(ports.suspend), tokens.stop()]);
    return ticket;
  }
  return { generation, profile, assertExclusive: current, drainPrevious, stopAndDrain, call,
    allowed: () => { current(); return ports.settings().allowed; }, version: () => version };
}

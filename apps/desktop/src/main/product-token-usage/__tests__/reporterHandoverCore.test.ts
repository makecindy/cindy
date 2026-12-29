import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { DbClient } from '../../localDb/client/DbClient.js';

const state = vi.hoisted(() => ({
  dir: '', user: 'member' as string | null, change: undefined as (() => void) | undefined,
  quit: undefined as (() => unknown) | undefined, send: vi.fn(),
  handlers: new Map<string, (event: object, arg?: unknown) => unknown>(),
}));
vi.mock('electron', () => ({
  net: { fetch: async (_url: string, init: RequestInit) => {
    const data = await state.send(init.signal);
    return data instanceof Response ? data : Response.json(data);
  } },
  app: { isPackaged: true, getPath: () => state.dir }, BrowserWindow: { getAllWindows: () => [] },
  ipcMain: { handle: (name: string, fn: never) => state.handlers.set(name, fn) },
}));
vi.mock('../../lifecycle', () => ({ onQuit: (_name: string, quit: () => unknown, phase?: string) => {
  const stop = state.quit;
  state.quit = phase === 'async' ? () => { stop?.(); return quit(); } : () => { quit(); };
} }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../maker-host/logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) },
}));
vi.mock('../../authManager', () => ({
  getAccessToken: () => null, getActiveAuthRealm: () => 'cn', getCurrentUserId: () => state.user, isLocalMode: () => false,
  onAuthStateChange: (fn: () => void) => { state.change = fn; return () => { state.change = undefined; }; },
}));
vi.mock("../../maker-host/active-catalog.js", () => ({ getBaseOfficialCatalog: () => undefined, getMagpieDiscoveredProviderIds: () => new Map() }));
vi.mock('../../clientEndpointsService', () => ({ getClientEndpointForRealm: () => 'https://fixture.invalid' }));
vi.mock('../../i18n.desktop.js', () => ({ getResolvedMainLocale: () => 'zh-CN' }));
let db: Database.Database;
let sql: ((query: string) => Promise<void>) | undefined;
beforeEach(() => {
  state.dir = fs.mkdtempSync(path.join(os.tmpdir(), 'analytics-transfer-'));
  state.quit = undefined;
  state.user = 'member';
  state.send.mockReset();
  state.handlers.clear();
  sql = undefined;
  db = new Database(path.join(state.dir, 'account.sqlite'));
  db.exec(fs.readFileSync(new URL('../../../../drizzle/0155_account_usage_first_day.sql', import.meta.url), 'utf8'));
  db.exec(`ALTER TABLE token_reporting_first_day ADD COLUMN harness TEXT; CREATE TABLE daily_token_attribution(day,provider,billing_source,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens);
    CREATE TABLE auxiliary_usage_receipts(day,recorded_at,provider_id,model,harness,input_tokens,output_tokens,cache_read_tokens,cache_create_tokens)`);
});
afterEach(async () => {
  await state.quit?.();
  const usage = await import('../reporting.js');
  await usage.__testing.resetAfterQuit();
  (await import('../../localDb/client/current.js')).clearCurrentDbClient();
  (await import('../../analytics-settings-store.js')).__testing.resetProbe();
  (await import('../../legal-terms-store.js')).__testing.resetSession();
  vi.useRealTimers();
  db.close();
  fs.rmSync(state.dir, { recursive: true, force: true });
});

async function fixture() {
  const current = await import('../../localDb/client/current.js');
  const client = {
    query: async (query: string, args: unknown[] = []) => db.prepare(query).all(...args),
    queryOne: async (query: string, args: unknown[] = []) => db.prepare(query).get(...args),
    exec: async (query: string, args: unknown[] = [], guard?: () => void) => {
      await sql?.(query);
      guard?.();
      db.prepare(query).run(...args);
    },
  } as unknown as DbClient;
  if (state.user) current.setCurrentDbClient(client, state.user);
  const store = await import('../../analytics-settings-store.js');
  if (state.user) store.acceptPrivacyConsent();
  const usage = await import('../reporting.js');
  const service = await import('../../analyticsSettingsService.js');
  service.initAnalyticsSettingsService({
    report: usage.reportTokenUsage, prepare: usage.prepareTokenReporting,
    interrupt: usage.interruptTokenReporting, revokeAll: usage.revokeAllTokenReporting,
  });
  return { store, current, client, usage, service };
}

it('quit waits for an aborted report to leave the network callback', async () => {
  const { usage } = await fixture();
  await usage.captureModelChoice('auto')!();
  const sending = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  state.send.mockImplementation(async signal => { sending.resolve(signal); await release.promise; return { accepted: true }; });
  const report = usage.reportTokenUsage();
  const signal = await sending.promise;
  let done = false;
  const closed = Promise.resolve(state.quit!()).then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = done;
  release.resolve();
  await Promise.all([report, closed]);
  expect(signal.aborted).toBe(true);
  expect(early).toBe(false);
  expect(state.change).toBeUndefined();
});

it('quit waits for old revocation SQL including the second delete', async () => {
  const { usage } = await fixture();
  await usage.reportTokenUsage();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  sql = async query => { if (query.startsWith('DELETE FROM token_reporting_first_day')) { entered.resolve(); await release.promise; } };
  usage.revokeAllTokenReporting();
  await entered.promise;
  let done = false;
  const closed = Promise.resolve(state.quit!()).then(() => { done = true; });
  await new Promise(resolve => setImmediate(resolve));
  const early = done;
  release.resolve();
  await closed;
  expect(early).toBe(false);
});

function connect(f: Awaited<ReturnType<typeof fixture>>) {
  const owner = { dataOwnerId: state.user || null, ownerGeneration: 1 };
  const notify = vi.fn(), acceptTerms = vi.fn();
  const authority = {
    profile: state.dir, generation: {}, owner: () => owner, database: f.current.getCurrentDbClientSnapshot,
    assertExclusive: vi.fn(), assertPeer(peer: string) { if (peer !== 'original') throw new Error('wrong document'); },
    notify, acceptTerms,
  };
  const port = f.service.connectAnalyticsReporter(authority);
  const cancel = new AbortController(), check = vi.fn();
  const drain = () => port.drainPrevious('previous', cancel.signal, check);
  const call = (action: string, step: string, ticket = action, enrollment?: unknown, peer = 'original') =>
    port.call(peer, { method: 'analytics.apply', action, step, ticket, enrollment, owner, version: port.version() }, cancel.signal, check);
  return { port, drain, call, cancel, check, owner, authority };
}

it('drains the original network task even after cancellation, then parks both timers and the original writer', async () => {
  const f = await fixture();
  await f.usage.captureModelChoice('auto')!();
  const entered = Promise.withResolvers<AbortSignal>(), release = Promise.withResolvers<void>();
  state.send.mockImplementation(async signal => { entered.resolve(signal); await release.promise; return { accepted: true }; });
  const old = f.usage.reportTokenUsage();
  const signal = await entered.promise;
  const first = connect(f);
  const timeout = vi.spyOn(globalThis, 'clearTimeout'), interval = vi.spyOn(globalThis, 'clearInterval');
  const pending = first.drain();
  let returned = false;
  const stopped = pending.finally(() => { returned = true; });
  const rejected = expect(stopped).rejects.toThrow();
  first.cancel.abort();
  await new Promise<void>(resolve => setImmediate(resolve));
  const early = returned;
  release.resolve();
  await old;
  await rejected;
  expect(signal.aborted).toBe(true);
  expect(early).toBe(false);
  expect(timeout).toHaveBeenCalled();
  expect(interval).toHaveBeenCalled();
  timeout.mockRestore();
  interval.mockRestore();
  expect(() => connect(f)).toThrow();
  expect(() => state.handlers.get('analytics:settings-set-enabled')!({}, false)).toThrow();
  await first.port.stopAndDrain('retire');
  const next = connect(f);
  expect(await next.drain()).toBe('previous');
  await f.usage.reportTokenUsage();
  expect(f.usage.captureModelChoice('auto')).toBeUndefined();
  expect(state.send).toHaveBeenCalledTimes(1);
  await expect(first.call('enable', 'drain')).rejects.toThrow();
  state.change!();
  expect(() => next.port.allowed()).toThrow();
});

it('waits for an in-flight enrollment and blocks its late SQL and file publication', async () => {
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  sql = async query => { if (query.includes('INSERT INTO token_reporting_window')) { entered.resolve(); await release.promise; } };
  const f = await fixture();
  await entered.promise;
  const t = connect(f);
  const pending = t.drain();
  const status = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve('waiting')))]);
  release.resolve();
  expect(await pending).toBe('previous');
  expect(status).toBe('waiting');
  expect(db.prepare('SELECT * FROM token_reporting_window').all()).toEqual([]);
  expect(fs.existsSync(path.join(state.dir, 'product-token-grants-v1.json'))).toBe(false);
});

it('reconciles failed revocation, confirms both SQL tables, then verifies a new enrollment and delivers the receipt once', async () => {
  const { captureProfileDirectory, clearPinnedTokenGrants, deleteTokenReportingWindow } = await import('../revocationCore.js');
  const { enrollTokenReporting } = await import('../enrollmentCore.js');
  const f = await fixture();
  await f.usage.reportTokenUsage();
  const listener = vi.fn();
  const unsubscribe = f.service.onAnalyticsPermissionChange(listener);
  const t = connect(f);
  await t.drain();
  expect(await t.call('disable', 'drain')).toBe('disable');
  expect(await t.call('disable', 'apply')).toEqual({ ticket: 'disable', baseline: null });
  expect(listener).toHaveBeenCalledWith(false, false);
  await expect(t.call('disable', 'finish')).rejects.toThrow();
  clearPinnedTokenGrants(captureProfileDirectory(state.dir), t.check);
  db.exec(`INSERT INTO token_reporting_first_day(provider,billing,model,generation,input,output,cache_read,cache_write,harness)
    VALUES('p','b','m','old',1,0,0,0,'unknown');
    CREATE TRIGGER busy BEFORE DELETE ON token_reporting_first_day BEGIN SELECT RAISE(ABORT, 'busy'); END`);
  await expect(deleteTokenReportingWindow(f.client, t.check)).rejects.toThrow('busy');
  expect(db.prepare('SELECT * FROM token_reporting_window').all()).toHaveLength(0);
  await expect(t.call('disable', 'finish')).rejects.toThrow();
  await expect(t.call('enable', 'drain')).rejects.toThrow();
  expect(t.authority.notify).not.toHaveBeenCalled();
  db.exec('DROP TRIGGER busy');
  await deleteTokenReportingWindow(f.client, t.check);
  const revoked = await t.call('disable', 'finish');
  expect(revoked).toMatchObject({ settings: { allowed: false } });
  await expect(t.call('disable', 'drain')).rejects.toThrow();
  await t.call('enable', 'drain');
  expect(await t.call('enable', 'apply')).toMatchObject({ baseline: 'new' });
  const grant = await enrollTokenReporting(f.client, t.check);
  await expect(t.call('enable', 'finish', 'enable', { ...grant, account: { ...grant.account, startsAt: 1 } })).rejects.toThrow();
  expect(listener).toHaveBeenCalledTimes(1);
  const receipt = await t.call('enable', 'finish', 'enable', grant);
  expect(receipt).toMatchObject({ settings: { allowed: true } });
  t.check.mockImplementation(() => { throw new Error('held'); });
  expect(await t.call('enable', 'finish', 'enable', grant)).toEqual(receipt);
  expect(t.authority.notify).toHaveBeenCalledTimes(2);
  expect(listener).toHaveBeenCalledTimes(2);
  t.check.mockReset();
  await t.call('reset', 'drain');
  expect(await t.call('reset', 'apply')).toMatchObject({ baseline: expect.stringMatching(/^[0-9a-f]{64}$/) });
  expect(await t.call('reset', 'finish')).toMatchObject({ settings: { analyticsEnabledCustomized: false } });
  unsubscribe();
  t.owner.ownerGeneration++;
  await expect(t.call('reset', 'finish')).rejects.toThrow();
});

it.each(['peer', 'ticket', 'profile', 'lease', 'hold', 'abort', 'user', 'database', 'generation', 'auth'])(
  'does not apply or confirm after %s changes', async reason => {
    const f = await fixture();
    await f.usage.reportTokenUsage();
    const t = connect(f);
    await t.drain();
    await t.call('disable', 'drain');
    if (reason === 'profile') t.authority.profile = path.dirname(state.dir);
    if (reason === 'lease' || reason === 'hold') {
      (reason === 'lease' ? t.authority.assertExclusive : t.check).mockImplementation(() => { throw new Error(reason); });
    }
    if (reason === 'abort') t.cancel.abort();
    if (reason === 'user') state.user = 'other';
    if (reason === 'database') f.current.setCurrentDbClient(f.client, 'member');
    if (reason === 'generation') t.authority.generation = {};
    if (reason === 'auth') state.change!();
    await expect(t.call('disable', 'apply', reason === 'ticket' ? 'stale' : 'disable',
      undefined, reason === 'peer' ? 'foreign' : 'original')).rejects.toThrow();
    expect(f.store.isAnalyticsAllowed()).toBe(true);
    expect(t.authority.notify).not.toHaveBeenCalled();
  });

it('requires the original terms writer before confirming signed-out consent and never enrolls a database', async () => {
  state.user = null;
  const f = await fixture();
  const t = connect(f);
  await t.drain();
  await expect(t.call('enable', 'drain')).rejects.toThrow();
  t.authority.acceptTerms.mockImplementationOnce(() => { throw new Error('terms unavailable'); });
  await t.call('accept', 'drain');
  await expect(t.call('accept', 'apply')).rejects.toThrow('terms unavailable');
  expect(t.authority.notify).not.toHaveBeenCalled();
  const terms = await import('../../legal-terms-store.js');
  t.authority.acceptTerms.mockImplementation(terms.acceptCurrentLegalTerms);
  expect(await t.call('accept', 'apply')).toMatchObject({ baseline: null });
  expect(await t.call('accept', 'finish')).toMatchObject({ settings: { privacyConsentAccepted: true } });
  expect(t.authority.acceptTerms).toHaveBeenCalledTimes(2);
  expect(db.prepare('SELECT * FROM token_reporting_window').all()).toEqual([]);
});

it('holds the successor until SQL exits and refuses a late completion after retirement', async () => {
  const f = await fixture();
  await f.usage.reportTokenUsage();
  const t = connect(f);
  await t.drain();
  await t.call('enable', 'drain');
  await t.call('enable', 'apply');
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const query = f.client.queryOne.bind(f.client);
  vi.spyOn(f.client, 'queryOne').mockImplementationOnce(async (...args) => {
    started.resolve();
    await release.promise;
    return query(...args);
  });
  const finish = t.call('enable', 'finish');
  await started.promise;
  const closed = t.port.stopAndDrain('stop');
  const early = await Promise.race([closed, new Promise(resolve => setImmediate(() => resolve('waiting')))]);
  expect(() => connect(f)).toThrow();
  release.resolve();
  await expect(finish).rejects.toThrow();
  expect(early).toBe('waiting');
  expect(await closed).toBe('stop');
  expect(t.authority.notify).not.toHaveBeenCalled();
  const next = connect(f);
  expect(await next.drain()).toBe('previous');
  await expect(t.port.stopAndDrain('other')).rejects.toThrow();
});

it('keeps a failed legacy cleanup fenced until the original account reconciles it', async () => {
  const f = await fixture();
  await f.usage.reportTokenUsage();
  sql = async () => { throw new Error('offline'); };
  f.usage.revokeAllTokenReporting();
  const t = connect(f);
  await t.drain();
  await expect(t.call('enable', 'drain')).rejects.toThrow();
  await t.port.stopAndDrain('old');
  state.user = 'other';
  f.current.setCurrentDbClient(f.client, state.user);
  const other = connect(f);
  await other.drain();
  await other.call('disable', 'drain');
  await expect(other.call('disable', 'apply')).rejects.toThrow('unresolved');
  expect(db.prepare('SELECT * FROM token_reporting_window').all()).toHaveLength(1);
  expect(f.store.isAnalyticsAllowed()).toBe(true);
});

it('does not mistake an aborted JSON read for a settled response', async () => {
  const f = await fixture();
  await f.usage.captureModelChoice('auto')!();
  const started = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  const response = Response.json({ accepted: true });
  vi.spyOn(response, 'json').mockImplementation(async () => { started.resolve(); await release.promise; return { accepted: true }; });
  state.send.mockResolvedValue(response);
  const old = f.usage.reportTokenUsage();
  await started.promise;
  const t = connect(f);
  const pending = t.drain();
  const early = await Promise.race([pending, new Promise(resolve => setImmediate(() => resolve('waiting')))]);
  release.resolve();
  await old;
  expect(await pending).toBe('previous');
  expect(early).toBe('waiting');
});

async function windowTransfer() {
  const f = await fixture();
  const owner = { dataOwnerId: state.user, ownerGeneration: 4 };
  const generation = {};
  const windows = new Map<object, import('../../host-window-adapters/localSettingsWindowCore.js').RegisteredSettingsWindow>();
  const authority = {
    profile: state.dir, generation, owner: () => owner, database: f.current.getCurrentDbClientSnapshot,
    assertExclusive: vi.fn(), window: (document: object) => windows.get(document) ?? null,
    withPreferenceWriter: async <T>(apply: () => T) => apply(),
  };
  const { peer, analyticsReporter: port } = f.service.connectAnalyticsWindows(authority);
  const open = () => {
    const life = new AbortController(), send = vi.fn();
    const document = { owner: { ...owner }, signal: life.signal };
    const target = {
      profile: state.dir, document, send, assertCurrent: () => life.signal.throwIfAborted(),
      owner: state.user, generation: owner.ownerGeneration,
    };
    windows.set(document, target);
    return { document, send, target, close: () => life.abort(), id: peer(document) };
  };
  const primary = open(), secondary = open();
  const { signal } = new AbortController();
  const check = vi.fn();
  await port.drainPrevious('claim', signal, check);
  const call = (id: string, action: string, step: string) =>
    port.call(id, { method: 'analytics.apply', action, step, ticket: action, owner, version: port.version() }, signal, check);
  return { ...f, authority, owner, windows, primary, secondary, port, peer, check, call };
}

it('original terms and settings share the handed off process and notify only live documents', async () => {
  const f = await windowTransfer();
  const { primary, secondary, port } = f;
  expect(primary.id).not.toBe(secondary.id);
  expect(f.peer(primary.document)).toBe(primary.id);
  expect(() => f.peer({ ...primary.document })).toThrow();
  expect(() => f.service.connectAnalyticsWindows(f.authority)).toThrow();
  expect(() => state.handlers.get('analytics:settings-set-enabled')!({}, false)).toThrow();
  const snapshot = port.settings(primary.document)!;
  await snapshot.withWriter(f.check, () => {
    expect(snapshot.accept(f.check)).toMatchObject({ persisted: true, owner: state.user });
    snapshot.notify(snapshot.settings(), f.check);
  });
  expect(JSON.parse(fs.readFileSync(path.join(state.dir, 'legal-terms-consent.json'), 'utf8')).acceptedVersion)
    .toBe(port.terms.acceptedThisSession);
  expect(primary.send).toHaveBeenCalledTimes(1);
  expect(secondary.send).toHaveBeenCalledTimes(1);
  primary.close();
  expect(port.settings(primary.document)).toBeNull();
  await expect(f.call(primary.id, 'disable', 'drain')).rejects.toThrow();
  await f.call(secondary.id, 'disable', 'drain');
  await expect(f.call(primary.id, 'disable', 'apply')).rejects.toThrow();
  await f.call(secondary.id, 'disable', 'apply');
  const { captureProfileDirectory, clearPinnedTokenGrants, deleteTokenReportingWindow } = await import('../revocationCore.js');
  clearPinnedTokenGrants(captureProfileDirectory(state.dir), f.check);
  await deleteTokenReportingWindow(f.client, f.check);
  const receipt = await f.call(secondary.id, 'disable', 'finish');
  expect(receipt).toMatchObject({ settings: { allowed: false, analyticsEnabled: false } });
  expect(await f.call(secondary.id, 'disable', 'finish')).toEqual(receipt);
  expect(primary.send).toHaveBeenCalledTimes(1);
  expect(secondary.send).toHaveBeenCalledTimes(2);
  expect(state.send).not.toHaveBeenCalled();
  expect(await port.stopAndDrain('close')).toBe('close');
  expect(() => f.peer(secondary.document)).toThrow();
});

it.each(['window', 'generation', 'account', 'writer'])('guards the real preference publication after %s replacement', async fault => {
  const f = await windowTransfer();
  const { primary, authority, owner, windows } = f;
  const snapshot = f.port.settings(primary.document)!;
  await f.call(primary.id, 'disable', 'drain');
  if (fault === 'window') windows.set(primary.document, { ...primary.target });
  if (fault === 'generation') owner.ownerGeneration++;
  if (fault === 'account') owner.dataOwnerId = 'other';
  if (fault === 'writer') authority.generation = {};
  await expect(f.call(primary.id, 'disable', 'apply')).rejects.toThrow();
  expect(() => snapshot.accept(f.check)).toThrow();
  expect(fs.existsSync(path.join(state.dir, 'legal-terms-consent.json'))).toBe(false);
  expect(f.store.readAnalyticsSettings().analyticsEnabled).toBe(true);
  expect(primary.send).not.toHaveBeenCalled();
  expect(state.send).not.toHaveBeenCalled();
});

it('prepares a fresh reporting window after re-enabling while withdrawal is still draining', async () => {
  const { usage } = await fixture();
  await usage.reportTokenUsage();
  const read = () => db.prepare('SELECT generation FROM token_reporting_window').pluck().get();
  const old = read();
  expect(old).toBeTruthy();
  const entered = Promise.withResolvers<void>(), release = Promise.withResolvers<void>();
  sql = async query => {
    if (query.startsWith('DELETE FROM token_reporting_first_day')) {
      entered.resolve();
      await release.promise;
    }
  };
  const set = state.handlers.get('analytics:settings-set-enabled')!;
  expect(set({}, false)).toMatchObject({ allowed: false });
  await entered.promise;
  try {
    expect(set({}, true)).toMatchObject({ allowed: true });
  } finally { release.resolve(); }
  await new Promise(resolve => setImmediate(resolve));
  expect(read()).toBeTruthy();
  expect(read()).not.toBe(old);
});

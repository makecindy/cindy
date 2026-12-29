import { execFileSync } from 'node:child_process';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readdir, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { fileURLToPath } from 'node:url';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { commitVolatileAppSession, getActiveAppSession } from '../../appSessionState.js';
import { GhostManager } from '../../cindy-brain/GhostManager.js';
import { configureUserDataDir, getUserDataDir } from '../../userDataPath.js';
import { PluginMarketApi, type Fetcher } from '../api.js';
import { PluginMarketService, getPluginMarketService } from '../service.js';
import type { PluginMarketServicePorts } from '../servicePorts.js';
import { runMarketOperation } from '../stage5MarketCatalogCore.js';

const originalDir = getUserDataDir();
const original = getActiveAppSession();
const pluginId = 'c' + 'a'.repeat(24);
let root: string;

beforeEach(async () => {
  root = await mkdtemp(join(tmpdir(), 'market-service-'));
  configureUserDataDir(root);
  await mkdir(join(root, 'plugins'));
  commitVolatileAppSession('cloud', 'account-a');
});

afterEach(async () => {
  configureUserDataDir(originalDir);
  commitVolatileAppSession(original.mode, original.dataOwnerId);
  await rm(root, { recursive: true, force: true });
});

it('loads the service with the Node Host loader without a desktop transport or GUI', () => {
  const probe = String.raw`
    import { registerHooks } from 'node:module';
    const blocked = [];
    registerHooks({ resolve(specifier, context, next) {
      if (/^(electron|original-fs)(\/|$)|(?:transport|outbound-fetch|serverApiClient|service)\.desktop\b|outbound-proxy-resolver/.test(specifier)) {
        blocked.push(specifier);
        throw new Error('Unexpected desktop dependency ' + specifier);
      }
      return next(specifier, context);
    }});
    const { PluginMarketService } = await import('./src/main/plugin-market/service.ts');
    if (typeof PluginMarketService !== 'function' || blocked.length) throw new Error(blocked.join(', '));
    process.stdout.write('market-core-ok');
  `;
  const result = execFileSync(process.execPath, [
    '--import', 'tsx', '--import', '../host/src/loaders/register-raw.mjs', '--input-type=module', '-e', probe,
  ], { cwd: fileURLToPath(new URL('../../../../', import.meta.url)), encoding: 'utf8', timeout: 45000 });
  expect(result).toContain('market-core-ok');
}, 60000);

function market(name: string) {
  const manager = new GhostManager({ getRootDir: () => join(root, 'plugins') });
  const endpoint = 'https://' + name + '.invalid';
  const session = getActiveAppSession();
  const auth = { ...session, ownerGeneration: session.generation, user: null, isAuthenticated: true };
  let retired = false;
  const denied = () => { throw new Error('Unexpected maintenance access'); };
  const ports: PluginMarketServicePorts = {
    getAuthState: () => auth,
    getAccessToken: () => name,
    endpoint: () => endpoint,
    locale: () => 'en',
    getGhostManager: () => manager,
    readInitializedGhostUninstallRoster: () => manager.readUninstallRoster(),
    isGhostAvailableForActiveSession: denied,
    builtinSeedYieldsToStoreVersion: denied,
    defaultInstallSubject: denied,
  };
  const calls: string[] = [];
  const dispatched = Promise.withResolvers<void>();
  const release = Promise.withResolvers<void>();
  const request: Fetcher = async <T>(_path: string, options: Parameters<Fetcher>[1]) => {
    options.beforeHop?.(endpoint);
    options.beforeDispatch?.();
    calls.push(String(options.token));
    dispatched.resolve();
    await release.promise;
    return { review: null, authorPreview: { label: name, avatarUrl: null } } as T;
  };
  const api = new PluginMarketApi(request);
  const service = new PluginMarketService(api, undefined, undefined, undefined, ports);
  const target = {
    pluginId, serverRoot: endpoint, installedVersion: null,
    ownerKey: createHash('sha256').update(JSON.stringify([session.mode, session.dataOwnerId, session.generation])).digest('hex'),
  };
  const run = <T>(fn: () => T | Promise<T>, owner = JSON.stringify([session.mode, session.dataOwnerId, session.generation])) => runMarketOperation({
    scope: () => ({ owner, holdGeneration: 0, realm: 'global', serverRoot: endpoint, document: name }),
    assertCurrent() { if (retired) throw new Error('Retired market document'); },
  }, fn);
  return {
    run, service, target, calls, ports, auth, retired: () => { retired = true; },
    read: () => run(() => service.myReview(target)),
    dispatched: dispatched.promise, release: release.resolve,
  };
}

it('isolates concurrent request scopes and pins per-instance credential providers', async () => {
  const a = market('first');
  const b = market('second');
  const first = a.read();
  await Promise.race([a.dispatched, first]);
  a.ports.endpoint = b.ports.endpoint;
  a.ports.getAccessToken = b.ports.getAccessToken;
  const second = b.read();
  await Promise.race([b.dispatched, second]);
  b.release();
  await expect(second).resolves.toMatchObject({ authorPreview: { label: 'second' } });
  a.release();
  await expect(first).resolves.toMatchObject({ authorPreview: { label: 'first' } });
  await a.read();
  expect(a.calls).toEqual(['first', 'first']);
  expect(b.calls).toEqual(['second']);
  await expect(a.run(() => b.service.myReview(b.target))).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(() => getPluginMarketService()).toThrow(/not configured/);
  expect(() => new PluginMarketService(undefined, undefined, undefined, undefined, a.ports)).toThrow(/own API/);
});

it('rejects stale account and document before dispatch and at reply', async () => {
  const a = market('first');
  a.release();
  await expect(a.service.myReview(a.target)).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(a.run(() => a.service.myReview(a.target), 'wrong-owner')).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  a.auth.ownerGeneration++;
  await expect(a.read()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(a.calls).toEqual([]);
  const b = market('second');
  const pending = b.read();
  await Promise.race([pending, b.dispatched]);
  b.retired();
  b.release();
  await expect(pending).rejects.toThrow('Retired market document');
  const c = market('third');
  const beforeSwitch = c.read();
  await Promise.race([beforeSwitch, c.dispatched]);
  commitVolatileAppSession('cloud', 'account-b');
  const d = market('fourth');
  d.release();
  await expect(d.read()).resolves.toMatchObject({ authorPreview: { label: 'fourth' } });
  c.release();
  await expect(beforeSwitch).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  await expect(c.read()).rejects.toMatchObject({ code: 'PRECONDITION_FAILED' });
  expect(c.calls).toEqual(['third']);
});

it('refuses write operations without desktop effects before any dispatch or profile mutation', async () => {
  const a = market('readonly');
  a.release();
  const files = await readdir(root, { recursive: true });
  const unavailable = { code: 'UNSUPPORTED_CAPABILITY' };
  expect(() => a.service.snapshot()).toThrow(/maintenance/);
  expect(() => a.service.consumeRemovalNotice()).toThrow(/unavailable/);
  expect(() => a.service.reconcileByokBindings()).toThrow(/unavailable/);
  const prompt = vi.fn(async () => true);
  for (const write of [
    () => a.service.install(pluginId, { expectedReleaseId: pluginId }, { consent: { prompt, initiator: 'user' } }),
    () => a.service.uninstall(pluginId),
    () => a.service.addLocalSourceFromPicker(),
    () => a.service.addSource({ source: root }),
    () => a.service.refreshSource('test'),
    () => a.service.removeSource('test'),
    () => a.service.putMyReview(a.target, { anonymous: true, stars: 4, text: '' }),
    () => a.service.deleteMyReview(a.target),
  ]) await expect(a.run(async () => { await write(); })).rejects.toMatchObject(unavailable);
  expect(prompt).not.toHaveBeenCalled();
  expect(a.calls).toEqual([]);
  expect(await readdir(root, { recursive: true })).toEqual(files);
});

it('pins discovery mode before awaiting a scoped snapshot', async () => {
  const a = market('readonly');
  const options = { customSourcesOnly: true, discoveryOnly: true };
  const snapshot = a.run(() => a.service.snapshot(options));
  options.discoveryOnly = false;
  await expect(snapshot).resolves.toMatchObject({ items: [] });
  expect(a.calls).toEqual([]);
});

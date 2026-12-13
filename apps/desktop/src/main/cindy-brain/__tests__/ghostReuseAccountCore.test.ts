import { expect, it, vi } from 'vitest';
import { createGhostReuseAccount } from '../ghostReuseAccountCore.js';
import type { GhostManifest, InstalledGhost } from '../../../shared/ghost.js';
import { pluginStoragePart } from '../../../shared/pluginIdentity.js';
import { GhostOauthAccountManager, type GhostOauthDecl } from '../ghostOauthAccounts.js';
import { GhostConnectionManager } from '../ghostConnections.js';
import { GhostSavedCredentialManager } from '../ghostSavedCredentials.js';
function setup(withMutationLock: <T>(id: string, task: () => T | Promise<T>) => Promise<T> = async (_id, task) => task()) {
  const data = new Map<string, string>();
  const vault = {
    read: (id: string, key: string) => data.get(`${id}\0${key}`) ?? null,
    store: (id: string, key: string, value: string) => { data.set(`${id}\0${key}`, value); return true; },
    remove: (id: string, key: string) => { data.delete(`${id}\0${key}`); },
    readTail: () => null,
  };
  const manifest = (id: string): GhostManifest => ({ schemaVersion: 3, id, name: id, version: '1.0.0', kind: 'chip',
    entry: 'main.js', slots: ['network'], network: { hosts: ['api.example.com'],
      secrets: [{ key: 'token', label: 'PAT', inject: { header: 'Authorization', format: 'Bearer {value}' } }] },
  } as GhostManifest);
  const source = { instanceKey: pluginStoragePart({ namespace: null, ghostId: 'demo' }), name: 'Demo', manifest: manifest('demo') };
  const target = { instanceKey: pluginStoragePart({ namespace: 'local', ghostId: 'demo' }), name: 'Demo', manifest: manifest('demo') };
  const sources = [source, target];

  const connectionSources = vi.fn(() => sources);
  const connections = new GhostConnectionManager({ vault });
  const manager = new GhostSavedCredentialManager({ vault, connections,
    connectionSources,
    connectionSource: id => sources.find(source => source.instanceKey === id) ?? null,
    captureTarget: id => `1:${id}`,
    withMutationLock,
  });
  vault.store(source.instanceKey, 'token', 'private-source-token');
  return { manager, data, target,
    ref: { kind: 'secret' as const, instanceKey: source.instanceKey, secretKey: 'token', accountId: 'saved' } };
}

it('rechecks the write lease for the exact same-name installation inside the mutation lock', async () => {
  let resume!: () => void;
  const barrier = new Promise<void>(resolve => { resume = resolve; });
  const fixture = setup(async (_key, run) => { await barrier; return run(); });
  const before = Array.from(fixture.data);
  let writable = true;
  const notify = vi.fn();
  const installed: InstalledGhost = { manifest: fixture.target.manifest, namespace: 'local', namespaceState: 'confirmed',
    dir: '/synthetic/local/demo', enabled: true, approval: { state: 'approved', revision: 'approved' } } as InstalledGhost;
  const reuse = createGhostReuseAccount({
    find: id => id === fixture.target.instanceKey ? installed : null, requireAvailable() {},
    saved: fixture.manager, oauth: { reuseAccount: vi.fn(), listAccounts: vi.fn(), disconnectAccount: vi.fn() },
    withLock: async (_id, run) => run(), notify,
  });
  const pending = reuse(fixture.target.instanceKey, { kind: 'connect', secretKey: 'token', source: fixture.ref }, () => {
    if (!writable) throw new Error('lease changed');
  });
  writable = false;
  resume();
  await expect(pending).rejects.toThrow('lease changed');
  expect(Array.from(fixture.data)).toEqual(before);
  expect(notify).not.toHaveBeenCalled();
});

it('checks OAuth consent in the lock and keeps the source account after disconnect', async () => {
  const decl: GhostOauthDecl = { authorizeUrl: 'https://accounts.example.com/authorize',
    tokenUrl: 'https://accounts.example.com/token', scopes: ['read'], clientId: 'client',
    identity: { url: 'https://api.example.com/identity', labelPath: 'email' } };
  const manifest = { schemaVersion: 2, id: 'demo', name: 'Demo', version: '1.0.0', kind: 'chip', entry: 'main.js',
    slots: ['network'], network: { hosts: ['api.example.com'], secrets: [{ key: 'member', label: 'Account', source: 'oauth',
      inject: { header: 'Authorization', format: 'Bearer {value}', hosts: ['api.example.com'] }, oauth: decl }] } } as GhostManifest;
  const source = { instanceKey: 'demo', name: 'Demo', manifest };
  const target = { instanceKey: pluginStoragePart({ ghostId: 'demo', namespace: 'local' }), name: 'Demo', manifest };
  const rows = new Map<string, string>();
  const vault = {
    read: (id: string, key: string) => rows.get(id + '/' + key) ?? null,
    store(id: string, key: string, value: string) { rows.set(id + '/' + key, value); return true; },
    remove(id: string, key: string) { rows.delete(id + '/' + key); },
  };
  vault.store('demo', 'member-accounts', JSON.stringify({ defaultAccountId: 'acc', accounts: [
    { id: 'acc', label: 'member', status: 'connected', createdAt: 1 }] }));
  vault.store('demo', 'member-rt-acc', 'fixture');
  const original = [...rows];
  let writable = true, revoke = true;
  const manager = new GhostOauthAccountManager({ vault, openExternal: vi.fn(), fetchImpl: async () => { throw Error('unexpected network request'); },
    connectionSource: id => [source, target].find(item => item.instanceKey === id) ?? null,
    connectionSources: () => [source, target],
    withMutationLock: async (_key, run) => { if (revoke) writable = false; return run(); },
  });
  const connect = () => manager.reuseAccount(target.instanceKey, 'member', decl,
    { instanceKey: source.instanceKey, secretKey: 'member', accountId: 'acc' }, () => {
      if (!writable) throw Error('OAuth lease changed');
    });
  await expect(connect()).rejects.toThrow('OAuth lease changed');
  expect([...rows]).toEqual(original);
  revoke = false;
  writable = true;
  const connected = await connect();
  expect(connected.ok).toBe(true);
  if (!connected.ok) throw Error('missing connection');
  expect(manager.disconnectAccount(target.instanceKey, 'member', connected.account.id)).toBe(true);
  expect(rows.get('demo/member-rt-acc')).toBe('fixture');
  expect(manager.listAccounts(source.instanceKey, 'member')).toHaveLength(1);
  expect(manager.listAccounts(target.instanceKey, 'member', decl)).toEqual([]);
});

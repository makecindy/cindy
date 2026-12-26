import { AsyncResource } from 'node:async_hooks';
import { mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { BotImConnectionRecord } from '../../../../shared/botImConnection';
import { getDeviceLinkInvokeContext, runDeviceLinkInvokeContext } from '../../../device-link/invoke-context.js';
import { admitTaskAction, assertTaskActionCurrent, TaskActionAuthorizationError } from '../../../maker-ipc/taskActionAuthorization.js';
import { createBotImConnectionAdd, type BotImConnectionAddPorts } from '../botImConnectionAddCore';

const h = vi.hoisted(() => ({
  writable: true,
  owner: 'owner-a',
  secrets: new Map<string, string>(),
  onAdd: (): void => {},
  add: vi.fn(),
  remove: vi.fn(async () => ({})),
  clearChoice: vi.fn(() => true),
}));

vi.mock('electron', () => ({ ipcMain: { handle: vi.fn() } }));
vi.mock('../../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../../security/trustedAppRenderer', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../../appSessionState.js', () => ({ activeOwnerScopeKey: () => h.owner, isAppSessionBoundaryPending: () => false }));
vi.mock('../../clientImControl.js', () => ({
  assertDesktopImWritable: () => { if (!h.writable) throw new Error('[UNSUPPORTED_CAPABILITY] lease revoked'); },
}));
vi.mock('../../ownerScopedStorage', () => ({
  ownerScopedImSecrets: {
    isAvailable: () => true,
    read: (key: string) => h.secrets.get(`${h.owner}/${key}`) ?? null,
    remove: (key: string) => h.secrets.delete(`${h.owner}/${key}`),
    write: (key: string, value: string) => h.secrets.set(`${h.owner}/${key}`, value),
  },
}));
vi.mock('../botImConnectionRuntime', () => ({
  SECRET_KEYS_BY_CHANNEL: { telegram: ['telegram-bot-token', 'telegram-owner-user-id'] },
  assertBotImConnectionAddable: async () => undefined,
  findBotImConnectionByIdentity: () => null,
  addBotImConnection: (...args: unknown[]) => { h.add(...args); h.onAdd(); return Promise.resolve({ connection: { id: 'bic_adopted' } }); },
  removeBotImConnection: h.remove,
}));
vi.mock('../personalChannelStore', () => ({ isPersonalChannel: () => true, clearPersonalChannelChoice: h.clearChoice }));

const { adoptPersonalBot, configureBotImPersonalAdoption } = await import('../botImPersonalAdoption');

const roots: string[] = [];
afterEach(async () => { await Promise.all(roots.splice(0).map(root => rm(root, { force: true, recursive: true }))); });

async function fixture() {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-bic-add-'));
  roots.push(root);
  const file = path.join(root, 'bot-im-connections.json');
  let lease = true;
  const records = new Map<string, BotImConnectionRecord>();
  const persist = () => writeFile(file, JSON.stringify([...records.values()]));
  await persist();
  const secretWrites: string[] = [];
  const starts: string[] = [];
  const updates: unknown[] = [];
  let hook = (_stage: string) => {};
  const telegram = {
    setConfig: vi.fn(async () => { starts.push('telegram'); secretWrites.push('telegram-bot-token'); return { status: { kind: 'connected' } }; }),
    getStatus: () => ({ kind: 'connected', appId: 'tg-app' }),
    onStatusChange: () => () => {},
    botContextId: 'tg-1',
    getConfigState: () => ({ botUsername: 'bot', ownerUserId: '42' }),
    presetOwnerUserId: vi.fn(() => true),
    getOwnerUserId: () => 'u1',
  };
  const bluebubbles = {
    updateCredentials: vi.fn(async (config: unknown) => { updates.push(config); }),
    getStatus: () => ({ kind: 'connected' }),
    init: vi.fn(async () => undefined),
  };
  const live = new Map<string, unknown>();
  const config = { serverUrl: 'http://192.168.1.2:1234', ownerAddress: 'a@example.com', listenHost: '127.0.0.1', listenPort: 4321, chatGuids: ['iMessage;-;+15550100'] };
  const ports: BotImConnectionAddPorts = {
    assertWritable: () => { if (!lease) throw new Error('[UNSUPPORTED_CAPABILITY] lease revoked'); },
    readBotStatus: async () => 'active',
    identityInUse: channel => [...records.values()].some(record => record.channel === channel),
    addRecord: async input => {
      const record = { id: `bic_${records.size + 1}`, botId: input.botId, channel: input.channel, createdAt: 1 } as BotImConnectionRecord;
      records.set(record.id, record);
      await persist();
      hook('recorded');
      return record;
    },
    updateRecord: async (id, patch) => {
      const next = { ...records.get(id)!, ...patch } as BotImConnectionRecord;
      records.set(id, next);
      return next;
    },
    removeRecord: async id => { records.delete(id); await persist(); },
    readRecord: id => records.get(id) ?? null,
    live: id => live.get(id) as never,
    instantiate: record => { hook('instantiated'); const transport = { kind: record.channel, im: telegram }; live.set(record.id, transport); return transport as never; },
    release: async id => { live.delete(id); },
    purgeSecrets: () => undefined,
    readSecret: key => key.endsWith('bluebubbles-config') ? JSON.stringify(config) : null,
    secretKeyPrefix: id => `${id}:`,
    listKnownGroups: async () => [],
    withBotLock: (_botId, run) => run(),
    instantiateMissing: false,
    broadcast: () => undefined,
    listPayload: () => ({ connections: [] }) as never,
  };
  return {
    ports, records, secretWrites, starts, telegram, bluebubbles, live, updates, config,
    revoke: () => { lease = false; },
    on: (next: (stage: string) => void) => { hook = next; },
    snapshot: () => readFile(file),
  };
}

const telegramInput = { botId: 'bot-1', channel: 'telegram' as const, token: '123:abc', ownerUserId: '42' };

describe('teammate connection add (T1)', () => {
  it('rolls back a half-written record and starts no transport once the lease is revoked after the record lands', async () => {
    const f = await fixture();
    const before = await f.snapshot();
    f.on(stage => { if (stage === 'recorded') f.revoke(); });
    await expect(createBotImConnectionAdd(f.ports).add(telegramInput)).rejects.toThrow('lease revoked');
    expect(f.starts).toHaveLength(0);
    expect(f.secretWrites).toHaveLength(0);
    expect(await f.snapshot()).toEqual(before);
    expect(f.live.size).toBe(0);
  });

  it('releases the transport instance without configuring it when the lease is revoked while instantiating', async () => {
    const f = await fixture();
    f.on(stage => { if (stage === 'instantiated') f.revoke(); });
    await expect(createBotImConnectionAdd(f.ports).add(telegramInput)).rejects.toThrow('lease revoked');
    expect(f.starts).toHaveLength(0);
    expect(f.records.size).toBe(0);
    expect(f.live.size).toBe(0);
  });

  it('connects once with a held lease and rejects the same identity with the original error', async () => {
    const f = await fixture();
    const core = createBotImConnectionAdd(f.ports);
    const added = await core.add(telegramInput);
    expect(added.connection.id).toBe('bic_1');
    expect(f.starts).toEqual(['telegram']);
    await expect(core.add(telegramInput)).rejects.toThrow('TOKEN_IN_USE');
    expect(f.starts).toEqual(['telegram']);
    expect(f.records.size).toBe(1);
  });

  it('re-checks before every record update and before handing back the list, and never rolls back under a successor lease', async () => {
    const f = await fixture();
    const updates = vi.spyOn(f.ports, 'updateRecord');
    f.on(stage => { if (stage === 'recorded') f.revoke(); });
    await expect(createBotImConnectionAdd(f.ports).add(telegramInput, { groupActivation: { '-1': 'always' } })).rejects.toThrow('lease revoked');
    expect(updates).not.toHaveBeenCalled();
    const g = await fixture();
    let switched = false;
    vi.spyOn(g.ports, 'updateRecord').mockImplementationOnce(async () => { switched = true; return null; });
    const listed = vi.spyOn(g.ports, 'listPayload');
    await expect(createBotImConnectionAdd(g.ports).add(telegramInput, {
      assertCurrent: () => { if (switched) throw new Error('IM writer changed'); }, canRollback: () => false,
    })).rejects.toThrow('IM writer changed');
    expect(listed).not.toHaveBeenCalled();
    expect(g.records.size).toBe(1);
    expect(g.live.size).toBe(1);
  });

  it('writes no WeCom owner and purges no secrets once the writer changes mid-connect or mid-rollback', async () => {
    const wecomInput = { botId: 'bot-1', channel: 'wecom' as const, wecomBotId: 'w1', secret: 's' };
    const conflict = async () => ({ status: { kind: 'conflict' } });
    const f = await fixture();
    const purged = vi.spyOn(f.ports, 'purgeSecrets');
    f.telegram.setConfig.mockImplementationOnce(async () => { f.revoke(); return { status: { kind: 'connected' } }; });
    await expect(createBotImConnectionAdd(f.ports).add(wecomInput, { ownerUserId: 'u1', canRollback: () => false })).rejects.toThrow('lease revoked');
    expect(f.telegram.presetOwnerUserId).not.toHaveBeenCalled();
    expect(purged).not.toHaveBeenCalled();
    const g = await fixture();
    let sameWriter = true;
    const gPurged = vi.spyOn(g.ports, 'purgeSecrets');
    g.telegram.setConfig.mockImplementationOnce(conflict);
    vi.spyOn(g.ports, 'release').mockImplementationOnce(async () => { sameWriter = false; });
    await expect(createBotImConnectionAdd(g.ports).add(telegramInput, { canRollback: () => sameWriter })).rejects.toThrow('CONNECT_FAILED');
    expect(gPurged).not.toHaveBeenCalled();
    expect(g.records.size).toBe(1);
    const k = await fixture();
    const kPurged = vi.spyOn(k.ports, 'purgeSecrets');
    k.telegram.setConfig.mockImplementationOnce(conflict);
    await expect(createBotImConnectionAdd(k.ports).add(telegramInput, { canRollback: () => true })).rejects.toThrow('CONNECT_FAILED');
    expect(kPurged).toHaveBeenCalledTimes(1);
    await createBotImConnectionAdd(k.ports).add(wecomInput, { ownerUserId: 'u1' });
    expect(k.telegram.presetOwnerUserId).toHaveBeenCalledWith('u1');
  });
});

describe('iMessage config update (T4)', () => {
  function withLiveIMessage(f: Awaited<ReturnType<typeof fixture>>) {
    f.records.set('bic_im', { id: 'bic_im', botId: 'bot-1', channel: 'imessage', createdAt: 1 } as BotImConnectionRecord);
    f.live.set('bic_im', { kind: 'imessage', im: f.bluebubbles });
  }
  const next = { serverUrl: 'http://192.168.1.2:1234', ownerAddress: 'b@example.com', listenHost: '127.0.0.1', listenPort: 4321, chatGuids: ['iMessage;-;+15550100'] };

  it('keeps the running listener and secrets when the lease is revoked before the rewrite', async () => {
    const f = await fixture();
    withLiveIMessage(f);
    let calls = 0;
    const guard = () => { calls += 1; if (calls > 2) throw new Error('[PRECONDITION_FAILED] IM writer changed'); };
    await expect(createBotImConnectionAdd(f.ports).updateIMessageConfig('bic_im', next, guard)).rejects.toThrow('IM writer changed');
    expect(f.bluebubbles.updateCredentials).not.toHaveBeenCalled();
    expect(f.live.get('bic_im')).toBeDefined();
  });

  it('lets the real BlueBubbles update tear down nothing and write nothing once the write lease is gone', async () => {
    const { BlueBubblesIM, BLUEBUBBLES_SECRET_KEYS } = await import('@cindy/im');
    const store = new Map<string, string>(BLUEBUBBLES_SECRET_KEYS.map(key => [`p:${key}`, key === 'bluebubbles-config' ? JSON.stringify(next) : 'v']));
    const writes: string[] = [];
    const im = new BlueBubblesIM({
      secrets: { isAvailable: () => true, read: (key: string) => store.get(key) ?? null,
        readResult: (key: string) => store.has(key) ? { kind: 'value', value: store.get(key) } : { kind: 'missing' },
        write: (key: string) => { writes.push(key); return true; }, remove: (key: string) => { writes.push(key); } },
      createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
    } as never, { secretPrefix: 'p:', storage: { read: () => null, write: () => {} } } as never);
    const dispose = vi.spyOn(im, 'dispose');
    await expect(im.updateCredentials(next, () => { throw new Error('lease revoked'); })).rejects.toThrow('lease revoked');
    expect(dispose).not.toHaveBeenCalled();
    let checks = 0;
    await expect(im.updateCredentials(next, () => { if (++checks > 2) throw new Error('lease revoked'); })).rejects.toThrow('lease revoked');
    expect(dispose).toHaveBeenCalledTimes(1);
    expect(writes).toEqual([]);
    const { BlueBubblesApi } = await import('../../../../../../../packages/lizi-im/src/bluebubbles/api.js');
    const hook = 'http://127.0.0.1:4321/hook';
    const sent: string[] = [];
    let lease = true, revokeOnList = false;
    const api = new BlueBubblesApi('http://192.168.1.2:1234', 'pw', (async (_url: URL, init?: RequestInit) => {
      sent.push(init?.method ?? 'GET');
      if (init?.method === 'GET' && revokeOnList) lease = false;
      return new Response(JSON.stringify({ status: 200, data: [{ id: 7, url: hook }] }));
    }) as typeof fetch);
    const registered = () => Object.assign(im, { api, webhookUrl: hook });
    registered();
    checks = 0;
    await expect(im.updateCredentials(next, () => { if (++checks > 1) throw new Error('lease revoked'); })).rejects.toThrow('lease revoked');
    expect(sent).toEqual([]);
    registered();
    revokeOnList = true;
    await expect(im.updateCredentials(next, () => { if (!lease) throw new Error('lease revoked'); })).rejects.toThrow('lease revoked');
    expect(sent).toEqual(['GET']);
    registered();
    lease = true;
    revokeOnList = false;
    const init = vi.spyOn(im, 'init');
    vi.spyOn(im, 'saveCredentials').mockImplementationOnce(async () => {
      Object.assign(im, { api: { unregisterWebhook: async () => { lease = false; } }, webhookUrl: 'http://127.0.0.1:4321/hook' });
      throw new Error('save failed');
    });
    await expect(im.updateCredentials(next, () => { if (!lease) throw new Error('lease revoked'); })).rejects.toThrow('lease revoked');
    expect(sent).toEqual(['GET', 'GET', 'DELETE']);
    expect(init).not.toHaveBeenCalled();
    expect(writes).toEqual([]);
  });

  it('refuses to start a listener on a process that does not hold the connection runtime', async () => {
    const f = await fixture();
    withLiveIMessage(f);
    f.live.clear();
    await expect(createBotImConnectionAdd(f.ports).updateIMessageConfig('bic_im', next)).rejects.toThrow('UNSUPPORTED_CAPABILITY');
    expect(f.live.size).toBe(0);
  });

  it('applies the update once with a held lease', async () => {
    const f = await fixture();
    withLiveIMessage(f);
    await createBotImConnectionAdd(f.ports).updateIMessageConfig('bic_im', next, () => {});
    expect(f.updates).toHaveLength(1);
    expect(f.updates[0]).toMatchObject({ ownerAddress: 'b@example.com', listenPort: 4321 });
  });

  async function guardedUpdate(f: Awaited<ReturnType<typeof fixture>>, current: () => boolean) {
    const assertCurrentSync = () => { if (!current()) throw new TaskActionAuthorizationError(); };
    const call = {
      sessionId: 'setup', server: 'cindy_helper' as const, tool: 'manage_teammate_channels',
      args: { teammate_id: 'companion', operation: { action: 'update_imessage', channel: 'imessage' } },
    };
    const authorization = {
      key: 'imessage-update', ownerInput: true, delegated: true,
      assertCurrent: async () => assertCurrentSync(), assertCurrentSync,
    };
    const decision = await admitTaskAction(call, authorization);
    if (!decision.ok || !decision.run) throw new Error('expected guarded update');
    return { call, authorization, assertCurrentSync, run: <T>(operation: () => Promise<T>) =>
      runDeviceLinkInvokeContext({ controllerDeviceId: 'test', channel: 'update' }, () => decision.run!(operation)) };
  }

  it('keeps iMessage credential updates, init and reconnect timers outside protected action contexts', async () => {
    const f = await fixture();
    withLiveIMessage(f);
    let current = true;
    const guarded = await guardedUpdate(f, () => current);
    const resources: AsyncResource[] = [];
    vi.useFakeTimers();
    try {
      f.bluebubbles.init.mockImplementation(async () => {
        resources.push(new AsyncResource('synthetic-imessage-init'));
        setTimeout(() => { resources.push(new AsyncResource('synthetic-imessage-reconnect')); }, 30_000);
      });
      f.bluebubbles.updateCredentials.mockImplementationOnce(async () => { await f.bluebubbles.init(); });
      await guarded.run(() => createBotImConnectionAdd(f.ports).updateIMessageConfig('bic_im', next, guarded.assertCurrentSync));
      await vi.advanceTimersByTimeAsync(30_000);
      expect(resources).toHaveLength(2);
      current = false;
      for (const resource of resources) {
        expect(resource.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
        await expect(resource.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
      }
      expect(await admitTaskAction(guarded.call, guarded.authorization)).toMatchObject({
        ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
      });
    } finally {
      for (const resource of resources) resource.emitDestroy();
      vi.useRealTimers();
    }
  });

  it('keeps init during iMessage credential rollback outside protected action contexts', async () => {
    const f = await fixture();
    withLiveIMessage(f);
    let current = true;
    const guarded = await guardedUpdate(f, () => current);
    let rollback!: AsyncResource;
    f.bluebubbles.init.mockImplementationOnce(async () => {
      rollback = new AsyncResource('synthetic-imessage-rollback');
    });
    f.bluebubbles.updateCredentials.mockImplementationOnce(async () => {
      await f.bluebubbles.init();
      throw new Error('BLUEBUBBLES_UPDATE_FAILED');
    });
    await expect(guarded.run(() =>
      createBotImConnectionAdd(f.ports).updateIMessageConfig('bic_im', next, guarded.assertCurrentSync)))
      .rejects.toThrow('BLUEBUBBLES_UPDATE_FAILED');
    try {
      current = false;
      expect(f.bluebubbles.init).toHaveBeenCalledTimes(1);
      expect(rollback).toBeDefined();
      expect(rollback.runInAsyncScope(() => getDeviceLinkInvokeContext())).toBeNull();
      await expect(rollback.runInAsyncScope(() => assertTaskActionCurrent())).resolves.toBeUndefined();
      expect(await admitTaskAction(guarded.call, guarded.authorization)).toMatchObject({
        ok: false, errorCode: 'TASK_ACTION_AUTHORIZATION_EXPIRED',
      });
    } finally {
      rollback?.emitDestroy();
    }
  });
});

describe('iMessage add rollback', () => {
  it.each(['dispose', 'GET', 'DELETE', 'held'])('rechecks the original writer during %s', async (stage) => {
    const f = await fixture();
    const { BlueBubblesIM, BLUEBUBBLES_SECRET_KEYS } = await import('@cindy/im');
    const { BlueBubblesApi } = await import('../../../../../../../packages/lizi-im/src/bluebubbles/api.js');
    const secrets = new Map<string, string>(BLUEBUBBLES_SECRET_KEYS.map(key => [key, 'mock-value']));
    const url = 'http://127.0.0.1:4321/hook';
    const requests: string[] = [];
    let held = true;
    const api = new BlueBubblesApi(f.config.serverUrl, 'mock-password', async (_url, init) => {
      const method = init?.method ?? 'GET';
      requests.push(method);
      if (stage === method) held = false;
      return new Response(JSON.stringify({ status: 200, data: [{ id: 1, url }] }));
    });
    const im = new BlueBubblesIM({
      secrets: { read: (key: string) => secrets.get(key) ?? null, write: () => true, remove: (key: string) => { secrets.delete(key); }, isAvailable: () => true },
      createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn(), trace: vi.fn(), fatal: vi.fn() }),
    } as never, { secretPrefix: '' } as never);
    Object.assign(im, { api, webhookUrl: url, listener: { close: async () => { if (stage === 'dispose') held = false; } } });
    vi.spyOn(im, 'saveCredentials').mockRejectedValueOnce(new Error('save failed'));
    f.ports.instantiate = () => ({ kind: 'imessage', im, orchestrator: {} as never });
    const purgeSecrets = vi.spyOn(f.ports, 'purgeSecrets');
    await expect(createBotImConnectionAdd(f.ports).add({ ...f.config, botId: 'bot-1', channel: 'imessage', password: 'mock-password' }, {
      canRollback: () => held,
    })).rejects.toThrow('save failed');
    expect(requests).toEqual(stage === 'dispose' ? [] : stage === 'GET' ? ['GET'] : ['GET', 'DELETE']);
    expect(secrets.size).toBe(stage === 'held' ? 0 : BLUEBUBBLES_SECRET_KEYS.length);
    expect(f.records.size).toBe(stage === 'held' ? 0 : 1);
    expect(purgeSecrets).toHaveBeenCalledTimes(stage === 'held' ? 1 : 0);
  });
});

describe('personal bot adoption across the lease boundary (T2)', () => {
  const personal = { identity: () => '@bot', stop: vi.fn(async () => {}), start: vi.fn(async () => {}), clear: vi.fn(async () => {}) };
  beforeEach(() => {
    h.writable = true;
    h.owner = 'owner-a';
    h.onAdd = () => {};
    h.secrets.clear();
    for (const owner of ['owner-a', 'owner-b']) {
      h.secrets.set(`${owner}/telegram-bot-token`, `${owner}-token`);
      h.secrets.set(`${owner}/telegram-owner-user-id`, '42');
    }
    vi.clearAllMocks();
    configureBotImPersonalAdoption({ isReady: () => true, personal: { telegram: personal }, telegramGroupActivation: () => undefined });
  });

  it('keeps personal secrets and leaves the transport to the new lease holder when the lease is revoked before the add returns', async () => {
    h.onAdd = () => { h.writable = false; };
    const before = [...h.secrets.entries()];
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' })).rejects.toThrow('lease revoked');
    expect([...h.secrets.entries()]).toEqual(before);
    expect(h.clearChoice).not.toHaveBeenCalled();
    expect(personal.start).not.toHaveBeenCalled();
    expect(h.remove).toHaveBeenCalledWith('bic_adopted');
    h.writable = true;
    h.onAdd = () => {};
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' })).resolves.toMatchObject({ connection: { id: 'bic_adopted' } });
  });

  it('leaves account B untouched when the account switches before the add returns', async () => {
    h.onAdd = () => { h.owner = 'owner-b'; };
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' })).rejects.toThrow('OWNER_SCOPE_CHANGED');
    expect(h.secrets.get('owner-b/telegram-bot-token')).toBe('owner-b-token');
    expect(h.clearChoice).not.toHaveBeenCalled();
    expect(personal.clear).not.toHaveBeenCalled();
  });

  it('returns a committed Host adoption after a hold renewal without withdrawing or clearing', async () => {
    let renewed = false;
    h.onAdd = () => { renewed = true; };
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' }, () => {
      if (renewed) throw new Error('IM hold changed');
    }, () => {})).resolves.toMatchObject({ connection: { id: 'bic_adopted' } });
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.secrets.get('owner-a/telegram-bot-token')).toBe('owner-a-token');
    expect(h.clearChoice).not.toHaveBeenCalled();
    expect(personal.clear).not.toHaveBeenCalled();
  });

  it('rejects a committed Host adoption when its actual admission is retired', async () => {
    let retired = false;
    const assertAdmission = () => { if (retired) throw new Error('admission retired'); };
    h.onAdd = () => { retired = true; };
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' }, assertAdmission, assertAdmission)).rejects.toThrow('admission retired');
    expect(h.remove).not.toHaveBeenCalled();
    expect(h.secrets.get('owner-a/telegram-bot-token')).toBe('owner-a-token');
    expect(personal.clear).not.toHaveBeenCalled();
  });

  it('does not purge personal credentials when the Desktop lease returns during withdrawal', async () => {
    h.onAdd = () => { h.writable = false; };
    h.remove.mockImplementationOnce(async () => { h.writable = true; return {}; });
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' })).rejects.toThrow('lease revoked');
    expect(h.remove).toHaveBeenCalledWith('bic_adopted');
    expect(h.secrets.get('owner-a/telegram-bot-token')).toBe('owner-a-token');
    expect(personal.clear).not.toHaveBeenCalled();
  });

  it('stops the adoption when the Host writer guard fails after the personal bot stops', async () => {
    let held = true;
    personal.stop.mockImplementationOnce(async () => { held = false; });
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' }, () => { if (!held) throw new Error('IM writer changed'); }))
      .rejects.toThrow('IM writer changed');
    expect(h.add).not.toHaveBeenCalled();
    expect(personal.start).not.toHaveBeenCalled();
    expect(h.secrets.get('owner-a/telegram-bot-token')).toBe('owner-a-token');
  });

  it('does not clear the personal transport when the lease moves while the personal channel is being cleared', async () => {
    configureBotImPersonalAdoption({ isReady: () => true, personal: { telegram: personal }, telegramGroupActivation: () => undefined,
      onPersonalChannelCleared: () => { h.writable = false; } });
    await expect(adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' })).rejects.toThrow('lease revoked');
    expect(personal.clear).not.toHaveBeenCalled();
  });

  it('purges personal secrets once after a confirmed adoption with a held lease', async () => {
    await adoptPersonalBot({ botId: 'bot-1', channel: 'telegram' });
    expect(h.secrets.has('owner-a/telegram-bot-token')).toBe(false);
    expect(h.clearChoice).toHaveBeenCalledTimes(1);
    expect(personal.clear).toHaveBeenCalledTimes(1);
  });
});

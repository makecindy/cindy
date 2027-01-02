import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { safeStorage } from 'electron';
import { randomBytes, createCipheriv, createDecipheriv } from 'node:crypto';

const setupDialog = vi.hoisted(() => ({ showMessageBox: vi.fn() }));
const loggerWarn = vi.hoisted(() => vi.fn());
vi.mock('../../logger.js', () => ({
  createLogger: () => ({
    warn: loggerWarn,
    debug: vi.fn(),
    info: vi.fn(),
    error: vi.fn(),
    trace: vi.fn(),
    fatal: vi.fn(),
  }),
}));
vi.mock('../../i18n.desktop.js', () => ({ t: (key: string) => key }));

vi.mock('electron', async (importOriginal) => {
  const actual = await importOriginal<typeof import('electron')>();
  return { ...actual, dialog: { ...actual.dialog, showMessageBox: setupDialog.showMessageBox }, safeStorage: { ...actual.safeStorage, getSelectedStorageBackend: () => 'gnome_libsecret' } };
});

const cipherKey = randomBytes(32);
beforeEach(() => {
  vi.spyOn(safeStorage, 'isEncryptionAvailable').mockReturnValue(true);
  vi.spyOn(safeStorage, 'encryptString').mockImplementation((value) => {
    const iv = randomBytes(12);
    const cipher = createCipheriv('aes-256-gcm', cipherKey, iv);
    const data = Buffer.concat([cipher.update(value, 'utf8'), cipher.final()]);
    return Buffer.concat([iv, cipher.getAuthTag(), data]);
  });
  vi.spyOn(safeStorage, 'decryptString').mockImplementation((value) => {
    const decipher = createDecipheriv('aes-256-gcm', cipherKey, value.subarray(0, 12));
    decipher.setAuthTag(value.subarray(12, 28));
    return Buffer.concat([decipher.update(value.subarray(28)), decipher.final()]).toString('utf8');
  });
});
afterEach(() => { vi.restoreAllMocks(); vi.useRealTimers(); setupDialog.showMessageBox.mockReset(); loggerWarn.mockReset(); });

import type { DbClient } from '../../localDb/client/DbClient.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import * as schema from '../../localDb/schema.js';
import {
  createCustomMcpServer,
  createCustomMcpStore,
  customMcpServerExists,
  deleteCustomMcpServer,
  getCustomMcpServer,
  listCustomMcpServers,
  listCustomMcpNamesForSetup,
  updateCustomMcpServer,
  validateCustomMcpConfig,
} from '../custom-mcp-store.desktop.js';
import { confirmSetupTransfer } from '../../setup-migration/transferPrompt.js';
import { createSetupTransferSource, SetupTransferBox } from '../../setup-migration/transfer.js';
import { parseSetupSecretBundle, type SetupSecretBundle } from '@cindy/device-link';
import type { CustomMcpConfig } from '../../../shared/customMcp.js';

const CREATE_SQL = `
  CREATE TABLE custom_mcp_servers (
    id TEXT PRIMARY KEY NOT NULL,
    name TEXT NOT NULL,
    transport TEXT NOT NULL,
    url TEXT NOT NULL,
    headers TEXT NOT NULL DEFAULT '{}',
    stdio TEXT,
    sort_order INTEGER NOT NULL DEFAULT 0,
    created_at INTEGER NOT NULL,
    updated_at INTEGER NOT NULL
  );
  CREATE INDEX idx_custom_mcp_servers_sort_order ON custom_mcp_servers (sort_order);
`;

const valid: CustomMcpConfig = {
  id: 'mytools',
  name: 'My Tools',
  transport: 'http',
  url: 'https://example.com/mcp',
  headers: {},
};

let raw: Database.Database | null = null;
let client: DbClient | null = null;

function mountDb(): void {
  const dbHandle = new Database(':memory:');
  dbHandle.exec(CREATE_SQL);
  raw = dbHandle;
  client = {
    query: async <T = unknown>(sql: string, params: unknown[] = []) =>
      dbHandle.prepare(sql).all(...params) as T[],
    queryOne: async <T = unknown>(sql: string, params: unknown[] = []) =>
      dbHandle.prepare(sql).get(...params) as T | undefined,
    exec: async (sql, params = []) => dbHandle.prepare(sql).run(...params),
    tx: async () => {
      throw new Error('tx not used');
    },
    drizzle: drizzle(dbHandle, { schema }),
    vecAvailable: false,
    dispose: async () => {},
  };
  setCurrentDbClient(client, 'test-user');
}

afterEach(() => {
  if (client) clearCurrentDbClient(client);
  raw?.close();
  client = null;
  raw = null;
});

describe('validateCustomMcpConfig', () => {
  it('accepts a local stdio server through the shared configuration boundary', () => {
    expect(validateCustomMcpConfig({
      ...valid, transport: 'stdio', url: '',
      stdio: { command: 'npx', args: ['-y', 'example-mcp'], env: {} },
    })).toEqual({ ok: true });
  });

  it('accepts a valid http config', () => {
    expect(validateCustomMcpConfig(valid)).toEqual({ ok: true });
  });

  it('accepts sse + headers', () => {
    expect(
      validateCustomMcpConfig({ ...valid, transport: 'sse', headers: { 'X-Foo': 'bar' } }),
    ).toEqual({ ok: true });
  });

  it('rejects bad id slug', () => {
    expect(validateCustomMcpConfig({ ...valid, id: 'Bad Id' }).ok).toBe(false);
  });

  it('rejects empty name', () => {
    expect(validateCustomMcpConfig({ ...valid, name: '  ' }).ok).toBe(false);
  });

  it('rejects invalid transport', () => {
    expect(validateCustomMcpConfig({ ...valid, transport: 'stdio' }).ok).toBe(false);
  });

  it('rejects non-http(s) / malformed url', () => {
    expect(validateCustomMcpConfig({ ...valid, url: 'ftp://x' }).ok).toBe(false);
    expect(validateCustomMcpConfig({ ...valid, url: 'not a url' }).ok).toBe(false);
  });

  it('rejects non-string headers', () => {
    expect(validateCustomMcpConfig({ ...valid, headers: { X: 1 } }).ok).toBe(false);
  });

  it('rejects invalid HTTP header names', () => {
    for (const name of ['X Name', '中文', 'X\nName']) {
      const result = validateCustomMcpConfig({ ...valid, headers: { [name]: 'value' } });
      expect(result.ok, `${JSON.stringify(name)} should be rejected`).toBe(false);
      expect(result.ok === false && result.message).toContain('valid HTTP tokens');
    }
  });

  it('accepts HTTP token header names after trimming', () => {
    expect(
      validateCustomMcpConfig({
        ...valid,
        headers: { ' X-API_Key ': 'value', "X-Trace.Id!#$%&'*+-.^_`|~": 'value' },
      }),
    ).toEqual({ ok: true });
  });

  it('rejects non-printable ASCII header values', () => {
    for (const value of ['中文', '😀', 'line\nfeed', 'tab\tvalue']) {
      const result = validateCustomMcpConfig({ ...valid, headers: { 'X-Name': value } });
      expect(result.ok, `${JSON.stringify(value)} should be rejected`).toBe(false);
      expect(result.ok === false && result.message).toContain('printable ASCII');
    }
  });

  it('accepts printable ASCII header values', () => {
    expect(
      validateCustomMcpConfig({
        ...valid,
        headers: { 'X-Name': 'alice', Authorization: 'Bearer token-123/+_=' },
      }),
    ).toEqual({ ok: true });
  });

  it('rejects ids reserved by builtin MCP servers', () => {
    const result = validateCustomMcpConfig({ ...valid, id: 'cindy_browser' }, [
      'cindy_browser',
      'cindy_helper',
    ]);
    expect(result.ok).toBe(false);
    expect(result.ok === false && result.message).toContain('reserved');
  });

  it('rejects the native Apps id without rejecting a distinct custom id', () => {
    expect(validateCustomMcpConfig({ ...valid, id: 'codex_apps' })).toMatchObject({
      ok: false, code: 'INVALID_PARAMS', message: expect.stringContaining('reserved'),
    });
    expect(validateCustomMcpConfig({ ...valid, id: 'codex_apps_custom' })).toEqual({ ok: true });
  });

  it('keeps accepting ids that only resemble a builtin name', () => {
    expect(validateCustomMcpConfig({ ...valid, id: 'cindy_browser_x' }, ['cindy_browser'])).toEqual({
      ok: true,
    });
  });

  it('does not infer dynamic builtin names when no reserved list is supplied', () => {
    expect(validateCustomMcpConfig({ ...valid, id: 'cindy_browser' })).toEqual({ ok: true });
  });

  it('rejects ids that are unsafe as object keys', () => {
    for (const id of ['__proto__', 'constructor', 'prototype']) {
      expect(validateCustomMcpConfig({ ...valid, id }).ok, `${id} should be rejected`).toBe(false);
    }
  });
});

describe('custom-mcp-store CRUD', () => {
  it('creates, lists, gets, updates, deletes', async () => {
    mountDb();
    expect(await listCustomMcpServers()).toEqual([]);

    await createCustomMcpServer(valid);
    const list = await listCustomMcpServers();
    expect(list).toHaveLength(1);
    expect(list[0].url).toBe('https://example.com/mcp');

    const got = await getCustomMcpServer('mytools');
    expect(got?.name).toBe('My Tools');
    expect(got?.transport).toBe('http');

    const updated = await updateCustomMcpServer('mytools', {
      ...valid,
      name: 'My Tools v2',
      transport: 'sse',
      headers: { 'X-Org': 'acme' },
    });
    expect(updated?.name).toBe('My Tools v2');
    const after = await getCustomMcpServer('mytools');
    expect(after?.transport).toBe('sse');
    expect(after?.headers).toEqual({ 'X-Org': 'acme' });

    await deleteCustomMcpServer('mytools');
    expect(await listCustomMcpServers()).toEqual([]);
    expect(await getCustomMcpServer('mytools')).toBeNull();
  });

  it('create runs the caller admission again right before the insert and leaves no row when it fails', async () => {
    mountDb();
    let calls = 0;
    const admit = () => {
      calls++;
      if (calls > 1) throw new Error('setup admission lost');
    };
    await expect(createCustomMcpServer(valid, undefined, admit)).rejects.toThrow('setup admission lost');
    expect(calls).toBe(2);
    expect(await listCustomMcpServers()).toEqual([]);
  });

  it('update returns null when row absent', async () => {
    mountDb();
    expect(await updateCustomMcpServer('ghost', valid)).toBeNull();
  });

  it('isolates data per db file (account switch = new db)', async () => {
    mountDb();
    await createCustomMcpServer(valid);
    expect(await listCustomMcpServers()).toHaveLength(1);
    if (client) clearCurrentDbClient(client);
    raw?.close();
    mountDb();
    expect(await listCustomMcpServers()).toEqual([]);
  });
});

describe('encrypted MCP headers', () => {
  const headers = { Authorization: 'Bearer invalid-test-only-secret' };
  const stored = () => (raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get(valid.id) as { headers: string }).headers;

  it('never stores new or updated header values as plaintext and still resolves them', async () => {
    mountDb();
    await createCustomMcpServer({ ...valid, headers });
    expect(stored()).not.toContain(headers.Authorization);
    expect((await getCustomMcpServer(valid.id))?.headers).toEqual(headers);
    await updateCustomMcpServer(valid.id, { ...valid, headers: { 'X-Key': 'invalid-replacement' } });
    expect(stored()).not.toContain('invalid-replacement');
    expect((await listCustomMcpServers())[0].headers).toEqual({ 'X-Key': 'invalid-replacement' });
  });

  it('upgrades legacy headers before returning them without changing the runtime generation', async () => {
    mountDb();
    await createCustomMcpServer(valid, 100);
    raw!.prepare('UPDATE custom_mcp_servers SET headers = ?').run(JSON.stringify(headers));
    expect((await listCustomMcpServers())[0].headers).toEqual(headers);
    expect(stored()).not.toContain(headers.Authorization);
    expect(raw!.prepare('SELECT updated_at FROM custom_mcp_servers').get()).toEqual({ updated_at: 100 });
  });

  it('preserves the entire existing row when encryption is unavailable', async () => {
    mountDb();
    await createCustomMcpServer({ ...valid, headers });
    const before = stored();
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false);
    await expect(updateCustomMcpServer(valid.id, { ...valid, name: 'changed', headers })).rejects.toThrow();
    expect(stored()).toBe(before);
    expect(raw!.prepare('SELECT name FROM custom_mcp_servers').get()).toEqual({ name: valid.name });
  });

  it('retains old credentials when a database write fails after encryption', async () => {
    mountDb();
    await createCustomMcpServer({ ...valid, headers });
    const before = stored();
    raw!.exec("CREATE TRIGGER reject_update BEFORE UPDATE ON custom_mcp_servers BEGIN SELECT RAISE(ABORT, 'test write failure'); END");
    await expect(updateCustomMcpServer(valid.id, { ...valid, headers: { Authorization: 'invalid-new' } })).rejects.toThrow('test write failure');
    expect(stored()).toBe(before);
    expect((await getCustomMcpServer(valid.id))?.headers).toEqual(headers);
  });

  it('keeps legacy data on failed conversion and isolates it as unreadable instead of failing the list', async () => {
    mountDb();
    await createCustomMcpServer({ ...valid, id: 'healthy_a', name: 'Healthy A' });
    await createCustomMcpServer(valid);
    await createCustomMcpServer({ ...valid, id: 'healthy_b', name: 'Healthy B' });
    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?').run(JSON.stringify(headers), valid.id);
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false);
    const list = await listCustomMcpServers();
    expect(list.map((entry) => ({ id: entry.id, headers: entry.headers, headersUnreadable: entry.headersUnreadable }))).toEqual([
      { id: 'healthy_a', headers: {}, headersUnreadable: undefined },
      { id: valid.id, headers: {}, headersUnreadable: true },
      { id: 'healthy_b', headers: {}, headersUnreadable: undefined },
    ]);
    await expect(getCustomMcpServer(valid.id)).rejects.toThrow();
    expect(stored()).toBe(JSON.stringify(headers));
  });

  it('reports corrupt ciphertext without replacing it with an empty header map', async () => {
    mountDb();
    await createCustomMcpServer({ ...valid, headers });
    const before = stored();
    vi.mocked(safeStorage.decryptString).mockImplementation(() => { throw new Error('decrypt failed'); });
    await expect(getCustomMcpServer(valid.id)).rejects.toThrow();
    expect(stored()).toBe(before);
  });

  it('isolates one undecryptable server while keeping healthy servers usable and preserving raw ciphertext across non-header edits', async () => {
    mountDb();
    const healthyHeaders = { 'X-Good': 'invalid-good-header' };
    await createCustomMcpServer({ ...valid, id: 'healthy_plain', name: 'Healthy Plain' }, 100);
    await createCustomMcpServer({ ...valid, id: 'healthy_auth', name: 'Healthy Auth', headers: healthyHeaders }, 101);
    await createCustomMcpServer({ ...valid, id: 'broken_auth', name: 'Broken Auth', headers }, 102);
    const brokenCipher = 'safe-storage:v1:corrupted-ciphertext';
    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?').run(brokenCipher, 'broken_auth');

    const listed = await listCustomMcpServers();
    expect(listed).toEqual([
      { ...valid, id: 'healthy_plain', name: 'Healthy Plain', headers: {} },
      { ...valid, id: 'healthy_auth', name: 'Healthy Auth', headers: healthyHeaders },
      { ...valid, id: 'broken_auth', name: 'Broken Auth', headers: {}, headersUnreadable: true },
    ]);
    expect(await customMcpServerExists('broken_auth')).toBe(true);
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get('broken_auth'))
      .toEqual({ headers: brokenCipher });

    const renamedWithFlag = await updateCustomMcpServer('broken_auth', {
      ...valid,
      id: 'broken_auth',
      name: 'Broken Renamed',
      headers: {},
      headersUnreadable: true,
    }, 200);
    expect(renamedWithFlag).toMatchObject({ id: 'broken_auth', name: 'Broken Renamed', headers: {}, headersUnreadable: true });
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get('broken_auth'))
      .toEqual({ headers: brokenCipher });

    const renamedWithoutFlag = await updateCustomMcpServer('broken_auth', {
      ...valid,
      id: 'broken_auth',
      name: 'Broken Renamed Again',
      headers: {},
    }, 201);
    expect(renamedWithoutFlag).toMatchObject({ id: 'broken_auth', name: 'Broken Renamed Again', headers: {}, headersUnreadable: true });
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get('broken_auth'))
      .toEqual({ headers: brokenCipher });

    const replacementHeaders = { Authorization: 'Bearer invalid-recovered-secret' };
    const recovered = await updateCustomMcpServer('broken_auth', {
      ...valid,
      id: 'broken_auth',
      name: 'Recovered Auth',
      headers: replacementHeaders,
    }, 202);
    expect(recovered).toEqual({
      ...valid,
      id: 'broken_auth',
      name: 'Recovered Auth',
      headers: replacementHeaders,
    });
    expect((await getCustomMcpServer('broken_auth'))?.headers).toEqual(replacementHeaders);
    expect((await listCustomMcpServers()).find((entry) => entry.id === 'broken_auth')?.headersUnreadable).toBeUndefined();

    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?').run(brokenCipher, 'broken_auth');
    await deleteCustomMcpServer('broken_auth');
    expect((await listCustomMcpServers()).map((entry) => entry.id)).toEqual(['healthy_plain', 'healthy_auth']);
  });

  it('rejects invalid headersUnreadable payloads and propagates owner boundary errors', async () => {
    expect(validateCustomMcpConfig({ ...valid, headersUnreadable: 'yes' }).ok).toBe(false);
    expect(validateCustomMcpConfig({ ...valid, headers: { 'X-A': '1' }, headersUnreadable: true }).ok).toBe(false);
    expect(validateCustomMcpConfig({ ...valid, headers: {}, headersUnreadable: true })).toEqual({ ok: true });

    mountDb();
    await expect(createCustomMcpServer({ ...valid, headers: {}, headersUnreadable: true })).rejects.toThrow();

    await createCustomMcpServer({ ...valid, headers });
    const ownerStore = createCustomMcpStore({
      getDbClient: () => client!,
      credentials: {
        assertAvailable() {
          throw new Error('PLUGIN_OWNER_CHANGED');
        },
        encrypt: (value) => value,
        decrypt: (value) => value,
      },
    });
    await expect(ownerStore.listCustomMcpServers()).rejects.toThrow('PLUGIN_OWNER_CHANGED');
  });
});

describe('setup consent MCP metadata', () => {
  async function rows() {
    mountDb();
    await createCustomMcpServer(valid, 100);
    await createCustomMcpServer({ ...valid, id: 'other', name: 'Other' }, 101);
    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?')
      .run('{"Authorization":"invalid-legacy-test-only"}', valid.id);
    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?')
      .run('safe-storage:v1:not-valid-ciphertext', 'other');
    raw!.exec("CREATE TRIGGER no_consent_update BEFORE UPDATE ON custom_mcp_servers BEGIN SELECT RAISE(ABORT, 'unexpected consent write'); END");
    vi.mocked(safeStorage.decryptString).mockClear();
    vi.mocked(safeStorage.encryptString).mockClear();
  }

  it('selects only requested names without touching legacy or corrupt headers', async () => {
    await rows();
    const before = raw!.prepare('SELECT * FROM custom_mcp_servers ORDER BY id').all();
    expect(await listCustomMcpNamesForSetup([valid.id, valid.id, 'missing']))
      .toEqual([{ id: valid.id, name: valid.name }]);
    expect(await listCustomMcpNamesForSetup([])).toEqual([]);
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
    expect(raw!.prepare('SELECT * FROM custom_mcp_servers ORDER BY id').all()).toEqual(before);
  });

  it.each([false, true])('reads secrets only after consent allowed=%s', async (allowed) => {
    await rows();
    const collect = vi.fn(async (): Promise<SetupSecretBundle> => {
      await getCustomMcpServer('other');
      return { providers: [], mcpServers: [], builtinKeys: [], plugins: [] };
    });
    const authorize = vi.fn(async () => []);
    const seal = vi.spyOn(SetupTransferBox.prototype, 'seal');
    const confirm = vi.fn(async () => {
      expect(safeStorage.decryptString).not.toHaveBeenCalled();
      expect(safeStorage.encryptString).not.toHaveBeenCalled();
      expect(collect).not.toHaveBeenCalled();
      expect(seal).not.toHaveBeenCalled();
      return allowed;
    });
    const handle = createSetupTransferSource({
      ownerKey: () => 'owner-test', requesterName: async () => 'New computer',
      describeSecrets: async (request) => (await listCustomMcpNamesForSetup(request.mcpServers)).map((row) => row.name),
      describeSshHosts: async () => ['test-host'], sshKeyFingerprint: () => 'SHA256:test',
      confirm, collectSecrets: collect, authorizeSsh: authorize,
    });
    await expect(handle({
      action: 'transfer', requestId: 'request-test-001', publicKey: new SetupTransferBox().publicKey,
      secrets: { providers: [], mcpServers: ['other'], builtinKeys: [], plugins: [] },
      ssh: { publicKey: `ssh-ed25519 ${'A'.repeat(68)} test`, hosts: ['test-host'] },
    }, 'requester-test')).rejects.toThrow(allowed ? 'MCP header credentials are unreadable' : 'SETUP_TRANSFER_DECLINED');
    expect(confirm).toHaveBeenCalledTimes(1);
    expect(collect).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(safeStorage.decryptString).toHaveBeenCalledTimes(allowed ? 1 : 0);
    expect(seal).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get(valid.id))
      .toEqual({ headers: '{"Authorization":"invalid-legacy-test-only"}' });
  });

  it('times out the native consent prompt without opening credentials or authorizing SSH', async () => {
    await rows();
    vi.useFakeTimers();
    let shown!: () => void;
    const dialogShown = new Promise<void>((resolve) => { shown = resolve; });
    setupDialog.showMessageBox.mockImplementation((options: { signal: AbortSignal }) => {
      shown();
      return new Promise<{ response: number }>((resolve) => {
        options.signal.addEventListener('abort', () => resolve({ response: 0 }), { once: true });
      });
    });
    const collect = vi.fn(async (): Promise<SetupSecretBundle> => {
      await listCustomMcpServers();
      return { providers: [], mcpServers: [], builtinKeys: [], plugins: [] };
    });
    const authorize = vi.fn(async () => []);
    const seal = vi.spyOn(SetupTransferBox.prototype, 'seal');
    const handle = createSetupTransferSource({
      ownerKey: () => 'owner-test', requesterName: async () => 'New computer',
      describeSecrets: async (request) => (await listCustomMcpNamesForSetup(request.mcpServers)).map((row) => row.name),
      describeSshHosts: async () => ['test-host'], sshKeyFingerprint: () => 'SHA256:test',
      confirm: (prompt, timeout) => confirmSetupTransfer(prompt, timeout, null),
      collectSecrets: collect, authorizeSsh: authorize,
    });
    const result = handle({
      action: 'transfer', requestId: 'request-test-001', publicKey: new SetupTransferBox().publicKey,
      secrets: { providers: [], mcpServers: [valid.id], builtinKeys: [], plugins: [] },
      ssh: { publicKey: `ssh-ed25519 ${'A'.repeat(68)} test`, hosts: ['test-host'] },
    }, 'requester-test');
    const rejected = expect(result).rejects.toThrow('SETUP_TRANSFER_DECLINED');
    await dialogShown;
    await vi.advanceTimersByTimeAsync(120_000);
    await rejected;
    expect(safeStorage.decryptString).not.toHaveBeenCalled();
    expect(safeStorage.encryptString).not.toHaveBeenCalled();
    expect(collect).not.toHaveBeenCalled();
    expect(seal).not.toHaveBeenCalled();
    expect(authorize).not.toHaveBeenCalled();
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get(valid.id))
      .toEqual({ headers: '{"Authorization":"invalid-legacy-test-only"}' });
  });

  it('propagates metadata errors rather than returning an empty consent list', async () => {
    mountDb();
    raw!.exec('DROP TABLE custom_mcp_servers');
    await expect(listCustomMcpNamesForSetup([valid.id])).rejects.toThrow();
  });
});


describe('stored MCP credentials versus transfer bounds', () => {
  it.each([
    Object.fromEntries(Array.from({ length: 65 }, (_, i) => [`X-${i}`, 'fake-value'])),
    { 'X-Key': 'x'.repeat(4097) },
  ])('does not report a filtered stored credential as a complete copied MCP', async (headers) => {
    mountDb();
    const config = { ...valid, headers };
    expect(validateCustomMcpConfig(config)).toEqual({ ok: true });
    await createCustomMcpServer(config);
    const saved = (await listCustomMcpServers())[0];
    expect(saved.headers).toEqual(headers);
    const parsed = parseSetupSecretBundle({ mcpServers: [{ id: saved.id, url: saved.url, headers: saved.headers, token: null }], builtinKeys: [{ id: 'brave', value: 'fake-brave' }] });
    expect(parsed.mcpServers).toEqual([]);
    expect(parsed.builtinKeys).toEqual([{ id: 'brave', value: 'fake-brave' }]);
  });
});

describe('local MCP persistence', () => {
  const local: CustomMcpConfig = { ...valid, transport: 'stdio', url: '',
    stdio: { command: 'node', args: ['fixture', 'fake-argument-secret'], env: { KEY: 'fake-env-secret' } } };
  it('encrypts the full command and preserves existing remote rows', async () => {
    mountDb();
    await createCustomMcpServer(valid);
    await createCustomMcpServer({ ...local, id: 'local' });
    expect(await getCustomMcpServer(valid.id)).toEqual(valid);
    expect(await getCustomMcpServer('local')).toEqual({ ...local, id: 'local' });
    const disk = JSON.stringify(raw!.prepare('SELECT * FROM custom_mcp_servers').all());
    expect(disk).not.toContain('fake-argument-secret');
    expect(disk).not.toContain('fake-env-secret');
    vi.spyOn(safeStorage, 'encryptString').mockImplementation(() => { throw new Error('fake-env-secret'); });
    loggerWarn.mockClear();
    await expect(updateCustomMcpServer('local', { ...local, name: 'changed' })).rejects.toThrow('MCP local configuration encryption failed');
    expect(loggerWarn).toHaveBeenCalledWith('stdio mcp configuration encrypt failed', {
      operation: 'update', stage: 'encode', reason: 'stdio_encrypt_failed',
    });
    expect(JSON.stringify(loggerWarn.mock.calls)).not.toContain('fake-env-secret');
    expect(await getCustomMcpServer('local')).toEqual({ ...local, id: 'local' });
  });
  it('reports unreadable local data without falling back to another transport', async () => {
    mountDb();
    await createCustomMcpServer(local);
    raw!.prepare('UPDATE custom_mcp_servers SET stdio = ?').run('corrupt');
    await expect(getCustomMcpServer(local.id)).rejects.toThrow('MCP local configuration is unreadable');
  });
  it.each(['keychain', 'corrupt'])('isolates an unreadable local row (%s) and permits deletion', async failure => {
    mountDb();
    await createCustomMcpServer(valid);
    await createCustomMcpServer({ ...local, id: 'local' });
    if (failure === 'keychain') vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false);
    else raw!.prepare('UPDATE custom_mcp_servers SET stdio = ? WHERE id = ?').run('corrupt', 'local');
    const listed = await listCustomMcpServers();
    expect(listed).toEqual([valid, { id: 'local', name: local.name, transport: 'stdio', url: '', headers: {}, readError: 'stdio-unreadable' }]);
    if (failure === 'corrupt') {
      expect(loggerWarn).toHaveBeenCalledWith('stdio mcp configuration unreadable', {
        operation: 'list', stage: 'decode', reason: 'stdio_format_failed',
      });
      expect(JSON.stringify(loggerWarn.mock.calls)).not.toContain('fake-argument-secret');
    }
    expect(validateCustomMcpConfig(listed[1]).ok).toBe(false);
    await deleteCustomMcpServer('local');
    expect(await listCustomMcpServers()).toEqual([valid]);
  });
  it.each([
    { command: '', args: [], env: {} },
    { command: 'node', args: '--flag', env: {} },
    { command: 'node', args: [], env: { KEY: 1 } },
    { command: 'node', args: ['bad\0value'], env: {} },
    { command: 'node', args: [], env: {}, cwd: '/project' },
  ])('rejects malformed or unsupported local options before persistence', stdio => {
    expect(validateCustomMcpConfig({ ...local, stdio }).ok).toBe(false);
  });
});

describe('explicit clear of readable headers under storage outage', () => {
  it('rejects headersUnreadable on stdio and clears unreadable header ciphertext when switching to stdio', async () => {
    const local: CustomMcpConfig = {
      id: 'switch_stdio', name: 'Local', transport: 'stdio', url: '',
      headers: {}, stdio: { command: 'node', args: [], env: {} },
    };
    expect(validateCustomMcpConfig({ ...local, headersUnreadable: true }).ok).toBe(false);
    mountDb();
    const brokenCipher = 'safe-storage:v1:corrupted-ciphertext';
    await createCustomMcpServer({ ...valid, id: local.id, headers: { Authorization: 'Bearer invalid-stdio-switch' } }, 100);
    raw!.prepare('UPDATE custom_mcp_servers SET headers = ? WHERE id = ?').run(brokenCipher, local.id);
    expect((await listCustomMcpServers())[0]).toMatchObject({ headers: {}, headersUnreadable: true });
    expect(await updateCustomMcpServer(local.id, local, 200)).toEqual(local);
    expect(await getCustomMcpServer(local.id)).toEqual(local);
    expect((await listCustomMcpServers())[0].headersUnreadable).toBeUndefined();
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get(local.id))
      .toEqual({ headers: '{}' });
  });

  it('clears stored ciphertext when headersUnreadable is explicitly false even after encryption becomes unavailable', async () => {
    mountDb();
    const secretHeaders = { Authorization: 'Bearer invalid-clear-me' };
    await createCustomMcpServer({ ...valid, headers: secretHeaders });
    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(false);

    const updated = await updateCustomMcpServer(valid.id, {
      ...valid,
      headers: {},
      headersUnreadable: false,
    });
    expect(updated).toEqual({ ...valid, headers: {} });
    expect(raw!.prepare('SELECT headers FROM custom_mcp_servers WHERE id = ?').get(valid.id)).toEqual({
      headers: '{}',
    });

    vi.mocked(safeStorage.isEncryptionAvailable).mockReturnValue(true);
    expect((await listCustomMcpServers())[0].headers).toEqual({});
  });
});

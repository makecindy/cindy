// @vitest-environment jsdom
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

import type { CustomMcpConfig } from '@/../shared/customMcp';
import { McpTokenRecoveryError, createCustomMcpServer, updateCustomMcpServer } from '../customMcpServers';

const OLD_URL = 'https://old.example.test/mcp';
const NEW_URL = 'https://new.example.test/mcp';
const config = (url: string): CustomMcpConfig => ({
  id: 'custom_example', name: 'Example', transport: 'http', url, headers: {},
});

const logToMain = vi.fn();
let server: CustomMcpConfig | null;
let token: string | null;
let seen: string[];
let updates: Array<[string, string | null]>;
const observe = () => {
  if (server && token) seen.push(`${server.url} ${token}`);
};
const store = vi.fn(async (_key: string, value: string) => {
  token = value;
  observe();
  return true;
});
const remove = vi.fn(async (): Promise<{ success: boolean }> => {
  token = null;
  return { success: true };
});
const save = vi.fn(async (next: CustomMcpConfig) => {
  updates.push([next.url, token]);
  server = next;
  observe();
  return { ok: true };
});
const refresh = vi.fn(async () => {
  observe();
  return { ok: true };
});

beforeEach(() => {
  server = null;
  token = null;
  seen = [];
  updates = [];
  vi.stubGlobal('electronAPI', {
    logToMain,
    safeStorageRead: async () => token,
    safeStorageStore: store,
    safeStorageRemove: remove,
    maker: {
      listCustomMcpServers: async () => ({ servers: server ? [server] : [] }),
      createCustomMcpServer: save,
      updateCustomMcpServer: save,
      deleteCustomMcpServer: async () => { server = null; },
      refreshCustomMcpCodex: refresh,
    },
  });
});
afterEach(() => {
  vi.unstubAllGlobals();
  vi.clearAllMocks();
});

function saved(): void {
  server = config(OLD_URL);
  token = 'old-token';
}

it.each([
  ['returns false', async () => false, 'STORE_RETURNED_FALSE'],
  ['throws', async () => { throw new Error('new-token'); }, 'STORE_THROWN'],
])('reports a token that could not be saved when storage %s', async (_name, fail, code) => {
  const warning = ['warn', 'customMcpServers', `storeToken {"stage":"save","code":"${code}"}`];
  store.mockImplementationOnce(fail);
  await expect(createCustomMcpServer(config(NEW_URL), 'new-token'))
    .rejects.toThrow('MCP token could not be saved');
  expect(server).toBeNull();
  expect(logToMain.mock.calls).toEqual([warning]);
  await createCustomMcpServer(config(NEW_URL), 'new-token');
  expect(token).toBe('new-token');

  saved();
  store.mockImplementationOnce(fail);
  await expect(updateCustomMcpServer(config(OLD_URL), 'new-token', false, OLD_URL))
    .rejects.toThrow('MCP token could not be saved');
  expect(token).toBe('old-token');
  expect(logToMain.mock.calls).toEqual([warning, warning]);
});

it('logs a failed save and a failed rollback separately without credential details', async () => {
  saved();
  store.mockResolvedValueOnce(false).mockRejectedValueOnce(new Error(`old-token ${OLD_URL} /private/example`));
  await expect(updateCustomMcpServer(config(NEW_URL), 'new-token', false, OLD_URL)).rejects.toThrow(McpTokenRecoveryError);
  expect(logToMain.mock.calls).toEqual([
    ['warn', 'customMcpServers', 'storeToken {"stage":"save","code":"STORE_RETURNED_FALSE"}'],
    ['warn', 'customMcpServers', 'storeToken {"stage":"rollback","code":"STORE_THROWN"}'],
  ]);
});

it.each([OLD_URL, NEW_URL])('reports a token that could not be cleared when saving %s', async (url) => {
  saved();
  remove.mockResolvedValueOnce({ success: false });
  await expect(updateCustomMcpServer(config(url), '', true, OLD_URL))
    .rejects.toThrow('MCP token could not be cleared');
  expect(server?.url).toBe(OLD_URL);
});

it.each([
  ['replaced', 'new-token', false, [`${NEW_URL} new-token`]],
  ['cleared', '', true, []],
])('never pairs the old token with a new address when the token is %s', async (_name, next, clear, pairs) => {
  saved();
  await updateCustomMcpServer(config(NEW_URL), next, clear, OLD_URL);
  expect([...new Set(seen)]).toEqual(pairs);
  expect(refresh).toHaveBeenCalledOnce();
});

it('restores the complete previous server before restoring its token, then retries', async () => {
  saved();
  store.mockResolvedValueOnce(false);
  await expect(updateCustomMcpServer(config(NEW_URL), 'new-token', false, OLD_URL)).rejects.toThrow();
  expect(updates).toEqual([[NEW_URL, null], [OLD_URL, null]]);
  expect({ server, token, seen: [...new Set(seen)] }).toEqual({ server: config(OLD_URL), token: 'old-token', seen: [OLD_URL + ' old-token'] });
  await updateCustomMcpServer(config(NEW_URL), 'new-token', false, OLD_URL);
  expect(token).toBe('new-token');
});

it.each([
  ['rejected', false, OLD_URL, 'old-token'],
  ['applied before the error', true, NEW_URL, null],
])('keeps the old token only with the old address when the update was %s', async (_name, applied, url, kept) => {
  saved();
  save.mockImplementationOnce(async (next) => {
    if (applied) server = next;
    throw new Error('Unavailable');
  });
  await expect(updateCustomMcpServer(config(NEW_URL), 'new-token', false, OLD_URL)).rejects.toThrow(applied ? McpTokenRecoveryError : 'Unavailable');
  expect({ url: server?.url, token }).toEqual({ url, token: kept });
});

it('keeps the saved token when only other settings change', async () => {
  saved();
  await updateCustomMcpServer({ ...config(OLD_URL), name: 'Renamed' }, '', false, OLD_URL);
  expect({ name: server?.name, token }).toEqual({ name: 'Renamed', token: 'old-token' });
  expect(store).not.toHaveBeenCalled();
  expect(remove).not.toHaveBeenCalled();
});

it.each(['', 'old-token'])('rejects an address change with an unconfirmed or reused token (%s)', async next => {
  saved();
  await expect(updateCustomMcpServer(config(NEW_URL), next, false, OLD_URL)).rejects.toThrow();
  expect({ server, token, updates }).toEqual({ server: config(OLD_URL), token: 'old-token', updates: [] });
});

it.each([true, false])('leaves the original name untouched if the token operation fails (clear %s)', async clear => {
  saved();
  const next = { ...config(OLD_URL), name: 'Renamed' };
  if (clear) remove.mockResolvedValueOnce({ success: false });
  else store.mockResolvedValueOnce(false);
  await expect(updateCustomMcpServer(next, clear ? '' : 'new-token', clear, OLD_URL)).rejects.toThrow();
  expect({ server, token, updates }).toEqual({ server: config(OLD_URL), token: 'old-token', updates: [] });
  await updateCustomMcpServer(next, clear ? '' : 'new-token', clear, OLD_URL);
  expect(updates).toEqual([[OLD_URL, clear ? null : 'new-token']]);
});

it.each([true, false])('restores the token after a failed rename (clear %s)', async clear => {
  saved();
  save.mockRejectedValueOnce(new Error('offline'));
  await expect(updateCustomMcpServer({ ...config(OLD_URL), name: 'Renamed' }, clear ? '' : 'new-token', clear, OLD_URL))
    .rejects.toThrow('offline');
  expect({ server, token }).toEqual({ server: config(OLD_URL), token: 'old-token' });
});

it.each(['address', 'token'])('reports a failed %s rollback and permits retry without exposing the old token', async step => {
  saved();
  store.mockResolvedValueOnce(false);
  if (step === 'address') save.mockImplementationOnce(async next => {
    server = next;
    observe();
    return { ok: true };
  }).mockRejectedValueOnce(new Error('disk full'));
  else store.mockResolvedValueOnce(false);
  await expect(updateCustomMcpServer(config(NEW_URL), 'new-token', false, OLD_URL)).rejects.toThrow(McpTokenRecoveryError);
  expect({ token, seen }).toEqual({ token: null, seen: [] });
  await updateCustomMcpServer(config(NEW_URL), 'new-token', false, server!.url);
  expect([server?.url, token]).toEqual([NEW_URL, 'new-token']);
  expect(seen).not.toContain(NEW_URL + ' old-token');
});

it('reports an incomplete cleanup after a failed creation', async () => {
  store.mockResolvedValueOnce(false);
  vi.spyOn(window.electronAPI.maker, 'deleteCustomMcpServer').mockRejectedValueOnce(new Error('offline'));
  await expect(createCustomMcpServer(config(NEW_URL), 'new-token')).rejects.toThrow(McpTokenRecoveryError);
  expect({ server, token }).toEqual({ server: config(NEW_URL), token: null });
});

it('rolls back a rename that was applied before refresh failed', async () => {
  saved();
  save.mockImplementationOnce(async next => {
    server = next;
    observe();
    throw new Error('refresh failed');
  });
  await expect(updateCustomMcpServer({ ...config(OLD_URL), name: 'Renamed' }, 'new-token', false, OLD_URL)).rejects.toThrow();
  expect({ server, token }).toEqual({ server: config(OLD_URL), token: 'old-token' });
});

it('does not restore a token after an unconfirmed rollback', async () => {
  saved();
  store.mockResolvedValueOnce(false);
  save.mockImplementationOnce(async next => { server = next; return { ok: true }; }).mockResolvedValueOnce({ ok: true });
  await expect(updateCustomMcpServer(config(NEW_URL), 'new-token', false, OLD_URL)).rejects.toThrow(McpTokenRecoveryError);
  expect({ token, seen }).toEqual({ token: null, seen: [] });
});

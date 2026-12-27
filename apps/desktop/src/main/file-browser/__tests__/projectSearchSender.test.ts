import { expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: unknown, args: unknown) => Promise<unknown>>(),
  assertTrusted: vi.fn(),
  start: vi.fn(() => 'search-1'),
  remote: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: (channel: string, handler: never) => mocks.handlers.set(channel, handler) },
  BrowserWindow: { fromWebContents: () => null },
}));
vi.mock('@cindy/file-browser-core', () => ({
  RipgrepSearcher: class { on = vi.fn(); start = mocks.start; cancel = vi.fn(); cancelAll = vi.fn(); },
}));
vi.mock('../../logger.js', () => ({ createLogger: () => ({ debug: vi.fn(), info: vi.fn(), warn: vi.fn() }) }));
vi.mock('../../maker-host/runtime-configs.js', () => ({ getRipgrepBinaryPath: () => '/rg' }));
vi.mock('../remote-deps.js', () => ({ getRemoteFileBrowser: mocks.remote }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: mocks.assertTrusted }));

import { registerSearchIpc, SEARCH_INVOKE } from '../search/index.js';

it('checks the sender before starting or cancelling a project search', async () => {
  registerSearchIpc();
  const event = { sender: { id: 1, isDestroyed: () => false, send: vi.fn() } };
  const query = { workdir: '/work', query: 'text', caseSensitive: false, maxMatches: 10 };
  await expect(mocks.handlers.get(SEARCH_INVOKE.START)!(event, query)).resolves.toEqual({ ok: true, searchId: 'search-1' });

  mocks.start.mockClear();
  mocks.assertTrusted.mockImplementation(() => { throw new Error('PERMISSION_DENIED'); });
  for (const args of [query, { ...query, remoteHostId: 'build-box' }]) {
    await expect(mocks.handlers.get(SEARCH_INVOKE.START)!(event, args)).rejects.toThrow('PERMISSION_DENIED');
  }
  await expect(mocks.handlers.get(SEARCH_INVOKE.CANCEL)!(event, { searchId: 'search-1', remoteHostId: 'build-box' }))
    .rejects.toThrow('PERMISSION_DENIED');
  expect(mocks.start).not.toHaveBeenCalled();
  expect(mocks.remote).not.toHaveBeenCalled();
});

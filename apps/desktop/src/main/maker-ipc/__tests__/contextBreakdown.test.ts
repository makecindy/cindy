import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  handlers: new Map<string, (...args: unknown[]) => unknown>(),
  mockDb: {
    queryOne: vi.fn(),
    query: vi.fn(),
  },
  dbReady: true,
  dbSnapshot: null as unknown,
  isDeviceLink: false,
  trusted: vi.fn(),
  owner: 'owner-a',
  boundaryPending: false,
  dataOwnerId: 'user-a' as string | null,
}));

vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  isAppSessionBoundaryPending: () => h.boundaryPending,
  getActiveAppSession: () => ({ dataOwnerId: h.dataOwnerId }),
}));

vi.mock('../../localDb/client/current.js', () => ({
  tryGetDbClient: () => (h.dbReady ? h.mockDb : null),
  getCurrentDbClientSnapshot: () => (h.dbReady ? h.dbSnapshot : null),
  isDbClientNotReadyError: (err: unknown) => err instanceof Error && err.message.includes('not ready'),
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: (event: unknown) => h.trusted(event),
}));

vi.mock('../../device-link/invoke-context.js', () => ({
  isDeviceLinkInvoke: () => h.isDeviceLink,
}));

import { MAKER_INVOKE } from '../channels.js';
import {
  readSessionContextBreakdown,
  registerContextBreakdownIpc,
} from '../contextBreakdown.js';

describe('contextBreakdown service & IPC', () => {
  beforeEach(() => {
    h.handlers.clear();
    h.dbReady = true;
    h.isDeviceLink = false;
    h.owner = 'owner-a';
    h.boundaryPending = false;
    h.dataOwnerId = 'user-a';
    h.dbSnapshot = { client: h.mockDb, userId: 'user-a' };
    h.mockDb.queryOne.mockReset();
    h.mockDb.query.mockReset();
    h.trusted.mockReset();
  });

  it('registers maker:get-context-breakdown handler on ipcMain', () => {
    const mockIpcMain = {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        h.handlers.set(channel, listener);
      }),
    };

    registerContextBreakdownIpc(mockIpcMain);

    expect(mockIpcMain.handle).toHaveBeenCalledWith(
      MAKER_INVOKE.GET_CONTEXT_BREAKDOWN,
      expect.any(Function),
    );
    expect(h.handlers.has(MAKER_INVOKE.GET_CONTEXT_BREAKDOWN)).toBe(true);
  });

  it('rejects remote device-link invokes cleanly with null', async () => {
    const mockIpcMain = {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        h.handlers.set(channel, listener);
      }),
    };
    registerContextBreakdownIpc(mockIpcMain);

    const handler = h.handlers.get(MAKER_INVOKE.GET_CONTEXT_BREAKDOWN)!;
    h.isDeviceLink = true;

    const result = await handler({}, 'session-123');
    expect(result).toBeNull();
    expect(h.trusted).not.toHaveBeenCalled();
  });

  it('enforces assertTrustedAppRendererEvent and validates sessionId', async () => {
    const mockIpcMain = {
      handle: vi.fn((channel: string, listener: (...args: unknown[]) => unknown) => {
        h.handlers.set(channel, listener);
      }),
    };
    registerContextBreakdownIpc(mockIpcMain);

    const handler = h.handlers.get(MAKER_INVOKE.GET_CONTEXT_BREAKDOWN)!;
    const fakeEvent = { senderFrame: {} };

    await expect(handler(fakeEvent, '')).rejects.toThrow();
    expect(h.trusted).toHaveBeenCalledWith(fakeEvent);
  });

  it('returns null when database client is not ready or session is not found', async () => {
    h.dbReady = false;
    const resNotReady = await readSessionContextBreakdown('session-missing');
    expect(resNotReady).toBeNull();

    h.dbReady = true;
    h.mockDb.queryOne.mockResolvedValueOnce(undefined);
    const resNotFound = await readSessionContextBreakdown('session-missing');
    expect(resNotFound).toBeNull();
  });

  it('withholds history previews when the account changes during the read', async () => {
    const ipcMain = { handle: (channel: string, listener: (...args: unknown[]) => unknown) => { h.handlers.set(channel, listener); } };
    registerContextBreakdownIpc(ipcMain);
    const invoke = () => h.handlers.get(MAKER_INVOKE.GET_CONTEXT_BREAKDOWN)!({}, 'sess-1');
    h.mockDb.queryOne.mockResolvedValue({ id: 'sess-1', clearedAt: null, contextTokens: 10, contextWindow: 100 });
    h.mockDb.query.mockImplementation(async () => {
      h.owner = 'owner-b';
      return [{ id: 'msg-1', clientId: 'c-1', role: 'user', content: JSON.stringify({ text: 'private', images: [], files: [] }), toolUseId: null, createdAt: 1 }];
    });
    await expect(invoke()).resolves.toBeNull();
    h.mockDb.query.mockClear();
    h.boundaryPending = true;
    await expect(invoke()).resolves.toBeNull();
    h.boundaryPending = false;
    h.dataOwnerId = 'user-b';
    await expect(invoke()).resolves.toBeNull();
    expect(h.mockDb.query).not.toHaveBeenCalled();
  });

  it('queries session and visible messages and computes breakdown', async () => {
    h.mockDb.queryOne.mockResolvedValueOnce({
      id: 'sess-1',
      clearedAt: null,
      contextTokens: 12_000,
      contextWindow: 200_000,
    });

    h.mockDb.query.mockResolvedValueOnce([
      {
        id: 'msg-1',
        clientId: 'client-1',
        role: 'user',
        content: JSON.stringify({ text: 'Hello', images: [], files: [] }),
        toolUseId: null,
        createdAt: 1000,
      },
      {
        id: 'msg-2',
        clientId: 'client-2',
        role: 'assistant',
        content: JSON.stringify('Hi there! How can I help you today?'),
        toolUseId: null,
        createdAt: 2000,
      },
    ]);

    const result = await readSessionContextBreakdown('sess-1');
    expect(result).not.toBeNull();
    expect(result!.sessionId).toBe('sess-1');
    expect(result!.reportedContextTokens).toBe(12_000);
    expect(result!.reportedContextWindow).toBe(200_000);
    expect(result!.messageCount).toBe(2);
    expect(result!.topItems).toHaveLength(2);

    const [sql] = h.mockDb.query.mock.calls[0];
    expect(sql).toContain('WHERE session_id = ? AND (rewind_at IS NULL OR role = \'context_rebuild\')');
    expect(sql).not.toContain('created_at > ?');
  });

  it('respects clearedAt when querying visible messages', async () => {
    h.mockDb.queryOne.mockResolvedValueOnce({
      id: 'sess-2',
      clearedAt: 5000,
      contextTokens: 8_000,
      contextWindow: 200_000,
    });

    h.mockDb.query.mockResolvedValueOnce([]);

    await readSessionContextBreakdown('sess-2');

    const [sql, params] = h.mockDb.query.mock.calls[0];
    expect(sql).toContain('AND created_at > ?');
    expect(params).toEqual(['sess-2', 5000]);
  });

  it('overrides reported tokens and window when opts are provided and > 0', async () => {
    h.mockDb.queryOne.mockResolvedValueOnce({
      id: 'sess-3',
      clearedAt: null,
      contextTokens: 5_000,
      contextWindow: 200_000,
    });

    h.mockDb.query.mockResolvedValueOnce([]);

    const result = await readSessionContextBreakdown('sess-3', {
      reportedContextTokens: 15_000,
      reportedContextWindow: 128_000,
    });

    expect(result).not.toBeNull();
    expect(result!.reportedContextTokens).toBe(15_000);
    expect(result!.reportedContextWindow).toBe(128_000);
  });
});

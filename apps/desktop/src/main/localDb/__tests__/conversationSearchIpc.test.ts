import { beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  ipcHandle: vi.fn(),
  searchConversations: vi.fn(),
}));

vi.mock('electron', () => ({
  ipcMain: { handle: h.ipcHandle },
}));
vi.mock('../conversationSearch.js', () => ({
  searchConversations: h.searchConversations,
}));

import { registerSearchIpc } from '../ipc/search.desktop.js';

type Handler = (event: unknown, payload: unknown) => Promise<unknown>;

function handler(): Handler {
  registerSearchIpc();
  const call = h.ipcHandle.mock.calls.find(([channel]) => channel === 'local-db:conversations:search');
  if (!call) throw new Error('search handler not registered');
  return call[1] as Handler;
}

beforeEach(() => {
  vi.clearAllMocks();
  h.searchConversations.mockResolvedValue({
    query: 'needle',
    results: [],
    vectorUsed: false,
    vectorSkipReason: null,
    poolCapped: false,
  });
});

it.each([undefined, 'ordinary', 'plugins', ['editor', 'board']].map(pluginSource => ({ pluginSource })))(
  'preserves optional source scope $pluginSource', async ({ pluginSource }) => {
  await handler()(null, { query: 'needle', filters: { pluginSource } });
  expect(h.searchConversations).toHaveBeenCalledWith(expect.objectContaining({
    filters: pluginSource === undefined ? {} : { pluginSource },
  }));
});

describe('local-db:conversations:search — agentKind=pi & acp', () => {
  it.each(['pi', 'acp'] as const)('accepts filters.agentKind %s so remote %s search is not rejected', async (agentKind) => {
    await handler()(null, {
      query: 'needle',
      filters: { agentKind },
    });

    expect(h.searchConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({ agentKind }),
      }),
    );
  });
});

describe('local-db:conversations:search — lastActivity', () => {
  it('forwards the recent-activity window with a keyword query', async () => {
    await handler()(null, {
      query: 'needle',
      filters: { lastActivity: '3d' },
    });

    expect(h.searchConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        query: 'needle',
        filters: expect.objectContaining({ lastActivity: '3d' }),
      }),
    );
  });

  it('does not turn a time filter into an empty-keyword search', async () => {
    const invoke = handler();
    await expect(invoke(null, {
      query: '',
      filters: { lastActivity: '3d' },
    })).rejects.toThrow();
    expect(h.searchConversations).not.toHaveBeenCalled();
  });
});

describe('local-db:conversations:search — workingDirs 透传', () => {
  it('keeps filters.workingDirs so project search is not widened to all sessions', async () => {
    await handler()(null, {
      query: 'needle',
      filters: { workingDirs: ['/repo-remote'] },
    });

    expect(h.searchConversations).toHaveBeenCalledWith(
      expect.objectContaining({
        filters: expect.objectContaining({ workingDirs: ['/repo-remote'] }),
      }),
    );
  });
});

describe('local-db:conversations:search — unnamedLabel 透传', () => {
  it('把 renderer 的已解析文案原样带给 searchConversations', async () => {
    await handler()(null, { query: 'needle', unnamedLabel: '未命名任务' });

    expect(h.searchConversations).toHaveBeenCalledWith(
      expect.objectContaining({ query: 'needle', unnamedLabel: '未命名任务' }),
    );
  });

  it('不做 trim / 归一:改一个字符就会让两端的命中下标错位', async () => {
    await handler()(null, { query: 'needle', unnamedLabel: ' Untitled session ' });

    expect(h.searchConversations).toHaveBeenCalledWith(
      expect.objectContaining({ unnamedLabel: ' Untitled session ' }),
    );
  });

  it('没传 / 空白 → undefined(旧 renderer 构建按原始哨兵匹配,不炸)', async () => {
    const invoke = handler();
    await invoke(null, { query: 'needle' });
    await invoke(null, { query: 'needle', unnamedLabel: '   ' });

    for (const call of h.searchConversations.mock.calls) {
      expect((call[0] as { unnamedLabel?: string }).unnamedLabel).toBeUndefined();
    }
  });

  it('类型不对或长度离谱 → INVALID_PARAMS,不静默截断', async () => {
    const invoke = handler();
    await expect(invoke(null, { query: 'needle', unnamedLabel: 42 })).rejects.toThrow();
    await expect(
      invoke(null, { query: 'needle', unnamedLabel: 'x'.repeat(121) }),
    ).rejects.toThrow();
    expect(h.searchConversations).not.toHaveBeenCalled();
  });
});

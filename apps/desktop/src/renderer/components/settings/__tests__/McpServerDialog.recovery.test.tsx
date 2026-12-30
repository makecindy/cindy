// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { McpServerDialog } from '../McpServerDialog';

const api = vi.hoisted(() => ({ error: vi.fn() }));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: api.error } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const initial = {
  id: 'custom_original',
  name: 'Example',
  transport: 'sse' as const,
  url: 'https://example.test/mcp',
  headers: { 'X-Test': 'value' },
};
const field = (name: string) => screen.getByLabelText(`settings.mcp.fields.${name}`) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: 'settings.mcp.save' });
const change = (name: string, value: string) => fireEvent.change(field(name), { target: { value } });
beforeEach(() => {
  vi.clearAllMocks();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  document.querySelector('[data-ds6-trigger]')?.remove();
});

it.each(['replacement', 'original'])('while loading, submitting %s', async (value) => {
  const first = Promise.withResolvers<string>();
  let token: string | null = 'original';
  let url = initial.url;
  const trace: unknown[] = [];
  const read = vi.fn(async () => token).mockReturnValueOnce(first.promise);
  vi.stubGlobal('electronAPI', {
    safeStorageRead: read,
    safeStorageRemove: async () => {
      token = null;
      return { success: true };
    },
    safeStorageStore: async (_: string, v: string) => {
      token = v;
      return true;
    },
    maker: {
      listCustomMcpServers: async () => ({ servers: [initial] }),
      updateCustomMcpServer: async (c: typeof initial) => {
        url = c.url;
        trace.push([url, token]);
      },
      refreshCustomMcpCodex: async () => {
        trace.push([url, token]);
      },
    },
  });
  try {
    const saved = vi.fn();
    render(<McpServerDialog initial={initial} onSaved={saved} onClose={vi.fn()} />);
    const dest = 'https://new.example.test/mcp';
    change('url', dest);
    change('token', value);
    fireEvent.click(save());
    await waitFor(() => expect(value === 'original' ? api.error : saved).toHaveBeenCalledOnce());
    expect(read).toHaveBeenCalledTimes(2);
    await act(async () => first.resolve('original'));
    expect(trace).toEqual(
      value === 'original'
        ? []
        : [
            [dest, null],
            [dest, 'replacement'],
          ],
    );
    expect(token).toBe(value);
    expect(field('token').value).toBe(value);
    expect(saved).toHaveBeenCalledTimes(value === 'original' ? 0 : 1);
  } finally {
    vi.unstubAllGlobals();
  }
});

it.each(['read', 'throw', 'deleted', 'moved', 'changed', 'restored'])('recovers after %s', async (mode) => {
  const creating = mode === 'deleted';
  let server: typeof initial | undefined = creating ? undefined : initial;
  let token: string | null = creating ? null : 'original';
  const target = 'https://new.example.test/mcp';
  const saved = vi.fn();
  const create = vi.fn(async (next: typeof initial) => {
    server = next;
  });
  const update = vi.fn(async (next: typeof initial) => {
    if (
      mode !== 'restored' &&
      next.url === initial.url &&
      server?.url === target &&
      api.error.mock.calls.length === 0
    )
      throw new Error('rejected');
    server = next;
  });
  const list = vi.fn(async () => ({ servers: server ? [server] : [] }));
  const read = vi.fn(async () => token);
  const remove = vi.fn(async () => {
    token = null;
    return { success: true };
  });
  const store = vi
    .fn(async (_: string, value: string) => {
      token = value;
      return true;
    })
    .mockResolvedValueOnce(false);
  vi.stubGlobal('electronAPI', {
    safeStorageRead: read,
    safeStorageRemove: remove,
    safeStorageStore: store,
    maker: {
      listCustomMcpServers: list,
      createCustomMcpServer: create,
      updateCustomMcpServer: update,
      deleteCustomMcpServer: async () => {
        server = undefined;
        throw new Error('refresh failed');
      },
      refreshCustomMcpCodex: vi.fn(),
    },
  });
  const close = vi.fn();
  const refresh = vi.fn(async () => (await list()).servers[0]);
  const view = render(<McpServerDialog initial={server} onSaved={saved} onClose={close} onRefresh={refresh} />);
  if (creating) change('name', initial.name);
  else await waitFor(() => expect(field('token').value).toBe('original'));
  if (mode === 'read') read.mockResolvedValueOnce(null);
  if (mode === 'throw') read.mockRejectedValueOnce(new Error('unavailable'));
  if (mode === 'changed') token = 'changed';
  change('url', target);
  change('token', 'replacement');
  fireEvent.click(save());
  await waitFor(() => expect(api.error).toHaveBeenCalledOnce());
  expect(saved).not.toHaveBeenCalled();
  if (mode === 'read' || mode === 'throw' || mode === 'changed') {
    expect(token).toBe(mode === 'changed' ? 'changed' : 'original');
    expect(remove).not.toHaveBeenCalled();
    expect(update).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.tokenReadFailed');
    return;
  }
  if (mode === 'restored') {
    expect(close).not.toHaveBeenCalled();
    expect(refresh).not.toHaveBeenCalled();
    expect(server?.url).toBe(initial.url);
    expect(token).toBe('original');
    expect(field('token').value).toBe('replacement');
    fireEvent.click(save());
    await waitFor(() => expect(saved).toHaveBeenCalledOnce());
    expect(token).toBe('replacement');
    return;
  }
  expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.tokenRecoveryFailed');
  expect(close).toHaveBeenCalledOnce();
  expect(refresh).toHaveBeenCalledOnce();
  expect(token).toBeNull();
  view.unmount();
  const actual = await refresh.mock.results[0]!.value;
  expect(actual?.url).toBe(creating ? undefined : target);
  render(<McpServerDialog initial={actual} onSaved={saved} onClose={vi.fn()} />);
  if (creating) change('name', initial.name);
  change('url', creating ? target : initial.url);
  change('token', 'retry');
  fireEvent.click(save());
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(create).toHaveBeenCalledTimes(creating ? 2 : 0);
  expect(server?.url).toBe(creating ? target : initial.url);
  expect(token).toBe('retry');
});

it('keeps a rename editable when reading the MCP list fails', async () => {
  const list = vi.fn(async () => ({ servers: [initial] })).mockRejectedValueOnce(new Error('offline'));
  const update = vi.fn();
  const close = vi.fn();
  const saved = vi.fn();
  vi.stubGlobal('electronAPI', {
    safeStorageRead: async () => 'original',
    maker: { listCustomMcpServers: list, updateCustomMcpServer: update },
  });
  render(<McpServerDialog initial={initial} onClose={close} onSaved={saved} />);
  await waitFor(() => expect(field('token').value).toBe('original'));
  change('name', 'Renamed');
  fireEvent.click(save());
  await waitFor(() => expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.listReadFailed'));
  expect(update).not.toHaveBeenCalled();
  expect(close).not.toHaveBeenCalled();
  expect(field('name').value).toBe('Renamed');
  fireEvent.click(save());
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ name: 'Renamed' }));
});

it.each(['rename', 'replace', 'none', 'unreadable'])('handles a failed initial token read for %s', async mode => {
  const read = vi.fn(async () => 'original').mockRejectedValueOnce(new Error('unavailable'));
  if (mode === 'unreadable') read.mockRejectedValueOnce(new Error('unavailable'));
  const remove = vi.fn(async () => ({ success: true }));
  const store = vi.fn(async () => true);
  const update = vi.fn();
  const saved = vi.fn();
  const close = vi.fn();
  vi.stubGlobal('electronAPI', {
    safeStorageRead: read, safeStorageRemove: remove, safeStorageStore: store,
    maker: {
      listCustomMcpServers: async () => ({ servers: [initial] }),
      updateCustomMcpServer: update, refreshCustomMcpCodex: vi.fn(),
    },
  });
  render(<McpServerDialog initial={initial} onSaved={saved} onClose={close} />);
  expect(await screen.findByText('settings.mcp.toast.tokenReadFailed')).toBeTruthy();
  change('name', 'Renamed');
  const moved = mode !== 'rename';
  if (moved) {
    change('url', 'https://new.example.test/mcp');
    expect((save() as HTMLButtonElement).disabled).toBe(true);
    if (mode === 'none') fireEvent.click(screen.getByText('settings.providers.custom.authMode.none'));
    else change('token', 'replacement');
  }
  fireEvent.click(save());
  if (mode === 'unreadable') {
    await waitFor(() => expect(api.error).toHaveBeenCalledWith('settings.mcp.toast.tokenReadFailed'));
    expect(update).not.toHaveBeenCalled();
    expect(close).not.toHaveBeenCalled();
    expect(saved).not.toHaveBeenCalled();
    expect(remove).not.toHaveBeenCalled();
    expect(store).not.toHaveBeenCalled();
    return;
  }
  await waitFor(() => expect(saved).toHaveBeenCalledOnce());
  expect(update).toHaveBeenCalledWith(expect.objectContaining({ name: 'Renamed' }));
  expect(read).toHaveBeenCalledTimes(moved ? 2 : 1);
  expect(remove).toHaveBeenCalledTimes(moved ? 1 : 0);
  expect(store).toHaveBeenCalledTimes(mode === 'replace' ? 1 : 0);
});

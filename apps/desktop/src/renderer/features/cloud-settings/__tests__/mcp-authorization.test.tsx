// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { CloudMcpAuthorization } from '../CloudMcpAuthorization';
import { createTrialCloudSettingsClient } from '../trialClient';
import { toast } from '@/lib/toast';
vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (k: string) => k }),
}));
const confirm = vi.hoisted(() => vi.fn(async () => true));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm }),
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn() } }));
afterEach(() => {
  cleanup();
  vi.clearAllMocks();
});
const props = { active: true, online: true, name: 'Cloud', trial: true };
async function setup() {
  Object.assign(window, {
    electronAPI: new Proxy(
      {},
      {
        get() {
          throw Error('LOCAL_API_FORBIDDEN');
        },
      },
    ),
  });
  const client = createTrialCloudSettingsClient(),
    manage = vi.spyOn(client, 'manage');
  const view = render(<CloudMcpAuthorization {...props} client={client} />);
  fireEvent.click(
    (await screen.findAllByRole('button', { name: 'cloudSettings.mcpCredentials' }))[0],
  );
  return {
    client,
    manage,
    view,
    token: screen.getByLabelText('settings.mcp.fields.token') as HTMLInputElement,
  };
}
describe('native cloud MCP credentials', () => {
  it('shows the native row and saved status, never reads existing secrets into the controller', async () => {
    const f = await setup();
    expect(f.token.value).toBe('');
    expect(screen.getByText('settings.mcp.fields.tokenSaved')).toBeTruthy();
    expect(screen.getByText('https://example.com/mcp')).toBeTruthy();
    expect(screen.getByText('X-API-Key')).toBeTruthy();
    expect(f.manage.mock.calls.filter(([c]) => c.operation !== 'list')).toHaveLength(0);
    expect(screen.queryByRole('button', { name: 'cloudSettings.reload' })).toBeNull();
  });
  it('does not interpret blank token or closing the form as credential removal', async () => {
    const f = await setup();
    expect(
      screen.getAllByRole('button', { name: 'settings.mcp.save' })[0].matches(':disabled'),
    ).toBe(true);
    fireEvent.change(f.token, { target: { value: 'synthetic-secret' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'cloudSettings.mcpCredentials' })[0]);
    fireEvent.click(screen.getAllByRole('button', { name: 'cloudSettings.mcpCredentials' })[0]);
    expect((screen.getByLabelText('settings.mcp.fields.token') as HTMLInputElement).value).toBe('');
    expect(f.manage.mock.calls.some(([c]) => c.operation === 'run')).toBe(false);
  });
  it('submits only the new token once, clears it and reads back the cloud state', async () => {
    const f = await setup();
    fireEvent.change(f.token, { target: { value: 'synthetic-secret' } });
    const save = screen.getAllByRole('button', { name: 'settings.mcp.save' })[0];
    fireEvent.click(save);
    fireEvent.click(save);
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.mcp.toast.updated'));
    expect(toast.success).toHaveBeenCalledTimes(1);
    expect(f.manage.mock.calls.filter(([c]) => c.operation === 'run')).toHaveLength(1);
    expect(f.manage.mock.calls.find(([c]) => c.operation === 'run')?.[0]).toMatchObject({
      values: { bearerToken: 'synthetic-secret' },
    });
    expect(f.token.value).toBe('');
    await waitFor(() =>
      expect(f.manage.mock.calls.filter(([c]) => c.operation === 'list').length).toBe(2),
    );
  });
  const headerField = (field: 'Name' | 'Value') =>
    screen.getByLabelText<HTMLInputElement>(`settings.mcp.fields.header${field}Placeholder`);
  const fillDrafts = (token: HTMLInputElement) => {
    fireEvent.change(token, { target: { value: 'fixture-token' } });
    fireEvent.change(headerField('Name'), { target: { value: 'X-Draft' } });
    fireEvent.change(headerField('Value'), { target: { value: 'fixture-value' } });
  };

  it.each([
    { action: 'remove saved header', label: 'settings.mcp.fields.removeRow X-API-Key', values: { headerName: 'X-API-Key' }, keepToken: true, keepHeader: true },
    { action: 'save header', saveIndex: 1, values: { headerName: 'X-Draft', headerValue: 'fixture-value' }, keepToken: true, keepHeader: false },
    { action: 'save token', saveIndex: 0, values: { bearerToken: 'fixture-token' }, keepToken: false, keepHeader: true },
    { action: 'remove token', label: 'cloudSettings.mcpRemoveToken', values: {}, keepToken: false, keepHeader: true },
  ])('keeps unrelated credential drafts after $action', async ({ label, saveIndex, values, keepToken, keepHeader }) => {
    const f = await setup();
    fillDrafts(f.token);
    const button = label
      ? screen.getByRole('button', { name: label })
      : screen.getAllByRole('button', { name: 'settings.mcp.save' })[saveIndex!];
    fireEvent.click(button);
    await waitFor(() => expect(toast.success).toHaveBeenCalledOnce());
    expect(f.manage.mock.calls.filter(([command]) => command.operation === 'run')).toEqual([
      [expect.objectContaining({ values })],
    ]);
    expect(headerField('Name').value).toBe('X-Draft');
    expect({
      token: f.token.value,
      header: headerField('Value').value,
    }).toEqual({
      token: keepToken ? 'fixture-token' : '',
      header: keepHeader ? 'fixture-value' : '',
    });
  });

  it.each([
    { scenario: 'leaving the category', change: { active: false } },
    { scenario: 'losing the connection', change: { online: false } },
  ])('clears both credential drafts after $scenario and reopening', async ({ change }) => {
    const f = await setup();
    fillDrafts(f.token);
    f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} {...change} />);
    expect(screen.queryByLabelText('settings.mcp.fields.token')).toBeNull();
    expect(screen.queryByLabelText('settings.mcp.fields.headerValuePlaceholder')).toBeNull();
    if (change.online === false) {
      expect(screen.getAllByRole('button', { name: 'cloudSettings.mcpCredentials' })
        .every((button) => button.matches(':disabled'))).toBe(true);
    }
    f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} />);
    await waitFor(() => expect(f.manage.mock.calls.filter(([command]) => command.operation === 'list')).toHaveLength(2));
    fireEvent.click((await screen.findAllByRole('button', { name: 'cloudSettings.mcpCredentials' }))[0]);
    expect(screen.getByLabelText<HTMLInputElement>('settings.mcp.fields.token').value).toBe('');
    expect(headerField('Name').value).toBe('');
    expect(headerField('Value').value).toBe('');
    expect(f.manage.mock.calls.some(([command]) => command.operation === 'run')).toBe(false);
  });
  it('uses status after a lost write response without resubmitting the credential', async () => {
    const f = await setup();
    f.manage.mockRestore();
    const base = f.client.manage!.bind(f.client);
    const spy = vi.spyOn(f.client, 'manage').mockImplementation(async (command) => {
      const result = await base(command);
      if (command.operation === 'run') throw Error('LOST');
      return result;
    });
    fireEvent.change(f.token, { target: { value: 'synthetic-secret' } });
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.mcp.save' })[0]);
    await waitFor(
      () => expect(spy.mock.calls.some(([c]) => c.operation === 'status')).toBe(true),
      { timeout: 4_000 },
    );
    await waitFor(() => expect(toast.success).toHaveBeenCalledWith('settings.mcp.toast.updated'));
    expect(spy.mock.calls.filter(([c]) => c.operation === 'run')).toHaveLength(1);
    expect(f.token.value).toBe('');
  }, 10_000);
});

describe('remote MCP recovery', () => {
  afterEach(() => { vi.useRealTimers(); });

  const check = () => screen.getByRole('button', { name: 'cloudSettings.authCheck' });
  const edits = () => screen.queryAllByRole('button', { name: 'settings.mcp.editAria' });
  const click = async (button: HTMLElement) => {
    await act(async () => { fireEvent.click(button); });
  };
  const submit = async () => {
    fireEvent.change(screen.getByLabelText('settings.mcp.fields.token'), { target: { value: 'test-value' } });
    await click(screen.getAllByRole('button', { name: 'settings.mcp.save' })[0]);
  };
  const prepare = async (mode: 'expired' | 'unknown' | 'running' | 'unreachable') => {
    const f = await setup();
    f.manage.mockRestore();
    const base = f.client.manage!.bind(f.client);
    const manage = vi.spyOn(f.client, 'manage').mockImplementation(async command => {
      if (command.operation === 'run' || command.operation === 'status') {
        if (command.operation === 'run' && mode === 'expired') throw Error('MANAGEMENT_ACTION_EXPIRED');
        if (mode === 'unreachable') throw Error('OFFLINE');
        return {
          kind: 'operation', operationId: command.operationId,
          phase: command.operation === 'run' && mode === 'running' ? 'running' : 'unknown',
        };
      }
      return base(command);
    });
    vi.useFakeTimers();
    await submit();
    const advance = async (ms: number) => act(async () => { await vi.advanceTimersByTimeAsync(ms); });
    if (mode === 'running') await advance(800);
    await advance(120_000);
    return { ...f, base, manage };
  };

  it.each(['expired', 'unknown', 'running'] as const)('bounds checks after %s and only unlocks after a fresh list', async mode => {
    const f = await prepare(mode);
    const calls = (op: string) => f.manage.mock.calls.filter(([c]) => c.operation === op);
    expect(calls('status')).toHaveLength(mode === 'running' ? 6 : 5);
    expect(edits()).toHaveLength(0);
    expect(f.token.value).toBe('');
    await act(async () => f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} refresh={2} />));
    expect(edits()).toHaveLength(0);
    f.manage.mockImplementationOnce(async command => {
      if (command.operation !== 'status') throw Error('EXPECTED_STATUS');
      return { kind: 'operation', phase: 'unknown', operationId: command.operationId };
    }).mockRejectedValueOnce(Error('LIST_FAILED'));
    await click(check());
    expect(calls('list')).toHaveLength(2);
    expect(edits()).toHaveLength(0);
    await click(check());
    expect(calls('list')).toHaveLength(3);
    expect(edits().length).toBeGreaterThan(0);
    expect(calls('run')).toHaveLength(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps the manual check available on status failure or an unrelated operation response', async () => {
    const f = await prepare('unreachable');
    await click(check());
    f.manage.mockResolvedValueOnce({ kind: 'operation', phase: 'succeeded', operationId: 'different' });
    await click(check());
    expect(edits()).toHaveLength(0);
    expect(check()).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
    expect(f.manage.mock.calls.some(([c]) => c.operation === 'list')).toBe(false);
  });

  it('retains the check if the device goes offline while a status reply is in flight', async () => {
    const f = await prepare('expired');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.manage.mockImplementationOnce(async command => {
      if (command.operation !== 'status') throw Error('EXPECTED_STATUS');
      await gate;
      return { kind: 'operation', phase: 'succeeded', operationId: command.operationId };
    });
    await click(check());
    f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} online={false} />);
    await act(async () => { release(); });
    await act(async () => f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} />));
    expect(check()).toBeTruthy();
    expect(edits()).toHaveLength(0);
    expect(toast.success).not.toHaveBeenCalled();
    await click(check());
    expect(edits().length).toBeGreaterThan(0);
  });

  it('keeps recovery available when disconnecting after the final list page', async () => {
    const f = await prepare('unknown');
    const page = await f.base({ operation: 'list', section: 'mcp', offset: 0 });
    let finish!: () => void;
    const response = new Promise<typeof page>(resolve => { finish = () => resolve(page); });
    f.manage.mockImplementationOnce(async command => {
      if (command.operation !== 'status') throw Error('EXPECTED_STATUS');
      return { kind: 'operation', phase: 'unknown', operationId: command.operationId };
    }).mockImplementationOnce(() => response);
    await click(check());
    expect(f.manage.mock.calls.at(-1)?.[0].operation).toBe('list');
    await act(async () => {
      finish();
      await response;
      f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} online={false} />);
    });
    await act(async () => f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} />));
    expect(edits()).toHaveLength(0);
    await click(check());
    expect(edits().length).toBeGreaterThan(0);
    expect(f.manage.mock.calls.filter(([c]) => c.operation === 'run')).toHaveLength(1);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('keeps a newer write locked when an older read completes on the same device', async () => {
    const f = await prepare('unknown');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.manage.mockImplementationOnce(async command => {
      await gate;
      return f.base(command);
    });
    await act(async () => f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} refresh={2} />));
    await act(async () => f.view.rerender(<CloudMcpAuthorization {...props} client={f.client} refresh={3} />));
    await click(check());
    expect(edits().length).toBeGreaterThan(0);
    await submit();
    expect(edits()).toHaveLength(0);
    await act(async () => { release(); });
    expect(edits()).toHaveLength(0);
    expect(f.manage.mock.calls.filter(([c]) => c.operation === 'run')).toHaveLength(2);
    expect(toast.success).not.toHaveBeenCalled();
  });

  it('ignores the old device list while the next device has an unresolved write', async () => {
    const f = await prepare('expired');
    let release!: () => void;
    const gate = new Promise<void>(resolve => { release = resolve; });
    f.manage.mockImplementationOnce(async command => {
      if (command.operation !== 'status') throw Error('EXPECTED_STATUS');
      return { kind: 'operation', phase: 'unknown', operationId: command.operationId };
    }).mockImplementationOnce(async command => { await gate; return f.base(command); });
    await click(check());
    expect(f.manage.mock.calls.at(-1)?.[0].operation).toBe('list');
    const next = createTrialCloudSettingsClient();
    await act(async () => f.view.rerender(<CloudMcpAuthorization {...props} client={next} />));
    expect(edits().length).toBeGreaterThan(0);
    vi.spyOn(next, 'manage').mockRejectedValue(Error('OFFLINE'));
    await click(screen.getAllByRole('button', { name: 'cloudSettings.mcpCredentials' })[0]);
    await submit();
    await act(async () => { release(); });
    expect(edits()).toHaveLength(0);
    await act(async () => { await vi.advanceTimersByTimeAsync(60_000); });
    expect(check()).toBeTruthy();
    expect(toast.success).not.toHaveBeenCalled();
  });
});

describe('native cloud MCP servers', () => {
  const open = async () => {
    Object.assign(window, {
      electronAPI: new Proxy(
        {},
        {
          get() {
            throw Error('LOCAL_API_FORBIDDEN');
          },
        },
      ),
    });
    const client = createTrialCloudSettingsClient(),
      manage = vi.spyOn(client, 'manage');
    render(<CloudMcpAuthorization {...props} client={client} />);
    await screen.findByText('Documentation');
    const runs = () => manage.mock.calls.filter(([c]) => c.operation === 'run').map(([c]) => c);
    return { manage, runs };
  };
  const field = (name: string) =>
    screen.getByLabelText(`settings.mcp.fields.${name}`) as HTMLInputElement;
  it('adds a server through the local dialog without collecting credentials in it', async () => {
    const f = await open();
    fireEvent.click(screen.getByText('settings.mcp.addCustom.title'));
    expect(screen.queryByLabelText('settings.mcp.fields.token')).toBeNull();
    expect(screen.getByText(/cloudSettings\.mcpCredentialsAfterSave/)).toBeTruthy();
    fireEvent.change(field('name'), { target: { value: 'Search' } });
    fireEvent.change(field('url'), { target: { value: 'https://example.com/search' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.save' }));
    await screen.findByText('Search');
    expect(f.runs()).toHaveLength(1);
    expect(f.runs()[0]).toMatchObject({
      values: { name: 'Search', url: 'https://example.com/search', transport: 'http' },
    });
    expect(toast.success).toHaveBeenCalledWith('settings.mcp.toast.created');
    await waitFor(() => expect(screen.queryByRole('dialog')).toBeNull());
  });
  it('edits the name and transport, and keeps credentials away from a changed endpoint', async () => {
    const f = await open();
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.mcp.editAria' })[1]);
    expect(field('url').value).toBe('https://example.com/sse');
    fireEvent.change(field('name'), { target: { value: 'Team Tools 2' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.save' }));
    await screen.findByText('Team Tools 2');
    expect(f.runs()[0]).toMatchObject({
      values: { name: 'Team Tools 2', url: 'https://example.com/sse', transport: 'sse' },
    });
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.mcp.editAria' })[0]);
    expect(screen.getByText(/cloudSettings\.mcpClearCredentialsBeforeUrl/)).toBeTruthy();
    fireEvent.change(field('url'), { target: { value: 'https://example.org/mcp' } });
    fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.save' }));
    await waitFor(() => expect(toast.error).toHaveBeenCalledWith('settings.mcp.toast.saveFailed'));
    expect(screen.getByRole('dialog')).toBeTruthy();
    expect(screen.getByText('https://example.com/mcp')).toBeTruthy();
  });
  it('deletes only after the local confirmation', async () => {
    const f = await open();
    fireEvent.click(screen.getAllByRole('button', { name: 'settings.mcp.deleteAria' })[1]);
    await waitFor(() => expect(screen.queryByText('Team Tools')).toBeNull());
    expect(confirm).toHaveBeenCalledWith(
      expect.objectContaining({ title: 'settings.mcp.deleteConfirm.title' }),
    );
    expect(f.runs()).toHaveLength(1);
    expect(toast.success).toHaveBeenCalledWith('settings.mcp.toast.deleted');
  });
  it('offers no add entry on an instance that cannot create servers here', async () => {
    const client = createTrialCloudSettingsClient(),
      base = client.manage!.bind(client);
    vi.spyOn(client, 'manage').mockImplementation(async (command) => {
      const result = await base(command);
      return result.kind === 'page'
        ? { ...result, items: result.items.filter((item) => item.id !== 'mcp:create') }
        : result;
    });
    render(<CloudMcpAuthorization {...props} client={client} />);
    await screen.findByText('Documentation');
    expect(screen.queryByText('settings.mcp.addCustom.title')).toBeNull();
  });
});

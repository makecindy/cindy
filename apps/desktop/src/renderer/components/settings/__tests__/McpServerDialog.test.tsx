// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import userEvent from '@testing-library/user-event';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { McpServerDialog } from '../McpServerDialog';

const api = vi.hoisted(() => ({ create: vi.fn(), update: vi.fn(), read: vi.fn(), error: vi.fn() }));
vi.mock('@/lib/customMcpServers', () => ({
  createCustomMcpServer: api.create,
  updateCustomMcpServer: api.update,
  readCustomMcpToken: api.read,
}));
vi.mock('@/lib/toast', () => ({ toast: { success: vi.fn(), error: api.error } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
const initial = {
  id: 'custom_original',
  name: 'Example',
  transport: 'sse' as const,
  url: 'https://example.test/mcp',
  headers: { 'X-Test': 'value' },
};
const field = (name: string) =>
  screen.getByLabelText(`settings.mcp.fields.${name}`) as HTMLInputElement;
const save = () => screen.getByRole('button', { name: 'settings.mcp.save' });
const cancel = () => screen.getByRole('button', { name: 'settings.mcp.cancel' });
const change = (name: string, value: string) =>
  fireEvent.change(field(name), { target: { value } });
beforeEach(() => {
  vi.clearAllMocks();
  api.create.mockResolvedValue(undefined);
  api.update.mockResolvedValue(undefined);
  api.read.mockResolvedValue(null);
});
afterEach(() => {
  cleanup();
  document.querySelector('[data-ds6-trigger]')?.remove();
});

it('associates field errors and focuses the first invalid field without sending a request', async () => {
  render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  const dialog = screen.getByRole('dialog');
  expect(dialog.getAttribute('aria-describedby')).toBeTruthy();
  expect(document.getElementById(dialog.getAttribute('aria-describedby')!)?.textContent).toBe('settings.mcp.dialog.desc');
  expect(screen.queryByText('settings.mcp.dialog.embeddedGuide')).toBeNull();
  fireEvent.click(save());
  expect(document.activeElement).toBe(field('name'));
  for (const name of ['name', 'url']) {
    expect(field(name).getAttribute('aria-invalid')).toBe('true');
    expect(
      document.getElementById(field(name).getAttribute('aria-describedby')!)?.textContent,
    ).toContain('settings.mcp.errors.');
  }
  expect(api.create).not.toHaveBeenCalled();
  change('name', 'Example');
  change('url', 'file:///tmp/example');
  fireEvent.click(save());
  expect(document.activeElement).toBe(field('url'));
  expect(api.error).not.toHaveBeenCalled();
});

it('preserves create ID, transport, trimmed headers and raw token arguments', async () => {
  const onSaved = vi.fn();
  render(<McpServerDialog existingIds={['custom_example']} onSaved={onSaved} onClose={vi.fn()} />);
  change('name', ' Example ');
  change('url', ' https://example.test/mcp ');
  change('token', ' token ');
  expect(screen.getByRole('radiogroup', { name: 'settings.mcp.fields.transport' })).toBeTruthy();
  fireEvent.click(screen.getByRole('radio', { name: 'sse' }));
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerNamePlaceholder'), {
    target: { value: ' X-Test ' },
  });
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerValuePlaceholder'), {
    target: { value: ' value ' },
  });
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.create).toHaveBeenCalledWith({ ...initial, id: 'custom_example-2' }, ' token ');
});

it('blocks duplicate submit, Cancel, Escape and outside only while saving, then recovers after failure', async () => {
  let fail!: (error: Error) => void;
  api.update.mockReturnValueOnce(
    new Promise((_, reject) => {
      fail = reject;
    }),
  );
  const onClose = vi.fn(),
    onSaved = vi.fn();
  render(<McpServerDialog initial={initial} onSaved={onSaved} onClose={onClose} />);
  fireEvent.click(save());
  fireEvent.click(save());
  fireEvent.click(cancel());
  fireEvent.keyDown(screen.getByRole('dialog'), { key: 'Escape' });
  fireEvent.pointerDown(screen.getByRole('dialog').previousElementSibling!);
  expect(api.update).toHaveBeenCalledOnce();
  expect(onClose).not.toHaveBeenCalled();
  expect(save().getAttribute('aria-busy')).toBe('true');
  expect((cancel() as HTMLButtonElement).disabled).toBe(true);
  await act(async () => fail(new Error('Unavailable')));
  expect(api.error).toHaveBeenCalled();
  expect(field('name').value).toBe('Example');
  expect((cancel() as HTMLButtonElement).disabled).toBe(false);
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.update).toHaveBeenCalledTimes(2);
});

it('retains existing token when saved before hydration and clears only after a loaded token is emptied', async () => {
  let hydrate!: (value: string) => void;
  api.read.mockReturnValue(
    new Promise<string>((resolve) => {
      hydrate = resolve;
    }),
  );
  api.update.mockRejectedValueOnce(new Error('Retry'));
  render(<McpServerDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(save());
  await waitFor(() => expect(api.error).toHaveBeenCalled());
  expect(api.update).toHaveBeenLastCalledWith(initial, '', false);
  await act(async () => hydrate('example-secret'));
  expect(field('token').type).toBe('password');
  fireEvent.click(screen.getByRole('button', { name: 'settings.apiKey.showKey' }));
  expect(field('token').type).toBe('text');
  change('token', '');
  fireEvent.click(save());
  await waitFor(() => expect(api.update).toHaveBeenLastCalledWith(initial, '', true));
});

it('clears a leftover secret when a local entry is switched back to a remote endpoint', async () => {
  const local = {
    id: 'custom_local',
    name: 'Local',
    transport: 'stdio' as const,
    url: '',
    headers: {},
    stdio: { command: 'npx', args: ['-y', 'example-mcp'], env: {} },
  };
  api.read.mockResolvedValue(null);
  render(<McpServerDialog initial={local} onSaved={vi.fn()} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('radio', { name: 'http' }));
  change('url', 'https://example.test/new-mcp');
  fireEvent.click(save());
  await waitFor(() => expect(api.update).toHaveBeenCalledOnce());
  expect(api.update).toHaveBeenLastCalledWith(
    expect.objectContaining({ transport: 'http', url: 'https://example.test/new-mcp' }),
    '',
    true,
  );
});

it('does not replace a new token typed while the original token is loading', async () => {
  let hydrate!: (value: string) => void;
  api.read.mockReturnValueOnce(new Promise<string>((resolve) => { hydrate = resolve; }));
  const onSaved = vi.fn();
  render(<McpServerDialog initial={initial} onSaved={onSaved} onClose={vi.fn()} />);
  change('token', 'example-replacement');
  await act(async () => hydrate('example-original'));

  expect(field('token').value).toBe('example-replacement');
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.update).toHaveBeenCalledExactlyOnceWith(initial, 'example-replacement', false);
});

it('does not resend the on-disk token when only the server name changes', async () => {
  api.read.mockResolvedValueOnce('example-original');
  const onSaved = vi.fn();
  render(<McpServerDialog initial={initial} onSaved={onSaved} onClose={vi.fn()} />);
  await waitFor(() => expect(field('token').value).toBe('example-original'));
  change('name', 'Renamed');
  fireEvent.click(save());

  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.update).toHaveBeenCalledExactlyOnceWith({ ...initial, name: 'Renamed' }, '', false);
});

it('keeps header IDs through row deletion and restores the opening control focus on close', async () => {
  const user = userEvent.setup();
  const trigger = document.createElement('button');
  trigger.dataset.ds6Trigger = 'true';
  document.body.append(trigger);
  trigger.focus();
  const { unmount } = render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(document.activeElement).toBe(field('name')));
  fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.fields.addHeader' }));
  const survivor = screen.getAllByPlaceholderText('settings.mcp.fields.headerNamePlaceholder')[1];
  const id = survivor.id;
  await user.click(screen.getByRole('button', { name: 'settings.mcp.fields.removeRow 1' }));
  expect(screen.getByPlaceholderText('settings.mcp.fields.headerNamePlaceholder').id).toBe(id);
  await waitFor(() => expect(document.activeElement).toBe(survivor));
  unmount();
  await waitFor(() => expect(document.activeElement).toBe(trigger));
  trigger.remove();
});

it('raises secret eye and remove-row tooltips above the z-10000 modal overlay', async () => {
  const user = userEvent.setup();
  render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  await waitFor(() => expect(document.activeElement).toBe(field('name')));

  const eye = screen.getByRole('button', { name: 'settings.apiKey.showKey' });
  await user.hover(eye);
  const eyeTip = await screen.findByRole('tooltip');
  expect(eyeTip.textContent).toBe('settings.apiKey.showKey');
  expect(eyeTip.parentElement!.className).toContain('z-tooltip');
  fireEvent.pointerLeave(eye);
  await waitFor(() => expect(screen.queryByRole('tooltip')).toBeNull());

  fireEvent.click(screen.getByRole('button', { name: 'settings.mcp.fields.addHeader' }));
  await user.hover(screen.getByRole('button', { name: 'settings.mcp.fields.removeRow 1' }));
  const removeTip = await screen.findByRole('tooltip');
  expect(removeTip.textContent).toBe('settings.mcp.fields.removeRow');
  expect(removeTip.parentElement!.className).toContain('z-tooltip');
});

it('embeds the same Settings form and uses its existing save path with user-edited suggestions', async () => {
  const onSaved = vi.fn();
  render(<McpServerDialog embedded proposal={{ name: 'Suggestion', url: 'http://example.test/mcp?key=public', transport: 'sse' }}
    existingIds={['custom_example']} onSaved={onSaved} onClose={vi.fn()} />);
  expect(screen.queryByRole('dialog')).toBeNull();
  expect(field('name').value).toBe('Suggestion');
  change('name', 'Example');
  change('token', 'test-invalid-token');
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerNamePlaceholder'), { target: { value: 'X-Test' } });
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerValuePlaceholder'), { target: { value: 'test-invalid-header' } });
  fireEvent.click(save());
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('custom_example-2'));
  expect(api.create).toHaveBeenCalledExactlyOnceWith({ id: 'custom_example-2', name: 'Example', transport: 'sse',
    url: 'http://example.test/mcp?key=public', headers: { 'X-Test': 'test-invalid-header' } }, 'test-invalid-token');
});

it('saves a proposed local program without stale HTTP credentials and validates JSON', async () => {
  const onSaved = vi.fn();
  render(<McpServerDialog proposal={{ name: 'Local', transport: 'stdio', command: 'npx', args: ['-y', 'example-mcp'] }} onSaved={onSaved} onClose={vi.fn()} />);
  expect(screen.queryByLabelText('settings.mcp.fields.token')).toBeNull();
  change('localConfig', '{invalid');
  fireEvent.click(save());
  expect(document.activeElement).toBe(field('localConfig'));
  expect(api.create).not.toHaveBeenCalled();
  const stdio = { command: 'npx', args: ['-y', 'example-mcp'], env: { KEY: 'fixture-secret' } };
  change('localConfig', JSON.stringify(stdio));
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledOnce());
  expect(api.create).toHaveBeenCalledWith({ id: 'custom_local', name: 'Local', transport: 'stdio', url: '', headers: {}, stdio }, '');
});

it('offers the local command form only when this computer owns the configuration', () => {
  const { unmount } = render(<McpServerDialog onSaved={vi.fn()} onClose={vi.fn()} />);
  expect(screen.getByRole('radio', { name: 'stdio' })).toBeTruthy();
  unmount();
  render(
    <McpServerDialog
      persistence={{ create: vi.fn(), update: vi.fn(), credentialsNote: <p>Elsewhere</p> }}
      onSaved={vi.fn()}
      onClose={vi.fn()}
    />,
  );
  expect(screen.queryByRole('radio', { name: 'stdio' })).toBeNull();
  expect(screen.getByRole('radio', { name: 'http' })).toBeTruthy();
});

it('saves through a supplied persistence without touching this computer or its credentials', async () => {
  const persistence = { create: vi.fn(async () => {}), update: vi.fn(async () => {}) };
  const onSaved = vi.fn();
  render(
    <McpServerDialog
      initial={{ ...initial, url: '', headers: {} }}
      persistence={{ ...persistence, credentialsNote: <p>Credentials are managed elsewhere</p> }}
      onSaved={onSaved}
      onClose={vi.fn()}
    />,
  );
  expect(screen.getByText('Credentials are managed elsewhere')).toBeTruthy();
  expect(screen.queryByLabelText('settings.mcp.fields.token')).toBeNull();
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('custom_original'));
  expect(persistence.update).toHaveBeenCalledWith({
    id: 'custom_original',
    name: 'Example',
    transport: 'sse',
    url: '',
    headers: {},
  });
  expect(persistence.create).not.toHaveBeenCalled();
  for (const local of [api.read, api.create, api.update]) expect(local).not.toHaveBeenCalled();
});

it('offers OAuth with a non-authorization header', async () => {
  render(<McpServerDialog initial={initial} onSaved={vi.fn()} onClose={vi.fn()} />);
  expect(await screen.findByText('settings.mcp.oauthSave')).toBeTruthy();
});

it('shows unreadable-header guidance, preserves unreadable headers when left blank, and replaces them when re-entered', async () => {
  const onSaved = vi.fn();
  const unreadableInitial = { ...initial, headers: {}, headersUnreadable: true };
  const { unmount } = render(
    <McpServerDialog initial={unreadableInitial} onSaved={onSaved} onClose={vi.fn()} />,
  );
  expect(screen.getByRole('status').textContent).toBe('settings.mcp.fields.headersUnreadableHelp');
  expect(screen.queryByText('settings.mcp.oauthSave')).toBeNull();

  change('name', 'Renamed Unreadable');
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('custom_original'));
  expect(api.update).toHaveBeenLastCalledWith(
    { ...unreadableInitial, name: 'Renamed Unreadable', headers: {}, headersUnreadable: true },
    '',
    false,
  );
  unmount();

  api.update.mockClear();
  onSaved.mockClear();
  render(<McpServerDialog initial={unreadableInitial} onSaved={onSaved} onClose={vi.fn()} />);
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerNamePlaceholder'), {
    target: { value: 'Authorization' },
  });
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerValuePlaceholder'), {
    target: { value: 'Bearer invalid-new-secret' },
  });
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('custom_original'));
  expect(api.update).toHaveBeenLastCalledWith(
    { ...initial, headers: { Authorization: 'Bearer invalid-new-secret' } },
    '',
    false,
  );
});

it('does not keep unreadable HTTP header state when switching to stdio', async () => {
  const onSaved = vi.fn();
  const unreadableInitial = { ...initial, headers: {}, headersUnreadable: true };
  render(<McpServerDialog initial={unreadableInitial} onSaved={onSaved} onClose={vi.fn()} />);
  fireEvent.click(screen.getByRole('radio', { name: 'stdio' }));
  const stdio = { command: 'npx', args: ['-y', 'example-mcp'], env: {} };
  change('localConfig', JSON.stringify(stdio));
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('custom_original'));
  const saved = api.update.mock.calls.at(-1)![0];
  expect(saved).toEqual({ id: 'custom_original', name: 'Example', transport: 'stdio', url: '', headers: {}, stdio });
  expect(saved).not.toHaveProperty('headersUnreadable');
});

it('sends explicit headersUnreadable: false when clearing previously readable headers', async () => {
  const onSaved = vi.fn();
  render(<McpServerDialog initial={initial} onSaved={onSaved} onClose={vi.fn()} />);
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerNamePlaceholder'), {
    target: { value: '' },
  });
  fireEvent.change(screen.getByPlaceholderText('settings.mcp.fields.headerValuePlaceholder'), {
    target: { value: '' },
  });
  fireEvent.click(save());
  await waitFor(() => expect(onSaved).toHaveBeenCalledWith('custom_original'));
  expect(api.update).toHaveBeenLastCalledWith(
    { ...initial, headers: {}, headersUnreadable: false },
    '',
    false,
  );
});

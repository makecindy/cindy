// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { toast } from '@/lib/toast';
import { RemoteSection } from '../RemoteSection';
import { parseSelfHostedRelayCommand } from '../../../../shared/selfHostedRelay';

const { t } = vi.hoisted(() => ({ t: (key: string) => key }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t }) }));
vi.mock('../RemoteHostDetail', () => ({ RemoteHostDetail: () => null }));
vi.mock('../SshKeySetupDialog', () => ({ SshKeySetupDialog: () => null }));
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  vi.restoreAllMocks();
});

const legacyHost: RemoteHostSnapshot = {
  config: {
    id: '测试服务器',
    hostname: 'example.com',
    port: 22,
    user: 'ubuntu',
    authMethod: 'agent',
    identityFileConfigured: false,
    source: 'manual',
    managedByCindy: true,
  },
  status: 'disconnected',
  statusChangedAt: 0,
  autoConnect: false,
  agentProxy: null,
  agentProxyTunnel: null,
};

async function openForm(hosts: RemoteHostSnapshot[] = []) {
  const add = vi.fn(async () => ({}));
  vi.stubGlobal('electronAPI', {
    remoteSsh: {
      list: async () => ({ hosts }),
      onStatusChanged: () => () => {},
      add,
    },
  });
  render(<RemoteSection />);
  await act(async () => {});
  fireEvent.click(screen.getByRole('button', { name: 'settings.remote.button.add' }));
  fireEvent.change(screen.getByLabelText('settings.remote.add.hostname'), {
    target: { value: 'example.com' },
  });
  fireEvent.change(screen.getByLabelText('settings.remote.add.user'), {
    target: { value: 'ubuntu' },
  });
  return add;
}

async function clickButton(name: string) {
  await act(async () => {
    fireEvent.click(screen.getByRole('button', { name }));
  });
}

it('explains the client mode limit before and after reloading hosts and keeps connection controls usable', async () => {
  const remoteSsh = {
    list: vi.fn(async () => ({ hosts: [] })),
    reloadConfig: vi.fn(async () => ({ hosts: [legacyHost] })),
    onStatusChanged: () => () => {},
    connect: vi.fn(),
    disconnect: vi.fn(),
    add: vi.fn(),
    update: vi.fn(),
    remove: vi.fn(),
  };
  vi.stubGlobal('electronAPI', { hostClientMode: true, remoteSsh });
  await act(async () => {
    render(<RemoteSection showTitle={false} />);
  });

  expect(remoteSsh.list).toHaveBeenCalledOnce();
  expect(screen.getByText('settings.remote.empty.title')).toBeTruthy();
  expect(screen.queryByText('settings.remote.empty.hint')).toBeNull();
  expect(screen.getByText('settings.remote.clientModeHint')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'settings.remote.button.add' })).toBeNull();

  await clickButton('settings.remote.button.reload');
  expect(screen.getByText(legacyHost.config.id)).toBeTruthy();
  expect(screen.getByText('settings.remote.clientModeHint')).toBeTruthy();
  for (const action of ['add', 'edit', 'remove']) {
    expect(screen.queryByRole('button', { name: `settings.remote.button.${action}` })).toBeNull();
  }
  await clickButton('settings.remote.button.connect');
  expect(remoteSsh.connect).toHaveBeenCalledWith(legacyHost.config.id);
  await clickButton('settings.remote.button.disconnect');
  expect(remoteSsh.disconnect).toHaveBeenCalledWith(legacyHost.config.id);
  expect(remoteSsh.add).not.toHaveBeenCalled();
  expect(remoteSsh.update).not.toHaveBeenCalled();
  expect(remoteSsh.remove).not.toHaveBeenCalled();
});

it('submits edits and removes a managed host on the standalone desktop', async () => {
  const remoteSsh = {
    list: async () => ({ hosts: [legacyHost] }),
    onStatusChanged: () => () => {},
    update: vi.fn(),
    remove: vi.fn(),
  };
  vi.stubGlobal('electronAPI', { hostClientMode: false, remoteSsh });
  await act(async () => {
    render(<RemoteSection showTitle={false} />);
  });
  expect(screen.queryByText('settings.remote.clientModeHint')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'settings.remote.button.edit' }));
  fireEvent.change(screen.getByLabelText('settings.remote.add.displayName'), { target: { value: 'Studio' } });
  await clickButton('settings.remote.edit.submit');
  expect(remoteSsh.update).toHaveBeenCalledWith(expect.objectContaining({ id: legacyHost.config.id, displayName: 'Studio' }));
  await clickButton('settings.remote.button.remove');
  expect(remoteSsh.remove).toHaveBeenCalledWith(legacyHost.config.id);
  expect(screen.getByText('settings.remote.empty.hint')).toBeTruthy();
  expect(screen.getByRole('button', { name: 'settings.remote.button.add' })).toBeTruthy();
});

const mismatchHost = (autoConnect: boolean): RemoteHostSnapshot => ({
  ...legacyHost,
  status: 'failed',
  autoConnect,
  hostKeyMismatch: { host: 'example.com:22', trusted: 'SHA256:old', presented: 'SHA256:new' },
});

async function renderMismatch(hostClientMode: boolean, autoConnect: boolean) {
  const remoteSsh = {
    list: async () => ({ hosts: [mismatchHost(autoConnect)] }),
    onStatusChanged: () => () => {},
    connect: vi.fn(),
    reviewHostKey: vi.fn(async () => ({ updated: false })),
    setAutoConnect: vi.fn(),
  };
  vi.stubGlobal('electronAPI', { hostClientMode, remoteSsh });
  await act(async () => {
    render(<RemoteSection showTitle={false} />);
  });
  return remoteSsh;
}

async function hoverAutoConnect() {
  await act(async () => {
    fireEvent.pointerMove(screen.getByText('settings.remote.button.autoConnect'), { pointerType: 'mouse' });
  });
  return (await screen.findByRole('tooltip')).textContent;
}

it.each([true, false])('keeps saved auto-connect=%s read-only in client mode and says where to change it', async (saved) => {
  const remoteSsh = await renderMismatch(true, saved);
  const toggle = screen.getByRole('switch', { name: 'settings.remote.button.autoConnect' });
  expect(toggle.hasAttribute('disabled')).toBe(true);
  expect(toggle.getAttribute('aria-checked')).toBe(String(saved));
  expect(toggle.getAttribute('aria-description')).toBe('settings.remote.button.autoConnectClientModeTip');
  await act(async () => {
    fireEvent.click(toggle);
  });
  expect(toggle.getAttribute('aria-checked')).toBe(String(saved));
  expect(remoteSsh.setAutoConnect).not.toHaveBeenCalled();
  expect(await hoverAutoConnect()).toBe('settings.remote.button.autoConnectClientModeTip');
});

it('hides the unavailable host key review in client mode and keeps the warning and connect', async () => {
  const remoteSsh = await renderMismatch(true, true);
  expect(screen.queryByRole('button', { name: 'settings.remote.hostKey.review' })).toBeNull();
  expect(screen.getByText('settings.remote.hostKey.explanation')).toBeTruthy();
  expect(screen.queryByRole('button', { name: 'settings.remote.button.setupKey' })).toBeNull();
  expect(remoteSsh.connect).not.toHaveBeenCalled();
  await clickButton('settings.remote.button.connect');
  expect(remoteSsh.connect).toHaveBeenCalledExactlyOnceWith(legacyHost.config.id);
  expect(remoteSsh.reviewHostKey).not.toHaveBeenCalled();
});

it.each([true, false])('keeps host key review and auto-connect=%s editable on the standalone desktop', async (saved) => {
  const remoteSsh = await renderMismatch(false, saved);
  const toggle = screen.getByRole('switch', { name: 'settings.remote.button.autoConnect' });
  expect(toggle.hasAttribute('aria-description')).toBe(false);
  expect(await hoverAutoConnect()).toBe('settings.remote.button.autoConnectTip');
  expect(screen.getByText('settings.remote.hostKey.explanation')).toBeTruthy();
  await clickButton('settings.remote.hostKey.review');
  expect(remoteSsh.reviewHostKey).toHaveBeenCalledExactlyOnceWith(legacyHost.config.id);
  expect(remoteSsh.connect).not.toHaveBeenCalled();
  await act(async () => {
    fireEvent.click(toggle);
  });
  expect(remoteSsh.setAutoConnect).toHaveBeenCalledExactlyOnceWith(legacyHost.config.id, !saved);
  expect(toggle.getAttribute('aria-checked')).toBe(String(!saved));
});

it('explains an SSH alias conflict while keeping the existing edit and remove boundaries', async () => {
  const conflict = { ...legacyHost, config: {
    ...legacyHost.config, id: 'conflict', hostname: 'conflict.example.com',
    managedByCindy: false, managedAliasConflict: true,
  } };
  const external = { ...legacyHost, config: {
    ...legacyHost.config, id: 'external', managedByCindy: false,
  } };
  vi.stubGlobal('electronAPI', {
    remoteSsh: {
      list: async () => ({ hosts: [conflict, legacyHost, external] }),
      onStatusChanged: () => () => {},
    },
  });
  render(<RemoteSection />);
  await act(async () => {});

  expect(screen.getAllByRole('button', { name: 'settings.remote.button.remove' })).toHaveLength(1);
  expect(screen.getAllByText('settings.remote.readOnlyFromSshConfig')).toHaveLength(1);
  expect(screen.getAllByText('settings.remote.managedAliasConflict')).toHaveLength(1);
  const editButtons = screen.getAllByRole('button', { name: 'settings.remote.button.edit' });
  fireEvent.click(editButtons[0]);
  expect((screen.getByDisplayValue('conflict.example.com') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getAllByText('settings.remote.managedAliasConflict')).toHaveLength(2);
  fireEvent.click(editButtons[1]);
  expect((screen.getByDisplayValue('example.com') as HTMLInputElement).disabled).toBe(false);
});

it('keeps the alias rules associated with the input after typing', async () => {
  await openForm();
  const alias = screen.getByLabelText('settings.remote.add.alias');
  fireEvent.change(alias, { target: { value: 'my-server' } });
  const hint = screen.getByText('settings.remote.add.aliasHint');
  expect(alias.getAttribute('aria-describedby')?.split(' ')).toContain(hint.id);
});

it('blocks unsupported aliases before saving and recovers after correction', async () => {
  const add = await openForm();
  const alias = screen.getByLabelText('settings.remote.add.alias');
  const submit = screen.getByRole('button', { name: 'settings.remote.add.submit' });
  for (const value of [
    '测试服务器',
    'bad host',
    'bad*host',
    'bad?host',
    '[host]',
    '!host',
    'é',
    'a'.repeat(129),
  ]) {
    fireEvent.change(alias, { target: { value } });
    expect(alias.getAttribute('aria-invalid')).toBe('true');
    expect(submit.hasAttribute('disabled')).toBe(true);
    fireEvent.click(submit);
  }
  expect(add).not.toHaveBeenCalled();
  fireEvent.change(alias, { target: { value: 'my-server' } });
  expect(alias.hasAttribute('aria-invalid')).toBe(false);
  expect(submit.hasAttribute('disabled')).toBe(false);
});

it('accepts every supported symbol and length boundary while keeping Chinese display names', async () => {
  const add = await openForm();
  const alias = screen.getByLabelText('settings.remote.add.alias');
  const submit = screen.getByRole('button', { name: 'settings.remote.add.submit' });
  for (const value of ['a', 'A0._@:-', 'a'.repeat(128)]) {
    fireEvent.change(alias, { target: { value } });
    expect(submit.hasAttribute('disabled')).toBe(false);
    expect(parseSelfHostedRelayCommand({ type: 'check-server', sshHostId: value })).not.toBeNull();
  }
  fireEvent.change(alias, { target: { value: 'my-server' } });
  fireEvent.change(screen.getByLabelText('settings.remote.add.displayName'), {
    target: { value: '测试服务器' },
  });
  fireEvent.click(submit);
  await act(async () => {});
  expect(add).toHaveBeenCalledWith(
    expect.objectContaining({ id: 'my-server', displayName: '测试服务器' }),
  );
});

it('keeps an existing Chinese alias editable through its display name', async () => {
  await openForm([legacyHost]);
  fireEvent.click(screen.getByRole('button', { name: 'settings.remote.add.cancel' }));
  fireEvent.click(screen.getByRole('button', { name: 'settings.remote.button.edit' }));
  const alias = screen.getByLabelText('settings.remote.add.alias');
  expect(alias.hasAttribute('disabled')).toBe(true);
  fireEvent.change(screen.getByLabelText('settings.remote.add.displayName'), {
    target: { value: '新显示名' },
  });
  expect(
    screen.getByRole('button', { name: 'settings.remote.edit.submit' }).hasAttribute('disabled'),
  ).toBe(false);
  expect(alias.hasAttribute('aria-invalid')).toBe(false);
});

it('labels a host of the person\'s own device, marks it unavailable and keeps its connection read-only', async () => {
  const deviceHost: RemoteHostSnapshot = {
    ...legacyHost,
    config: { ...legacyHost.config, id: 'cindy-studio', hostname: '203.0.113.7', authMethod: 'key', identityFileConfigured: true, deviceHost: true },
    device: { deviceId: 'studio', available: false },
  };
  const pinnedHost: RemoteHostSnapshot = {
    ...deviceHost,
    config: { ...deviceHost.config, id: 'cindy-cloud', hostname: '203.0.113.9' },
    device: { deviceId: 'cloud', available: true },
    hostKeyPinned: true,
  };
  vi.stubGlobal('electronAPI', {
    remoteSsh: { list: async () => ({ hosts: [deviceHost, pinnedHost, legacyHost] }), onStatusChanged: () => () => {} },
  });
  render(<RemoteSection />);
  await act(async () => {});
  expect(screen.getAllByText('settings.remote.fromMyDevice')).toHaveLength(1);
  expect(screen.getAllByText('settings.remote.fromMyDeviceKeyPinned')).toHaveLength(1);
  expect(screen.getAllByText('settings.remote.deviceUnavailable')).toHaveLength(1);
  fireEvent.click(screen.getAllByRole('button', { name: 'settings.remote.button.edit' })[0]!);
  expect((screen.getByDisplayValue('203.0.113.7') as HTMLInputElement).disabled).toBe(true);
  expect(screen.getByText('settings.remote.edit.deviceHostReadOnly')).toBeTruthy();
  expect((screen.getByLabelText('settings.remote.add.displayName') as HTMLInputElement).disabled).toBe(false);
});

it('copies a device host\'s terminal command from its row, with the device card\'s feedback', async () => {
  const deviceHost: RemoteHostSnapshot = {
    ...legacyHost,
    config: { ...legacyHost.config, id: 'cindy-studio', displayName: 'Studio', hostname: '203.0.113.7', authMethod: 'key', identityFileConfigured: true, deviceHost: true },
    device: { deviceId: 'studio', available: true },
  };
  const writeText = vi.fn(async (_text: string) => undefined);
  vi.stubGlobal('navigator', { clipboard: { writeText } });
  const copied = vi.spyOn(toast, 'success');
  const failed = vi.spyOn(toast, 'error');
  vi.stubGlobal('electronAPI', {
    remoteSsh: { list: async () => ({ hosts: [deviceHost, legacyHost] }), onStatusChanged: () => () => {} },
  });
  render(<RemoteSection />);
  await act(async () => {});
  const copy = screen.getAllByRole('button', { name: 'settings.remoteControl.sshAccess.device.copy' });
  expect(copy).toHaveLength(1);
  fireEvent.click(copy[0]!);
  await act(async () => {});
  expect(writeText).toHaveBeenCalledWith('ssh cindy-studio');
  expect(copied).toHaveBeenCalledWith('settings.remoteControl.sshAccess.copied');
  writeText.mockRejectedValueOnce(new Error('clipboard denied'));
  fireEvent.click(copy[0]!);
  await act(async () => {});
  expect(failed).toHaveBeenCalledWith('settings.remoteControl.sshAccess.copyFailed');
});

it('clears the Codex restart notice when the host reports completion', async () => {
  let update!: (snap: RemoteHostSnapshot) => void;
  const host = { ...legacyHost, status: 'ready' as const };
  vi.stubGlobal('electronAPI', {
    remoteSsh: {
      list: async () => ({ hosts: [host] }),
      onStatusChanged(fn: typeof update) { update = fn; return () => {}; },
    },
  });
  await act(async () => { render(<RemoteSection />); });
  act(() => update({ ...host, codexRestartPending: true }));
  expect(screen.getByText('settings.remote.toast.codexSyncDeferred')).toBeTruthy();
  act(() => update(host));
  expect(screen.queryByText('settings.remote.toast.codexSyncDeferred')).toBeNull();
});

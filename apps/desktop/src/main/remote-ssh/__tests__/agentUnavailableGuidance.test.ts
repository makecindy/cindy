import { promises as fs } from 'node:fs';
import os, { networkInterfaces } from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  addManagedHostWithInclude,
  ConnectionPool,
  generateOpenSshEd25519KeyPair,
  readSshConfigDetailed,
} from '@cindy/maker-remote-ssh';

vi.mock('electron', () => ({
  app: { isReady: () => true, getPreferredSystemLanguages: () => ['en'], getPath: () => os.tmpdir() },
  ipcMain: { handle: vi.fn() },
  BrowserWindow: { getAllWindows: () => [] },
}));
vi.mock('../../authManager.js', () => ({
  isPassiveSharedUserDataInstance: () => false,
}));
vi.mock('../../maker-host/index.js', () => ({
  getMakerIfReady: () => null,
  softCloseCcSessionsForHost: vi.fn(async () => undefined),
  listSshCodexProviders: vi.fn(() => []),
}));
vi.mock('../../maker-host/cc-manager-client.js', () => ({
  ensureDaemonRunning: vi.fn(),
}));
vi.mock('../../maker-host/remote-session-start-ensure.js', () => ({
  getRemoteCodexLiveTurnChecker: () => null,
}));
vi.mock('../../maker-host/rehydrateCloseSuppression.js', () => ({
  withRehydrateCloseSuppressed: async (_id: string, fn: () => unknown) => fn(),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: vi.fn(),
}));
vi.mock('node:os', async (original) => ({
  ...await original<typeof import('node:os')>(),
  networkInterfaces: vi.fn(),
}));
vi.mock('../../powerMonitorHub.js', () => ({
  onPowerMonitorEvent: vi.fn(() => () => {}),
}));
vi.mock('../../mainConfirmation.js', () => ({
  confirmInWindow: vi.fn(),
}));
vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: vi.fn(),
}));

import { SUPPORTED_LOCALES } from '../../../shared/locale.js';
import { setMainLocale } from '../../i18n.desktop.js';
import { NETWORK_POLL_ACTIVE_MS, watchNetworkChanges } from '../../device-link/networkChanges.js';
import { disposeRemoteSshPool, formatAgentUnavailableError, getRemoteSshPool, registerRemoteSshIpc } from '../index.js';
import { reconcileSshDirectory } from '../remoteSshReloadCore.js';

const LOCALES_DIR = path.resolve(__dirname, '../../../renderer/i18n/locales');
const tempDirs: string[] = [];

afterEach(async () => {
  setMainLocale('en');
  while (tempDirs.length > 0) {
    const dir = tempDirs.pop()!;
    await fs.rm(dir, { recursive: true, force: true });
  }
});

describe('SSH_AGENT_UNAVAILABLE opt-in key guidance', () => {
  it.each(SUPPORTED_LOCALES)(
    'formats actionable # xdt-maker:auth=key opt-in guidance for default agent failure in %s',
    (locale) => {
      setMainLocale(locale);
      const message = formatAgentUnavailableError();
      expect(message).toContain('# xdt-maker:auth=agent');
      expect(message).toContain('# xdt-maker:auth=key');
      expect(message).toContain('IdentityFile');
      expect(message).toContain('~/.ssh/config');
      expect(message).toContain('~/.ssh/cindy.conf');
      expect(message).toContain('Include');
      expect(message).toContain('ssh-add -l');
      expect(message).not.toContain('{{marker}}');
      expect(message).not.toContain('{{agentMarker}}');
      expect(message).not.toContain('{{appName}}');
      expect(message).not.toContain('settings.remote.agentError');
    },
  );

  it('keeps explicit IdentityAgent configuration failures distinct from default ssh-agent errors', () => {
    setMainLocale('en');
    expect(formatAgentUnavailableError('environment-unset')).toContain('IdentityAgent');
    expect(formatAgentUnavailableError('environment-unset')).not.toContain('# xdt-maker:auth=key');
    expect(formatAgentUnavailableError('endpoint-empty')).toContain('IdentityAgent');
    expect(formatAgentUnavailableError('endpoint-empty')).not.toContain('# xdt-maker:auth=key');
    expect(formatAgentUnavailableError('endpoint-unavailable')).toContain('IdentityAgent');
    expect(formatAgentUnavailableError('endpoint-unavailable')).not.toContain('# xdt-maker:auth=key');
  });

  it('keeps ipcError.SSH_AGENT_UNAVAILABLE placeholder-free and brand-clean across all 13 locales', async () => {
    const locales = (await fs.readdir(LOCALES_DIR, { withFileTypes: true }))
      .filter((entry) => entry.isDirectory())
      .map((entry) => entry.name)
      .sort();
    expect(locales).toHaveLength(13);

    for (const locale of locales) {
      const common = JSON.parse(
        await fs.readFile(path.join(LOCALES_DIR, locale, 'common.json'), 'utf8'),
      ) as {
        ipcError?: { SSH_AGENT_UNAVAILABLE?: string };
        settings?: { remote?: { agentError?: { defaultUnavailable?: string } } };
      };
      const ipcMsg = common.ipcError?.SSH_AGENT_UNAVAILABLE ?? '';
      const defaultMsg = common.settings?.remote?.agentError?.defaultUnavailable ?? '';

      expect(ipcMsg, `${locale} ipcError.SSH_AGENT_UNAVAILABLE`).toContain('ssh-add -l');
      expect(ipcMsg, `${locale} ipcError.SSH_AGENT_UNAVAILABLE`).toContain('~/.ssh/config');
      expect(ipcMsg, `${locale} ipcError.SSH_AGENT_UNAVAILABLE`).toContain('~/.ssh/cindy.conf');
      expect(ipcMsg, `${locale} ipcError.SSH_AGENT_UNAVAILABLE`).toContain('Include');
      expect(ipcMsg, `${locale} ipcError.SSH_AGENT_UNAVAILABLE`).not.toMatch(/\{\{[^}]+\}\}/);
      expect(ipcMsg, `${locale} ipcError.SSH_AGENT_UNAVAILABLE`).not.toContain('xdt-maker');

      expect(defaultMsg, `${locale} defaultUnavailable`).toContain('{{marker}}');
      expect(defaultMsg, `${locale} defaultUnavailable`).toContain('{{agentMarker}}');
      expect(defaultMsg, `${locale} defaultUnavailable`).toContain('IdentityFile');
      expect(defaultMsg, `${locale} defaultUnavailable`).toContain('~/.ssh/config');
      expect(defaultMsg, `${locale} defaultUnavailable`).toContain('~/.ssh/cindy.conf');
      expect(defaultMsg, `${locale} defaultUnavailable`).toContain('Include');
      expect(defaultMsg, `${locale} defaultUnavailable`).not.toContain('xdt-maker');
    }
  });

  it('reloads an agent host into direct key auth via reconcileSshDirectory after adding # xdt-maker:auth=key', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-reload-optin-'));
    tempDirs.push(dir);
    const configPath = path.join(dir, 'config');
    const managedPath = path.join(dir, 'cindy.conf');
    const keyPath = path.join(dir, 'ephemeral_ed25519');
    const pair = await generateOpenSshEd25519KeyPair('cindy-reload-optin');
    await fs.writeFile(keyPath, pair.privateKey, { mode: 0o600 });
    await fs.writeFile(`${keyPath}.pub`, `${pair.publicKey}\n`, { mode: 0o644 });

    await fs.writeFile(configPath, [
      'Host st',
      '  HostName 127.0.0.1',
      '  Port 2023',
      '  User developer',
      `  IdentityFile "${keyPath}"`,
      '  IdentitiesOnly yes',
      'Host other',
      '  HostName 127.0.0.1',
      '  Port 2024',
      '  User developer',
      `  IdentityFile "${keyPath}"`,
      '  IdentitiesOnly yes',
      '',
    ].join('\n'));

    const pool = new ConnectionPool({
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      formatAgentUnavailableError,
    });
    const invalidated: string[] = [];
    const invalidate = vi.fn(async (id: string) => {
      invalidated.push(id);
    });

    const initial = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(initial.hosts, pool, invalidate, () => {});
    expect(pool.get('st')?.config.authMethod).toBe('agent');
    expect(pool.get('other')?.config.authMethod).toBe('agent');

    await fs.writeFile(configPath, [
      'Host st',
      '  # xdt-maker:auth=key',
      '  HostName 127.0.0.1',
      '  Port 2023',
      '  User developer',
      `  IdentityFile "${keyPath}"`,
      '  IdentitiesOnly yes',
      'Host other',
      '  HostName 127.0.0.1',
      '  Port 2024',
      '  User developer',
      `  IdentityFile "${keyPath}"`,
      '  IdentitiesOnly yes',
      '',
    ].join('\n'));

    const reloaded = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(reloaded.hosts, pool, invalidate, () => {});
    expect(invalidated).toEqual(['st']);
    expect(pool.get('st')?.config.authMethod).toBe('key');
    expect(pool.get('st')?.config.identityFile).toBe(keyPath);
    expect(pool.get('other')?.config.authMethod).toBe('agent');
  });

  it('reloads an explicit # xdt-maker:auth=agent host only after replacing the marker with # xdt-maker:auth=key', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-reload-replace-marker-'));
    tempDirs.push(dir);
    const configPath = path.join(dir, 'config');
    const managedPath = path.join(dir, 'cindy.conf');
    const keyPath = path.join(dir, 'ephemeral_ed25519');
    const pair = await generateOpenSshEd25519KeyPair('cindy-reload-replace');
    await fs.writeFile(keyPath, pair.privateKey, { mode: 0o600 });
    await fs.writeFile(`${keyPath}.pub`, `${pair.publicKey}\n`, { mode: 0o644 });

    await fs.writeFile(configPath, [
      'Host st',
      '  # xdt-maker:auth=agent',
      '  HostName 127.0.0.1',
      '  Port 2023',
      '  User developer',
      `  IdentityFile "${keyPath}"`,
      '  IdentitiesOnly yes',
      '',
    ].join('\n'));

    const pool = new ConnectionPool({
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      formatAgentUnavailableError,
    });
    const invalidated: string[] = [];
    const invalidate = vi.fn(async (id: string) => {
      invalidated.push(id);
    });

    const initial = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(initial.hosts, pool, invalidate, () => {});
    expect(pool.get('st')?.config.authMethod).toBe('agent');

    await fs.writeFile(configPath, [
      'Host st',
      '  # xdt-maker:auth=agent',
      '  # xdt-maker:auth=key',
      '  HostName 127.0.0.1',
      '  Port 2023',
      '  User developer',
      `  IdentityFile "${keyPath}"`,
      '  IdentitiesOnly yes',
      '',
    ].join('\n'));

    const appended = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(appended.hosts, pool, invalidate, () => {});
    expect(invalidated).toEqual([]);
    expect(pool.get('st')?.config.authMethod).toBe('agent');

    await fs.writeFile(configPath, [
      'Host st',
      '  # xdt-maker:auth=key',
      '  HostName 127.0.0.1',
      '  Port 2023',
      '  User developer',
      `  IdentityFile "${keyPath}"`,
      '  IdentitiesOnly yes',
      '',
    ].join('\n'));

    const replaced = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(replaced.hosts, pool, invalidate, () => {});
    expect(invalidated).toEqual(['st']);
    expect(pool.get('st')?.config.authMethod).toBe('key');
    expect(pool.get('st')?.config.identityFile).toBe(keyPath);
  });

  it('reloads a managed agent host in included cindy.conf only after replacing the marker inside cindy.conf rather than appending a duplicate block after Include', async () => {
    const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-ssh-reload-managed-include-'));
    tempDirs.push(dir);
    const configPath = path.join(dir, 'config');
    const managedPath = path.join(dir, 'cindy.conf');
    const keyPath = path.join(dir, 'ephemeral_ed25519');
    const pair = await generateOpenSshEd25519KeyPair('cindy-reload-managed-include');
    await fs.writeFile(keyPath, pair.privateKey, { mode: 0o600 });
    await fs.writeFile(`${keyPath}.pub`, `${pair.publicKey}\n`, { mode: 0o644 });

    await addManagedHostWithInclude(
      {
        id: 'managed-st',
        hostname: '127.0.0.1',
        port: 2023,
        user: 'developer',
        authMethod: 'agent',
        identityFile: keyPath,
        source: 'ssh-config',
        managedByCindy: true,
      },
      configPath,
      managedPath,
    );

    const pool = new ConnectionPool({
      logger: { debug: vi.fn(), info: vi.fn(), warn: vi.fn(), error: vi.fn() },
      formatAgentUnavailableError,
    });
    const invalidated: string[] = [];
    const invalidate = vi.fn(async (id: string) => {
      invalidated.push(id);
    });

    const initial = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(initial.hosts, pool, invalidate, () => {});
    expect(pool.get('managed-st')?.config.authMethod).toBe('agent');

    const mainWithInclude = await fs.readFile(configPath, 'utf8');
    expect(mainWithInclude).toContain('Include ');
    await fs.writeFile(
      configPath,
      [
        mainWithInclude.trimEnd(),
        '',
        'Host managed-st',
        '  # xdt-maker:auth=key',
        '  HostName 127.0.0.1',
        '  Port 2023',
        '  User developer',
        `  IdentityFile "${keyPath}"`,
        '',
      ].join('\n'),
    );

    const duplicateAfterInclude = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(duplicateAfterInclude.hosts, pool, invalidate, () => {});
    expect(pool.get('managed-st')?.config.authMethod).toBe('agent');
    expect(pool.get('managed-st')?.config.managedByCindy).toBe(false);

    invalidated.length = 0;
    await fs.writeFile(configPath, mainWithInclude);
    const managedBefore = await fs.readFile(managedPath, 'utf8');
    expect(managedBefore).toContain('# xdt-maker:auth=agent');
    await fs.writeFile(
      managedPath,
      managedBefore.replace('# xdt-maker:auth=agent', '# xdt-maker:auth=key'),
    );

    const editedManaged = await readSshConfigDetailed(configPath, { managedConfigPath: managedPath });
    await reconcileSshDirectory(editedManaged.hosts, pool, invalidate, () => {});
    expect(invalidated).toEqual(['managed-st']);
    expect(pool.get('managed-st')?.config.authMethod).toBe('key');
    expect(pool.get('managed-st')?.config.identityFile).toBe(keyPath);
    expect(pool.get('managed-st')?.config.managedByCindy).toBe(true);
  });
});

it('retries SSH when an IPv6-only VPN returns without rebinding Device Link', async () => {
  vi.useFakeTimers();
  const read = vi.mocked(networkInterfaces).mockReturnValue({});
  const rebind = vi.fn();
  const refresh = vi.fn();
  const stop = watchNetworkChanges(rebind, { onTunnelAddressesChanged: refresh });
  try {
    registerRemoteSshIpc();
    const retry = vi.spyOn(getRemoteSshPool(), 'retryAfterNetworkChange').mockReturnValue([]);
    const address = {
      internal: false, family: 'IPv6' as const, address: 'fd12::1', cidr: 'fd12::1/64',
      netmask: 'ffff:ffff:ffff:ffff::', mac: '00:00:00:00:00:00', scopeid: 0,
    };
    read.mockReturnValue({ utun4: [address] });
    vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(rebind).not.toHaveBeenCalled();
    expect(retry).toHaveBeenCalledTimes(1);

    read.mockReturnValue({ utun5: [address] });
    vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
    expect(retry).toHaveBeenCalledTimes(1);

    read.mockReturnValue({ en0: [{ ...address, address: '2001:db8::1', cidr: '2001:db8::1/64' }] });
    vi.advanceTimersByTime(NETWORK_POLL_ACTIVE_MS);
    expect(rebind).toHaveBeenCalledTimes(1);
    expect(refresh).toHaveBeenCalledTimes(1);
    expect(retry).toHaveBeenCalledTimes(2);
  } finally {
    stop();
    vi.useRealTimers();
    await disposeRemoteSshPool();
  }
});

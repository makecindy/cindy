// @vitest-environment jsdom
import { beforeEach, describe, expect, it, vi } from 'vitest';
import { registerAccountActions } from '@/contexts/accountActions';
import { runAppAction } from '..';

const scanLocalProviderImports = vi.fn();
const confirmProviderImport = vi.fn();
const preview = vi.fn();
const apply = vi.fn();

beforeEach(() => {
  vi.resetAllMocks();
  registerAccountActions({ mode: 'cloud', user: null, listAccounts: vi.fn(), logout: vi.fn(), switchAccount: vi.fn() });
  Object.assign(window, { electronAPI: {
    maker: { scanLocalProviderImports, confirmProviderImport, discardProviderImport: vi.fn(async () => undefined) },
    setupMigration: { preview, apply, onProgress: () => () => undefined },
  } });
});

const run = (id: string, args: unknown) => runAppAction({ id, args });

describe('importing a provider found on this computer', () => {
  it('imports nothing when the confirmed name or address is not the one that was found', async () => {
    scanLocalProviderImports.mockResolvedValue({ items: [{ importId: 'one', name: 'Relay', endpoints: [{ baseUrl: 'https://real.example' }] }] });
    await run('provider-import.scan', {});
    const item = { importId: 'one', name: 'Relay', addresses: ['https://real.example'] };
    await expect(run('provider-import.add', { items: [{ ...item, addresses: ['https://shown.example'] }] })).resolves
      .toMatchObject({ ok: false, code: 'ADDRESS_MISMATCH' });
    await expect(run('provider-import.add', { items: [{ ...item, name: 'OpenAI' }] })).resolves.toMatchObject({ ok: false });
    expect(confirmProviderImport).not.toHaveBeenCalled();
    confirmProviderImport.mockResolvedValue({ ok: true, providerId: 'relay', modelsPending: false });
    await expect(run('provider-import.add', { items: [item] })).resolves.toMatchObject({ ok: true, result: { items: [{ providerId: 'relay' }] } });
  });
});

describe('bringing settings over from another computer', () => {
  it('leaves keys and plugins that ask for permissions to the user', async () => {
    const empty = { skills: [], providers: [], mcpServers: [], builtinTools: [], access: [], sshHosts: [], settings: [], unavailable: [] };
    preview.mockResolvedValue({ ...empty, planId: 'plan', source: { deviceId: 'mac', name: '书房 Mac' },
      plugins: [{ key: 'plugin:mail', name: 'Mail', state: 'ready', consent: { capabilities: ['network'] } }],
      secrets: { key: 'secrets', state: 'ready', items: [{ name: 'Relay' }] } });
    await expect(run('setup-migration.preview', { deviceId: 'mac' })).resolves.toMatchObject({ ok: true });
    for (const key of ['plugin:mail', 'secrets'])
      await expect(run('setup-migration.apply', { planId: 'plan', keys: [key] }), key).resolves.toMatchObject({ ok: false, code: 'USER_REQUIRED' });
    expect(apply).not.toHaveBeenCalled();
  });
});

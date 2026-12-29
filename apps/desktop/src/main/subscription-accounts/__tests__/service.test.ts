import { beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  owner: 'owner-a',
  run: vi.fn(),
  readPool: vi.fn(),
  meta: vi.fn(),
  provider: vi.fn(),
  binding: vi.fn(),
  migrate: vi.fn(),
  place: vi.fn(),
}));
vi.mock('../../subscription-accounts/quotaWriterCore.js', () => ({
  withDesktopSubscriptionWriter: <T>(work: () => Promise<T>) => work(),
}));
vi.mock('../runtime.js', () => ({ runSubscriptionAccountCommand: h.run, readSubscriptionPool: h.readPool }));
vi.mock('../store.js', () => ({ readAccountBinding: h.binding, migrateLegacyCodexAccounts: h.migrate,
  readLegacyCodexAccountId: () => 'imported' }));
vi.mock('../placement.js', () => ({ placeSubscriptionAccount: h.place,
  resolveSubscriptionPoolProvider: (id: string) => id === 'anthropic' || id === 'openai' ? { kind: id, providerId: id } : null }));
vi.mock('../../maker-host/active-catalog.js', () => ({ getActiveCatalog: () => ({ providers: [
  { id: 'openai-old', source: 'user', auth: { native: 'codex' } },
] }) }));
vi.mock('../../maker-host/model-disable-store.js', () => ({ readModelDisableOverrides: () => ({}) }));
vi.mock('../../maker-host/nativeProviderAuthBinding.js', () => ({
  isNativeProviderAuthBound: () => true, isNativeProviderAuthSharedSystemCredential: () => true,
}));
vi.mock('../../maker-host/createDesktopProviderService.js', () => ({ publishSubscriptionPoolProviders: vi.fn() }));
vi.mock('../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => h.owner,
  isAppSessionBoundaryPending: () => false,
}));
vi.mock('../../maker-host/index.js', () => ({
  getMakerIfReady: () => ({ getSessionMeta: h.meta }),
  getMaker: vi.fn(),
  refreshSelectableModelsAndBroadcast: vi.fn(),
}));
vi.mock('../../maker-host/session-provider-store.js', () => ({ getSessionProvider: h.provider }));
vi.mock('../../maker-host/model-discovery/anthropic.js', () => ({
  requestAnthropicModelProbe: vi.fn(),
}));
import { executeSubscriptionAccountCommand } from '../service.js';
import { runDeviceLinkInvokeContext } from '../../device-link/invoke-context.js';

beforeEach(() => {
  h.owner = 'owner-a';
  h.run
    .mockReset()
    .mockImplementation(async () => ({ configured: true, boundAccountId: null, accounts: [] }));
  h.meta.mockReset().mockResolvedValue({ agentKind: 'claude-code', sdkSessionId: 'native-a' });
  h.provider.mockReset().mockReturnValue('anthropic');
  h.binding.mockReset().mockReturnValue(null);
  h.readPool.mockReset().mockResolvedValue({ configured: true, boundAccountId: 'original', accounts: [{ id: 'original' }] });
  h.migrate.mockReset().mockResolvedValue(undefined);
  h.place.mockReset().mockResolvedValue(undefined);
});
const read = () =>
  executeSubscriptionAccountCommand({ action: 'read', providerId: 'anthropic', taskId: 'task-a' });

it('keeps an old resumable task unknown until its original account is known', async () => {
  expect((await read()).boundAccountId).toBeUndefined();
  h.binding.mockReturnValue({ accountId: 'original' });
  expect((await read()).boundAccountId).toBe('original');
  expect(h.binding).toHaveBeenLastCalledWith('native:native-a', 'anthropic');
  expect((await read()).accounts).toEqual([{ id: 'original' }]);
  expect(h.readPool).toHaveBeenLastCalledWith('anthropic', false, 'task-a', 'native-a', undefined);
});

it('reads a background pool request passively and a settings request in full', async () => {
  await executeSubscriptionAccountCommand({ action: 'read', providerId: 'anthropic', background: true });
  expect(h.run).toHaveBeenLastCalledWith({ action: 'read', providerId: 'anthropic', background: true }, undefined, undefined,
    { passive: true });
  await executeSubscriptionAccountCommand({ action: 'read', providerId: 'anthropic' });
  expect(h.run).toHaveBeenLastCalledWith({ action: 'read', providerId: 'anthropic' }, undefined, undefined, undefined);
});

it('previews a new provider without borrowing another provider native session', async () => {
  h.provider.mockReturnValue('openai');
  expect((await read()).boundAccountId).toBeNull();
  expect(h.binding).not.toHaveBeenCalled();
  h.provider.mockReturnValue('anthropic');
  h.meta.mockResolvedValue({ agentKind: 'claude-code' });
  expect((await read()).boundAccountId).toBeNull();
});

it('retains recorded task bindings without reinterpreting legacy metadata', async () => {
  h.run.mockResolvedValue({ configured: true, boundAccountId: 'paused-original', accounts: [] });
  expect((await read()).boundAccountId).toBe('paused-original');
  expect(h.meta).not.toHaveBeenCalled();
});

it('rejects an owner switch during the metadata lookup', async () => {
  h.meta.mockImplementation(async () => {
    h.owner = 'owner-b';
    return { sdkSessionId: 'native-a' };
  });
  await expect(read()).rejects.toThrow('Subscription accounts changed');
  expect(h.binding).not.toHaveBeenCalled();
});

it('stops legacy placement after the owner changes during registration', async () => {
  h.migrate.mockImplementation(async () => { h.owner = 'owner-b'; });
  await expect(executeSubscriptionAccountCommand({ action: 'merge', providerId: 'openai-old', target: 'openai' }))
    .rejects.toThrow('Subscription accounts changed');
  expect(h.place).not.toHaveBeenCalled();
  expect(h.run).not.toHaveBeenCalled();
});

it('enables staleWhileRevalidate for remote reads unless forceRefresh is explicitly requested', async () => {
  await executeSubscriptionAccountCommand({ action: 'read', providerId: 'openai' });
  expect(h.run).toHaveBeenLastCalledWith({ action: 'read', providerId: 'openai' }, undefined, undefined, undefined);

  await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer-mac', channel: 'maker:subscription-accounts' },
    () => executeSubscriptionAccountCommand({ action: 'read', providerId: 'openai' }),
  );
  expect(h.run).toHaveBeenLastCalledWith(
    { action: 'read', providerId: 'openai' },
    undefined,
    undefined,
    { staleWhileRevalidate: true },
  );

  await runDeviceLinkInvokeContext(
    { controllerDeviceId: 'peer-mac', channel: 'maker:subscription-accounts' },
    () => executeSubscriptionAccountCommand({ action: 'read', providerId: 'openai', forceRefresh: true }),
  );
  expect(h.run).toHaveBeenLastCalledWith(
    { action: 'read', providerId: 'openai', forceRefresh: true },
    undefined,
    undefined,
    undefined,
  );
});

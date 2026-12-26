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
  runPlugin: vi.fn(),
  allowedRemote: new Set<string>(),
  isRemoteAllowed: vi.fn(),
  setRemoteEnabled: vi.fn(),
  withPolicyLock: vi.fn(async <T,>(work: () => Promise<T>) => work()),
}));
vi.mock('../../plugin-engine-accounts/runtime.js', () => ({ runPluginEngineAccountCommand: h.runPlugin }));
vi.mock('../../device-link/providerShareAvailabilityPolicy.js', () => ({
  withAvailabilityPolicyLock: <T,>(work: () => Promise<T>) => h.withPolicyLock(work),
}));
vi.mock('../../maker-host/remote-provider-access-store.js', () => ({
  isRemoteProviderInvocationAllowed: (providerId: string, options?: { fresh?: boolean }) => h.isRemoteAllowed(providerId, options),
  setRemoteProviderInvocationEnabled: h.setRemoteEnabled,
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
  h.runPlugin.mockReset().mockResolvedValue({ configured: true, boundAccountId: null, accounts: [] });
  h.allowedRemote.clear();
  h.isRemoteAllowed.mockReset().mockImplementation((providerId: string) => h.allowedRemote.has(providerId));
  h.withPolicyLock.mockClear();
  h.setRemoteEnabled.mockReset().mockImplementation(async (providerId: string, enabled: boolean, options?: { onlyIfAllowed?: boolean }) => {
    if (enabled) h.allowedRemote.add(providerId);
    else if (!options?.onlyIfAllowed || h.allowedRemote.has(providerId)) h.allowedRemote.delete(providerId);
  });
});
const read = () =>
  executeSubscriptionAccountCommand({ action: 'read', providerId: 'anthropic', taskId: 'task-a' });

it('keeps an old resumable task unknown until its original account is known', async () => {
  expect((await read()).boundAccountId).toBeUndefined();
  h.binding.mockReturnValue({ accountId: 'original' });
  expect((await read()).boundAccountId).toBe('original');
  expect(h.binding).toHaveBeenLastCalledWith('native:native-a', 'anthropic');
  expect((await read()).accounts).toEqual([{ id: 'original' }]);
  expect(h.readPool).toHaveBeenLastCalledWith('anthropic', false, 'task-a', 'native-a');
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

it('forwards fresh remote-access checks, policy lock, and onlyIfAllowed retirement revocation for plugin engines', async () => {
  const retiredId = 'acp-plugin:agy:agy~abcd1234';
  const targetId = 'acp-plugin:agy:agy~ef56gh78';
  h.allowedRemote.add(targetId);
  h.runPlugin.mockImplementation(async (_command, options) => {
    const allowed = options?.isTargetRemotelyAccessible?.(targetId);
    expect(allowed).toBe(true);
    await options?.withProviderAccessLock?.(targetId, async () => undefined);
    await options?.onSeparateProviderRetired?.(retiredId, () => {});
    return { configured: true, boundAccountId: null, accounts: [] };
  });

  await executeSubscriptionAccountCommand({ action: 'remove-provider', providerId: retiredId });
  expect(h.isRemoteAllowed).toHaveBeenCalledWith(targetId, { fresh: true });
  expect(h.withPolicyLock).toHaveBeenCalledTimes(1);
  expect(h.setRemoteEnabled).toHaveBeenCalledWith(retiredId, false, { onlyIfAllowed: true });

  h.setRemoteEnabled.mockClear();
  h.allowedRemote.add(retiredId);
  await executeSubscriptionAccountCommand({ action: 'remove-provider', providerId: retiredId });
  expect(h.setRemoteEnabled).toHaveBeenCalledExactlyOnceWith(retiredId, false, { onlyIfAllowed: true });
  expect(h.allowedRemote.has(retiredId)).toBe(false);

  h.allowedRemote.add(retiredId);
  h.runPlugin.mockImplementationOnce(async (_command, options) => {
    h.owner = 'owner-b';
    await options?.onSeparateProviderRetired?.(retiredId, () => {});
    return { configured: true, boundAccountId: null, accounts: [] };
  });
  await expect(executeSubscriptionAccountCommand({ action: 'remove-provider', providerId: retiredId }))
    .rejects.toThrow('Subscription accounts changed');
  expect(h.allowedRemote.has(retiredId)).toBe(true);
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

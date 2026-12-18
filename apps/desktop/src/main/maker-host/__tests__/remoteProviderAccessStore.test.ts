import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-provider-access-test-'));
let tmpDir = fixtureRoot;

vi.mock('../../ownerContext.js', () => ({
  configureOwnerContext: () => {},
  ownerScopedPath: (name: string) => path.join(tmpDir, name),
}));
vi.mock('../../device-link/providerShareAvailabilityPolicy.js', () => ({
  withAvailabilityPolicyMutation: (_providerId: string | undefined, work: () => Promise<unknown>) => work(),
}));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const store = await import('../remote-provider-access-store.js');
const { createAvailabilityPolicy } = await import('../../device-link/providerShareAvailabilityPolicyCore.js');
const { createRemoteProviderAccessStore } = await import('../remoteProviderAccessStoreCore.js');
const { createPluginEngineRemoteUse } = await import('../pluginEngineRemoteUseCore.js');
const { getPluginHarnessRegistry } = await import('../../cindy-brain/pluginHarnesses.js');
const { setMergedProviderPoolResolver } = await import('../mergedProviderPool.js');
const prefsFile = () => path.join(tmpDir, 'remote-provider-access-prefs.json');

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(fixtureRoot, 'case-'));
});
afterAll(async () => { await fs.promises.rm(fixtureRoot, { recursive: true, force: true }); });

describe('remote provider access', () => {
  it('bounds external permission changes while reusing checks and applying local disable', async () => {
    let at = 1_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => at);
    const stat = vi.spyOn(fs, 'statSync');
    try {
      await store.setRemoteProviderInvocationEnabled('openai', true);
      stat.mockClear();
      for (let i = 0; i < 60; i++) expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(true);
      expect(stat).not.toHaveBeenCalled();
      fs.writeFileSync(`${prefsFile()}.replacement`, JSON.stringify({ allowedProviders: {} }));
      fs.renameSync(`${prefsFile()}.replacement`, prefsFile());
      at += 59_999;
      expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(true);
      at++;
      expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(false);
      await store.setRemoteProviderInvocationEnabled('openai', true);
      expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(true);
      await store.setRemoteProviderInvocationEnabled('openai', false);
      expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(false);
    } finally { stat.mockRestore(); clock.mockRestore(); }
  });

  it('opens only what the user opened, whatever an 11-10 file says', async () => {
    fs.writeFileSync(prefsFile(), JSON.stringify({
      allowedProviders: { anthropic: true },
      disabledProviders: { 'turned-off': true },
      defaultOpen: true,
    }));
    expect(store.isRemoteProviderInvocationAllowed('anthropic')).toBe(true);
    expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(false);
    await store.setRemoteProviderInvocationEnabled('anthropic', false);
    expect(store.isRemoteProviderInvocationAllowed('anthropic')).toBe(false);
    expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).disabledProviders).toMatchObject({ anthropic: true, 'turned-off': true });
  });

  it('reads only the provider switch, and lets a merged connection follow its pool', async () => {
    fs.writeFileSync(prefsFile(), JSON.stringify({ allowedProviders: { 'old-openai': true }, ownComputerModelUse: true }));
    expect(store.isRemoteProviderInvocationAllowed('anthropic')).toBe(false);
    setMergedProviderPoolResolver((id) => (id === 'old-openai' ? 'openai' : undefined));
    try {
      expect(store.isRemoteProviderInvocationAllowed('old-openai')).toBe(false);
      await store.setRemoteProviderInvocationEnabled('openai', true);
      expect(store.isRemoteProviderInvocationAllowed('old-openai')).toBe(true);
      expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(true);
    } finally { setMergedProviderPoolResolver(null); }
  });

  it('supports fresh reads, assertAllowed lock re-checks, and onlyIfAllowed revocation without bloating disabledProviders', async () => {
    const id = 'acp-plugin:agy:agy~bbbb2222';
    let at = 2_000_000;
    const clock = vi.spyOn(Date, 'now').mockImplementation(() => at);
    try {
      expect(store.isRemoteProviderInvocationAllowed(id)).toBe(false);
      fs.writeFileSync(prefsFile(), JSON.stringify({ allowedProviders: { [id]: true } }));
      expect(store.isRemoteProviderInvocationAllowed(id)).toBe(false);
      expect(store.isRemoteProviderInvocationAllowed(id, { fresh: true })).toBe(true);

      await store.setRemoteProviderInvocationEnabled('acp-plugin:agy:agy~cccc3333', false, { onlyIfAllowed: true });
      const afterNoop = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
      expect(afterNoop.disabledProviders).toBeUndefined();

      await store.setRemoteProviderInvocationEnabled(id, false, { onlyIfAllowed: true });
      expect(store.isRemoteProviderInvocationAllowed(id, { fresh: true })).toBe(false);
      expect(JSON.parse(fs.readFileSync(prefsFile(), 'utf8')).disabledProviders).toMatchObject({ [id]: true });

      await expect(store.setRemoteProviderInvocationEnabled(id, true, {
        assertAllowed: () => { throw new Error('retired'); },
      })).rejects.toThrow('retired');
      expect(store.isRemoteProviderInvocationAllowed(id, { fresh: true })).toBe(false);
    } finally { clock.mockRestore(); }
  });

  it('prevents an enable queued behind the availability policy lock from persisting after retirement', async () => {
    const baseKey = 'agy-race:agy';
    const keyB = `${baseKey}~bbbb2222`;
    const idB = `acp-plugin:${keyB}`;
    let activeSuffixes = ['bbbb2222'];
    const policy = createAvailabilityPolicy(async () => {});
    const isolated = createRemoteProviderAccessStore({
      withAvailabilityPolicyMutation: (providerId, work) => policy.withAvailabilityPolicyMutation(providerId, work),
    });
    const harness = {
      key: baseKey,
      availability: { state: 'available' },
      remoteWorkspace: true,
      guestWorkspace: true,
      accounts: { methods: [{ id: 'oauth', label: 'OAuth', kind: 'browser' }] },
      models: [{ id: 'gemini-pro', name: 'Gemini Pro' }],
    };
    const listSpy = vi.spyOn(getPluginHarnessRegistry(), 'list').mockReturnValue([harness as never]);
    try {
      const remoteUse = createPluginEngineRemoteUse({
        isRemoteProviderInvocationAllowed: (providerId) => isolated.isRemoteProviderInvocationAllowed(providerId),
        setRemoteProviderInvocationEnabled: (providerId, enabled, options) =>
          isolated.setRemoteProviderInvocationEnabled(providerId, enabled, options),
        listSeparateProviderSuffixes: (engineKey) => (engineKey === baseKey ? activeSuffixes : []),
        guestSharingSupported: true,
      });
      let markEntered!: () => void;
      const entered = new Promise<void>((resolve) => { markEntered = resolve; });
      let releaseLock!: () => void;
      const gate = new Promise<void>((resolve) => { releaseLock = resolve; });
      const locked = policy.withAvailabilityPolicyLock(async () => {
        markEntered();
        await gate;
      });
      await entered;
      const pendingEnable = remoteUse.setPluginEngineRemoteUse(keyB, true);
      const pendingEnableResult = pendingEnable.then(
        () => ({ ok: true as const }),
        (error: unknown) => ({ ok: false as const, error }),
      );
      activeSuffixes = [];
      const pendingRevoke = isolated.setRemoteProviderInvocationEnabled(idB, false, { onlyIfAllowed: true });
      releaseLock();
      await locked;
      const enableOutcome = await pendingEnableResult;
      expect(enableOutcome.ok).toBe(false);
      if (!enableOutcome.ok) expect(String(enableOutcome.error)).toContain('disabled or removed');
      await pendingRevoke;
      expect(isolated.isRemoteProviderInvocationAllowed(idB, { fresh: true })).toBe(false);
    } finally {
      listSpy.mockRestore();
    }
  });
});

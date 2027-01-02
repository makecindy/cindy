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
const encrypted = () => 'encrypted-source';
const legacy = () => 'legacy-source';
const blocked = () => store.blockedProviderShareSources(() => [encrypted(), legacy()]);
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

  it('blocks local-only Google AI Ultra even when persisted as allowed on disk', async () => {
    fs.writeFileSync(prefsFile(), JSON.stringify({
      allowedProviders: { 'google-ai-ultra': true, openai: true },
    }));
    expect(store.isRemoteProviderInvocationAllowed('google-ai-ultra')).toBe(false);
    expect(store.isRemoteProviderInvocationAllowed('openai')).toBe(true);
    await expect(store.setRemoteProviderInvocationEnabled('google-ai-ultra', true))
      .rejects.toThrow(/does not support remote access/);
    expect(store.isRemoteProviderInvocationAllowed('google-ai-ultra')).toBe(false);
  });

  it('forgets both switches of a deleted connection and tells listeners at once', async () => {
    await store.setRemoteProviderInvocationEnabled('kept', true);
    await store.setRemoteProviderInvocationEnabled('opened', true);
    await store.setRemoteProviderInvocationEnabled('closed', false);
    const changed: string[] = [];
    const off = store.onRemoteProviderAccessChanged(id => changed.push(id));
    try {
      const epoch = store.remoteProviderAccessEpoch('opened');
      store.stageRemoteProviderAccessClear('opened');
      expect(store.isRemoteProviderInvocationAllowed('opened')).toBe(false);
      expect(store.remoteProviderAccessEpoch('opened')).not.toBe(epoch);
      store.stageRemoteProviderAccessClear('closed');
      expect(changed).toEqual(['opened', 'closed']);
    } finally { off(); }
    const saved = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
    expect(saved.allowedProviders).toEqual({ kept: true });
    expect(saved.disabledProviders ?? {}).toEqual({});
    expect(blocked().map(item => item.providerId).sort()).toEqual(['closed', 'closed', 'opened', 'opened']);
    expect(store.isProviderShareInvocationAllowed('kept', () => { throw new Error('not needed'); })).toBe(true);
  });

  it('puts back exactly what a failed deletion had cleared', async () => {
    await store.setRemoteProviderInvocationEnabled('opened', true);
    await store.setRemoteProviderInvocationEnabled('closed', false);
    const before = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
    for (const id of ['opened', 'closed', 'untouched']) {
      const epoch = store.remoteProviderAccessEpoch(id);
      expect(store.stageRemoteProviderAccessClear(id)()).toBe(true);
      expect(store.remoteProviderAccessEpoch(id)).not.toBe(epoch);
    }
    const after = JSON.parse(fs.readFileSync(prefsFile(), 'utf8'));
    expect(after.allowedProviders).toEqual(before.allowedProviders);
    expect(after.disabledProviders).toEqual(before.disabledProviders);
    expect(blocked()).toEqual([]);
    expect(store.isProviderShareInvocationAllowed('opened', legacy)).toBe(true);
  });

  it('keeps earlier members out until their removal is confirmed, even across a second failed deletion', async () => {
    await store.setRemoteProviderInvocationEnabled('readded', true);
    store.stageRemoteProviderAccessClear('readded');
    await store.setRemoteProviderInvocationEnabled('readded', true);
    expect(store.isRemoteProviderInvocationAllowed('readded')).toBe(true);
    expect(store.isProviderShareInvocationAllowed('readded', encrypted)).toBe(false);
    expect(store.stageRemoteProviderAccessClear('readded')()).toBe(true);
    expect(store.isProviderShareInvocationAllowed('readded', encrypted)).toBe(false);
    await store.confirmProviderShareSourcesWithdrawn('readded', [encrypted(), legacy()]);
    expect(store.isProviderShareInvocationAllowed('readded', encrypted)).toBe(true);
    expect(store.isProviderShareInvocationAllowed('readded', legacy)).toBe(true);
    expect(blocked()).toEqual([]);
  });

  it('lets sharing back in one source at a time and keeps unread sources closed', async () => {
    store.stageRemoteProviderAccessClear('readded');
    await store.setRemoteProviderInvocationEnabled('readded', true);
    const epoch = store.remoteProviderAccessEpoch('readded');
    await store.confirmProviderShareSourcesWithdrawn('readded', [encrypted()]);
    expect(store.remoteProviderAccessEpoch('readded')).toBe(epoch);
    expect(store.isProviderShareInvocationAllowed('readded', encrypted)).toBe(true);
    expect(store.isProviderShareInvocationAllowed('readded', legacy)).toBe(false);
    expect(store.isProviderShareInvocationAllowed('readded', () => { throw new Error('unreadable'); })).toBe(false);
    expect(store.blockedProviderShareSources(() => [encrypted()])).toEqual([]);
    expect(blocked()).toEqual([{ providerId: 'readded', source: legacy() }]);
    expect(store.stageRemoteProviderAccessClear('readded')()).toBe(true);
    expect(store.isProviderShareInvocationAllowed('readded', encrypted)).toBe(true);
    store.stageRemoteProviderAccessClear('readded');
    expect(store.blockedProviderShareSources(() => [encrypted()])).toHaveLength(1);
  });

  it('reports access that could not be put back', async () => {
    await store.setRemoteProviderInvocationEnabled('opened', true);
    const restore = store.stageRemoteProviderAccessClear('opened');
    await fs.promises.rm(tmpDir, { recursive: true, force: true });
    fs.writeFileSync(tmpDir, '');
    expect(restore()).toBe(false);
  });

  it('applies a deletion made by another process as soon as it is told to look', async () => {
    await store.setRemoteProviderInvocationEnabled('opened', true);
    await store.setRemoteProviderInvocationEnabled('kept', true);
    const changed: string[] = [];
    const off = store.onRemoteProviderAccessChanged(id => changed.push(id));
    try {
      const epoch = store.remoteProviderAccessEpoch('opened');
      fs.writeFileSync(`${prefsFile()}.replacement`, JSON.stringify({
        allowedProviders: { kept: true }, withdrawnShareSources: { opened: [] },
      }));
      fs.renameSync(`${prefsFile()}.replacement`, prefsFile());
      store.syncRemoteProviderAccess();
      expect(changed).toEqual(['opened']);
      expect(store.remoteProviderAccessEpoch('opened')).not.toBe(epoch);
      expect(store.isRemoteProviderInvocationAllowed('opened')).toBe(false);
      store.syncRemoteProviderAccess();
      expect(changed).toEqual(['opened']);
    } finally { off(); }
  });
});

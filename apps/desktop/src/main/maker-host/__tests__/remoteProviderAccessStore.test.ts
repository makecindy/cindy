import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterAll, beforeEach, describe, expect, it, vi } from 'vitest';

const fixtureRoot = fs.mkdtempSync(path.join(os.tmpdir(), 'remote-provider-access-test-'));
let tmpDir = fixtureRoot;

vi.mock('../../ownerContext.js', () => ({ ownerScopedPath: (name: string) => path.join(tmpDir, name) }));
vi.mock('../../device-link/providerShareAvailabilityPolicy.js', () => ({
  withAvailabilityPolicyMutation: (_providerId: string | undefined, work: () => Promise<unknown>) => work(),
}));
vi.mock('../logger-adapter.js', () => ({
  desktopMakerLogger: { child: () => ({ info: () => {}, warn: () => {}, error: () => {}, debug: () => {} }) },
}));

const store = await import('../remote-provider-access-store.js');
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
});

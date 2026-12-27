import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { ProviderView } from '@cindy/model-providers';
import { pluginEngineProviderId } from '../../../shared/pluginEngines.js';
import {
  autoRouteIdForProviderReserve,
  resolveEffectiveHostShareReserve,
  resolveEffectiveHostedReservePercent,
  supportsShareReservePercent,
} from '../providerShareReserveCore.js';
import { createRemoteModelAccessStore } from '../remoteModelAccessCore.js';
import {
  executeProviderShareModelAccessCommand,
  parseProviderShareModelAccessCommand,
} from '../providerShareModelAccessCore.js';
import { redactGuestReserveError, relayErrorForGuest } from '../../remote-agent/host/groupRelay.js';

const tempDirs: string[] = [];

function createTempDir(): string {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'share-reserve-test-'));
  tempDirs.push(dir);
  return dir;
}

afterEach(() => {
  while (tempDirs.length) {
    fs.rmSync(tempDirs.pop()!, { recursive: true, force: true });
  }
});

describe('providerShareReserveCore', () => {
  it('resolves auto route IDs for builtin providers and plugin engines', () => {
    const agyId = pluginEngineProviderId('antigravity:antigravity');
    expect(autoRouteIdForProviderReserve('anthropic')).toBe('auto:anthropic');
    expect(autoRouteIdForProviderReserve('openai')).toBe('auto:openai');
    expect(autoRouteIdForProviderReserve(agyId)).toBe('auto:antigravity');
  });

  it('supports share reserve for subscription providers and plugin engines but not API-key-only, standalone OAuth, or alias providers', () => {
    expect(supportsShareReservePercent('anthropic')).toBe(true);
    expect(supportsShareReservePercent(pluginEngineProviderId('acme:harness'))).toBe(true);
    expect(supportsShareReservePercent('custom-api', {
      id: 'custom-api',
      auth: { method: 'api-key' },
    } as unknown as ProviderView)).toBe(false);
    expect(supportsShareReservePercent('xai', {
      id: 'xai',
      auth: { method: 'oauth' },
    } as unknown as ProviderView)).toBe(false);
    expect(supportsShareReservePercent('openai-alias', {
      id: 'openai-alias',
      auth: { method: 'oauth' },
      subscriptionPoolAlias: true,
    } as unknown as ProviderView)).toBe(false);
  });

  it('merges explicit share reserve with inherited Smart Routing reserve and enforces guest vs owner rules', () => {
    expect(resolveEffectiveHostShareReserve(null, 5)).toBe(5);
    expect(resolveEffectiveHostShareReserve(undefined, 5)).toBe(5);
    expect(resolveEffectiveHostShareReserve(0, 5)).toBe(0);
    expect(resolveEffectiveHostShareReserve(20, 5)).toBe(20);
    expect(resolveEffectiveHostShareReserve(null, 0)).toBe(0);

    expect(resolveEffectiveHostedReservePercent({ hostReserve: 5, controllerReserve: 0, guest: true })).toBe(5);
    expect(resolveEffectiveHostedReservePercent({ hostReserve: 5, controllerReserve: 80, guest: true })).toBe(5);
    expect(resolveEffectiveHostedReservePercent({ hostReserve: 0, controllerReserve: 25, guest: true })).toBeUndefined();

    expect(resolveEffectiveHostedReservePercent({ hostReserve: 5, controllerReserve: 0, guest: false })).toBe(5);
    expect(resolveEffectiveHostedReservePercent({ hostReserve: 5, controllerReserve: 15, guest: false })).toBe(15);
    expect(resolveEffectiveHostedReservePercent({ hostReserve: 20, controllerReserve: 5, guest: false })).toBe(20);
    expect(resolveEffectiveHostedReservePercent({ hostReserve: 0, controllerReserve: 0, guest: false })).toBeUndefined();
  });

  it('redacts MODEL_SELECTION_UNAVAILABLE for guests without leaking owner details or masking direct provider errors', () => {
    const redacted = relayErrorForGuest({
      code: 'MODEL_SELECTION_UNAVAILABLE',
      message: '[MODEL_SELECTION_UNAVAILABLE] Route unavailable: {"name":"Claude Secret","reasons":["belowReserve"]}',
    });
    expect(redacted).toEqual({
      code: 'REMOTE_AGENT_UNAVAILABLE',
      message: '[REMOTE_AGENT_UNAVAILABLE] Request blocked: the shared provider has reached its owner quota reserve.',
    });
    const directDenied = {
      code: 'REMOTE_AGENT_PROVIDER_NOT_ALLOWED',
      message: '[REMOTE_AGENT_PROVIDER_NOT_ALLOWED] model not allowed',
    };
    expect(redactGuestReserveError(directDenied)).toEqual(directDenied);
    expect(redactGuestReserveError({
      code: 'MODEL_SELECTION_UNAVAILABLE',
      message: '[MODEL_SELECTION_UNAVAILABLE] Route unavailable',
    })).toEqual(redacted);
  });
});

describe('remoteModelAccessCore shareReservePercent storage', () => {
  it('persists explicit 0 and 1..99 values, resets on null, and rejects member-level reserve writes', async () => {
    const dir = createTempDir();
    const file = path.join(dir, 'remote-model-access.json');
    const store = createRemoteModelAccessStore({ filePath: () => file, scopeKey: () => 'owner-1' });
    const ok = () => {};

    expect(store.read('anthropic').shareReservePercent).toBeNull();

    await store.set('anthropic', null, undefined, ok, undefined, ok, 15);
    expect(store.read('anthropic').shareReservePercent).toBe(15);

    await store.set('anthropic', null, undefined, ok, undefined, ok, 0);
    expect(store.read('anthropic').shareReservePercent).toBe(0);

    await store.set('anthropic', null, undefined, ok, undefined, ok, null);
    expect(store.read('anthropic').shareReservePercent).toBeNull();
    expect(JSON.parse(fs.readFileSync(file, 'utf8'))).toEqual({ providers: {} });

    await expect(store.set('anthropic', null, 'member-1', ok, undefined, ok, 10)).rejects.toThrow(/Invalid share quota reserve/);
  });

  it('flags invalid persisted shareReservePercent as unreadable and clears on rewrite', async () => {
    const dir = createTempDir();
    const file = path.join(dir, 'remote-model-access.json');
    fs.writeFileSync(file, JSON.stringify({
      providers: {
        anthropic: { members: {}, shareReservePercent: 150 },
      },
    }));
    const store = createRemoteModelAccessStore({ filePath: () => file, scopeKey: () => 'owner-1' });
    expect(store.read('anthropic').shareReservePercentUnreadable).toBe(true);
    expect(store.read('anthropic').shareReservePercent).toBeNull();

    await store.set('anthropic', null, undefined, () => {}, undefined, () => {}, 10);
    expect(store.read('anthropic').shareReservePercentUnreadable).toBeUndefined();
    expect(store.read('anthropic').shareReservePercent).toBe(10);
  });
});

describe('providerShareModelAccessCore shareReservePercent commands', () => {
  it('returns and updates shareReservePercent for subscription providers and plugin engines', async () => {
    const dir = createTempDir();
    const file = path.join(dir, 'remote-model-access.json');
    const store = createRemoteModelAccessStore({ filePath: () => file, scopeKey: () => 'owner-1' });
    const afterSaved = vi.fn(async () => {});
    const claudeProvider = {
      id: 'anthropic',
      name: 'Claude',
      auth: { method: 'oauth' },
      models: { 'claude-code': [{ id: 'claude-opus-4-7', name: 'Claude Opus' }] },
    } as unknown as ProviderView;
    const agyId = pluginEngineProviderId('antigravity:antigravity');
    const ports = {
      captureOwner: () => () => {},
      pluginEngine: (id: string) => id === agyId
        ? { name: 'Antigravity', ghostId: 'antigravity', models: [{ id: 'gemini-3-pro', displayName: 'Gemini 3 Pro' }] }
        : undefined,
      shareLabel: () => undefined,
      listProviders: async () => [claudeProvider],
      read: (providerId: string, memberId?: string) => store.read(providerId, memberId),
      readInheritedReserve: () => 5,
      save: (providerId: string, models: string[] | null, memberId: string | undefined, assertScope: () => void,
        memberBudget: null | undefined, assertOwner: () => void, shareReservePercent?: number | null) =>
        store.set(providerId, models, memberId, assertScope, memberBudget, assertOwner, shareReservePercent),
      afterSaved,
    };

    const initial = await executeProviderShareModelAccessCommand(
      parseProviderShareModelAccessCommand({ action: 'get-model-access', providerId: 'anthropic' }),
      ports,
      () => {},
    );
    expect(initial.shareReserveSupported).toBe(true);
    expect(initial.shareReservePercent).toBeNull();
    expect(initial.shareReserveAction).toBe('block');
    expect(initial.inheritedReservePercent).toBe(5);

    const updated = await executeProviderShareModelAccessCommand(
      parseProviderShareModelAccessCommand({ action: 'set-model-access', providerId: 'anthropic', models: null, shareReservePercent: 20 }),
      ports,
      () => {},
    );
    expect(updated.shareReservePercent).toBe(20);
    expect(afterSaved).toHaveBeenCalledTimes(1);

    const pluginView = await executeProviderShareModelAccessCommand(
      parseProviderShareModelAccessCommand({ action: 'set-model-access', providerId: agyId, models: null, shareReservePercent: 15 }),
      ports,
      () => {},
    );
    expect(pluginView.shareReserveSupported).toBe(true);
    expect(pluginView.shareReservePercent).toBe(15);
    expect(pluginView.inheritedReservePercent).toBe(5);
  });
});

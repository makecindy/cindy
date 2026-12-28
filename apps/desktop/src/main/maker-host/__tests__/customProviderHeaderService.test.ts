import { describe, expect, it, vi } from 'vitest';
import type { AgentKind, CustomProviderConfig } from '@cindy/model-providers';

import { createCustomProviderHeaderService } from '../customProviderHeaderService.js';
import { UNRECOVERABLE_PROVIDER_CREDENTIAL } from '../../secrets/providerCredentialState.js';

function makeProvider(
  id: string,
  runtimes: CustomProviderConfig['runtimes'],
): CustomProviderConfig {
  return {
    id,
    name: id,
    auth: { method: 'apiKey' },
    runtimes,
  };
}

describe('customProviderHeaderService per-provider legacy migration isolation', () => {
  it('isolates a provider whose legacy header encryption fails without dropping Ollama or healthy providers', async () => {
    const storedRows: CustomProviderConfig[] = [
      makeProvider('ollama', {
        pi: { baseUrl: 'http://127.0.0.1:11434', models: [] },
      }),
      makeProvider('legacy-broken', {
        pi: {
          baseUrl: 'https://legacy.example.invalid/v1',
          models: [],
          headers: { Authorization: 'Bearer invalid-legacy-secret' },
        },
        codex: {
          baseUrl: 'https://legacy.example.invalid/codex',
          models: [],
        },
      }),
      makeProvider('healthy-custom', {
        pi: { baseUrl: 'https://healthy.example.invalid/v1', models: [] },
      }),
    ];
    const secureHeaders = new Map<string, Record<string, string>>([
      ['healthy-custom:pi', { 'X-Healthy': 'invalid-healthy-header' }],
    ]);
    let encryptionAvailable = false;
    const updateCustomProvider = vi.fn(async (id: string, next: CustomProviderConfig) => {
      const idx = storedRows.findIndex((row) => row.id === id);
      if (idx === -1) return null;
      storedRows[idx] = structuredClone(next);
      return structuredClone(next);
    });

    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: (id, agent) =>
        secureHeaders.has(`${id}:${agent}`) ? { ...secureHeaders.get(`${id}:${agent}`)! } : null,
      removeCustomProviderHeaders: (id, agent) => {
        secureHeaders.delete(`${id}:${agent}`);
        return { success: true };
      },
      storeCustomProviderHeaders: (id, agent, value) => {
        if (!encryptionAvailable) return false;
        secureHeaders.set(`${id}:${agent}`, { ...value });
        return true;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider,
      getCurrentDbClientUserId: () => 'owner-1',
    });

    const first = await service.listCustomProvidersWithSecureHeaders();
    expect(first.map((provider) => provider.id)).toEqual(['ollama', 'legacy-broken', 'healthy-custom']);
    expect(first[0]?.runtimes.pi).toEqual({ baseUrl: 'http://127.0.0.1:11434', models: [] });
    expect(first[1]?.runtimes.pi).toEqual({
      baseUrl: 'https://legacy.example.invalid/v1',
      models: [],
      headersState: 'unknown',
    });
    expect(first[1]?.runtimes.pi?.headers).toBeUndefined();
    expect(first[1]?.runtimes.codex?.headersState).toBeUndefined();
    expect(first[2]?.runtimes.pi).toEqual({
      baseUrl: 'https://healthy.example.invalid/v1',
      models: [],
      headers: { 'X-Healthy': 'invalid-healthy-header' },
      headersState: 'configured',
    });
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(storedRows[1]?.runtimes.pi?.headers).toEqual({
      Authorization: 'Bearer invalid-legacy-secret',
    });

    encryptionAvailable = true;
    const recovered = await service.listCustomProvidersWithSecureHeaders();
    expect(updateCustomProvider).toHaveBeenCalledTimes(1);
    expect(recovered[1]?.runtimes.pi).toEqual({
      baseUrl: 'https://legacy.example.invalid/v1',
      models: [],
      headers: { Authorization: 'Bearer invalid-legacy-secret' },
      headersState: 'configured',
    });
    expect(storedRows[1]?.runtimes.pi?.headers).toBeUndefined();
  });

  it('rolls back earlier agent writes when a second agent fails with an unrecoverable existing credential and isolates only that provider', async () => {
    const storedRows: CustomProviderConfig[] = [
      makeProvider('multi-agent-legacy', {
        'claude-code': {
          baseUrl: 'https://multi.example.invalid/claude',
          models: [],
          headers: { 'X-Claude': 'invalid-claude-secret' },
        },
        pi: {
          baseUrl: 'https://multi.example.invalid/pi',
          models: [],
          headers: { 'X-Pi': 'invalid-pi-secret' },
        },
      }),
      makeProvider('ollama', {
        pi: { baseUrl: 'http://127.0.0.1:11434', models: [] },
      }),
    ];
    const secureHeaders = new Map<string, Record<string, string>>();
    const updateCustomProvider = vi.fn(async () => null);

    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: (id, agent) => {
        if (id === 'multi-agent-legacy' && agent === 'pi') {
          return UNRECOVERABLE_PROVIDER_CREDENTIAL;
        }
        return secureHeaders.has(`${id}:${agent}`) ? { ...secureHeaders.get(`${id}:${agent}`)! } : null;
      },
      removeCustomProviderHeaders: (id, agent) => {
        secureHeaders.delete(`${id}:${agent}`);
        return { success: true };
      },
      storeCustomProviderHeaders: (id, agent, value) => {
        secureHeaders.set(`${id}:${agent}`, { ...value });
        return true;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider,
      getCurrentDbClientUserId: () => 'owner-1',
    });

    const listed = await service.listCustomProvidersWithSecureHeaders();
    expect(listed.map((provider) => provider.id)).toEqual(['multi-agent-legacy', 'ollama']);
    expect(listed[0]?.runtimes['claude-code']?.headersState).toBe('unknown');
    expect(listed[0]?.runtimes['claude-code']?.headers).toBeUndefined();
    expect(listed[0]?.runtimes.pi?.headersState).toBe('unknown');
    expect(listed[0]?.runtimes.pi?.headers).toBeUndefined();
    expect(secureHeaders.has('multi-agent-legacy:claude-code')).toBe(false);
    expect(updateCustomProvider).not.toHaveBeenCalled();
    expect(storedRows[0]?.runtimes['claude-code']?.headers).toEqual({
      'X-Claude': 'invalid-claude-secret',
    });
    expect(storedRows[0]?.runtimes.pi?.headers).toEqual({ 'X-Pi': 'invalid-pi-secret' });
  });

  it('still rejects the list when the active owner changes during migration', async () => {
    let owner: string | null = 'owner-1';
    const storedRows: CustomProviderConfig[] = [
      makeProvider('legacy', {
        pi: {
          baseUrl: 'https://legacy.example.invalid/v1',
          models: [],
          headers: { Authorization: 'Bearer invalid-secret' },
        },
      }),
    ];
    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: () => null,
      removeCustomProviderHeaders: () => ({ success: true }),
      storeCustomProviderHeaders: () => {
        owner = 'owner-2';
        return false;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider: async (_id: string, next: CustomProviderConfig) => next,
      getCurrentDbClientUserId: () => owner,
    });

    await expect(service.listCustomProvidersWithSecureHeaders()).rejects.toThrow();
  });

  it('propagates non-credential update errors without silently swallowing database scrub failures', async () => {
    const storedRows: CustomProviderConfig[] = [
      makeProvider('legacy', {
        pi: {
          baseUrl: 'https://legacy.example.invalid/v1',
          models: [],
          headers: { Authorization: 'Bearer invalid-secret' },
        },
      }),
    ];
    const secureHeaders = new Map<AgentKind, Record<string, string>>();
    const service = createCustomProviderHeaderService({
      readCustomProviderHeadersForMutation: (_id, agent) =>
        secureHeaders.get(agent as AgentKind) ?? null,
      removeCustomProviderHeaders: (_id, agent) => {
        secureHeaders.delete(agent as AgentKind);
        return { success: true };
      },
      storeCustomProviderHeaders: (_id, agent, value) => {
        secureHeaders.set(agent as AgentKind, { ...value });
        return true;
      },
      listCustomProviders: async () => storedRows.map((row) => structuredClone(row)),
      updateCustomProvider: async () => {
        throw new Error('transient scrub failure');
      },
      getCurrentDbClientUserId: () => 'owner-1',
    });

    await expect(service.listCustomProvidersWithSecureHeaders()).rejects.toThrow(
      'transient scrub failure',
    );
    expect(secureHeaders.has('pi')).toBe(false);
  });
});

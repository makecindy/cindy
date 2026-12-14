import { describe, expect, it, vi } from 'vitest';
import { GHOST_MODEL_PROBE_SERVER, GHOST_MODEL_PROBE_TOOL } from '@cindy/plugin-protocol';
import { runDesktopModelProbe } from '../modelProbeSlot.js';
import { handlePluginHostToolRequest, type PluginHostToolGhost, type PluginHostToolPorts } from '../hostToolSlot.js';

function makeGhost(overrides: Partial<PluginHostToolGhost> = {}): PluginHostToolGhost {
  return {
    dir: '/plugins/model-connection-test',
    enabled: true,
    approval: {
      state: 'approved',
      revision: 'rev-1',
    },
    manifest: {
      schemaVersion: 3,
      id: 'model-connection-test',
      name: 'Model Connection Test',
      version: '0.1.0',
      description: 'Test models',
      entry: 'main.js',
      agent: { tasks: true },
    } as PluginHostToolGhost['manifest'],
    taskCapabilityApproved: true,
    ...overrides,
  };
}

function makePorts(overrides: Partial<PluginHostToolPorts> = {}): PluginHostToolPorts {
  return {
    getGhost: () => makeGhost(),
    owner: () => ({ dataOwnerId: 'owner-1', ownerGeneration: 1 }),
    createRuntime: () => null,
    getModelProbeSignal: () => new AbortController().signal,
    modelProbe: vi.fn(async () => ({ ok: true, supported: true, latencyMs: 245 })),
    ...overrides,
  };
}

function parseText(result: { content: readonly { type: string; text?: string }[] }) {
  return JSON.parse(result.content[0]?.text ?? '{}') as Record<string, unknown>;
}

describe('runDesktopModelProbe', () => {
  it('returns unsupported without calling testConnection for non-custom providers', async () => {
    const testConnection = vi.fn();
    const result = await runDesktopModelProbe(
      { providerId: 'openai', modelId: 'gpt-5.4', agent: 'codex' },
      { isCustomProvider: () => false, testConnection },
    );
    expect(result).toEqual({
      ok: false,
      supported: false,
      latencyMs: 0,
      code: 'UNSUPPORTED_PROVIDER',
    });
    expect(testConnection).not.toHaveBeenCalled();
  });

  it('forwards modelId to saved connection probe for custom providers', async () => {
    const testConnection = vi.fn(async () => ({
      ok: false,
      code: 'MODEL_NOT_FOUND' as const,
      status: 404,
      latencyMs: 312.6,
      detail: 'upstream https://private.invalid/v1',
      retryAt: 123,
      modelId: 'kimi-k2.6',
    }));
    const result = await runDesktopModelProbe(
      { providerId: 'api-tokenrhythm', modelId: 'kimi-k2.6', agent: 'pi' },
      { isCustomProvider: (id) => id === 'api-tokenrhythm', testConnection },
    );
    expect(testConnection).toHaveBeenCalledWith(
      { kind: 'saved', providerId: 'api-tokenrhythm', agent: 'pi', modelId: 'kimi-k2.6', requireGeneration: true },
      undefined,
    );
    expect(result).toEqual({
      ok: false,
      supported: true,
      latencyMs: 313,
      code: 'MODEL_NOT_FOUND',
      status: 404,
    });
  });

  it('rejects when session boundary is pending or provider config is mutating', async () => {
    const testConnection = vi.fn();
    await expect(
      runDesktopModelProbe(
        { providerId: 'api-tokenrhythm', modelId: 'minimax-m2.7', agent: 'pi' },
        {
          assertSessionActive: () => {
            throw new Error('PERMISSION_DENIED');
          },
          isCustomProvider: () => true,
          testConnection,
        },
      ),
    ).rejects.toThrow('PERMISSION_DENIED');

    await expect(
      runDesktopModelProbe(
        { providerId: 'api-tokenrhythm', modelId: 'minimax-m2.7', agent: 'pi' },
        {
          isProviderMutating: () => true,
          isCustomProvider: () => true,
          testConnection,
        },
      ),
    ).rejects.toThrow('PROVIDER_CONFIG_MUTATING');
    expect(testConnection).not.toHaveBeenCalled();
  });
});

describe('handlePluginHostToolRequest model-probe server', () => {
  const payload = {
    type: 'host-tool-request',
    callId: 'probe-1',
    server: GHOST_MODEL_PROBE_SERVER,
    tool: GHOST_MODEL_PROBE_TOOL,
    args: { providerId: 'api-tokenrhythm', modelId: 'minimax-m2.7', agent: 'pi' },
  };

  it('allows approved plugins with agent.tasks and returns sanitized probe result', async () => {
    const ports = makePorts();
    const result = await handlePluginHostToolRequest('model-connection-test', payload, () => true, ports);
    expect(result).not.toHaveProperty('isError', true);
    expect(parseText(result)).toEqual({ ok: true, supported: true, latencyMs: 245 });
  });

  it('rejects a missing or expired parent call before starting diagnostics', async () => {
    const ports = makePorts({ getModelProbeSignal: () => null });
    for (const callId of [undefined, 'expired']) {
      const result = await handlePluginHostToolRequest('model-connection-test', { ...payload, callId }, () => true, ports);
      expect(result).toHaveProperty('isError', true);
    }
    expect(ports.modelProbe).not.toHaveBeenCalled();
  });

  it('rejects plugins without taskCapabilityApproved', async () => {
    const ports = makePorts({
      getGhost: () => makeGhost({ taskCapabilityApproved: undefined }),
    });
    const result = await handlePluginHostToolRequest('model-connection-test', payload, () => true, ports);
    expect(result).toHaveProperty('isError', true);
    expect(parseText(result)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });

  it('rejects late results if plugin approval is revoked during probe', async () => {
    let active = true;
    const ports = makePorts({
      getGhost: () => (active ? makeGhost() : makeGhost({ enabled: false })),
      modelProbe: async () => {
        active = false;
        return { ok: true, supported: true, latencyMs: 120 };
      },
    });
    const result = await handlePluginHostToolRequest('model-connection-test', payload, () => true, ports);
    expect(result).toHaveProperty('isError', true);
    expect(parseText(result)).toMatchObject({ ok: false, errorCode: 'PERMISSION_DENIED' });
  });
});

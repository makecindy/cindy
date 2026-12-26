import { describe, expect, it, vi } from 'vitest';
import { DEVICE_REMOTE_SETTINGS_VERSION } from '@cindy/device-link';
import { createDeviceRemoteSettingsHandler, type DeviceRemoteSettingsPorts } from '../deviceLinkRuntime.js';

const MOCK_CORE_RESULT = {
  ok: true as const,
  entries: [
    {
      domain: 'newTaskDefaults' as const,
      result: {
        ok: true as const,
        settings: {
          domain: 'newTaskDefaults' as const,
          status: 'unavailable' as const,
          revision: null,
        },
      },
    },
  ],
  remainingDomains: [],
};

const MOCK_MANAGE_RESULT = {
  kind: 'page' as const,
  section: 'providers' as const,
  items: [],
};

function createSetup() {
  let owner: { dataOwnerId: string; ownerGeneration: number } | null = {
    dataOwnerId: 'user-1',
    ownerGeneration: 7,
  };
  const executeCore = vi.fn<DeviceRemoteSettingsPorts['executeCore']>(async () => MOCK_CORE_RESULT);
  const executeManage = vi.fn<NonNullable<DeviceRemoteSettingsPorts['executeManage']>>(async () => MOCK_MANAGE_RESULT);

  const handler = createDeviceRemoteSettingsHandler({
    runtimeId: 'rt-desktop-1',
    runtimeKind: 'desktop',
    domains: ['providers', 'im'],
    managementV1: true,
    cpuCores: () => 8,
    currentOwner: () => owner,
    deviceAccessEpoch: () => 'captured-epoch',
    assertOwner: (expected) => {
      if (!owner || owner.dataOwnerId !== expected.dataOwnerId || owner.ownerGeneration !== expected.ownerGeneration) {
        throw new Error('SETTINGS_OWNER_CHANGED');
      }
    },
    executeCore,
    executeManage,
  });

  return {
    handler,
    executeCore,
    executeManage,
    setOwner: (next: { dataOwnerId: string; ownerGeneration: number } | null) => {
      owner = next;
    },
  };
}

describe('createDeviceRemoteSettingsHandler', () => {
  it('returns runtime handshake metadata on open', async () => {
    const ctx = createSetup();
    const reply = await ctx.handler.handle({ op: 'open' }, 'ctrl-mac-1', () => {});
    expect(reply).toEqual({
      version: DEVICE_REMOTE_SETTINGS_VERSION,
      runtimeId: 'rt-desktop-1',
      ownerGeneration: 7,
      domains: ['providers', 'im'],
      managementV1: true,
      resourceCpuCores: 8,
      runtimeKind: 'desktop',
    });
  });

  it('routes readBatch/update commands to core and manage commands to management runtime', async () => {
    const ctx = createSetup();
    const readCommand = { kind: 'readBatch', domains: ['newTaskDefaults'] };
    await expect(
      ctx.handler.handle({ op: 'command', command: readCommand }, 'ctrl-mac-1', () => {}),
    ).resolves.toEqual(MOCK_CORE_RESULT);
    expect(ctx.executeCore).toHaveBeenCalledTimes(1);

    const manageCommand = {
      kind: 'manage',
      command: { operation: 'list', section: 'providers' },
    };
    await expect(
      ctx.handler.handle({ op: 'command', command: manageCommand }, 'ctrl-mac-1', () => {}),
    ).resolves.toEqual({ ok: true, management: MOCK_MANAGE_RESULT });
    expect(ctx.executeManage).toHaveBeenCalledTimes(1);
    expect(ctx.executeManage.mock.calls[0]?.[0]).toBe('ctrl-mac-1');
  });

  it('rejects CIS-only channel and desktop commands on the Device Link path', async () => {
    const ctx = createSetup();
    await expect(
      ctx.handler.handle(
        { op: 'command', command: { kind: 'channel', channel: 'cloud:im-settings:v1', args: [] } },
        'ctrl-1',
        () => {},
      ),
    ).resolves.toEqual({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
    await expect(
      ctx.handler.handle(
        { op: 'command', command: { kind: 'desktop', request: { action: 'status' } } },
        'ctrl-1',
        () => {},
      ),
    ).resolves.toEqual({ ok: false, code: 'UNSUPPORTED_CAPABILITY' });
    expect(ctx.executeCore).not.toHaveBeenCalled();
    expect(ctx.executeManage).not.toHaveBeenCalled();
  });

  it('enforces access revocation and owner scope changes before executing', async () => {
    const ctx = createSetup();
    await expect(
      ctx.handler.handle({ op: 'open' }, 'ctrl-revoked', () => {
        throw new Error('ACCESS_REVOKED');
      }),
    ).rejects.toThrow('ACCESS_REVOKED');

    ctx.setOwner(null);
    await expect(ctx.handler.handle({ op: 'open' }, 'ctrl-1', () => {})).rejects.toThrow(
      '[CLOUD_SETTINGS_SCOPE_CHANGED]',
    );
  });

  it('passes the authenticated device and ingress epoch to personalization writes', async () => {
    const ctx = createSetup();
    await ctx.handler.handle({ op: 'command', command: { kind: 'update', change: {
      domain: 'personalization', operationId: '287cb9b4-53cb-492c-a69f-a4130a231051', expectedRevision: 'rev', set: { userPrompt: 'new' },
    } } }, 'ctrl-mac-1', Object.assign(() => {}, { deviceAccessEpoch: 'captured-epoch' }));
    expect(ctx.executeCore.mock.calls[0]?.[0].remotePersonalizationAuthority).toEqual({ controller: 'ctrl-mac-1', epoch: 'captured-epoch' });
  });

  it('rejects malformed requests', async () => {
    const ctx = createSetup();
    await expect(ctx.handler.handle({ op: 'bad' }, 'ctrl-1', () => {})).rejects.toThrow(
      '[CLOUD_SETTINGS_INVALID_RESPONSE]',
    );
    await expect(
      ctx.handler.handle({ op: 'command', command: { kind: 'not-a-command' } }, 'ctrl-1', () => {}),
    ).resolves.toEqual({ ok: false, code: 'INVALID_PARAMS' });
  });
});

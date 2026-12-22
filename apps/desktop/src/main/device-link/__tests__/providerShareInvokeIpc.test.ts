import { DeviceLinkError, providerShareHostPeer, type InvokeResultPayload } from '@cindy/device-link';
import { beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: { getAppPath: () => '/tmp/cindy-share-ipc-test/app', getPath: () => '/tmp/cindy-share-ipc-test', getVersion: () => '0.0.0-test' },
  ipcMain: { handle: vi.fn() },
  powerSaveBlocker: { start: () => 0, stop: () => {}, isStarted: () => false },
  nativeImage: { createFromPath: () => ({ isEmpty: () => true }) },
}));
const warn = vi.hoisted(() => vi.fn());
vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), debug: vi.fn(), warn, error: vi.fn() }),
}));
vi.mock('../../clientEndpointsService.js', async (original) => ({
  ...(await original<typeof import('../../clientEndpointsService.js')>()),
  getClientEndpoint: () => 'https://fixture.invalid',
}));
const account = vi.hoisted(() => ({ owner: 'fixture-member', epoch: 1 }));
vi.mock('../../appSessionState.js', async (original) => ({
  ...(await original<typeof import('../../appSessionState.js')>()),
  activeOwnerScopeKey: () => account.owner,
}));
const resolveShare = vi.hoisted(() => vi.fn(async () => 'host-peer'));
const noteFailure = vi.hoisted(() => vi.fn());
const crossRegion = vi.hoisted(() => ({ enabled: false, invoke: vi.fn() }));
vi.mock('../providerShareGuest.js', async (importOriginal) => ({
  ...(await importOriginal<typeof import('../providerShareGuest.js')>()),
  resolveRemoteAgentTargetWhenReady: resolveShare,
  getReceivedShares: () => [{ shareId: 's1', hostDeviceId: 'fixture-host', status: 'active', hostOnline: true }],
  providerShareAccessEpoch: () => account.epoch,
  noteProviderShareAccessFailure: noteFailure,
}));
vi.mock('../providerShareCrossRegion.js', () => ({
  isCrossRegionProviderShareTarget: () => crossRegion.enabled,
  crossRegionInvoke: crossRegion.invoke,
}));

import { handleProviderShareInvoke } from '../ipc';
import { invalidateProviderMetadataContinuity, invokeProviderMetadataContinuity } from '../providerMetadataContinuity';

const invoke = vi.fn();
const deps = { invoke } as unknown as Parameters<typeof handleProviderShareInvoke>[0];

beforeEach(() => {
  account.owner = 'fixture-member';
  account.epoch = 1;
  resolveShare.mockReset().mockResolvedValue('host-peer');
  invoke.mockReset();
  noteFailure.mockReset();
  crossRegion.enabled = false;
  crossRegion.invoke.mockReset();
});

describe('provider share renderer reads', () => {
  it('keeps a confirmed removal on Pi send-gate reads without contacting the owner again', async () => {
    invoke.mockResolvedValue({ ok: true, result: { binaryReady: true } });
    const probe = () => handleProviderShareInvoke(deps, 'share:s1', 'maker:agent:status', ['pi']);
    await expect(probe()).resolves.toEqual({ binaryReady: true });
    resolveShare.mockRejectedValue(new Error('[REMOTE_AGENT_SHARE_REMOVED] share removed'));
    await expect(probe()).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:provider:list', [])).rejects.toThrow('REMOTE_AGENT_SHARE_REMOVED');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('passes the picker and send-gate reads to the owner computer only', async () => {
    invoke.mockResolvedValue({ ok: true, result: ['claude-code'] });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:list-available-agents', [])).resolves.toEqual(['claude-code']);
    invoke.mockResolvedValue({ ok: true, result: { availableModels: [] } });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:get-capabilities', ['claude-code']))
      .resolves.toEqual({ availableModels: [] });
    expect(invoke).toHaveBeenLastCalledWith('host-peer', 'maker:get-capabilities', ['claude-code']);
    invoke.mockResolvedValue({ ok: true, result: [] });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:list-plugin-engines', [])).resolves.toEqual([]);
    invoke.mockResolvedValue({ ok: true, result: null });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:refresh-plugin-engines', [])).resolves.toBeNull();
    for (const channel of ['local-db:sessions:list', 'maker:model-favorites:get', undefined]) {
      await expect(handleProviderShareInvoke(deps, 'share:s1', channel, [])).rejects.toThrow(/DEVICE_LINK_CHANNEL_NOT_ALLOWED/);
    }
  });

  it.each([
    ['maker:provider:list', { providers: [{ id: 'fixture-provider' }] }],
    ['maker:get-capabilities', { availableModels: [{ id: 'fixture-model' }] }],
  ] as const)('resolves the active share again for an interrupted %s read', async (channel, catalog) => {
    const share = { host: 'host-peer', status: 'active', hostOnline: true, member: account.owner };
    const request = vi.fn(async (): Promise<InvokeResultPayload> => {
      if (account.owner !== share.member || share.status !== 'active' || !share.hostOnline) {
        return { ok: false as const, error: { code: 'ACCESS_REVOKED' as const, message: 'Membership unavailable' } };
      }
      return { ok: true as const, result: catalog };
    });
    request.mockImplementationOnce(async () => {
      invalidateProviderMetadataContinuity(share.host);
      return { ok: true, result: { obsolete: true } };
    });
    const invokeProviderShareHost = (target: string, name: string, args: unknown[]) =>
      invokeProviderMetadataContinuity(target, name, args, request);
    await expect(handleProviderShareInvoke({ invoke, invokeProviderShareHost }, 'share:s1', channel, [])).resolves.toMatchObject(catalog);
    expect(resolveShare).toHaveBeenCalledTimes(2);
    expect(request).toHaveBeenCalledTimes(2);
  });

  it.each(['account', 'revocation'])('ends an interrupted read on %s change', async boundary => {
    invoke.mockImplementationOnce(async () => {
      if (boundary === 'account') account.owner = 'other-member';
      else account.epoch++;
      throw new Error('Metadata scope changed');
    });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:provider:list', [])).rejects.toThrow('Metadata scope changed');
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('honors the host denying the replacement read', async () => {
    invoke.mockRejectedValueOnce(new Error('Metadata scope changed'))
      .mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'Membership unavailable' } });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:provider:list', [])).rejects.toThrow('REMOTE_AGENT_SHARE_UNAVAILABLE');
    expect(noteFailure).toHaveBeenCalledWith('s1');
  });

  it('preserves the sanitized host refusal after membership retirement', async () => {
    const { PROVIDER_SHARE_UNAVAILABLE_MESSAGE } = await import('../providerShareGuest.js');
    const { providerShareHostInvoke } = await import('../index');
    resolveShare.mockResolvedValue(providerShareHostPeer('s1', 'fixture-host'));
    crossRegion.enabled = true;
    crossRegion.invoke.mockRejectedValueOnce(new Error('Metadata scope changed'))
      .mockResolvedValueOnce({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'Membership unavailable' } });
    noteFailure.mockImplementation((shareId?: string) => { if (shareId) account.epoch++; });
    await expect(handleProviderShareInvoke({ invoke, invokeProviderShareHost: providerShareHostInvoke }, 'share:s1',
      'maker:provider:list', [])).rejects.toThrow(PROVIDER_SHARE_UNAVAILABLE_MESSAGE);
    expect(account.epoch).toBe(2);
    expect(crossRegion.invoke).toHaveBeenCalledTimes(2);
  });

  it('stops before the replacement read when the captured link has closed', async () => {
    const closed = new Error('Remote task link changed');
    const captureRemoteControlTargetAccess = () => () => { throw closed; };
    invoke.mockRejectedValueOnce(new Error('Metadata scope changed'));
    await expect(handleProviderShareInvoke({ invoke, captureRemoteControlTargetAccess }, 'share:s1', 'maker:provider:list', [])).rejects.toBe(closed);
    expect(invoke).toHaveBeenCalledTimes(1);
  });

  it('stops after one replacement read', async () => {
    invoke.mockRejectedValue(new Error('Metadata scope changed'));
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:provider:list', [])).rejects.toThrow('Metadata scope changed');
    expect(invoke).toHaveBeenCalledTimes(2);
  });

  it('keeps only whether the agent is installed from the owner readiness', async () => {
    invoke.mockResolvedValue({ ok: true, result: { binaryReady: true, authReady: true, binaryPath: '/Users/alice/bin', identity: 'alice@corp.com' } });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:agent:status', ['codex'])).resolves.toEqual({ binaryReady: true });
  });

  it.each([false, true])('uses the background share adapter across regions (%s)', async differentRegion => {
    crossRegion.enabled = differentRegion;
    const hostInvoke = vi.fn(async () => ({ ok: true as const, result: { providers: [] } }));
    await expect(handleProviderShareInvoke({ invoke, invokeProviderShareHost: hostInvoke }, 'share:s1', 'maker:provider:list', [{ capabilities: [] }]))
      .resolves.toEqual({ providers: [] });
    expect(hostInvoke).toHaveBeenCalledWith('host-peer', 'maker:provider:list', [{ capabilities: [] }]);
    expect(invoke).not.toHaveBeenCalled();
    expect(crossRegion.invoke).not.toHaveBeenCalled();
  });

  it('logs why a read failed, once a minute per error', async () => {
    warn.mockClear();
    invoke.mockResolvedValue({ ok: false, error: { code: 'DEVICE_OFFLINE', message: 'peer offline' } });
    for (let i = 0; i < 2; i++) {
      await expect(handleProviderShareInvoke(deps, 'share:s9', 'maker:provider:list', [])).rejects.toThrow();
    }
    const lines = warn.mock.calls.map(([line]) => String(line)).filter((line) => line.startsWith('provider share read failed'));
    expect(lines).toEqual(['provider share read failed: maker:provider:list on share:s9: DEVICE_OFFLINE peer offline']);
  });

  it('scrubs the owner identity from the provider list', async () => {
    invoke.mockResolvedValue({ ok: true, result: { providers: [{ id: 'openai', name: 'OpenAI · alice@corp.com', openAiAccount: { identity: 'alice@corp.com' } }] } });
    const result = await handleProviderShareInvoke(deps, 'share:s1', 'maker:provider:list', []);
    expect(JSON.stringify(result)).not.toContain('alice');
  });

  it('turns a refusal by the owner computer into the share-specific reason', async () => {
    invoke.mockResolvedValue({ ok: false, error: { code: 'ACCESS_REVOKED', message: 'no' } });
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:get-capabilities', ['pi'])).rejects.toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
    invoke.mockRejectedValue(new DeviceLinkError('REMOTE_DISABLED', 'remote control disabled'));
    await expect(handleProviderShareInvoke(deps, 'share:s1', 'maker:provider:list', [])).rejects.toThrow(/REMOTE_AGENT_SHARE_UNAVAILABLE/);
    expect(noteFailure).toHaveBeenCalledTimes(2);
  });
});

import { describe, expect, it, vi } from 'vitest';
import { DL_SESSION_REFERENCE_CAPABILITY_CHANNEL } from '@cindy/device-link';

import { handleInvoke, type DeviceLinkIpcDeps } from '../ipc.js';

function depsForInvoke(
  invoke: DeviceLinkIpcDeps['invoke'],
  rewrite = vi.fn(async (_channel: string, args: unknown[]) => args),
  rewriteMedia?: DeviceLinkIpcDeps['rewriteOutboundMedia'],
): DeviceLinkIpcDeps {
  return {
    getState: () => ({ disabledControlDeviceIds: [] }) as never,
    invoke,
    rewriteOutboundSessionReferences: rewrite,
    ...(rewriteMedia ? { rewriteOutboundMedia: rewriteMedia } : {}),
  } as unknown as DeviceLinkIpcDeps;
}

function queuedWithReference() {
  return {
    text: 'compare cindy://session/source',
    sessionRefs: [{ sessionId: 'source', deviceId: 'source-device' }],
  };
}

describe('device-link target session-reference capability gate', () => {
  it('sends raw link text when an old target cannot consume trusted reference fields', async () => {
    const invoke = vi
      .fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unknown channel' },
      })
      .mockResolvedValueOnce({ ok: true, result: { accepted: true } });
    const rewrite = vi.fn(async (_channel: string, args: unknown[]) => args);

    await expect(
      handleInvoke(depsForInvoke(invoke, rewrite), 'target-device', 'maker:input:enqueue', [
        'target-session',
        queuedWithReference(),
      ]),
    ).resolves.toEqual({ accepted: true });

    expect(invoke).toHaveBeenCalledTimes(2);
    expect(invoke).toHaveBeenNthCalledWith(
      1,
      'target-device',
      DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
      [],
    );
    expect(invoke).toHaveBeenNthCalledWith(
      2,
      'target-device',
      'maker:input:enqueue',
      [
        'target-session',
        { text: 'compare cindy://session/source' },
      ],
    );
    expect(rewrite).toHaveBeenCalledTimes(1);
  });

  it('rewrites before probing a new target and sending the message', async () => {
    const invoke = vi
      .fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValueOnce({ ok: true, result: { supported: true, version: 1 } })
      .mockResolvedValueOnce({ ok: true, result: { accepted: true } });
    const rewrite = vi.fn(async (_channel: string, args: unknown[]) => [
      args[0],
      { ...(args[1] as object), trustedSessionReferenceContexts: [{ sessionId: 'source' }] },
    ]);

    await expect(
      handleInvoke(depsForInvoke(invoke, rewrite), 'target-device', 'maker:input:enqueue', [
        'target-session',
        queuedWithReference(),
      ]),
    ).resolves.toEqual({ accepted: true });

    expect(invoke.mock.calls.map((call) => call[1])).toEqual([
      DL_SESSION_REFERENCE_CAPABILITY_CHANNEL,
      'maker:input:enqueue',
    ]);
    expect(rewrite).toHaveBeenCalledTimes(1);
  });

  it('sends a raw foreign link without probing reference support', async () => {
    const invoke = vi
      .fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValueOnce({ ok: true, result: { accepted: true } });
    const rewrite = vi.fn(async (_channel: string, args: unknown[]) => [
      args[0],
      { ...(args[1] as object), sessionRefs: undefined },
    ]);

    await expect(
      handleInvoke(depsForInvoke(invoke, rewrite), 'target-device', 'maker:input:enqueue', [
        'target-session',
        queuedWithReference(),
      ]),
    ).resolves.toEqual({ accepted: true });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith(
      'target-device',
      'maker:input:enqueue',
      [
        'target-session',
        expect.objectContaining({ text: 'compare cindy://session/source' }),
      ],
    );
  });

  it('accepts newer compatible capability versions', async () => {
    const invoke = vi
      .fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValueOnce({ ok: true, result: { supported: true, version: 2 } })
      .mockResolvedValueOnce({ ok: true, result: { accepted: true } });
    const rewrite = vi.fn(async (_channel: string, args: unknown[]) => args);

    await expect(
      handleInvoke(depsForInvoke(invoke, rewrite), 'target-device', 'maker:input:enqueue', [
        'target-session',
        queuedWithReference(),
      ]),
    ).resolves.toEqual({ accepted: true });
    expect(rewrite).toHaveBeenCalledTimes(1);
  });

  it('does not add a capability roundtrip for ordinary queued messages', async () => {
    const invoke = vi
      .fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValue({ ok: true, result: { accepted: true } });

    await expect(
      handleInvoke(depsForInvoke(invoke), 'target-device', 'maker:input:enqueue', [
        'target-session',
        { text: 'ordinary message' },
      ]),
    ).resolves.toEqual({ accepted: true });

    expect(invoke).toHaveBeenCalledTimes(1);
    expect(invoke).toHaveBeenCalledWith('target-device', 'maker:input:enqueue', [
      'target-session',
      { text: 'ordinary message' },
    ]);
  });

  it('preserves target authorization errors instead of misreporting them as version skew', async () => {
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({
      ok: false,
      error: { code: 'ACCESS_REVOKED', message: 'revoked by target' },
    });

    await expect(
      handleInvoke(depsForInvoke(invoke), 'target-device', 'maker:input:update-text', [
        'target-session',
        'client-1',
        'linked',
        [{ sessionId: 'source' }],
      ]),
    ).rejects.toThrow('[DEVICE_LINK_ACCESS_REVOKED]');
  });

  it('treats a registered-channel startup race as temporarily unavailable', async () => {
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({
      ok: false,
      error: { code: 'IPC_ERROR', message: '[NOT_FOUND] handler not registered yet' },
    });

    await expect(
      handleInvoke(depsForInvoke(invoke), 'target-device', 'maker:input:enqueue', [
        'target-session',
        queuedWithReference(),
      ]),
    ).rejects.toThrow('[SESSION_REFERENCE_UNAVAILABLE]');
  });

  it('rewrites ordinary queue-edit attachments using the target projection', async () => {
    const invoke = vi
      .fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValueOnce({
        ok: true,
        result: {
          sessionId: 'target-session',
          pendingQueue: [{ clientId: 'client-1', files: [{ path: '/target/old.png' }] }],
        },
      })
      .mockResolvedValueOnce({ ok: true, result: { accepted: true } });
    const rewriteMedia = vi.fn(async (
      _channel: string,
      args: unknown[],
      existing?: ReadonlySet<string>,
    ) => {
      expect(existing).toEqual(new Set(['/target/old.png']));
      return args;
    });

    await expect(
      handleInvoke(depsForInvoke(invoke, undefined, rewriteMedia), 'target-device', 'maker:input:update-content', [
        'target-session',
        'client-1',
        { files: [{ path: '/target/old.png' }, { path: '/controller/new.png' }] },
      ]),
    ).resolves.toEqual({ accepted: true });

    expect(invoke).toHaveBeenNthCalledWith(1, 'target-device', 'maker:input:get-projection', ['target-session']);
    expect(invoke).toHaveBeenNthCalledWith(2, 'target-device', 'maker:input:update-content', [
      'target-session',
      'client-1',
      { files: [{ path: '/target/old.png' }, { path: '/controller/new.png' }] },
    ]);
    expect(rewriteMedia).toHaveBeenCalledTimes(1);
  });

  it('keeps the update-content channel error visible for an old target', async () => {
    const invoke = vi
      .fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValueOnce({
        ok: false,
        error: { code: 'CHANNEL_NOT_ALLOWED', message: 'projection unavailable' },
      });
    const rewriteMedia = vi.fn(async (_channel: string, args: unknown[]) => args);

    await expect(
      handleInvoke(depsForInvoke(invoke, undefined, rewriteMedia), 'target-device', 'maker:input:update-content', [
        'target-session',
        'client-1',
        { files: [{ path: '/controller/new.png' }] },
      ]),
    ).rejects.toMatchObject({ code: 'DEVICE_LINK_CHANNEL_NOT_ALLOWED' });
    expect(rewriteMedia).not.toHaveBeenCalled();
    expect(invoke).toHaveBeenCalledTimes(1);
  });
});

// Unit: exercise the actual Renderer IPC entry. A wrong receipt ID or a lost
// invoke-result may follow one committed write. An older peer cannot prove it.
describe('remote deletion through Renderer IPC', () => {
  const channel = 'local-db:sessions:patch-meta';
  const statusChannel = 'local-db:sessions:delete-status:v1';
  const request = ['task-a', { status: 'deleted' }];
  const receipt = { ok: true as const, result: { id: 'task-a', status: 'deleted' } };

  it('accepts a direct exact receipt without reading', async () => {
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue(receipt);
    await expect(handleInvoke(depsForInvoke(invoke), 'computer', channel, request)).resolves.toEqual(receipt.result);
    expect(invoke.mock.calls.map(call => call.slice(0, 3))).toEqual([['computer', channel, request]]);
  });

  it.each([true, false])('reads the original target once when the deletion reply is lost (supported=%s)', async supported => {
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>()
      .mockResolvedValueOnce({ ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'reply lost' } })
      .mockResolvedValueOnce(supported ? receipt
        : { ok: false, error: { code: 'CHANNEL_NOT_ALLOWED', message: 'unknown channel' } });
    const answer = handleInvoke(depsForInvoke(invoke), 'computer', channel, request);
    if (supported) await expect(answer).resolves.toEqual(receipt.result);
    else await expect(answer).rejects.toThrow('REMOTE_RESULT_UNKNOWN');
    expect(invoke.mock.calls.map(call => call.slice(0, 3))).toEqual([
      ['computer', channel, request], ['computer', statusChannel, ['task-a']],
    ]);
  });

  it('never reads under a replacement grant after a lost write reply', async () => {
    let laterGrant = false;
    const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockImplementation(async () => {
      laterGrant = true;
      return { ok: false, error: { code: 'INVOKE_TIMEOUT', message: 'write sent before revocation' } };
    });
    const deps = depsForInvoke(invoke);
    deps.captureRemoteControlTargetAccess = () => () => {
      if (laterGrant) throw new Error('Previous control grant ended');
    };
    await expect(handleInvoke(deps, 'computer', channel, request)).rejects.toThrow('REMOTE_RESULT_UNKNOWN');
    expect(invoke).toHaveBeenCalledOnce();
  });
});

// Unit / plugin Host attribution: the generic Renderer bridge can already send
// the GitHub channel. A spoofed pluginId must never reach the target, while
// ordinary association requests keep their existing path.
it('reserves attributed GitHub writes for the Host before remote dispatch', async () => {
  const channel = 'git-context:github-read';
  const args = { action: 'detach', session_id: 'task-a', pr: { repo: 'o/r', number: 1 } };
  const invoke = vi.fn<DeviceLinkIpcDeps['invoke']>().mockResolvedValue({ ok: true, result: { accepted: true } });
  const deps = depsForInvoke(invoke);
  await expect(handleInvoke(deps, 'computer', channel, [{ method: 'manage_plugin_session_prs', args, pluginId: 'forged' }]))
    .rejects.toMatchObject({ code: 'PERMISSION_DENIED' });
  expect(invoke).not.toHaveBeenCalled();
  await expect(handleInvoke(deps, 'computer', channel, [{ method: 'manage_session_prs', args }]))
    .resolves.toEqual({ accepted: true });
});

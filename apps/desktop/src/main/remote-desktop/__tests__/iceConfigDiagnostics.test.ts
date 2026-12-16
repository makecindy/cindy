import { beforeEach, describe, expect, it, vi } from 'vitest';
import type { DesktopIceConfigDiagnostic } from '@cindy/device-link';

const recordTurnDiagnostic = vi.fn();

vi.mock('../../device-link/deviceLinkApi.desktop.js', () => ({ deviceLinkApiFetch: vi.fn() }));
vi.mock('../../log-upload/diagnosticSink', () => ({ recordTurnDiagnostic }));

const { recordIceConfigDiagnostic } = await import('../iceConfig');

function diagnostic(partial: Partial<DesktopIceConfigDiagnostic>): DesktopIceConfigDiagnostic {
  return { outcome: 'configured', elapsedMs: 120, serverCount: 2, ...partial } as DesktopIceConfigDiagnostic;
}

describe('recordIceConfigDiagnostic', () => {
  beforeEach(() => recordTurnDiagnostic.mockClear());

  it('skips successful configurations', () => {
    recordIceConfigDiagnostic('ice-config', diagnostic({ outcome: 'configured' }));
    expect(recordTurnDiagnostic).not.toHaveBeenCalled();
  });

  it('maps timeouts and network failures', () => {
    recordIceConfigDiagnostic('ice-config', diagnostic({ outcome: 'timeout' }));
    recordIceConfigDiagnostic('video-ice-config', diagnostic({ outcome: 'request-failed', status: undefined }));
    expect(recordTurnDiagnostic.mock.calls[0]?.[0]).toMatchObject({ phase: 'ice-config', timeout: true, networkError: false });
    expect(recordTurnDiagnostic.mock.calls[1]?.[0]).toMatchObject({ phase: 'video-ice-config', timeout: false, networkError: true });
  });

  it('maps HTTP, invalid and empty responses', () => {
    recordIceConfigDiagnostic('ice-config', diagnostic({ outcome: 'request-failed', status: 503 }));
    recordIceConfigDiagnostic('ice-config', diagnostic({ outcome: 'invalid' }));
    recordIceConfigDiagnostic('ice-config', diagnostic({ outcome: 'empty', serverCount: 0 }));
    expect(recordTurnDiagnostic.mock.calls[0]?.[0]).toMatchObject({ status: 503, networkError: false });
    expect(recordTurnDiagnostic.mock.calls[1]?.[0]).toMatchObject({ invalidResponse: true });
    expect(recordTurnDiagnostic.mock.calls[2]?.[0]).toMatchObject({ emptyServers: true, serverCount: 0 });
  });

  it('reports server API HTTP rejections as HTTP failures and keeps unreachable servers as network failures', async () => {
    const { deviceLinkApiFetch } = await import('../../device-link/deviceLinkApi.desktop.js');
    const { ServerApiError } = await import('../../serverApiClient');
    const { loadDesktopIceServers } = await import('../iceConfig');
    vi.mocked(deviceLinkApiFetch)
      .mockRejectedValueOnce(new ServerApiError('UNAUTHORIZED', 401, 'Unauthorized'))
      .mockRejectedValueOnce(new ServerApiError('NETWORK_ERROR', 0, 'Network error'));
    await loadDesktopIceServers();
    await loadDesktopIceServers();
    expect(recordTurnDiagnostic.mock.calls.map(([event]) => [event.status, event.networkError])).toEqual([
      [401, false],
      [undefined, true],
    ]);
  });

  it('treats HTTP 404 as STUN-only empty without diagnostic spam and caches it across immediate retries', async () => {
    const { deviceLinkApiFetch } = await import('../../device-link/deviceLinkApi.desktop.js');
    const { ServerApiError } = await import('../../serverApiClient');
    const { loadDesktopIceServers } = await import('../iceConfig');
    vi.mocked(deviceLinkApiFetch).mockClear();
    vi.mocked(deviceLinkApiFetch).mockRejectedValueOnce(new ServerApiError('NOT_FOUND', 404, 'no ICE configuration'));
    const first = await loadDesktopIceServers();
    const second = await loadDesktopIceServers();
    expect(first.every((server) => !server.credential)).toBe(true);
    expect(second.every((server) => !server.credential)).toBe(true);
    expect(deviceLinkApiFetch).toHaveBeenCalledTimes(1);
    expect(recordTurnDiagnostic).not.toHaveBeenCalled();
  });
});

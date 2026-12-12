import { afterEach, describe, expect, it, vi } from 'vitest';

const mocks = vi.hoisted(() => ({
  handlers: new Map<string, (event: object) => unknown>(),
  notifyOnline: vi.fn(),
  dispose: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    getPath: () => '/tmp/cindy-structured-runtime-test',
    getVersion: () => '1.0.0',
    getLocale: () => 'en',
  },
  BrowserWindow: { getAllWindows: () => [] },
  ipcMain: {
    handle: (channel: string, handler: (event: object) => unknown) =>
      mocks.handlers.set(channel, handler),
  },
  net: { isOnline: () => true },
  powerMonitor: { on: vi.fn(), removeListener: vi.fn() },
}));
vi.mock('../../authManager', () => ({
  getAuthState: () => ({}),
  getDeviceId: () => 'test-device',
  onAuthStateChange: () => () => {},
}));
vi.mock('../../lifecycle', () => ({ onQuit: vi.fn() }));
vi.mock('../../logger', () => ({ createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn() }) }));
vi.mock('../../maker-host/outbound-fetch.desktop', () => ({ outboundFetch: vi.fn() }));
vi.mock('../../security/trustedAppRenderer.js', () => ({ assertTrustedAppRendererEvent: vi.fn() }));
vi.mock('../../utils/ipcValidate.js', () => ({
  throwIpcError: (code: string, message: string) => {
    throw new Error(`[${code}] ${message}`);
  },
}));
vi.mock('../diagnosticQueueFile', () => ({ createDiagnosticQueueFileStorage: vi.fn() }));
vi.mock('../diagnosticSink', () => ({ setStructuredDiagnosticRecorder: vi.fn() }));
vi.mock('../structuredDiagnostics', () => ({
  DiagnosticsUnavailableError: class extends Error {},
  STRUCTURED_DIAGNOSTICS_FILE_NAME: 'structured-events.json',
  createStructuredDiagnosticsService: () => ({
    start: vi.fn(async () => {}),
    subscribe: () => () => {},
    notifyOnline: mocks.notifyOnline,
    dispose: mocks.dispose,
  }),
}));

import { disposeDesktopStructuredDiagnostics, initDesktopStructuredDiagnostics } from '../structuredDiagnosticsRuntime';

afterEach(() => {
  disposeDesktopStructuredDiagnostics();
  mocks.handlers.clear();
  mocks.notifyOnline.mockReset();
});

describe('structured diagnostics runtime network trigger', () => {
  it('triggers crash backfill even while structured diagnostics is cooling down', () => {
    mocks.notifyOnline.mockReturnValue(false);
    const onNetworkOnline = vi.fn();
    initDesktopStructuredDiagnostics({
      evaluatePolicy: () => 'off',
      evaluateManualConsent: async () => ({ kind: 'denied', reason: 'not-configured' }),
      resolveTarget: () => null,
      countPendingCrashMarkers: () => 0,
      onNetworkOnline,
    });
    mocks.handlers.get('log-upload:network-online')!({});
    expect(mocks.notifyOnline).toHaveBeenCalledTimes(1);
    expect(onNetworkOnline).toHaveBeenCalledTimes(1);
  });
});

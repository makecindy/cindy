import { createHash } from 'node:crypto';
import { REMOTE_DESKTOP_CHANNEL } from '@cindy/device-link';
import { expect, it, vi } from 'vitest';
import {
  recordSyncDiagnostic,
  setStructuredDiagnosticRecorder,
} from '../../main/log-upload/diagnosticSink';
import {
  DesktopHeartbeatHistory,
  desktopDiagnosticCode,
  desktopDiagnosticId,
  isHostWithoutRemoteDesktop,
} from '../remoteDesktopDiagnostics';

it('correlates renderer diagnostics with Main using a hash instead of the lease', async () => {
  const lease = '8108db5e-7b62-4cf6-9893-a2a477fce6c7';
  expect(await desktopDiagnosticId(lease)).toBe(
    createHash('sha256').update(lease).digest('hex').slice(0, 16),
  );
});

it('keeps snapshots immutable when an in-flight heartbeat settles after disconnect', () => {
  const history = new DesktopHeartbeatHistory();
  const pending = history.add({ requestedAt: 10 });
  const snapshot = history.snapshot();
  pending.settledAt = 20;
  pending.result = 'INVOKE_TIMEOUT';
  expect(snapshot).toEqual([{ requestedAt: 10 }]);
  for (let i = 0; i < 12; i++) history.add({ requestedAt: 30 + i });
  expect(history.snapshot()).toHaveLength(8);
  expect(history.snapshot()[0].requestedAt).toBe(34);
});

it('drops unknown or decorated error text rather than logging user data', () => {
  expect(desktopDiagnosticCode(new Error('DESKTOP_LEASE_EXPIRED'))).toBe('DESKTOP_LEASE_EXPIRED');
  for (const value of [
    'DESKTOP_LEASE_EXPIRED private-text',
    'SECRET_CONTENT',
    new Error('/private/file'),
    { code: 'INVOKE_TIMEOUT' },
  ])
    expect(desktopDiagnosticCode(value)).toBe('UNKNOWN_ERROR');
});

it.each([
  ['[NOT_SUPPORTED] requestRemoteDesktop is not available on this Host', true, 'HOST_NOT_SUPPORTED'],
  ['[NOT_SUPPORTED] requestOther is not available on this Host', false, 'OTHER'],
])('keeps the entry and the diagnostic log agreeing on %s', (refusal, unsupported, code) => {
  const recorder = vi.fn();
  setStructuredDiagnosticRecorder(recorder);
  try {
    recordSyncDiagnostic({
      operation: 'invoke',
      code: 'IPC_ERROR',
      rawError: refusal,
      channel: REMOTE_DESKTOP_CHANNEL,
    });
    expect(isHostWithoutRemoteDesktop(refusal)).toBe(unsupported);
    expect(recorder.mock.calls.map(([event]) => event.meta.code)).toEqual([code]);
  } finally {
    setStructuredDiagnosticRecorder(null);
  }
});

import { afterEach, describe, expect, it, vi } from 'vitest';

import {
  recordMediaUploadDiagnostic,
  recordStructuredDiagnostic,
  recordSyncDiagnostic,
  recordTurnDiagnostic,
  setStructuredDiagnosticRecorder,
} from '../diagnosticSink';

afterEach(() => setStructuredDiagnosticRecorder(null));

describe('diagnosticSink', () => {
  it('is a no-op until a recorder is installed', () => {
    expect(() => recordSyncDiagnostic({ operation: 'invoke', channel: 'x', code: 'TIMEOUT' })).not.toThrow();
    expect(() => recordStructuredDiagnostic({ level: 'warn', category: 'sync-error' })).not.toThrow();
  });

  it('swallows recorder failures', () => {
    setStructuredDiagnosticRecorder(() => {
      throw new Error('queue broken');
    });
    expect(() => recordTurnDiagnostic({ phase: 'turn-credentials', timeout: true })).not.toThrow();
  });

  it('classifies device-link failures without forwarding raw error text', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordSyncDiagnostic({
      operation: 'invoke',
      channel: 'local-db:sessions:list',
      code: 'TIMEOUT',
      rawError: 'timed out talking to alice@example.com',
      peerId: '0123456789abcdef',
    });
    const event = recorder.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      level: 'warn',
      category: 'sync-error',
      peerId: '0123456789abcdef',
      meta: { service: 'device-link', action: 'invoke', channel: 'local-db:sessions:list', source: 'main' },
    });
    expect(typeof event.code).toBe('string');
    expect(JSON.stringify(event)).not.toContain('alice@example.com');
  });

  it('drops benign unsubscribe failures when the peer is already offline', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordSyncDiagnostic({
      operation: 'unsubscribe',
      channel: 'unsubscribe',
      code: 'DEVICE_OFFLINE',
      rawError: 'target device is offline',
      peerId: '0123456789abcdef',
    });
    expect(recorder).not.toHaveBeenCalled();

    recordSyncDiagnostic({
      operation: 'unsubscribe',
      channel: 'unsubscribe',
      code: 'INVOKE_TIMEOUT',
      peerId: '0123456789abcdef',
    });
    expect(recorder).toHaveBeenCalledTimes(1);
    expect(recorder.mock.calls[0]?.[0]).toMatchObject({
      category: 'sync-error',
      code: 'SYNC_TIMEOUT',
      meta: { action: 'unsubscribe', channel: 'unsubscribe' },
    });

    recordSyncDiagnostic({
      operation: 'invoke',
      channel: 'local-db:sessions:list',
      code: 'DEVICE_OFFLINE',
      peerId: '0123456789abcdef',
    });
    expect(recorder).toHaveBeenCalledTimes(2);
    expect(recorder.mock.calls[1]?.[0]).toMatchObject({
      category: 'sync-error',
      code: 'SYNC_OFFLINE',
      meta: { action: 'invoke', channel: 'local-db:sessions:list' },
    });
  });

  it('records TURN failures with numeric context only', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordTurnDiagnostic({ phase: 'ice-servers', status: 503, elapsedMs: 812.6, serverCount: 0 });
    expect(recorder.mock.calls[0]?.[0]).toMatchObject({
      category: 'transport-issue',
      meta: { service: 'turn', phase: 'ice-servers', httpStatus: 503, elapsedMs: 813, serverCount: 0, source: 'main' },
    });
  });

  it('records media failures with a size bucket and no file names', () => {
    const recorder = vi.fn();
    setStructuredDiagnosticRecorder(recorder);
    recordMediaUploadDiagnostic({
      error: new Error('upload of /Users/alice/Desktop/passport.png failed: 413'),
      mediaType: 'image',
      sizeBytes: 3_500_000,
    });
    const event = recorder.mock.calls[0]?.[0];
    expect(event).toMatchObject({
      category: 'media-error',
      message: 'attachment upload failed',
      meta: { service: 'media', uploadKind: 'attachment', mediaType: 'image', source: 'main' },
    });
    expect(typeof event.meta.sizeBucket).toBe('string');
    expect(JSON.stringify(event)).not.toContain('passport');
  });
});

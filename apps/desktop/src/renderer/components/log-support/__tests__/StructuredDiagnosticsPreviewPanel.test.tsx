// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import type { StructuredDiagnosticsPreviewPayload } from '../../../../shared/logUpload';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: Record<string, unknown>) => (options ? `${key} ${JSON.stringify(options)}` : key),
  }),
}));

import { StructuredDiagnosticsPreviewPanel } from '../StructuredDiagnosticsPreviewPanel';

function installPreview(preview: () => Promise<StructuredDiagnosticsPreviewPayload>) {
  const previewStructuredDiagnostics = vi.fn(preview);
  Object.defineProperty(window, 'electronAPI', {
    value: { previewStructuredDiagnostics },
    configurable: true,
    writable: true,
  });
  return previewStructuredDiagnostics;
}

afterEach(() => {
  cleanup();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('StructuredDiagnosticsPreviewPanel', () => {
  it('lists pending and sent events with their topic and meta', async () => {
    installPreview(async (): Promise<StructuredDiagnosticsPreviewPayload> => ({
      enabled: true,
      topic: 'cindy-diag-event',
      events: [
        {
          ts: Date.UTC(2026, 11, 1, 8, 0, 0),
          level: 'error',
          category: 'react-error',
          code: 'REACT_ROUTE_CRASH',
          message: 'render failed',
          route: '/chat/:id',
          repeatCount: 3,
          delivery: 'pending',
          meta: { fatal: true },
        },
        {
          ts: Date.UTC(2026, 11, 1, 7, 0, 0),
          level: 'warn',
          category: 'sync-error',
          code: null,
          message: 'device link operation failed',
          route: null,
          repeatCount: 1,
          delivery: 'sent',
          meta: {},
        },
      ],
    }));
    render(<StructuredDiagnosticsPreviewPanel active />);
    expect(await screen.findByText('REACT_ROUTE_CRASH · render failed')).toBeTruthy();
    expect(screen.getByText(/eventsDescription \{"topic":"cindy-diag-event"\}/)).toBeTruthy();
    expect(screen.getByText(/eventRepeat \{"count":3\}/)).toBeTruthy();
    expect(screen.getByText('settings.about.logUpload.preview.eventPending')).toBeTruthy();
    expect(screen.getByText('settings.about.logUpload.preview.eventSent')).toBeTruthy();
    expect(screen.getByText(/^\/chat\/:id\s+fatal=true$/)).toBeTruthy();
    expect(screen.queryByText('settings.about.logUpload.preview.eventsDisabledNotice')).toBeNull();
  });

  it('shows the empty and switched-off states', async () => {
    installPreview(async () => ({ enabled: false, topic: 'cindy-diag-event', events: [] }));
    render(<StructuredDiagnosticsPreviewPanel active />);
    expect(await screen.findByText('settings.about.logUpload.preview.eventsEmpty')).toBeTruthy();
    expect(screen.getByText('settings.about.logUpload.preview.eventsDisabledNotice')).toBeTruthy();
  });

  it('offers a retry after a load failure', async () => {
    let fail = true;
    const preview = installPreview(async () => {
      if (fail) throw new Error('ipc down');
      return { enabled: true, topic: 'cindy-diag-event', events: [] };
    });
    render(<StructuredDiagnosticsPreviewPanel active />);
    expect(await screen.findByText('settings.about.logUpload.preview.eventsLoadFailed')).toBeTruthy();
    fail = false;
    fireEvent.click(screen.getByRole('button', { name: /settings\.about\.logUpload\.preview\.refresh/ }));
    expect(await screen.findByText('settings.about.logUpload.preview.eventsEmpty')).toBeTruthy();
    expect(preview).toHaveBeenCalledTimes(2);
  });

  it('does not load while inactive', async () => {
    const preview = installPreview(async () => ({ enabled: true, topic: 'cindy-diag-event', events: [] }));
    render(<StructuredDiagnosticsPreviewPanel active={false} />);
    await waitFor(() => expect(preview).not.toHaveBeenCalled());
  });

  it('refreshes silently when diagnostics status changes', async () => {
    let notify: (() => void) | null = null;
    const preview = vi.fn()
      .mockResolvedValueOnce({
        enabled: true,
        topic: 'cindy-diag-event',
        events: [{
          ts: Date.UTC(2026, 11, 1, 8, 0, 0),
          level: 'error',
          category: 'runtime-error',
          code: 'RENDERER_UNCAUGHT_ERROR',
          message: 'boom',
          route: null,
          repeatCount: 1,
          delivery: 'pending',
          meta: {},
        }],
      })
      .mockResolvedValueOnce({ enabled: true, topic: 'cindy-diag-event', events: [] });
    Object.defineProperty(window, 'electronAPI', {
      value: {
        previewStructuredDiagnostics: preview,
        onStructuredDiagnosticsStatusChange: (callback: () => void) => {
          notify = callback;
          return () => {
            notify = null;
          };
        },
      },
      configurable: true,
      writable: true,
    });

    render(<StructuredDiagnosticsPreviewPanel active />);
    expect(await screen.findByText('RENDERER_UNCAUGHT_ERROR · boom')).toBeTruthy();
    expect(screen.queryByRole('button', { name: /settings\.about\.logUpload\.preview\.refresh/ })).toBeNull();

    act(() => notify?.());
    expect(await screen.findByText('settings.about.logUpload.preview.eventsEmpty')).toBeTruthy();
    expect(preview).toHaveBeenCalledTimes(2);
  });
});

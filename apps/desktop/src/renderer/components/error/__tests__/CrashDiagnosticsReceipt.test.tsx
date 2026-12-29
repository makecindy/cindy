// @vitest-environment jsdom
import { StrictMode } from 'react';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: Record<string, unknown>) =>
      values ? `${key} ${JSON.stringify(values)}` : key,
  }),
}));

import type { StructuredDiagnosticsStatusPayload } from '../../../../shared/logUpload';
import { CrashDiagnosticsReceipt, manualFailureReason } from '../CrashDiagnosticsReceipt';

function status(overrides: Partial<StructuredDiagnosticsStatusPayload> = {}): StructuredDiagnosticsStatusPayload {
  return {
    targetConfigured: true,
    enabled: true,
    pendingCount: 0,
    uploading: false,
    lastUploadedAt: null,
    lastBatchId: null,
    lastError: null,
    ...overrides,
  };
}

function installApi(api: Record<string, unknown>) {
  vi.stubGlobal('electronAPI', api);
  Object.defineProperty(window, 'electronAPI', { value: api, configurable: true, writable: true });
}

afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
  Reflect.deleteProperty(window, 'electronAPI');
});

describe('CrashDiagnosticsReceipt', () => {
  it('stays hidden without the diagnostics bridge or a configured target', async () => {
    const { container, unmount } = render(<CrashDiagnosticsReceipt code="REACT_ROUTE_CRASH" message="boom" />);
    expect(container.innerHTML).toBe('');
    unmount();

    const getStructuredDiagnosticsStatus = vi.fn(async () => status({ targetConfigured: false }));
    installApi({ getStructuredDiagnosticsStatus });
    const second = render(<CrashDiagnosticsReceipt code="REACT_ROUTE_CRASH" message="boom" />);
    await waitFor(() => expect(getStructuredDiagnosticsStatus).toHaveBeenCalled());
    expect(second.container.innerHTML).toBe('');
  });

  it('reports once under StrictMode and shows the batch id when auto diagnostics is on', async () => {
    const reportStructuredDiagnosticCrash = vi.fn(async () => ({ state: 'sent' as const, batchId: 'ABCD1234EFGH' }));
    installApi({
      getStructuredDiagnosticsStatus: vi.fn(async () => status()),
      reportStructuredDiagnosticCrash,
    });
    render(
      <StrictMode>
        <CrashDiagnosticsReceipt code="REACT_TOP_LEVEL_CRASH" message="boom" stack="Error: boom" meta={{ fatal: true }} />
      </StrictMode>,
    );
    expect(await screen.findByText(/appError\.diagnostics\.autoSent/)).toBeTruthy();
    expect(screen.getByText(/ABCD1234EFGH/)).toBeTruthy();
    expect(reportStructuredDiagnosticCrash).toHaveBeenCalledTimes(1);
    expect((reportStructuredDiagnosticCrash.mock.calls as unknown[][])[0]?.[0]).toMatchObject({
      level: 'error',
      category: 'react-error',
      code: 'REACT_TOP_LEVEL_CRASH',
      message: 'boom',
      meta: { fatal: true },
    });
    expect(screen.queryByRole('button', { name: 'appError.diagnostics.sendSummary' })).toBeNull();
  });

  it('keeps a queued receipt instead of borrowing an unrelated batch id', async () => {
    let listener: ((next: StructuredDiagnosticsStatusPayload) => void) | null = null;
    installApi({
      getStructuredDiagnosticsStatus: vi.fn(async () => status()),
      reportStructuredDiagnosticCrash: vi.fn(async () => ({ state: 'queued' as const })),
      onStructuredDiagnosticsStatusChange: vi.fn((callback: (next: StructuredDiagnosticsStatusPayload) => void) => {
        listener = callback;
        return () => {
          listener = null;
        };
      }),
    });
    render(<CrashDiagnosticsReceipt code="REACT_ROUTE_CRASH" message="boom" />);
    expect(await screen.findByText('appError.diagnostics.autoQueued')).toBeTruthy();
    act(() => {
      listener?.(status({ lastBatchId: 'OTHER0000001', lastUploadedAt: Date.now() + 1000 }));
    });
    expect(screen.getByText('appError.diagnostics.autoQueued')).toBeTruthy();
    expect(screen.queryByText(/OTHER0000001/)).toBeNull();
  });

  it('offers a one-time summary when auto diagnostics is off and shows the upload code', async () => {
    const sendCrashSummaryOnce = vi.fn(async () => ({ uploadCode: 'CN-ABCD-EFGH' }));
    const reportStructuredDiagnosticCrash = vi.fn();
    installApi({
      getStructuredDiagnosticsStatus: vi.fn(async () => status({ enabled: false })),
      reportStructuredDiagnosticCrash,
      sendCrashSummaryOnce,
    });
    render(<CrashDiagnosticsReceipt code="REACT_ROUTE_CRASH" message="boom" />);
    const button = await screen.findByRole('button', { name: 'appError.diagnostics.sendSummary' });
    fireEvent.click(button);
    fireEvent.click(button);
    expect(await screen.findByText(/CN-ABCD-EFGH/)).toBeTruthy();
    expect(sendCrashSummaryOnce).toHaveBeenCalledTimes(1);
    expect(reportStructuredDiagnosticCrash).not.toHaveBeenCalled();
    expect(screen.queryByRole('button', { name: 'appError.diagnostics.sendSummary' })).toBeNull();
  });

  it('explains a missing privacy consent without offering a retry', async () => {
    installApi({
      getStructuredDiagnosticsStatus: vi.fn(async () => status({ enabled: false })),
      sendCrashSummaryOnce: vi.fn(async () => {
        throw new Error('[PRIVACY_CONSENT_REQUIRED] consent');
      }),
    });
    render(<CrashDiagnosticsReceipt code="REACT_ROUTE_CRASH" message="boom" />);
    fireEvent.click(await screen.findByRole('button', { name: 'appError.diagnostics.sendSummary' }));
    expect(await screen.findByText('appError.diagnostics.summaryConsentRequired')).toBeTruthy();
    expect(screen.queryByRole('button', { name: 'appError.diagnostics.sendSummary' })).toBeNull();
  });
});

describe('manualFailureReason', () => {
  it('maps IPC error codes to receipt reasons', () => {
    expect(manualFailureReason(new Error('[PRIVACY_CONSENT_REQUIRED] consent'))).toBe('consent');
    expect(manualFailureReason(new Error('[LOG_UPLOAD_UNAVAILABLE] off'))).toBe('unavailable');
    expect(manualFailureReason(new Error('[LOG_UPLOAD_FAILED] net'))).toBe('failed');
  });

  it('falls back to a generic failure for unknown errors', () => {
    expect(manualFailureReason(new Error('nope'))).toBe('failed');
    expect(manualFailureReason(null)).toBe('failed');
  });
});

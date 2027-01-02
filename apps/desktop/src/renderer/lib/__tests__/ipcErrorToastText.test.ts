import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('@/i18n', () => ({ i18n: { exists: () => false, t: (key: string) => key } }));

import { formatIpcErrorToastText } from '../ipcErrorToastText';
import { getToastSnapshot, setToastAlertTextFormatter, toast } from '../toast';

const RAW =
  "Error invoking remote method 'device-link:invoke': Error: [DEVICE_LINK_DEVICE_UNRESPONSIVE] " +
  `target device ${'a'.repeat(64)} is unresponsive (circuit open)`;
const translate = (key: string) =>
  key === 'ipcError.DEVICE_LINK_DEVICE_UNRESPONSIVE' ? 'Device not responding' : null;

beforeEach(() => {
  vi.useFakeTimers();
});
afterEach(() => {
  setToastAlertTextFormatter(null);
  toast.dismissAll();
  vi.runOnlyPendingTimers();
  vi.useRealTimers();
});

describe('alert toasts for raw IPC errors', () => {
  it('shows one translated toast for repeated raw device-link failures', () => {
    setToastAlertTextFormatter((message) => formatIpcErrorToastText(message, translate));
    const first = toast.error(RAW);
    const second = toast.error(RAW);
    expect(second).toBe(first);
    expect(getToastSnapshot().map((item) => item.message)).toEqual(['Device not responding']);
    toast.error(RAW, { action: { label: 'Retry', onClick: () => {} } });
    expect(getToastSnapshot()).toHaveLength(2);
  });

  it('keeps context and only strips the Electron wrapper for other codes', () => {
    expect(
      formatIpcErrorToastText(
        "Save failed: Error invoking remote method 'x:y': Error: [NOT_FOUND] file missing",
        translate,
      ),
    ).toBe('Save failed: [NOT_FOUND] file missing');
    expect(
      formatIpcErrorToastText(
        "Run failed: Error invoking remote method 'x:y': Error: [INVALID_PARAMS] [SCHEDULE_UNSUPPORTED:event-trigger] 暂不支持",
        translate,
      ),
    ).toBe('Run failed: 暂不支持');
    expect(formatIpcErrorToastText('Plain message', translate)).toBe('Plain message');
  });
});

it('preserves unknown codes even when a translation happens to exist', () => {
  const raw = "Context: Error invoking remote method 'x:y': Error: [DEVICE_LINK_FUTURE_ERROR] details";
  const translator = vi.fn(() => 'should not replace diagnostics');
  expect(formatIpcErrorToastText(raw, translator)).toBe('Context: [DEVICE_LINK_FUTURE_ERROR] details');
  expect(translator).not.toHaveBeenCalled();
});

it('says the app on the other computer is not running instead of showing the raw marker', () => {
  const translator = (key: string) => ({
    'ccAgent.remoteSession.appNotRunning': 'Not running there',
    'ccAgent.remoteSession.agentAppNotRunning': 'Agent computer not running',
  })[key] ?? null;
  const wrapped = "Error invoking remote method 'device-link:invoke': Error: CINDY_UPSTREAM_DISCONNECTED";
  expect(formatIpcErrorToastText(wrapped, translator)).toBe('Not running there');
  expect(formatIpcErrorToastText(`Save failed: ${wrapped}`, translator)).toBe('Save failed: Not running there');
  expect(formatIpcErrorToastText('[IPC_ERROR] CINDY_UPSTREAM_DISCONNECTED', translator)).toBe('Not running there');
  expect(formatIpcErrorToastText(
    '[REMOTE_AGENT_UNAVAILABLE] CINDY_UPSTREAM_DISCONNECTED\nrequestedTarget=abc; channel=maker:remote-agent:v1',
    translator,
  )).toBe('Agent computer not running');
  expect(formatIpcErrorToastText(wrapped.replace('CINDY_UPSTREAM_DISCONNECTED', 'CINDY_APP_UPGRADING'), translator))
    .toBe('CINDY_APP_UPGRADING');
});

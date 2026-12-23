// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import { DEVICE_REMOTE_SETTINGS_CHANNEL, DEVICE_REMOTE_SETTINGS_VERSION } from '@cindy/device-link';
import { createDeviceLinkSettingsClient } from '../deviceLinkClient';
import { RemoteSchedulesSection } from '../RemoteSchedulesSection';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, opts?: Record<string, unknown>) =>
      opts ? `${key}:${JSON.stringify(opts)}` : key,
    i18n: { language: 'zh-CN' },
  }),
}));

const toastMock = vi.hoisted(() => ({
  success: vi.fn(),
  error: vi.fn(),
  info: vi.fn(),
}));

vi.mock('@/lib/toast', () => ({
  toast: toastMock,
}));

describe('createDeviceLinkSettingsClient & RemoteSchedulesSection', () => {
  afterEach(() => {
    cleanup();
    vi.clearAllMocks();
    vi.restoreAllMocks();
  });

  it('connects over DEVICE_REMOTE_SETTINGS_CHANNEL and executes readBatch commands', async () => {
    const opId = '11111111-2222-4333-8444-555555555555';
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      expect(channel).toBe(DEVICE_REMOTE_SETTINGS_CHANNEL);
      const req = args[0] as { op: string; command?: { kind: string } };
      if (req.op === 'open') {
        return {
          version: DEVICE_REMOTE_SETTINGS_VERSION,
          runtimeId: 'rt-mac-2',
          ownerGeneration: 3,
          domains: ['newTaskDefaults', 'appearance', 'databaseWarning'],
          managementV1: true,
          resourceCpuCores: 10,
          runtimeKind: 'desktop',
        };
      }
      if (req.op === 'command' && req.command?.kind === 'readBatch') {
        return {
          ok: true,
          entries: [
            {
              domain: 'databaseWarning',
              result: {
                ok: true,
                settings: {
                  domain: 'databaseWarning',
                  status: 'ready',
                  revision: 'rev-1',
                  operationId: opId,
                  customizedKeys: [],
                  isCustomized: false,
                  value: { thresholdGiB: 5, disabled: false },
                  defaults: { thresholdGiB: 5, disabled: false },
                },
              },
            },
          ],
          remainingDomains: [],
        };
      }
      return { ok: false, code: 'UNSUPPORTED_CAPABILITY' };
    });

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { invoke },
    };

    const client = createDeviceLinkSettingsClient('mac-studio', () => {});
    const meta = await client.connect();
    expect(meta).toMatchObject({
      runtimeId: 'rt-mac-2',
      runtimeKind: 'desktop',
      ownerGeneration: 3,
      domains: ['databaseWarning'],
      providerAuthorization: 1,
      botAuthorization: 1,
      mcpAuthorization: 1,
      cpuCount: 10,
    });

    const states = await client.read(['databaseWarning']);
    expect(states).toHaveLength(1);
    expect(states[0]).toMatchObject({ domain: 'databaseWarning', status: 'ready' });
  });

  it('degrades gracefully when an older peer rejects DEVICE_REMOTE_SETTINGS_CHANNEL', async () => {
    const invoke = vi.fn(async () => {
      throw new Error('CHANNEL_NOT_ALLOWED: unsupported channel');
    });
    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { invoke },
    };

    const client = createDeviceLinkSettingsClient('older-peer', () => {});
    const meta = await client.connect();
    expect(meta.domains).toEqual([]);
    expect(meta.providerAuthorization).toBeUndefined();
  });

  it('renders remote scheduled tasks with summaryOnly, supports run-now, and confirms pause when inflight', async () => {
    let inflightCount = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string, args: unknown[]) => {
      if (channel === 'maker:schedule:list') {
        expect(args).toEqual([undefined, { summaryOnly: true }]);
        return [
          {
            id: 'sched-1',
            name: '早报巡检',
            status: 'active',
            cronExpr: '0 9 * * *',
            nextFireAt: Date.now() + 60_000,
            lastFiredAt: null,
          },
        ];
      }
      if (channel === 'maker:schedule:get-inflight-count') {
        expect(args).toEqual(['sched-1']);
        return inflightCount;
      }
      if (channel === 'maker:schedule:pause') {
        expect(args).toEqual(['sched-1']);
        return { ok: true };
      }
      if (channel === 'maker:schedule:run-now') {
        expect(args).toEqual(['sched-1']);
        return { ok: true };
      }
      return {};
    });

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { invoke },
    };

    render(<RemoteSchedulesSection deviceId="dev-linux-1" name="Linux Box" online active />);
    expect(await screen.findByText('早报巡检')).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: /remoteDevice\.schedules\.runNowAria/ }));
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('dev-linux-1', 'maker:schedule:run-now', ['sched-1']);
    });

    inflightCount = 2;
    fireEvent.click(screen.getByRole('switch'));
    const confirmBtn = await screen.findByRole('button', { name: 'scheduler.confirm.pause.confirm' });
    expect(invoke).not.toHaveBeenCalledWith('dev-linux-1', 'maker:schedule:pause', ['sched-1']);
    fireEvent.click(confirmBtn);
    await waitFor(() => {
      expect(invoke).toHaveBeenCalledWith('dev-linux-1', 'maker:schedule:pause', ['sched-1']);
    });
  });

  it('shows runOutcomeUnknown info toast and reloads instead of actionFailed when remote run-now times out', async () => {
    let listCalls = 0;
    const invoke = vi.fn(async (_deviceId: string, channel: string) => {
      if (channel === 'maker:schedule:list') {
        listCalls += 1;
        return [
          {
            id: 'sched-timeout',
            name: '合并后巡检',
            status: 'paused',
            kind: 'cron',
            cronExpr: '0 0 * * *',
            nextFireAt: null,
            lastFiredAt: null,
          },
        ];
      }
      if (channel === 'maker:schedule:run-now') {
        throw new Error('[DEVICE_LINK_TIMEOUT] no invoke-result within 30000ms after first socket write');
      }
      return {};
    });

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { invoke },
    };

    render(<RemoteSchedulesSection deviceId="dev-win-1" name="Windows Box" online active />);
    expect(await screen.findByText('合并后巡检')).toBeTruthy();
    const listCallsBefore = listCalls;

    fireEvent.click(screen.getByRole('button', { name: /remoteDevice\.schedules\.runNowAria/ }));
    await waitFor(() => {
      expect(toastMock.info).toHaveBeenCalledWith('scheduler.toast.runOutcomeUnknown');
    });
    expect(toastMock.error).not.toHaveBeenCalled();
    await waitFor(() => {
      expect(listCalls).toBeGreaterThan(listCallsBefore);
    });
  });
});

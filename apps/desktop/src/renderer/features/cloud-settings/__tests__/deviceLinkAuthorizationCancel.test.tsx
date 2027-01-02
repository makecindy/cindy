// @vitest-environment jsdom
import { randomUUID } from 'node:crypto';
import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { MemoryRouter, Route, Routes, useNavigate } from 'react-router-dom';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import {
  DEVICE_REMOTE_SETTINGS_CHANNEL,
  DEVICE_REMOTE_SETTINGS_VERSION,
  parseDeviceRemoteSettingsRequest,
  type DeviceRemoteSettingsOpenReply,
} from '@cindy/device-link';
import {
  createSettingsManagement,
  type ManagementEntry,
  type ManagementExecution,
} from '../../../../main/host-settings/management';
import type { ManagementCommand } from '../../../../shared/settingsManagement';
import { settingsWebCommandSchema, type SettingsWebResult } from '../../../../shared/settingsWeb';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { CloudSettingsView } from '../CloudSettingsView';
import { createDeviceLinkSettingsClient } from '../deviceLinkClient';

vi.mock('react-i18next', async (original) => ({
  ...(await original<typeof import('react-i18next')>()),
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));
vi.mock('@/lib/toast', () => ({
  toast: { success: vi.fn(), error: vi.fn(), warning: vi.fn(), info: vi.fn() },
}));
vi.mock('@/contexts/AuthContext', () => ({
  useAuth: () => ({ mode: 'cloud', dataOwnerId: 'owner-1' }),
}));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () =>
    ['desk-a', 'desk-b'].map((deviceId) => ({
      deviceId,
      name: deviceId,
      isSelf: false,
      online: true,
      remoteControlEnabled: true,
      controlEnabled: true,
    })),
}));
vi.mock('../CloudInstanceAccess', async (original) => ({
  ...(await original<typeof import('../CloudInstanceAccess')>()),
  useCloudInstanceAccessUnverified: () => false,
}));
vi.mock('../CloudModelSettings', () => ({
  CloudAuxiliarySettings: () => null,
  CloudBotsSettings: () => null,
  CloudSubagentSettings: () => null,
}));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirm: vi.fn(async () => true) }),
}));

interface LoginAttempt {
  operationId: string;
  userCode: string;
  cancelled: boolean;
  applied: boolean;
  completeLate(): Promise<void>;
}

function createRemoteDesktopHost(deviceId: string) {
  let providerConnected = false;
  let savedApiKeys: string[] = [];
  const attempts: LoginAttempt[] = [];
  const recordedOps: Array<ManagementCommand['operation']> = [];
  let nextAttemptNumber = 0;

  const management = createSettingsManagement({
    async list(section) {
      if (section !== 'providers') return [];
      const entries: ManagementEntry[] = [
        {
          id: 'provider:openai',
          label: 'ChatGPT',
          status: providerConnected ? 'connected' : 'disconnected',
          actions: [
            {
              label: 'Authorize',
              intent: 'authorize',
              resource: 'provider:setup',
              async run(_values, execution: ManagementExecution) {
                nextAttemptNumber += 1;
                const userCode = `CODE-${nextAttemptNumber}`;
                let resolveBrowser!: () => void;
                let finishRun!: () => void;
                const browserFinished = new Promise<void>((resolve) => {
                  resolveBrowser = resolve;
                });
                const runSettled = new Promise<void>((resolve) => {
                  finishRun = resolve;
                });
                const attempt: LoginAttempt = {
                  operationId: lastRunOperationId,
                  userCode,
                  cancelled: false,
                  applied: false,
                  async completeLate() {
                    resolveBrowser();
                    await runSettled;
                  },
                };
                attempts.push(attempt);
                execution.prompt({
                  kind: 'device',
                  url: `https://auth.example.test/device/${nextAttemptNumber}`,
                  userCode,
                  expiresAt: Date.now() + 15 * 60_000,
                });
                try {
                  await new Promise<void>((resolve, reject) => {
                    const abort = () => {
                      attempt.cancelled = true;
                      reject(new Error('LOGIN_CANCELLED'));
                    };
                    execution.onCancel(abort);
                    void browserFinished.then(() => {
                      if (execution.signal.aborted) {
                        reject(new Error('LOGIN_CANCELLED'));
                        return;
                      }
                      execution.assertCurrent();
                      attempt.applied = true;
                      providerConnected = true;
                      resolve();
                    });
                  });
                } finally {
                  finishRun();
                }
              },
            },
          ],
        },
        {
          id: 'provider:apikey',
          label: 'API Key Provider',
          status: savedApiKeys.length > 0 ? 'connected' : 'disconnected',
          actions: [
            {
              label: 'Save Key',
              intent: 'connect',
              resource: 'provider:setup',
              fields: [
                {
                  name: 'apiKey',
                  label: 'API Key',
                  kind: 'password',
                  required: true,
                  maxLength: 128,
                },
              ],
              async run(values, execution) {
                execution.assertCurrent();
                savedApiKeys.push(values.apiKey ?? '');
              },
            },
          ],
        },
      ];
      return entries;
    },
  });

  let lastRunOperationId = '';
  const handler = {
    async handle(raw: unknown, controllerDeviceId: string): Promise<DeviceRemoteSettingsOpenReply | SettingsWebResult> {
      const request = parseDeviceRemoteSettingsRequest(raw);
      if (!request) throw new Error('[CLOUD_SETTINGS_INVALID_RESPONSE] invalid request');
      if (request.op === 'open') {
        return {
          version: DEVICE_REMOTE_SETTINGS_VERSION,
          runtimeId: `rt-${deviceId}`,
          ownerGeneration: 1,
          domains: [],
          managementV1: true,
          resourceCpuCores: 8,
          runtimeKind: 'desktop',
        };
      }
      const parsed = settingsWebCommandSchema.safeParse(request.command);
      if (!parsed.success) return { ok: false, code: 'INVALID_PARAMS' };
      if (parsed.data.kind !== 'manage') return { ok: false, code: 'UNSUPPORTED_CAPABILITY' };
      const command = parsed.data.command;
      recordedOps.push(command.operation);
      if (command.operation === 'run') {
        lastRunOperationId = command.operationId;
      }
      try {
        const result = await management.execute(
          { key: controllerDeviceId, assertCurrent() {} },
          command,
        );
        return { ok: true, management: result };
      } catch (error) {
        const msg = error instanceof Error ? error.message : '';
        return { ok: false, code: /^[A-Z_]{1,64}$/u.test(msg) ? msg : 'MANAGEMENT_FAILED' };
      }
    },
  };

  return {
    handler,
    management,
    attempts,
    recordedOps,
    isProviderConnected: () => providerConnected,
    savedApiKeys: () => [...savedApiKeys],
    async addProviderWithApiKey(apiKey: string) {
      const caller = { key: 'laptop', assertCurrent() {} };
      const page = await management.execute(caller, { operation: 'list', section: 'providers' });
      if (page.kind !== 'page') throw new Error('expected provider page');
      const apiKeyItem = page.items.find((item) => item.id === 'provider:apikey');
      const actionId = apiKeyItem?.actions[0]?.id;
      if (!actionId) throw new Error('missing api key action');
      const operationId = randomUUID();
      await management.execute(caller, {
        operation: 'run',
        actionId,
        operationId,
        values: { apiKey },
      });
      await waitFor(async () => {
        const status = await management.execute(caller, { operation: 'status', operationId });
        expect(status.kind).toBe('operation');
        if (status.kind === 'operation') {
          expect(status.phase).toBe('succeeded');
        }
      });
    },
    stop() {
      management.stop();
    },
  };
}

function installDeviceLinkApi(
  hosts: Record<string, ReturnType<typeof createRemoteDesktopHost>>,
  openedUrls: string[],
) {
  const invoke = vi.fn(async (deviceId: string, channel: string, args: unknown[]) => {
    if (channel === DEVICE_REMOTE_SETTINGS_CHANNEL) {
      const host = hosts[deviceId];
      if (!host) throw new Error('[CLOUD_SETTINGS_UNAVAILABLE] unknown host');
      return structuredClone(await host.handler.handle(args[0], 'laptop'));
    }
    throw new Error('[DEVICE_LINK_CHANNEL_NOT_ALLOWED] unsupported channel');
  });

  (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
    deviceLink: { invoke },
    openExternal: vi.fn(async (url: string) => {
      openedUrls.push(url);
      return { success: true };
    }),
  };

  return invoke;
}

describe('device-link settings cancelAuthorizations', () => {
  const cleanups: Array<() => void> = [];

  beforeEach(() => {
    setDataOwnerGeneration('owner-1', 1);
    vi.stubGlobal(
      'ResizeObserver',
      class {
        observe() {}
        unobserve() {}
        disconnect() {}
      },
    );
  });

  afterEach(() => {
    cleanup();
    while (cleanups.length) {
      cleanups.pop()?.();
    }
    vi.restoreAllMocks();
    vi.unstubAllGlobals();
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('cancels in-progress remote login on leaving settings, unblocks API key add and fresh login, and ignores late completion', async () => {
    const host = createRemoteDesktopHost('desk-a');
    cleanups.push(() => host.stop());
    const openedUrls: string[] = [];
    installDeviceLinkApi({ 'desk-a': host }, openedUrls);

    const view = render(
      <MemoryRouter initialEntries={['/device-settings?deviceId=desk-a&tab=providers']}>
        <Routes>
          <Route path="/device-settings" element={<CloudSettingsView />} />
          <Route path="*" element={<p>outside-settings</p>} />
        </Routes>
      </MemoryRouter>,
    );

    const authorizeBtn = await screen.findByRole('button', {
      name: 'settings.providers.button.authorize',
    });
    fireEvent.click(authorizeBtn);

    expect(await screen.findByText('CODE-1', undefined, { timeout: 3000 })).toBeTruthy();
    expect(openedUrls).toEqual(['https://auth.example.test/device/1']);

    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    expect(await screen.findByText('outside-settings')).toBeTruthy();

    await waitFor(() => {
      expect(host.recordedOps.filter((op) => op === 'cancel')).toHaveLength(1);
      expect(host.attempts[0]?.cancelled).toBe(true);
    });

    await host.addProviderWithApiKey('fixture-provider-key-after-leave');
    expect(host.savedApiKeys()).toEqual(['fixture-provider-key-after-leave']);

    await host.attempts[0]!.completeLate();
    expect(host.attempts[0]!.applied).toBe(false);
    expect(host.isProviderConnected()).toBe(false);

    view.unmount();

    render(
      <MemoryRouter initialEntries={['/device-settings?deviceId=desk-a&tab=providers']}>
        <Routes>
          <Route path="/device-settings" element={<CloudSettingsView />} />
          <Route path="*" element={<p>outside-settings</p>} />
        </Routes>
      </MemoryRouter>,
    );

    const reconnectBtn = await screen.findByRole('button', {
      name: 'settings.providers.button.authorize',
    });
    fireEvent.click(reconnectBtn);
    await waitFor(() => {
      expect(screen.getByText('CODE-2')).toBeTruthy();
      expect(openedUrls).toEqual([
        'https://auth.example.test/device/1',
        'https://auth.example.test/device/2',
      ]);
    }, { timeout: 3000 });
  });

  it('keeps explicit cancel-then-leave behavior without sending duplicate cancels', async () => {
    const host = createRemoteDesktopHost('desk-a');
    cleanups.push(() => host.stop());
    const openedUrls: string[] = [];
    installDeviceLinkApi({ 'desk-a': host }, openedUrls);

    render(
      <MemoryRouter initialEntries={['/device-settings?deviceId=desk-a&tab=providers']}>
        <Routes>
          <Route path="/device-settings" element={<CloudSettingsView />} />
          <Route path="*" element={<p>outside-settings</p>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.button.authorize' }),
    );
    expect(await screen.findByText('CODE-1', undefined, { timeout: 3000 })).toBeTruthy();

    fireEvent.click(screen.getByRole('button', { name: 'settings.providers.button.cancel' }));
    await waitFor(() => expect(screen.queryByText('CODE-1')).toBeNull());
    expect(host.attempts[0]?.cancelled).toBe(true);
    expect(host.recordedOps.filter((op) => op === 'cancel')).toHaveLength(1);

    fireEvent.click(screen.getByRole('button', { name: 'settings.back' }));
    expect(await screen.findByText('outside-settings')).toBeTruthy();
    await act(async () => {
      await Promise.resolve();
    });

    await host.addProviderWithApiKey('fixture-provider-key-after-cancel');
    expect(host.recordedOps.filter((op) => op === 'cancel')).toHaveLength(1);
    expect(host.savedApiKeys()).toEqual(['fixture-provider-key-after-cancel']);
  });

  it('keeps login running when switching tabs inside the same remote settings page', async () => {
    const host = createRemoteDesktopHost('desk-a');
    cleanups.push(() => host.stop());
    const openedUrls: string[] = [];
    installDeviceLinkApi({ 'desk-a': host }, openedUrls);

    render(
      <MemoryRouter initialEntries={['/device-settings?deviceId=desk-a&tab=providers']}>
        <Routes>
          <Route path="/device-settings" element={<CloudSettingsView />} />
          <Route path="*" element={<p>outside-settings</p>} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.button.authorize' }),
    );
    expect(await screen.findByText('CODE-1', undefined, { timeout: 3000 })).toBeTruthy();

    const moreTab = screen.getByRole('tab', { name: 'cloudSettings.moreSettings' });
    await act(async () => {
      fireEvent.click(moreTab);
      await Promise.resolve();
    });
    expect(moreTab.getAttribute('aria-selected')).toBe('true');

    expect(host.recordedOps.filter((op) => op === 'cancel')).toHaveLength(0);
    expect(host.attempts[0]?.cancelled).toBe(false);

    await host.attempts[0]!.completeLate();
    expect(host.attempts[0]!.applied).toBe(true);
    expect(host.isProviderConnected()).toBe(true);
  });

  it('cancels the previous device authorization when switching directly to another remote device', async () => {
    const hostA = createRemoteDesktopHost('desk-a');
    const hostB = createRemoteDesktopHost('desk-b');
    cleanups.push(() => hostA.stop(), () => hostB.stop());
    const openedUrls: string[] = [];
    installDeviceLinkApi({ 'desk-a': hostA, 'desk-b': hostB }, openedUrls);

    let navigate!: ReturnType<typeof useNavigate>;
    const Navigator = () => {
      navigate = useNavigate();
      return null;
    };

    render(
      <MemoryRouter initialEntries={['/device-settings?deviceId=desk-a&tab=providers']}>
        <Navigator />
        <Routes>
          <Route path="/device-settings" element={<CloudSettingsView />} />
        </Routes>
      </MemoryRouter>,
    );

    fireEvent.click(
      await screen.findByRole('button', { name: 'settings.providers.button.authorize' }),
    );
    expect(await screen.findByText('CODE-1', undefined, { timeout: 3000 })).toBeTruthy();

    act(() => {
      navigate('/device-settings?deviceId=desk-b&tab=providers');
    });

    await waitFor(() => {
      expect(hostA.recordedOps.filter((op) => op === 'cancel')).toHaveLength(1);
      expect(hostA.attempts[0]?.cancelled).toBe(true);
    });

    await hostA.addProviderWithApiKey('fixture-provider-key-after-switch');
    expect(hostA.savedApiKeys()).toEqual(['fixture-provider-key-after-switch']);
  });

  it('tracks unfinished operations on the client, deduplicates cancel/close, skips completed/rejected ops, and respects owner scope', async () => {
    const cancelledIds: string[] = [];
    const opActiveA = randomUUID();
    const opActiveB = randomUUID();
    const opCompleted = randomUUID();
    const opRejected = randomUUID();
    const opLostReply = randomUUID();

    const invoke = vi.fn(async (_deviceId: string, _channel: string, args: unknown[]) => {
      const req = args[0] as {
        op: string;
        command?: { kind: string; command?: ManagementCommand };
      };
      if (req.op === 'open') {
        return {
          version: DEVICE_REMOTE_SETTINGS_VERSION,
          runtimeId: 'rt-unit',
          ownerGeneration: 1,
          domains: [],
          managementV1: true,
        };
      }
      if (req.op === 'command' && req.command?.kind === 'manage' && req.command.command) {
        const cmd = req.command.command;
        if (cmd.operation === 'run') {
          if (cmd.operationId === opCompleted) {
            return {
              ok: true,
              management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' },
            };
          }
          if (cmd.operationId === opRejected) {
            return { ok: false, code: 'MANAGEMENT_BUSY' };
          }
          if (cmd.operationId === opLostReply) {
            throw new Error('[DEVICE_LINK_TIMEOUT] reply lost');
          }
          return {
            ok: true,
            management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
          };
        }
        if (cmd.operation === 'cancel') {
          cancelledIds.push(cmd.operationId);
          if (cmd.operationId === opActiveA) {
            throw new Error('transient cancel error');
          }
          return {
            ok: true,
            management: { kind: 'operation', operationId: cmd.operationId, phase: 'unknown' },
          };
        }
      }
      return { ok: false, code: 'UNSUPPORTED_CAPABILITY' };
    });

    (window as unknown as { electronAPI: Record<string, unknown> }).electronAPI = {
      deviceLink: { invoke },
    };

    const client = createDeviceLinkSettingsClient('desk-unit', () => {});
    const actionId = randomUUID();
    await client.manage!({ operation: 'run', actionId, operationId: opCompleted, values: {} });
    await expect(
      client.manage!({ operation: 'run', actionId, operationId: opRejected, values: {} }),
    ).rejects.toThrow('CLOUD_SETTINGS_UNAVAILABLE');
    await client.manage!({ operation: 'run', actionId, operationId: opActiveA, values: {} });
    await client.manage!({ operation: 'run', actionId, operationId: opActiveB, values: {} });
    await expect(
      client.manage!({ operation: 'run', actionId, operationId: opLostReply, values: {} }),
    ).rejects.toThrow('CLOUD_SETTINGS_UNAVAILABLE');

    client.cancelAuthorizations?.();
    client.close();
    client.close();

    await waitFor(() => {
      expect(cancelledIds).toEqual([opActiveA, opActiveB, opLostReply]);
    });

    const closeOnlyClient = createDeviceLinkSettingsClient('desk-unit', () => {});
    const opCloseOnly = randomUUID();
    await closeOnlyClient.manage!({
      operation: 'run',
      actionId,
      operationId: opCloseOnly,
      values: {},
    });
    closeOnlyClient.close();
    closeOnlyClient.close();
    await waitFor(() => {
      expect(cancelledIds.filter((id) => id === opCloseOnly)).toHaveLength(1);
    });

    let ownerValid = true;
    const scopedClient = createDeviceLinkSettingsClient('desk-unit', () => {
      if (!ownerValid) throw new Error('CLOUD_SETTINGS_SCOPE_CHANGED');
    });
    const opOwnerChanged = randomUUID();
    await scopedClient.manage!({
      operation: 'run',
      actionId,
      operationId: opOwnerChanged,
      values: {},
    });
    ownerValid = false;
    scopedClient.cancelAuthorizations?.();
    scopedClient.close();
    await Promise.resolve();
    await Promise.resolve();
    expect(cancelledIds).not.toContain(opOwnerChanged);
  });
});

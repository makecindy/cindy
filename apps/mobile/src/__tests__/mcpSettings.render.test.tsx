// @vitest-environment jsdom
import React, { act } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { DeviceView } from '@cindy/device-link';

type InvokeCall = {
  deviceId: string;
  channel: string;
  args?: unknown[];
};

const h = vi.hoisted(() => ({
  accountGeneration: 1,
  linkStatus: 'online' as 'online' | 'offline',
  presenceVersion: 0,
  devicesByAccount: new Map<number, DeviceView[]>(),
  readDeviceList: vi.fn(),
  invoke: vi.fn(),
  alertSpy: vi.fn(),
  invokeCalls: [] as InvokeCall[],
}));

vi.mock('expo-router', () => ({
  useLocalSearchParams: () => ({}),
}));

vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  return {
    ActivityIndicator: ({ testID }: { testID?: string }) => el('span', { 'data-testid': testID }),
    Alert: { alert: (...args: unknown[]) => h.alertSpy(...args) },
    Platform: { OS: 'ios', select: (p: Record<string, unknown>) => p.ios ?? p.default },
    Pressable: ({ children, disabled, onPress, testID }: {
      children?: React.ReactNode | ((state: { pressed: boolean }) => React.ReactNode);
      disabled?: boolean;
      onPress?: () => void;
      testID?: string;
    }) => el(
      'button',
      {
        'data-testid': testID,
        disabled: Boolean(disabled),
        onClick: () => {
          if (!disabled) onPress?.();
        },
        type: 'button',
      },
      typeof children === 'function' ? children({ pressed: false }) : children,
    ),
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: ({ children, testID }: { children?: React.ReactNode; testID?: string }) =>
      el('div', { 'data-testid': testID }, children),
    useWindowDimensions: () => ({ width: 390, height: 844 }),
  };
});

vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 44, bottom: 34, left: 0, right: 0 }),
}));

const stableT = (key: string) => key;

vi.mock('react-i18next', () => ({
  initReactI18next: { type: '3rdParty', init: () => {} },
  useTranslation: () => ({ t: stableT }),
}));

vi.mock('lucide-react-native', () => ({
  Plus: () => null,
  RefreshCw: () => null,
  Trash2: () => null,
}));

vi.mock('@/auth/AuthContext', () => ({
  useAuth: () => ({ accountGeneration: h.accountGeneration }),
}));

vi.mock('@/components/AppText', async () => {
  const { createElement: el } = await import('react');
  return {
    Text: ({ children, testID }: { children?: React.ReactNode; testID?: string }) =>
      el('span', { 'data-testid': testID }, children),
    TextInput: ({ editable = true, onChangeText, testID, value }: {
      editable?: boolean;
      onChangeText?: (value: string) => void;
      testID?: string;
      value?: string;
    }) => el('input', {
      'data-testid': testID,
      disabled: !editable,
      onChange: (event: React.ChangeEvent<HTMLInputElement>) => onChangeText?.(event.target.value),
      value: value ?? '',
    }),
  };
});

vi.mock('@/components/ErrorNotice', async () => {
  const { createElement: el } = await import('react');
  return {
    ErrorNotice: ({ children, message }: { children?: React.ReactNode; message: string }) =>
      el('div', { 'data-testid': 'settings.mcp.errorNotice' }, message, children),
  };
});

vi.mock('@/components/MobilePrimitives', async () => {
  const { createElement: el } = await import('react');
  return {
    MainWindowActionButton: ({ action }: {
      action: { busy?: boolean; disabled?: boolean; label: string; onPress?: () => void; testID?: string };
    }) => el(
      'button',
      {
        'data-busy': action.busy ? 'true' : 'false',
        'data-testid': action.testID,
        disabled: Boolean(action.disabled || action.busy),
        onClick: () => {
          if (!action.disabled && !action.busy) action.onPress?.();
        },
        type: 'button',
      },
      action.label,
    ),
  };
});

vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    invoke: h.invoke,
    readDeviceList: h.readDeviceList,
    status: h.linkStatus,
    presenceVersion: h.presenceVersion,
  }),
}));

vi.mock('@/settings/SettingsSubpage', async () => {
  const { createElement: el } = await import('react');
  return {
    SettingsSubpage: ({ children, headerRight, overlays, testID }: {
      children?: React.ReactNode;
      headerRight?: React.ReactNode;
      overlays?: React.ReactNode;
      testID?: string;
    }) => el('div', { 'data-testid': testID }, headerRight, children, overlays),
  };
});

vi.mock('@/session/SettingsGroupRows', async () => {
  const { createElement: el } = await import('react');
  return {
    SettingsGroup: ({ children, testID, title }: {
      children?: React.ReactNode;
      testID?: string;
      title?: string;
    }) => el('section', { 'data-testid': testID, 'data-title': title }, children),
    ActionInfoRow: ({ label, onPress, testID }: {
      label: string;
      onPress?: () => void;
      testID?: string;
    }) => el('button', { 'data-testid': testID, onClick: onPress, type: 'button' }, label),
  };
});

vi.mock('@/session/contextSheetModel', () => ({
  computeContextSheetSnapHeights: () => ({ half: 420, full: 720 }),
}));

vi.mock('@/session/SheetModal', async () => {
  const { createElement: el } = await import('react');
  return {
    SheetModal: ({ children, visible }: { children?: React.ReactNode; visible: boolean }) =>
      visible ? el('div', { 'data-testid': 'settings.mcp.modal' }, children) : null,
  };
});

vi.mock('@/session/SheetSurface', async () => {
  const { createElement: el } = await import('react');
  return {
    SheetSurface: ({ children, testID }: { children?: React.ReactNode; testID?: string }) =>
      el('div', { 'data-testid': testID }, children),
  };
});

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return {
    useTheme: () => ({ colors: tokens.palettes.light, mode: 'light' }),
    useThemedStyles: (fn: (colors: typeof tokens.palettes.light) => unknown) => fn(tokens.palettes.light),
  };
});

import McpSettingsScreen from '../../app/settings/mcp';

const OPEN_DESKTOP_OK = {
  version: 1,
  runtimeId: 'rt-1',
  ownerGeneration: 1,
  domains: ['general'],
  managementV1: true,
  runtimeKind: 'desktop' as const,
};

function makeDesktopDevice(deviceId: string, name: string): DeviceView {
  return {
    deviceId,
    name,
    platform: 'darwin',
    online: true,
    isSelf: false,
    remoteControlEnabled: true,
    appVersion: '0.1.140',
    lastSeenAt: '2026-12-12T00:00:00.000Z',
    busy: false,
  };
}

function makeMcpPage(ticketSeq: number, serverName: string, url = 'https://mcp.linear.app/mcp') {
  return {
    ok: true,
    management: {
      kind: 'page',
      section: 'mcp',
      offset: 0,
      items: [
        {
          id: 'mcp:create',
          label: 'Add MCP',
          status: 'available',
          actions: [
            {
              id: `act-create-${ticketSeq}`,
              label: 'management.actions.create',
              intent: 'create',
              expiresAt: 9999999999,
              fields: [
                { name: 'name', label: 'name', kind: 'text', required: true, maxLength: 60 },
                { name: 'url', label: 'url', kind: 'text', required: true, maxLength: 512 },
                {
                  name: 'transport',
                  label: 'transport',
                  kind: 'select',
                  required: true,
                  maxLength: 16,
                  value: 'http',
                  options: [{ value: 'http', label: 'HTTP' }, { value: 'sse', label: 'SSE' }],
                },
              ],
            },
          ],
        },
        {
          id: 'mcp:s1',
          label: serverName,
          status: 'available',
          actions: [
            {
              id: `act-edit-${ticketSeq}`,
              label: 'management.actions.edit',
              intent: 'edit',
              confirmation: 'management.mcpEndpointChange',
              expiresAt: 9999999999,
              fields: [
                { name: 'name', label: 'name', kind: 'text', required: true, maxLength: 60, value: serverName },
                { name: 'url', label: 'url', kind: 'text', required: false, maxLength: 512, value: url },
                {
                  name: 'transport',
                  label: 'transport',
                  kind: 'select',
                  required: true,
                  maxLength: 16,
                  value: 'http',
                  options: [{ value: 'http', label: 'HTTP' }, { value: 'sse', label: 'SSE' }],
                },
              ],
            },
            {
              id: `act-token-${ticketSeq}`,
              label: 'management.setToken',
              intent: 'connect',
              expiresAt: 9999999999,
              fields: [
                { name: 'bearerToken', label: 'bearerToken', kind: 'password', required: true, maxLength: 512 },
              ],
            },
          ],
        },
      ],
    },
  };
}

let root: Root;
let host: HTMLDivElement;

const byTestID = (id: string) => host.querySelector(`[data-testid="${id}"]`);

async function flush() {
  for (let i = 0; i < 6; i += 1) {
    await act(async () => {
      await Promise.resolve();
    });
  }
}

function setInputValue(input: HTMLInputElement, value: string) {
  const setter = Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')?.set;
  setter?.call(input, value);
  input.dispatchEvent(new Event('input', { bubbles: true }));
}

beforeEach(() => {
  vi.useFakeTimers();
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  h.accountGeneration = 1;
  h.linkStatus = 'online';
  h.presenceVersion = 0;
  h.devicesByAccount.clear();
  h.invokeCalls = [];
  h.readDeviceList.mockReset();
  h.invoke.mockReset();
  h.alertSpy.mockReset();
  host = document.createElement('div');
  document.body.appendChild(host);
  root = createRoot(host);
});

afterEach(() => {
  act(() => root.unmount());
  host.remove();
  vi.useRealTimers();
});

describe('McpSettingsScreen', () => {
  it('preserves draft and refreshes spent action ticket after desktop MANAGEMENT_OPERATION_FAILED so user-confirmed retry succeeds', async () => {
    let ticketSeq = 0;
    const usedTickets = new Set<string>();
    const runTickets: string[] = [];
    let attempt = 0;
    let serverName = 'Linear';

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (deviceId: string, channel: string, args?: unknown[]) => {
      h.invokeCalls.push({ deviceId, channel, args });
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string; values?: Record<string, string> } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        return makeMcpPage(ticketSeq, serverName);
      }
      if (cmd.operation === 'run') {
        if (usedTickets.has(cmd.actionId!)) {
          return { ok: false, code: 'MANAGEMENT_ACTION_EXPIRED' };
        }
        usedTickets.add(cmd.actionId!);
        runTickets.push(cmd.actionId!);
        attempt += 1;
        if (attempt === 2 && cmd.values?.name) {
          serverName = cmd.values.name;
        }
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
        };
      }
      if (cmd.operation === 'status') {
        if (attempt === 1) {
          return {
            ok: true,
            management: {
              kind: 'operation',
              operationId: cmd.operationId,
              phase: 'failed',
              code: 'MANAGEMENT_OPERATION_FAILED',
            },
          };
        }
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' },
        };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    await act(async () => {
      (byTestID('settings.mcp.server.desktop-1.s1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.manage.edit') as HTMLButtonElement).click();
    });

    const nameInput = byTestID('settings.mcp.input.name') as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, 'Linear Renamed');
    });

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(runTickets).toEqual(['act-edit-1']);
    expect(byTestID('settings.mcp.editorSheet')).not.toBeNull();
    expect((byTestID('settings.mcp.input.name') as HTMLInputElement).value).toBe('Linear Renamed');
    expect(byTestID('settings.mcp.errorNotice')?.textContent).toBe('settings.mcp.errors.actionFailed');
    expect(ticketSeq).toBe(2);

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(runTickets).toEqual(['act-edit-1', 'act-edit-2']);
    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
    expect(byTestID('settings.mcp.feedback')?.textContent).toBe('settings.mcp.feedback.saved');
  });

  it('syncs remote state before allowing retry on unknown outcome and requires explicit user confirmation', async () => {
    let ticketSeq = 0;
    const runTickets: string[] = [];
    let releaseSyncList: (() => void) | null = null;
    let attempt = 0;

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        if (ticketSeq === 2) {
          await new Promise<void>((resolve) => {
            releaseSyncList = resolve;
          });
        }
        return makeMcpPage(ticketSeq, 'Linear');
      }
      if (cmd.operation === 'run') {
        runTickets.push(cmd.actionId!);
        attempt += 1;
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
        };
      }
      if (cmd.operation === 'status') {
        if (attempt === 1) {
          return {
            ok: true,
            management: { kind: 'operation', operationId: cmd.operationId, phase: 'unknown' },
          };
        }
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' },
        };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    await act(async () => {
      (byTestID('settings.mcp.server.desktop-1.s1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.manage.edit') as HTMLButtonElement).click();
    });

    const nameInput = byTestID('settings.mcp.input.name') as HTMLInputElement;
    await act(async () => {
      setInputValue(nameInput, 'Linear Sync Check');
    });

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    const submitDuringSync = byTestID('settings.mcp.editor.submit') as HTMLButtonElement;
    expect(submitDuringSync.disabled).toBe(true);
    await act(async () => {
      submitDuringSync.click();
    });
    expect(runTickets).toEqual(['act-edit-1']);

    await act(async () => {
      releaseSyncList?.();
    });
    await flush();

    expect(runTickets).toEqual(['act-edit-1']);
    expect(byTestID('settings.mcp.editorSheet')).not.toBeNull();
    expect((byTestID('settings.mcp.input.name') as HTMLInputElement).value).toBe('Linear Sync Check');
    expect(byTestID('settings.mcp.errorNotice')?.textContent).toBe('settings.mcp.errors.unknownOutcome');
    expect((byTestID('settings.mcp.editor.submit') as HTMLButtonElement).disabled).toBe(false);

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(runTickets).toEqual(['act-edit-1', 'act-edit-2']);
    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
  });

  it('clears old state and reloads new account devices even when editor was open during account switch', async () => {
    h.devicesByAccount.set(1, [makeDesktopDevice('desktop-a1', 'Account One Mac')]);
    h.devicesByAccount.set(2, [makeDesktopDevice('desktop-a2', 'Account Two Mac')]);

    h.readDeviceList.mockImplementation(async () => ({
      devices: h.devicesByAccount.get(h.accountGeneration) ?? [],
    }));
    h.invoke.mockImplementation(async (deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      if (req.command?.command.operation === 'list') {
        return makeMcpPage(deviceId === 'desktop-a1' ? 1 : 2, deviceId === 'desktop-a1' ? 'A1 Server' : 'A2 Server');
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(byTestID('settings.mcp.device.desktop-a1')).not.toBeNull();

    await act(async () => {
      (byTestID('settings.mcp.server.desktop-a1.s1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.manage.edit') as HTMLButtonElement).click();
    });
    expect(byTestID('settings.mcp.editorSheet')).not.toBeNull();

    h.accountGeneration = 2;
    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
    expect(byTestID('settings.mcp.device.desktop-a1')).toBeNull();
    expect(byTestID('settings.mcp.device.desktop-a2')).not.toBeNull();
    expect(byTestID('settings.mcp.server.desktop-a2.s1')?.textContent).toBe('A2 Server');
    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
  });
});

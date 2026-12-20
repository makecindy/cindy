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

import McpSettingsScreen, { mcpCandidateSignature } from '../../app/settings/mcp';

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

function makeMcpPage(
  ticketSeq: number,
  serverName: string,
  url = 'https://mcp.linear.app/mcp',
  transport: 'http' | 'sse' = 'http',
  extraServers: Array<{ id: string; name: string; url: string; transport: 'http' | 'sse' }> = [],
) {
  const buildServerItem = (id: string, name: string, serverUrl: string, serverTransport: 'http' | 'sse') => ({
    id: `mcp:${id}`,
    label: name,
    status: 'available',
    actions: [
      {
        id: `act-edit-${id}-${ticketSeq}`,
        label: 'management.actions.edit',
        intent: 'edit',
        confirmation: 'management.mcpEndpointChange',
        expiresAt: 9999999999,
        fields: [
          { name: 'name', label: 'name', kind: 'text', required: true, maxLength: 60, value: name },
          { name: 'url', label: 'url', kind: 'text', required: false, maxLength: 512, value: serverUrl },
          {
            name: 'transport',
            label: 'transport',
            kind: 'select',
            required: true,
            maxLength: 16,
            value: serverTransport,
            options: [{ value: 'http', label: 'HTTP' }, { value: 'sse', label: 'SSE' }],
          },
        ],
      },
      {
        id: `act-token-${id}-${ticketSeq}`,
        label: 'management.setToken',
        intent: 'connect',
        expiresAt: 9999999999,
        fields: [
          { name: 'bearerToken', label: 'bearerToken', kind: 'password', required: true, maxLength: 512 },
        ],
      },
    ],
  });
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
        buildServerItem('s1', serverName, url, transport),
        ...extraServers.map((server) => buildServerItem(server.id, server.name, server.url, server.transport)),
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

    expect(runTickets).toEqual(['act-edit-s1-1']);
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

    expect(runTickets).toEqual(['act-edit-s1-1', 'act-edit-s1-2']);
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
    expect(runTickets).toEqual(['act-edit-s1-1']);

    await act(async () => {
      releaseSyncList?.();
    });
    await flush();

    expect(runTickets).toEqual(['act-edit-s1-1']);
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

    expect(runTickets).toEqual(['act-edit-s1-1', 'act-edit-s1-2']);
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

  it('prevents duplicate create when first create persists on desktop but reply status is unknown', async () => {
    let ticketSeq = 0;
    const createRuns: Array<{ actionId: string; operationId: string }> = [];
    const createdServers: Array<{ id: string; name: string; url: string; transport: 'http' | 'sse' }> = [];

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string; values?: Record<string, string> } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        return makeMcpPage(ticketSeq, 'Linear', 'https://mcp.linear.app/mcp', 'http', createdServers);
      }
      if (cmd.operation === 'run') {
        createRuns.push({ actionId: cmd.actionId!, operationId: cmd.operationId! });
        createdServers.push({
          id: `created-${createRuns.length}`,
          name: cmd.values?.name ?? '',
          url: cmd.values?.url ?? '',
          transport: cmd.values?.transport === 'sse' ? 'sse' : 'http',
        });
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
        };
      }
      if (cmd.operation === 'status') {
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'unknown' },
        };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    await act(async () => {
      (byTestID('settings.mcp.add.desktop-1') as HTMLButtonElement).click();
    });
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.url') as HTMLInputElement, 'https://mcp.notion.so/mcp');
    });
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.name') as HTMLInputElement, 'Notion');
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(createRuns).toHaveLength(1);
    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
    expect(byTestID('settings.mcp.feedback')?.textContent).toBe('settings.mcp.feedback.added');
    expect(byTestID('settings.mcp.server.desktop-1.created-1')?.textContent).toBe('Notion');
  });

  it('keeps draft and disables duplicate-creating submit when unknown create cannot be confirmed in synced list', async () => {
    let ticketSeq = 0;
    const createRuns: string[] = [];

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        return makeMcpPage(ticketSeq, 'Linear');
      }
      if (cmd.operation === 'run') {
        createRuns.push(cmd.actionId!);
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
        };
      }
      if (cmd.operation === 'status') {
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'unknown' },
        };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    await act(async () => {
      (byTestID('settings.mcp.add.desktop-1') as HTMLButtonElement).click();
    });
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.url') as HTMLInputElement, 'https://mcp.figma.com/mcp');
    });
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.name') as HTMLInputElement, 'Figma');
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(createRuns).toEqual(['act-create-1']);
    expect(byTestID('settings.mcp.editorSheet')).not.toBeNull();
    expect((byTestID('settings.mcp.input.name') as HTMLInputElement).value).toBe('Figma');
    expect((byTestID('settings.mcp.input.url') as HTMLInputElement).value).toBe('https://mcp.figma.com/mcp');
    expect(byTestID('settings.mcp.errorNotice')?.textContent).toBe('settings.mcp.errors.unknownOutcome');
    expect(byTestID('settings.mcp.editor.submit')).toBeNull();
  });

  it('preserves concurrent desktop transport change when mobile only renamed the server and retries with fresh ticket', async () => {
    let ticketSeq = 0;
    let desktopTransport: 'http' | 'sse' = 'http';
    let desktopName = 'Linear';
    const submittedPayloads: Array<{ actionId: string; values: Record<string, string> }> = [];
    let attempt = 0;

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string; values?: Record<string, string> } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        return makeMcpPage(ticketSeq, desktopName, 'https://mcp.linear.app/mcp', desktopTransport);
      }
      if (cmd.operation === 'run') {
        attempt += 1;
        submittedPayloads.push({ actionId: cmd.actionId!, values: { ...(cmd.values ?? {}) } });
        if (attempt === 1) {
          desktopTransport = 'sse';
        } else {
          desktopName = cmd.values?.name ?? desktopName;
          desktopTransport = cmd.values?.transport === 'sse' ? 'sse' : 'http';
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
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.name') as HTMLInputElement, 'Linear Renamed');
    });

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(submittedPayloads).toEqual([
      {
        actionId: 'act-edit-s1-1',
        values: { name: 'Linear Renamed', url: 'https://mcp.linear.app/mcp', transport: 'http' },
      },
    ]);
    expect(byTestID('settings.mcp.editorSheet')).not.toBeNull();
    expect((byTestID('settings.mcp.input.name') as HTMLInputElement).value).toBe('Linear Renamed');

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(h.alertSpy).not.toHaveBeenCalled();
    expect(submittedPayloads).toEqual([
      {
        actionId: 'act-edit-s1-1',
        values: { name: 'Linear Renamed', url: 'https://mcp.linear.app/mcp', transport: 'http' },
      },
      {
        actionId: 'act-edit-s1-2',
        values: { name: 'Linear Renamed', url: 'https://mcp.linear.app/mcp', transport: 'sse' },
      },
    ]);
    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
  });

  it('shows conflict confirmation when both mobile and desktop concurrently modified the same field', async () => {
    let ticketSeq = 0;
    let desktopName = 'Linear';
    const submittedPayloads: Array<{ actionId: string; values: Record<string, string> }> = [];
    let attempt = 0;

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string; values?: Record<string, string> } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        return makeMcpPage(ticketSeq, desktopName);
      }
      if (cmd.operation === 'run') {
        attempt += 1;
        submittedPayloads.push({ actionId: cmd.actionId!, values: { ...(cmd.values ?? {}) } });
        if (attempt === 1) {
          desktopName = 'Desktop Name';
        } else {
          desktopName = cmd.values?.name ?? desktopName;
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
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.name') as HTMLInputElement, 'Mobile Name');
    });

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(byTestID('settings.mcp.errorNotice')?.textContent).toBe('settings.mcp.errors.changed');
    expect((byTestID('settings.mcp.input.name') as HTMLInputElement).value).toBe('Mobile Name');

    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });

    expect(h.alertSpy).toHaveBeenCalledTimes(1);
    expect(submittedPayloads).toHaveLength(1);

    const buttons = h.alertSpy.mock.calls[0]?.[2] as Array<{ onPress?: () => void }>;
    await act(async () => {
      buttons[1]?.onPress?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(submittedPayloads).toEqual([
      {
        actionId: 'act-edit-s1-1',
        values: { name: 'Mobile Name', url: 'https://mcp.linear.app/mcp', transport: 'http' },
      },
      {
        actionId: 'act-edit-s1-2',
        values: { name: 'Mobile Name', url: 'https://mcp.linear.app/mcp', transport: 'http' },
      },
    ]);
    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
  });

  it('keeps unknown create unconfirmed when desktop masks URL of another same-name server', async () => {
    let ticketSeq = 0;
    const createRuns: string[] = [];
    let desktopAddedMaskedServer = false;

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        return makeMcpPage(
          ticketSeq,
          'Linear',
          'https://mcp.linear.app/mcp',
          'http',
          desktopAddedMaskedServer
            ? [{ id: 'desktop-other', name: 'Notion', url: '', transport: 'http' }]
            : [],
        );
      }
      if (cmd.operation === 'run') {
        createRuns.push(cmd.actionId!);
        desktopAddedMaskedServer = true;
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' },
        };
      }
      if (cmd.operation === 'status') {
        return {
          ok: true,
          management: { kind: 'operation', operationId: cmd.operationId, phase: 'unknown' },
        };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    await act(async () => {
      (byTestID('settings.mcp.add.desktop-1') as HTMLButtonElement).click();
    });
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.url') as HTMLInputElement, 'https://mcp.notion.so/mcp?env=prod');
    });
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.name') as HTMLInputElement, 'Notion');
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(createRuns).toEqual(['act-create-1']);
    expect(byTestID('settings.mcp.editorSheet')).not.toBeNull();
    expect((byTestID('settings.mcp.input.url') as HTMLInputElement).value).toBe('https://mcp.notion.so/mcp?env=prod');
    expect((byTestID('settings.mcp.input.name') as HTMLInputElement).value).toBe('Notion');
    expect(byTestID('settings.mcp.errorNotice')?.textContent).toBe('settings.mcp.errors.unknownOutcome');
    expect(byTestID('settings.mcp.feedback')).toBeNull();
    expect(byTestID('settings.mcp.editor.submit')).toBeNull();
  });

  it('includes endpoint-change confirmation when user also edits URL after a name conflict', async () => {
    let ticketSeq = 0;
    let desktopName = 'Linear';
    let desktopUrl = 'https://mcp.linear.app/mcp';
    const submittedPayloads: Array<{ actionId: string; values: Record<string, string> }> = [];
    let attempt = 0;

    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; actionId?: string; operationId?: string; values?: Record<string, string> } } };
      if (req.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req.command!.command;
      if (cmd.operation === 'list') {
        ticketSeq += 1;
        return makeMcpPage(ticketSeq, desktopName, desktopUrl);
      }
      if (cmd.operation === 'run') {
        attempt += 1;
        submittedPayloads.push({ actionId: cmd.actionId!, values: { ...(cmd.values ?? {}) } });
        if (attempt === 1) {
          desktopName = 'Desktop Name';
        } else {
          desktopName = cmd.values?.name ?? desktopName;
          desktopUrl = cmd.values?.url ?? desktopUrl;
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
    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.name') as HTMLInputElement, 'Mobile Name');
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    await act(async () => {
      setInputValue(byTestID('settings.mcp.input.url') as HTMLInputElement, 'https://new.linear.app/mcp');
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });

    expect(h.alertSpy).toHaveBeenCalledTimes(1);
    expect(h.alertSpy.mock.calls[0]?.[0]).toBe('settings.mcp.confirm.endpointChangeTitle');
    expect(String(h.alertSpy.mock.calls[0]?.[1])).toContain('settings.mcp.errors.changed');
    expect(String(h.alertSpy.mock.calls[0]?.[1])).toContain('settings.mcp.confirm.endpointChangeBody');
    expect(submittedPayloads).toHaveLength(1);

    const buttons = h.alertSpy.mock.calls[0]?.[2] as Array<{ onPress?: () => void }>;
    await act(async () => {
      buttons[1]?.onPress?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(submittedPayloads).toEqual([
      {
        actionId: 'act-edit-s1-1',
        values: { name: 'Mobile Name', url: 'https://mcp.linear.app/mcp', transport: 'http' },
      },
      {
        actionId: 'act-edit-s1-2',
        values: { name: 'Mobile Name', url: 'https://new.linear.app/mcp', transport: 'http' },
      },
    ]);
    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
  });
});

describe('McpSettingsScreen reload orchestration', () => {
  function countOpenInvokes(deviceId: string): number {
    return h.invoke.mock.calls.filter((call) => {
      const req = (call[2] as Array<{ op: string }> | undefined)?.[0];
      return call[0] === deviceId && req?.op === 'open';
    }).length;
  }

  function mockRelayListSuccess() {
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string } } } | undefined;
      if (req?.op === 'open') return OPEN_DESKTOP_OK;
      return makeMcpPage(1, 'Linear');
    });
  }

  async function rerenderWithPresenceTick() {
    h.presenceVersion += 1;
    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
  }

  async function advanceDebounceWindow() {
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    await flush();
  }

  it('fetches the first view immediately on mount without a debounce delay', async () => {
    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(countOpenInvokes('desktop-1')).toBe(1);
    expect(h.readDeviceList).toHaveBeenCalledTimes(1);
    expect(byTestID('settings.mcp.device.desktop-1')).not.toBeNull();
  });

  it('collapses five presence ticks with unchanged candidate set into a single inventory fetch', async () => {
    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();
    expect(countOpenInvokes('desktop-1')).toBe(1);

    for (let i = 0; i < 5; i += 1) {
      await rerenderWithPresenceTick();
      await flush();
    }
    await advanceDebounceWindow();

    expect(countOpenInvokes('desktop-1')).toBe(1);
    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
  });

  it('reloads exactly once after the debounce window when a device comes online during bursts', async () => {
    let deviceOnline = false;
    h.readDeviceList.mockImplementation(async () => ({
      devices: [{ ...makeDesktopDevice('desktop-1', 'Mac Studio'), online: deviceOnline }],
    }));
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();
    expect(countOpenInvokes('desktop-1')).toBe(0);

    deviceOnline = true;
    await rerenderWithPresenceTick();
    await act(async () => {
      await vi.advanceTimersByTimeAsync(600);
    });
    await rerenderWithPresenceTick();
    await flush();
    expect(countOpenInvokes('desktop-1')).toBe(0);

    await advanceDebounceWindow();

    expect(countOpenInvokes('desktop-1')).toBe(1);
    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect(byTestID('settings.mcp.device.desktop-1')).not.toBeNull();
  });

  it('reloads immediately on account change without waiting for the debounce window', async () => {
    h.devicesByAccount.set(1, [makeDesktopDevice('desktop-a1', 'Account One Mac')]);
    h.devicesByAccount.set(2, [makeDesktopDevice('desktop-a2', 'Account Two Mac')]);
    h.readDeviceList.mockImplementation(async () => ({
      devices: h.devicesByAccount.get(h.accountGeneration) ?? [],
    }));
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();
    expect(countOpenInvokes('desktop-a1')).toBe(1);

    h.accountGeneration = 2;
    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(byTestID('settings.mcp.device.desktop-a2')).not.toBeNull();
    expect(countOpenInvokes('desktop-a2')).toBe(1);
    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
  });

  it('stops scheduling inventory reloads once the screen is unmounted', async () => {
    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();
    expect(countOpenInvokes('desktop-1')).toBe(1);

    await rerenderWithPresenceTick();
    await act(async () => {
      root.unmount();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(1600);
    });
    await flush();

    expect(countOpenInvokes('desktop-1')).toBe(1);
    expect(h.readDeviceList).toHaveBeenCalledTimes(1);
  });

  it('keeps the empty state idle when a triggered reload finds no candidates again', async () => {
    h.readDeviceList.mockImplementation(async () => ({ devices: [] }));

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(byTestID('settings.mcp.emptyDevices')).not.toBeNull();
    expect((byTestID('settings.mcp.refresh') as HTMLButtonElement).disabled).toBe(false);

    await rerenderWithPresenceTick();
    await advanceDebounceWindow();

    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect.soft(byTestID('settings.mcp.emptyDevices')).not.toBeNull();
    expect.soft((byTestID('settings.mcp.refresh') as HTMLButtonElement).disabled).toBe(false);
  });

  it('lets the in-flight snapshot land when an overlapping triggered reload is skipped', async () => {
    let releaseSnapshot: (() => void) | null = null;
    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string } } } | undefined;
      if (req?.op === 'open') return OPEN_DESKTOP_OK;
      if (req?.command?.command.operation === 'list') {
        await new Promise<void>((resolve) => {
          releaseSnapshot = resolve;
        });
      }
      return makeMcpPage(1, 'Linear');
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(countOpenInvokes('desktop-1')).toBe(1);
    expect(host.textContent).toContain('settings.mcp.loading');

    await rerenderWithPresenceTick();
    await advanceDebounceWindow();

    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect(countOpenInvokes('desktop-1')).toBe(1);

    await act(async () => {
      releaseSnapshot?.();
    });
    await flush();

    expect.soft(byTestID('settings.mcp.server.desktop-1.s1')?.textContent).toBe('Linear');
    expect.soft(host.textContent).not.toContain('settings.mcp.loading');
  });

  it('performs a new inventory load on the next trigger after a failed one', async () => {
    let failReads = false;
    h.readDeviceList.mockImplementation(async () => {
      if (failReads) throw new Error('roster unavailable');
      return { devices: [makeDesktopDevice('desktop-1', 'Mac Studio')] };
    });
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(countOpenInvokes('desktop-1')).toBe(1);

    failReads = true;
    await rerenderWithPresenceTick();
    await advanceDebounceWindow();

    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect(byTestID('settings.mcp.errorNotice')?.textContent).toContain('settings.mcp.errors.loadDevicesFailed');

    failReads = false;
    await rerenderWithPresenceTick();
    await advanceDebounceWindow();

    expect(h.readDeviceList).toHaveBeenCalledTimes(3);
    expect(countOpenInvokes('desktop-1')).toBe(2);
    expect(byTestID('settings.mcp.errorNotice')).toBeNull();
  });

  it('clears the load error when a reload already waiting on the device list lands after a failed refresh', async () => {
    let gateReads = false;
    let releaseRead: (() => void) | null = null;
    h.readDeviceList.mockImplementation(async (options?: { fresh?: boolean }) => {
      if (options?.fresh) throw new Error('roster unavailable');
      if (gateReads) {
        await new Promise<void>((resolve) => {
          releaseRead = resolve;
        });
      }
      return { devices: [makeDesktopDevice('desktop-1', 'Mac Studio')] };
    });
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(countOpenInvokes('desktop-1')).toBe(1);

    gateReads = true;
    await rerenderWithPresenceTick();
    await advanceDebounceWindow();

    expect(h.readDeviceList).toHaveBeenCalledTimes(2);

    await act(async () => {
      (byTestID('settings.mcp.refresh') as HTMLButtonElement).click();
    });
    await flush();

    expect(byTestID('settings.mcp.errorNotice')?.textContent).toContain('settings.mcp.errors.loadDevicesFailed');

    await act(async () => {
      releaseRead?.();
    });
    await flush();

    expect.soft(byTestID('settings.mcp.errorNotice')).toBeNull();
    expect(byTestID('settings.mcp.server.desktop-1.s1')?.textContent).toBe('Linear');
  });

  it('defers a debounced reload that comes due while a save is in flight in the editor', async () => {
    let deviceName = 'Mac Studio';
    let releaseRun: (() => void) | null = null;
    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', deviceName)],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; operationId?: string } } } | undefined;
      if (req?.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req?.command?.command;
      if (cmd?.operation === 'list') return makeMcpPage(1, 'Linear');
      if (cmd?.operation === 'run') {
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' } };
      }
      if (cmd?.operation === 'status') {
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' } };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    deviceName = 'Mac Studio Pro';
    await rerenderWithPresenceTick();

    await act(async () => {
      (byTestID('settings.mcp.server.desktop-1.s1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.manage.edit') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    expect((byTestID('settings.mcp.editor.submit') as HTMLButtonElement).disabled).toBe(true);

    await advanceDebounceWindow();

    await act(async () => {
      releaseRun?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect.soft(byTestID('settings.mcp.editorSheet')).toBeNull();
    expect.soft(byTestID('settings.mcp.feedback')?.textContent).toBe('settings.mcp.feedback.saved');
    expect(h.readDeviceList).toHaveBeenCalledTimes(2);
    expect(byTestID('settings.mcp.device.desktop-1')?.getAttribute('data-title')).toBe('Mac Studio Pro');
  });

  it('defers a triggered reload whose device list lands while a save is in flight in the editor', async () => {
    let deviceName = 'Mac Studio';
    let releaseRead: (() => void) | null = null;
    let releaseRun: (() => void) | null = null;
    let reads = 0;
    h.readDeviceList.mockImplementation(async () => {
      reads += 1;
      if (reads === 2) await new Promise<void>((resolve) => { releaseRead = resolve; });
      return { devices: [makeDesktopDevice('desktop-1', deviceName)] };
    });
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; operationId?: string } } } | undefined;
      if (req?.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req?.command?.command;
      if (cmd?.operation === 'list') return makeMcpPage(1, 'Linear');
      if (cmd?.operation === 'run') {
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' } };
      }
      if (cmd?.operation === 'status') {
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' } };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    deviceName = 'Mac Studio Pro';
    await rerenderWithPresenceTick();
    await advanceDebounceWindow();
    expect(releaseRead).toBeTypeOf('function');

    await act(async () => {
      (byTestID('settings.mcp.server.desktop-1.s1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.manage.edit') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    expect((byTestID('settings.mcp.editor.submit') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      releaseRead?.();
    });
    await act(async () => {
      releaseRun?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect.soft(byTestID('settings.mcp.editorSheet')).toBeNull();
    expect.soft(byTestID('settings.mcp.feedback')?.textContent).toBe('settings.mcp.feedback.saved');
    expect(byTestID('settings.mcp.device.desktop-1')?.getAttribute('data-title')).toBe('Mac Studio Pro');
  });

  it('reloads on a later trigger after an online desktop only returned an unavailable snapshot', async () => {
    let openReply: unknown = null;
    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string } } } | undefined;
      if (req?.op === 'open') return openReply;
      if (req?.command?.command?.operation === 'list') return makeMcpPage(1, 'Linear');
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(countOpenInvokes('desktop-1')).toBe(1);
    expect(byTestID('settings.mcp.server.desktop-1.s1')).toBeNull();

    openReply = OPEN_DESKTOP_OK;
    await rerenderWithPresenceTick();
    await advanceDebounceWindow();

    expect(countOpenInvokes('desktop-1')).toBe(2);
    expect(byTestID('settings.mcp.server.desktop-1.s1')?.textContent).toBe('Linear');
  });

  it('keeps the newest roster when two manual refreshes overlap and the older reply lands first', async () => {
    let releaseOlder: (() => void) | null = null;
    let releaseNewer: (() => void) | null = null;
    let reads = 0;
    h.readDeviceList.mockImplementation(async () => {
      reads += 1;
      if (reads === 2) {
        await new Promise<void>((resolve) => { releaseOlder = resolve; });
        return { devices: [makeDesktopDevice('desktop-1', 'Older Name')] };
      }
      if (reads === 3) {
        await new Promise<void>((resolve) => { releaseNewer = resolve; });
        return { devices: [makeDesktopDevice('desktop-1', 'Newest Name')] };
      }
      return { devices: [makeDesktopDevice('desktop-1', 'Initial Name')] };
    });
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();
    const title = () => byTestID('settings.mcp.device.desktop-1')?.getAttribute('data-title');
    expect(title()).toBe('Initial Name');

    await act(async () => {
      (byTestID('settings.mcp.refresh') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.refresh') as HTMLButtonElement).click();
    });
    expect(releaseNewer).toBeTypeOf('function');

    await act(async () => {
      releaseOlder?.();
    });
    await flush();

    await act(async () => {
      releaseNewer?.();
    });
    await flush();
    expect(title()).toBe('Newest Name');
  });

  it('defers a manual refresh whose device list lands while a save is in flight in the editor and runs it after the editor closes', async () => {
    let releaseRead: (() => void) | null = null;
    let releaseRun: (() => void) | null = null;
    let reads = 0;
    const freshFlags: boolean[] = [];
    const names = ['Initial Name', 'Held Refresh', 'Deferred Refresh'];
    h.readDeviceList.mockImplementation(async (options?: { fresh?: boolean }) => {
      const index = reads;
      reads += 1;
      freshFlags.push(Boolean(options?.fresh));
      if (index === 1) await new Promise<void>((resolve) => { releaseRead = resolve; });
      return { devices: [makeDesktopDevice('desktop-1', names[Math.min(index, names.length - 1)])] };
    });
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; operationId?: string } } } | undefined;
      if (req?.op === 'open') return OPEN_DESKTOP_OK;
      const cmd = req?.command?.command;
      if (cmd?.operation === 'list') return makeMcpPage(1, 'Linear');
      if (cmd?.operation === 'run') {
        await new Promise<void>((resolve) => {
          releaseRun = resolve;
        });
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' } };
      }
      if (cmd?.operation === 'status') {
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' } };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();
    const title = () => byTestID('settings.mcp.device.desktop-1')?.getAttribute('data-title');
    expect(title()).toBe('Initial Name');

    await act(async () => {
      (byTestID('settings.mcp.refresh') as HTMLButtonElement).click();
    });
    expect(releaseRead).toBeTypeOf('function');

    await act(async () => {
      (byTestID('settings.mcp.server.desktop-1.s1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.manage.edit') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    expect((byTestID('settings.mcp.editor.submit') as HTMLButtonElement).disabled).toBe(true);

    await act(async () => {
      releaseRead?.();
    });
    await act(async () => {
      releaseRun?.();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect.soft(byTestID('settings.mcp.editorSheet')).toBeNull();
    expect.soft(byTestID('settings.mcp.feedback')?.textContent).toBe('settings.mcp.feedback.saved');
    expect(title()).toBe('Deferred Refresh');
    expect(freshFlags.slice(0, 3)).toEqual([false, true, true]);
  });

  it('reloads on a later trigger after a post-save reload only returned an unavailable snapshot', async () => {
    let openFails = false;
    h.readDeviceList.mockImplementation(async () => ({
      devices: [makeDesktopDevice('desktop-1', 'Mac Studio')],
    }));
    h.invoke.mockImplementation(async (_deviceId: string, _channel: string, args?: unknown[]) => {
      const req = args?.[0] as { op: string; command?: { command: { operation: string; operationId?: string } } } | undefined;
      if (req?.op === 'open') return openFails ? null : OPEN_DESKTOP_OK;
      const cmd = req?.command?.command;
      if (cmd?.operation === 'list') return makeMcpPage(1, 'Linear');
      if (cmd?.operation === 'run') {
        openFails = true;
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'running' } };
      }
      if (cmd?.operation === 'status') {
        return { ok: true, management: { kind: 'operation', operationId: cmd.operationId, phase: 'succeeded' } };
      }
      return { ok: false, code: 'UNEXPECTED' };
    });

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(byTestID('settings.mcp.server.desktop-1.s1')?.textContent).toBe('Linear');

    await act(async () => {
      (byTestID('settings.mcp.server.desktop-1.s1') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.manage.edit') as HTMLButtonElement).click();
    });
    await act(async () => {
      (byTestID('settings.mcp.editor.submit') as HTMLButtonElement).click();
    });
    await act(async () => {
      await vi.advanceTimersByTimeAsync(400);
    });
    await flush();

    expect(byTestID('settings.mcp.editorSheet')).toBeNull();
    expect(byTestID('settings.mcp.feedback')?.textContent).toBe('settings.mcp.feedback.saved');
    expect(byTestID('settings.mcp.server.desktop-1.s1')).toBeNull();
    const opensAfterSave = countOpenInvokes('desktop-1');

    openFails = false;
    await rerenderWithPresenceTick();
    await advanceDebounceWindow();

    expect(countOpenInvokes('desktop-1')).toBe(opensAfterSave + 1);
    expect(byTestID('settings.mcp.server.desktop-1.s1')?.textContent).toBe('Linear');
  });

  it('ignores an older directory failure that lands after a newer trigger read found nothing changed', async () => {
    let releaseOlder: (() => void) | null = null;
    let reads = 0;
    h.readDeviceList.mockImplementation(async () => {
      reads += 1;
      if (reads === 2) {
        await new Promise<void>((resolve) => { releaseOlder = resolve; });
        throw new Error('roster unavailable');
      }
      return { devices: [makeDesktopDevice('desktop-1', 'Mac Studio')] };
    });
    mockRelayListSuccess();

    await act(async () => {
      root.render(<McpSettingsScreen />);
    });
    await flush();

    expect(byTestID('settings.mcp.server.desktop-1.s1')?.textContent).toBe('Linear');

    await rerenderWithPresenceTick();
    await advanceDebounceWindow();
    expect(releaseOlder).toBeTypeOf('function');

    await rerenderWithPresenceTick();
    await advanceDebounceWindow();
    expect(h.readDeviceList).toHaveBeenCalledTimes(3);

    await act(async () => {
      releaseOlder?.();
    });
    await flush();

    expect.soft(byTestID('settings.mcp.errorNotice')).toBeNull();
    expect(byTestID('settings.mcp.server.desktop-1.s1')?.textContent).toBe('Linear');
  });
});

describe('mcpCandidateSignature', () => {
  it('tracks candidate identity, name, online and remote-control state but ignores busy flips', () => {
    const base = [makeDesktopDevice('desktop-1', 'Mac Studio')];
    expect(mcpCandidateSignature([{ ...makeDesktopDevice('desktop-1', 'Mac Studio'), busy: true }]))
      .toBe(mcpCandidateSignature(base));
    expect(mcpCandidateSignature([{ ...makeDesktopDevice('desktop-1', 'Mac Studio'), name: 'Renamed' }]))
      .not.toBe(mcpCandidateSignature(base));
    expect(mcpCandidateSignature([{ ...makeDesktopDevice('desktop-1', 'Mac Studio'), online: false }]))
      .not.toBe(mcpCandidateSignature(base));
    expect(mcpCandidateSignature([{ ...makeDesktopDevice('desktop-1', 'Mac Studio'), remoteControlEnabled: false }]))
      .not.toBe(mcpCandidateSignature(base));
    expect(mcpCandidateSignature([makeDesktopDevice('desktop-2', 'Mac Studio')]))
      .not.toBe(mcpCandidateSignature(base));
    expect(mcpCandidateSignature([
      makeDesktopDevice('desktop-1', 'Mac Studio'),
      makeDesktopDevice('desktop-2', 'Mac Studio'),
    ])).not.toBe(mcpCandidateSignature(base));
  });
});

// @vitest-environment jsdom

import { act, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import { createInstance } from 'i18next';
import zhCN from '../../../i18n/locales/zh-CN/common.json';
import zhTW from '../../../i18n/locales/zh-TW/common.json';
import en from '../../../i18n/locales/en/common.json';
import ja from '../../../i18n/locales/ja/common.json';
import ko from '../../../i18n/locales/ko/common.json';

beforeAll(() => {
  vi.stubGlobal('ResizeObserver', class { observe() {} unobserve() {} disconnect() {} });
});

import {
  WORKLOUDER_CODEX_EMPTY_DEVICE_STATE,
  createWorkLouderCodexDefaultSettings,
} from '../../../../shared/workLouderCodex';

const mocks = vi.hoisted(() => ({
  setSettings: vi.fn(),
  resetSettings: vi.fn(),
  openInputMonitoringSettings: vi.fn(),
  reload: vi.fn(),
  setGuardEnabled: vi.fn(),
  recoverGuard: vi.fn(),
  guardRestartRequired: false,
  guardStatus: 'disabled' as
    | 'disabled'
    | 'paused'
    | 'protecting'
    | 'intercepted'
    | 'recovery-required',
  translate: null as ((key: string) => string) | null,
  setLayoutPreviewActive: vi.fn(),
  previewListeners: [] as Array<
    (input: {
      part: string;
      pressed: boolean;
      turn?: number;
      angle?: number;
      distance?: number;
    }) => void
  >,
  /** Which rule the six task keys follow; drives whether they are clickable. */
  agentSource: 'sidebar' as string,
  customAgentKeys: null as ReturnType<typeof createWorkLouderCodexDefaultSettings>['customAgentKeys'] | null,
  profiles: [] as Array<{
    id: string;
    name: string;
    enabled: boolean;
    status?: 'active' | 'paused' | 'error' | 'archived' | 'deleting';
    pinnedAt?: number | null;
    hiddenAt?: number | null;
    lastMessageAt?: number | null;
    createdAt?: number;
    sessions?: Array<{ id: string; kind: string; updatedAt: number }>;
  }>,
  profileLoadState: 'ready' as 'pending' | 'ready' | 'error',
  ensureBotProfilesLoaded: vi.fn().mockResolvedValue([]),
  remoteBots: [] as Array<{
    id: string;
    deviceId: string;
    deviceName: string;
    name: string;
    avatar: string;
    avatarColor: string;
    description: string;
    preview: string;
    activityAt: number;
    sessionId: string | null;
    online: boolean;
    connectionKnown?: boolean;
  }>,
  devices: [] as Array<{ deviceId: string; name: string }>,
  cloud: {
    enabled: false,
    selfDeviceId: null as string | null,
    demotedBotIds: [] as string[],
    actors: [] as Array<{
      externalId: string;
      name: string;
      avatar?: string | null;
      homeDeviceId?: string | null;
      homeDevice?: { name?: string | null } | null;
      profileFailure?: unknown;
    }>,
  },
  layout: null as ReturnType<typeof createWorkLouderCodexDefaultSettings>['layout'] | null,
  deviceEnabled: true,
  connectionStatus: 'connected' as 'connected' | 'error',
  connectionReason: null as 'device-in-use' | 'permission-required' | 'connection-failed' | null,
  deviceType: 'codex-micro' as 'codex-micro' | 'creator-micro-2',
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, params?: Record<string, unknown>) => {
      if (mocks.translate) return mocks.translate(key);
      if (params && 'name' in params) return `${key}:${String(params.name)}`;
      return key;
    },
  }),
}));

vi.mock('@/hooks/useCodexMicroGuard', () => ({
  useCodexMicroGuard: () => ({
    state: {
      supported: true,
      enabled: mocks.guardStatus === 'protecting' || mocks.guardStatus === 'intercepted',
      status: mocks.guardStatus,
      restartRequired: mocks.guardRestartRequired,
    },
    loading: false,
    saving: false,
    error: false,
    setEnabled: mocks.setGuardEnabled,
    recover: mocks.recoverGuard,
    reload: vi.fn(),
  }),
}));

vi.mock('@/hooks/useWorkLouderCodex', () => ({
  useWorkLouderCodex: () => ({
    state: {
      connectionStatus: mocks.connectionStatus,
      connectionReason: mocks.connectionReason,
      devicePresent: true,
      device: {
        ...WORKLOUDER_CODEX_EMPTY_DEVICE_STATE,
        deviceType: mocks.deviceType,
        isUsbConnection: true,
      },
      settings: {
        ...createWorkLouderCodexDefaultSettings(mocks.deviceType),
        deviceEnabled: mocks.deviceEnabled,
        lightingBrightness: 70,
        agentSource: mocks.agentSource,
        customAgentKeys: mocks.customAgentKeys ?? createWorkLouderCodexDefaultSettings().customAgentKeys,
        layout: mocks.layout ?? createWorkLouderCodexDefaultSettings(mocks.deviceType).layout,
      },
      agentSlots: Array.from({ length: 6 }, (_, slot) => ({
        slot,
        sessionId: null,
        title: null,
        action: null,
      })),
      taskOptions: [],
      agentSlotCount: 6,
    },
    loading: false,
    saving: false,
    error: null,
    setSettings: mocks.setSettings,
    resetSettings: mocks.resetSettings,
    openInputMonitoringSettings: mocks.openInputMonitoringSettings,
    reload: mocks.reload,
  }),
}));

vi.mock('@/features/skillhub/hooks/useSkillhub', () => ({
  useSkillhub: () => ({
    skills: [],
    bootstrapped: true,
    refresh: vi.fn(),
  }),
}));

vi.mock('@/features/bots/botStore', () => ({
  useBotProfiles: () =>
    mocks.profiles.map((profile, index) => ({
      createdAt: profile.createdAt ?? index + 1,
      sessions: profile.sessions ?? [],
      ...profile,
    })),
  useBotProfilesLoadState: () => mocks.profileLoadState,
  ensureBotProfilesLoaded: (...args: unknown[]) => mocks.ensureBotProfilesLoaded(...args),
}));

vi.mock('@/features/bots/useRemoteBots', () => ({
  useRemoteBotsMirror: () => mocks.remoteBots,
}));

vi.mock('@/features/bots/companionCloudStore', () => ({
  useCompanionCloud: () => mocks.cloud,
}));

vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => mocks.devices,
}));

import {
  buildWorkLouderBotCatalog,
  resolveWorkLouderBotBinding,
} from '../WorkLouderCodexActionSelect';
import { WorkLouderCodexEntry, WorkLouderCodexSettings } from '../WorkLouderCodexSettings';

async function chooseSelectOption(
  trigger: string | HTMLElement,
  optionName: string,
): Promise<void> {
  const combobox =
    typeof trigger === 'string' ? screen.getByRole('combobox', { name: trigger }) : trigger;
  fireEvent.keyDown(combobox, { key: 'Enter' });
  fireEvent.click(await screen.findByRole('option', { name: optionName }));
}

describe('WorkLouderCodexSettings', () => {
  beforeEach(() => {
    vi.clearAllMocks();
    Element.prototype.scrollIntoView = vi.fn();
    mocks.agentSource = 'sidebar';
    mocks.customAgentKeys = null;
    mocks.profiles = [];
    mocks.profileLoadState = 'ready';
    mocks.remoteBots = [];
    mocks.devices = [];
    mocks.cloud = {
      enabled: false,
      selfDeviceId: null,
      demotedBotIds: [],
      actors: [],
    };
    mocks.layout = createWorkLouderCodexDefaultSettings().layout;
    mocks.guardStatus = 'disabled';
    mocks.translate = null;
    mocks.guardRestartRequired = false;
    mocks.deviceEnabled = true;
    mocks.connectionStatus = 'connected';
    mocks.connectionReason = null;
    mocks.deviceType = 'codex-micro';
    mocks.previewListeners = [];
    Object.defineProperty(window, 'electronAPI', {
      configurable: true,
      value: {
        workLouderCodex: {
          setLayoutPreviewActive: mocks.setLayoutPreviewActive,
          onPreviewInput: (
            callback: (input: {
              part: string;
              pressed: boolean;
              turn?: number;
              angle?: number;
              distance?: number;
            }) => void,
          ) => {
            mocks.previewListeners.push(callback);
            return () => {
              mocks.previewListeners = mocks.previewListeners.filter((item) => item !== callback);
            };
          },
        },
      },
    });
  });

  afterEach(() => {
    Reflect.deleteProperty(window, 'electronAPI');
  });

  it('renders a keyboard-shortcuts entry with live connection status', () => {
    const onOpen = vi.fn();
    render(
      <WorkLouderCodexEntry
        state={{
          connectionStatus: 'connected',
          connectionReason: null,
          devicePresent: true,
          device: { ...WORKLOUDER_CODEX_EMPTY_DEVICE_STATE },
          settings: { ...createWorkLouderCodexDefaultSettings(), deviceEnabled: true },
          agentSlots: Array.from({ length: 6 }, (_, slot) => ({
            slot,
            sessionId: null,
            title: null,
            action: null,
          })),
          taskOptions: [],
          agentSlotCount: 6,
        }}
        loading={false}
        onOpen={onOpen}
      />,
    );

    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.openAria' }),
    );

    expect(onOpen).toHaveBeenCalledOnce();
    expect(screen.queryByText('settings.shortcuts.workLouderCodex.beta')).toBeNull();
    expect(
      screen.getByText('settings.shortcuts.workLouderCodex.connection.status.connected'),
    ).toBeTruthy();
  });

  it('shows off on the shortcuts entry when the keyboard is present but this instance is off', () => {
    render(
      <WorkLouderCodexEntry
        state={{
          connectionStatus: 'connecting',
          connectionReason: null,
          devicePresent: true,
          device: { ...WORKLOUDER_CODEX_EMPTY_DEVICE_STATE },
          settings: createWorkLouderCodexDefaultSettings(),
          agentSlots: Array.from({ length: 6 }, (_, slot) => ({
            slot,
            sessionId: null,
            title: null,
            action: null,
          })),
          taskOptions: [],
          agentSlotCount: 6,
        }}
        loading={false}
        onOpen={vi.fn()}
      />,
    );

    expect(
      screen.getByText('settings.shortcuts.workLouderCodex.connection.status.disabled'),
    ).toBeTruthy();
    expect(
      screen.queryByText('settings.shortcuts.workLouderCodex.connection.status.connected'),
    ).toBeNull();
    expect(
      screen.queryByText('settings.shortcuts.workLouderCodex.connection.status.connecting'),
    ).toBeNull();
  });

  it('shows the six task keys and writes the settings that remain on the panel', async () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    expect(screen.getByRole('button', { name: /AG00/ })).toBeTruthy();
    expect(screen.getByRole('button', { name: /AG05/ })).toBeTruthy();
    expect(
      screen.queryByText('settings.shortcuts.workLouderCodex.device.inputMonitoring.label'),
    ).toBeNull();
    expect(screen.getByText('Codex Micro')).toBeTruthy();
    expect(screen.getByText('USB')).toBeTruthy();
    expect(
      screen.getByTestId('worklouder-codex-keyboard-layout').parentElement?.className,
    ).toContain('justify-center');
    expect(mocks.setLayoutPreviewActive).toHaveBeenCalledWith(true, 'codex-micro');

    const slider = screen.getByRole('slider', {
      name: 'settings.shortcuts.workLouderCodex.lighting.brightness.aria',
    });
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    fireEvent.keyDown(slider, { key: 'ArrowLeft' });
    expect(mocks.setSettings).toHaveBeenCalledWith({ lightingBrightness: 40 });

    await chooseSelectOption(
      'settings.shortcuts.workLouderCodex.lighting.autoDim.aria',
      'settings.shortcuts.workLouderCodex.lighting.autoDim.options.10-minutes',
    );
    expect(mocks.setSettings).toHaveBeenCalledWith({ lightingAutoDim: '10-minutes' });
  });

  it.each(['codex-micro', 'creator-micro-2'] as const)(
    'shares Codex protection and recovery for %s',
    (model) => {
      mocks.deviceType = model;
      mocks.layout = createWorkLouderCodexDefaultSettings(model).layout;
      const { unmount } = render(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);

      fireEvent.click(
        screen.getByRole('switch', {
          name: 'settings.shortcuts.workLouderCodex.codexGuard.aria',
        }),
      );
      expect(mocks.setGuardEnabled).toHaveBeenCalledWith(true);
      expect(
        screen.queryByText('settings.shortcuts.workLouderCodex.codexGuard.status.disabled'),
      ).toBeNull();
      unmount();

      mocks.guardStatus = 'recovery-required';
      render(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);
      fireEvent.click(
        screen.getByRole('button', {
          name: 'settings.shortcuts.workLouderCodex.codexGuard.recover',
        }),
      );
      expect(mocks.recoverGuard).toHaveBeenCalledOnce();
    },
  );

  it.each(['codex-micro', 'creator-micro-2'] as const)(
    'places compatibility last and only shows a needed restart for %s',
    (model) => {
      mocks.deviceType = model;
      mocks.layout = createWorkLouderCodexDefaultSettings(model).layout;
      mocks.guardStatus = 'protecting';
      const { rerender, container } = render(
        <WorkLouderCodexSettings model={model} onBack={vi.fn()} />,
      );
      const prefix = 'settings.shortcuts.workLouderCodex.codexGuard';
      expect(container.firstElementChild?.lastElementChild?.textContent).toContain(
        `${prefix}.label`,
      );
      expect(screen.queryByText(`${prefix}.restartRequired`)).toBeNull();
      expect(screen.queryByText(`${prefix}.descriptions.protecting`)).toBeNull();

      mocks.guardRestartRequired = true;
      rerender(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);
      const hint = screen.getByText(`${prefix}.restartRequired`);
      const toggle = screen.getByRole('switch', { name: `${prefix}.aria` });
      expect(hint.compareDocumentPosition(toggle) & Node.DOCUMENT_POSITION_FOLLOWING).toBeTruthy();

      mocks.guardRestartRequired = false;
      rerender(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);
      expect(screen.queryByText(`${prefix}.restartRequired`)).toBeNull();
      mocks.guardRestartRequired = true;
      mocks.guardStatus = 'disabled';
      rerender(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);
      expect(screen.queryByText(`${prefix}.restartRequired`)).toBeNull();
    },
  );

  it.each(['codex-micro', 'creator-micro-2'] as const)(
    'disables the paused protection switch while retaining recovery for %s',
    (model) => {
      mocks.deviceType = model;
      mocks.layout = createWorkLouderCodexDefaultSettings(model).layout;
      mocks.guardStatus = 'paused';
      const { rerender } = render(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);
      const toggle = screen.getByRole('switch', {
        name: 'settings.shortcuts.workLouderCodex.codexGuard.aria',
      });
      expect(toggle.getAttribute('aria-checked')).toBe('false');
      expect(toggle.hasAttribute('disabled')).toBe(true);
      fireEvent.click(toggle);
      expect(mocks.setGuardEnabled).not.toHaveBeenCalled();
      expect(
        screen.getByText('settings.shortcuts.workLouderCodex.codexGuard.descriptions.paused'),
      ).toBeTruthy();
      mocks.guardStatus = 'recovery-required';
      rerender(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);
      fireEvent.click(
        screen.getByRole('button', {
          name: 'settings.shortcuts.workLouderCodex.codexGuard.recover',
        }),
      );
      expect(mocks.recoverGuard).toHaveBeenCalledOnce();
    },
  );

  it.each([
    ['zh-CN', zhCN],
    ['zh-TW', zhTW],
    ['en', en],
    ['ja', ja],
    ['ko', ko],
  ] as const)(
    'renders the real %s pause and recovery copy without falling back to a key',
    async (locale, catalog) => {
      const i18n = createInstance();
      await i18n.init({
        lng: locale,
        fallbackLng: false,
        resources: { [locale]: { translation: catalog } },
      });
      mocks.translate = (key) => String(i18n.t(key));
      mocks.guardStatus = 'paused';
      const copy = catalog.settings.shortcuts.workLouderCodex.codexGuard;
      const { rerender } = render(<WorkLouderCodexSettings onBack={vi.fn()} />);
      const text = screen.getByText(copy.descriptions.paused).textContent!;
      expect(text).not.toContain('?');
      if (locale === 'zh-CN') expect(text).toContain('已暂停');
      expect(screen.getByRole('switch', { name: copy.aria }).hasAttribute('disabled')).toBe(true);
      mocks.guardStatus = 'recovery-required';
      rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
      expect(screen.getByText(copy.descriptions['recovery-required'])).toBeTruthy();
      expect(screen.getByRole('button', { name: copy.recover })).toBeTruthy();
    },
  );

  it('sets all six task keys at once, since they follow one shared rule', async () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    // One control for the set, not one per key.
    await chooseSelectOption(
      'settings.shortcuts.workLouderCodex.agentKeys.source.label',
      'settings.shortcuts.workLouderCodex.agentKeys.source.options.last-sent',
    );
    expect(mocks.setSettings).toHaveBeenCalledWith({ agentSource: 'last-sent' });

    fireEvent.click(
      screen.getByRole('switch', {
        name: 'settings.shortcuts.workLouderCodex.connection.toggle.aria',
      }),
    );
    expect(mocks.setSettings).toHaveBeenCalledWith({ deviceEnabled: false });

    fireEvent.click(
      screen.getByRole('switch', {
        name: 'settings.shortcuts.workLouderCodex.agentKeys.singleTap.aria',
      }),
    );
    expect(mocks.setSettings).toHaveBeenCalledWith({ singleTapAgentKeys: false });
  });

  it('only lets a task key be set on its own under "custom"', async () => {
    mocks.agentSource = 'custom';
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    // Now each key is its own target, and its editor writes only that slot on Save.
    fireEvent.click(screen.getByRole('button', { name: /AG02/ }));
    await chooseSelectOption('settings.shortcuts.workLouderCodex.actions.choose', 'New Task');
    expect(mocks.setSettings).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
    );

    expect(mocks.setSettings).toHaveBeenCalledWith({
      customAgentKeys: [null, null, { type: 'command', commandId: 'newTask' }, null, null, null],
    });
  });

  // Unit, the unified programmable key editor. Verifies single-dialog keyboard role traversal
  // without focus steal or premature writes, disabled Save until buddy picked, rename/paused/unavailable
  // handling, 2U merge disabling task role & clearing covered bindings, and local/remote grouping + snapshot order.
  it('switches roles in one dialog with keyboard focus intact, commits on Save, and handles rename/paused/unavailable', async () => {
    mocks.profiles = [{ id: 'bot_stable', name: 'Sample Buddy', enabled: true }];
    const { rerender } = render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /AG02/ }));
    const taskRadio = screen.getByRole('radio', {
      name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task',
    });
    taskRadio.focus();
    fireEvent.keyDown(taskRadio, { key: 'ArrowRight' });
    const actionRadio = screen.getByRole('radio', {
      name: 'settings.shortcuts.workLouderCodex.agentKeys.role.action',
    });
    expect(document.activeElement).toBe(actionRadio);
    expect(mocks.setSettings).not.toHaveBeenCalled();

    fireEvent.keyDown(actionRadio, { key: 'ArrowRight' });
    const botRadio = screen.getByRole('radio', {
      name: 'settings.shortcuts.workLouderCodex.agentKeys.role.bot',
    });
    expect(document.activeElement).toBe(botRadio);
    expect(mocks.setSettings).not.toHaveBeenCalled();

    const saveButton = screen.getByRole('button', {
      name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
    }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(true);

    const selectName = 'settings.shortcuts.workLouderCodex.actions.chooseBot';
    await chooseSelectOption(selectName, 'Sample Buddy');
    expect(mocks.setSettings).not.toHaveBeenCalled();
    expect(saveButton.disabled).toBe(false);

    fireEvent.click(saveButton);
    expect(mocks.setSettings).toHaveBeenCalledTimes(1);
    const lastPatch = mocks.setSettings.mock.calls.at(-1)?.[0] as {
      layout?: ReturnType<typeof createWorkLouderCodexDefaultSettings>['layout'];
    };
    expect(lastPatch?.layout?.taskKeys).not.toContain('AG02');
    expect(lastPatch?.layout?.slots.AG02?.action).toEqual({ type: 'bot', botId: 'bot_stable' });
    mocks.layout = lastPatch.layout!;

    // Reopen and verify live rename, paused name retention, and unavailable error + role release.
    mocks.profiles = [{ id: 'bot_stable', name: 'Renamed Buddy', enabled: true }];
    rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /AG02/ }));
    const combobox = () => screen.getByRole('combobox', { name: selectName });
    expect(combobox().textContent).toContain('Renamed Buddy');

    mocks.profiles = [{ id: 'bot_stable', name: 'Renamed Buddy', enabled: false, status: 'paused' }];
    rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
    expect(combobox().textContent).toContain('botPausedNamed:Renamed Buddy');
    expect(combobox().getAttribute('aria-invalid')).toBeNull();

    mocks.profiles = [];
    rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
    expect(combobox().textContent).toContain('settings.shortcuts.workLouderCodex.actions.botUnavailable');
    expect(combobox().getAttribute('aria-invalid')).toBe('true');
    expect(
      (screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
      }) as HTMLButtonElement).disabled,
    ).toBe(true);

    // Release the unavailable buddy key by switching back to Task key and saving.
    fireEvent.click(
      screen.getByRole('radio', { name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task' }),
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
    );
    const releasedPatch = mocks.setSettings.mock.calls.at(-1)?.[0] as {
      layout?: ReturnType<typeof createWorkLouderCodexDefaultSettings>['layout'];
    };
    expect(releasedPatch?.layout?.taskKeys).toContain('AG02');
    expect(releasedPatch?.layout?.slots.AG02?.action).toBeNull();
  });

  // Unit, 2U merge boundaries and buddy catalog states. Verifies merged keys cannot switch to task role,
  // merging over a buddy key clears the covered slot, and grouped/snapshot/loading/error/empty states work.
  it('enforces 2U merge buddy rules and grouped/stable/loading/error/empty buddy states', async () => {
    const defaults = createWorkLouderCodexDefaultSettings();
    mocks.layout = {
      ...defaults.layout,
      taskKeys: ['AG00', 'AG02', 'AG03', 'AG04', 'AG05'],
      slots: {
        ...defaults.layout.slots,
        AG01: { keycapId: 'EMPT1', action: { type: 'bot', botId: 'bot_local_a' } },
      },
    };
    mocks.profiles = [
      { id: 'bot_local_b', name: 'Twin', enabled: true, createdAt: 20, lastMessageAt: 500 },
      { id: 'bot_local_a', name: 'Twin', enabled: true, pinnedAt: 100, createdAt: 10, lastMessageAt: 100 },
    ];
    mocks.remoteBots = [
      {
        id: 'cindy-default',
        deviceId: 'mac-studio',
        deviceName: 'Mac Studio',
        name: 'Cindy',
        avatar: '',
        avatarColor: 'violet',
        description: '',
        preview: '',
        activityAt: 900,
        sessionId: 's1',
        online: true,
        connectionKnown: true,
      },
    ];
    mocks.devices = [{ deviceId: 'mac-studio', name: 'Mac Studio' }];
    const { rerender } = render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    // 1. Default 2U MIC key disables Task key role.
    fireEvent.click(screen.getByRole('button', { name: /^MIC/ }));
    expect(
      (screen.getByRole('radio', {
        name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task',
      }) as HTMLButtonElement).disabled,
    ).toBe(true);
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.cancel' }),
    );

    // 2. Merging AG00 right over buddy key AG01 clears AG01 so splitting never resurrects it.
    fireEvent.click(screen.getByRole('button', { name: /AG00/ }));
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.merge.right' }),
    );
    const mergePatch = mocks.setSettings.mock.calls.at(-1)?.[0] as {
      layout?: ReturnType<typeof createWorkLouderCodexDefaultSettings>['layout'];
    };
    expect(mergePatch?.layout?.slots.AG01).toEqual({ keycapId: 'EMPT1', action: null });
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.cancel' }),
    );

    // 3. Duplicate local names disambiguated, snapshot-on-open freezes order, remote deviceId saved.
    fireEvent.click(screen.getByRole('button', { name: /AG02/ }));
    fireEvent.click(
      screen.getByRole('radio', { name: 'settings.shortcuts.workLouderCodex.agentKeys.role.bot' }),
    );
    const selectName = 'settings.shortcuts.workLouderCodex.actions.chooseBot';
    // Background message updates bot_local_b activity while dialog is open; order stays frozen.
    mocks.profiles = [
      { id: 'bot_local_b', name: 'Twin', enabled: true, pinnedAt: 999, createdAt: 20, lastMessageAt: 999 },
      { id: 'bot_local_a', name: 'Twin', enabled: true, pinnedAt: 100, createdAt: 10, lastMessageAt: 100 },
    ];
    rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
    fireEvent.keyDown(screen.getByRole('combobox', { name: selectName }), { key: 'Enter' });
    const options = (await screen.findAllByRole('option')).map((item) => item.textContent);
    expect(options[0]).toContain('Twin · 1');
    expect(options[1]).toContain('Twin · 2');
    expect(options[2]).toContain('Cindy · Mac Studio');
    fireEvent.click(screen.getByRole('option', { name: /Cindy · Mac Studio/ }));
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
    );
    const remotePatch = mocks.setSettings.mock.calls.at(-1)?.[0] as {
      layout?: ReturnType<typeof createWorkLouderCodexDefaultSettings>['layout'];
    };
    expect(remotePatch?.layout?.slots.AG02?.action).toEqual({
      type: 'bot',
      botId: 'cindy-default',
      deviceId: 'mac-studio',
    });

    // 4. Loading, error + retry, and empty states.
    mocks.profiles = [];
    mocks.remoteBots = [];
    mocks.profileLoadState = 'pending';
    rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /AG03/ }));
    fireEvent.click(
      screen.getByRole('radio', { name: 'settings.shortcuts.workLouderCodex.agentKeys.role.bot' }),
    );
    expect((screen.getByRole('combobox', { name: selectName }) as HTMLButtonElement).disabled).toBe(true);

    mocks.profileLoadState = 'error';
    rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.actions.botRetry' }),
    );
    expect(mocks.ensureBotProfilesLoaded).toHaveBeenCalledWith(true);

    mocks.profileLoadState = 'ready';
    rerender(<WorkLouderCodexSettings onBack={vi.fn()} />);
    expect((screen.getByRole('combobox', { name: selectName }) as HTMLButtonElement).disabled).toBe(true);
    expect(
      screen.getByText('settings.shortcuts.workLouderCodex.actions.botEmptyNotice'),
    ).toBeTruthy();
  });

  it('opens the analog stick and encoder editors from the board', async () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.workLouderCodex\.layout\.keyboard\.analogStick/,
      }),
    );
    // One select per direction; the first is "up".
    const [up] = screen.getAllByRole('combobox', {
      name: 'settings.shortcuts.workLouderCodex.actions.choose',
    });
    await chooseSelectOption(up, 'Toggle Sidebar');
    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        analogStick: expect.objectContaining({
          up: { type: 'command', commandId: 'toggleSidebar' },
        }),
      }),
    });
  });

  it('restores all device settings to their defaults', () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: 'settings.shortcuts.reset' }));

    expect(mocks.resetSettings).toHaveBeenCalledOnce();
  });

  it('restores the keyboard layout from the layout section header', () => {
    const defaults = createWorkLouderCodexDefaultSettings();
    mocks.layout = {
      ...defaults.layout,
      slots: {
        ...defaults.layout.slots,
        ACT06: { keycapId: 'APPR', action: null },
      },
    };
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    expect(screen.queryByText('settings.shortcuts.workLouderCodex.layout.reset.title')).toBeNull();
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.reset.button',
      }),
    );
    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        slots: expect.objectContaining({
          ACT06: expect.objectContaining({ keycapId: 'FAST' }),
        }),
      }),
    });
  });

  it('allows the same keycap on more than one key', () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^FAST/ }));
    fireEvent.click(screen.getByRole('button', { name: 'APPR' }));
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
      }),
    );

    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        slots: expect.objectContaining({
          ACT06: expect.objectContaining({ keycapId: 'APPR' }),
          ACT07: expect.objectContaining({ keycapId: 'APPR' }),
        }),
      }),
    });
  });

  it('cancels graphical keycap editing without writing settings', () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^FAST/ }));
    fireEvent.click(screen.getByRole('button', { name: 'GIT' }));
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.editor.cancel',
      }),
    );

    expect(mocks.setSettings).not.toHaveBeenCalled();
  });

  it('splits a 2U key immediately from the editor', () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^MIC/ }));
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.merge.split',
      }),
    );

    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        separateMicrophoneKeys: true,
        merges: [],
      }),
    });
  });

  it('merges a 1U key with its right neighbor', () => {
    const defaults = createWorkLouderCodexDefaultSettings();
    mocks.layout = { ...defaults.layout, separateMicrophoneKeys: true, merges: [] };
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^FAST/ }));
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.merge.right',
      }),
    );

    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        merges: [{ origin: 'ACT06', cover: 'ACT07' }],
      }),
    });
  });

  it('keeps the previous action when merging a 1U key', () => {
    const defaults = createWorkLouderCodexDefaultSettings();
    mocks.layout = {
      ...defaults.layout,
      separateMicrophoneKeys: true,
      merges: [],
      slots: {
        ...defaults.layout.slots,
        ACT06: { keycapId: 'FAST', action: { type: 'command', commandId: 'forkTask' } },
      },
    };
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^FAST/ }));
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.merge.right',
      }),
    );
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
      }),
    );

    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        merges: [{ origin: 'ACT06', cover: 'ACT07' }],
      }),
    });
    expect(mocks.setSettings.mock.calls.at(-1)?.[0]).toEqual(
      expect.objectContaining({
        layout: expect.objectContaining({
          slots: expect.objectContaining({
            ACT06: expect.objectContaining({
              action: { type: 'command', commandId: 'forkTask' },
            }),
          }),
        }),
      }),
    );
  });

  it('lets a microphone keycap keep a rebound action, same as any other key', async () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^FAST/ }));
    fireEvent.click(screen.getByRole('button', { name: 'MIC' }));
    const actionSelect = screen.getByRole('combobox', {
      name: 'settings.shortcuts.workLouderCodex.actions.choose',
    }) as HTMLSelectElement;
    expect(actionSelect.disabled).toBe(false);
    await chooseSelectOption('settings.shortcuts.workLouderCodex.actions.choose', 'Fork Task');
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
      }),
    );
    expect(mocks.setSettings).toHaveBeenCalledWith({
      layout: expect.objectContaining({
        slots: expect.objectContaining({
          ACT06: expect.objectContaining({
            keycapId: 'MIC',
            action: { type: 'command', commandId: 'forkTask' },
          }),
        }),
      }),
    });
  });

  it('draws encoder turns and stick travel from live preview input', () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    act(() => {
      for (const listener of mocks.previewListeners) {
        listener({ part: 'encoder', pressed: false, turn: 1 });
        listener({ part: 'encoder', pressed: false, turn: 1 });
        listener({ part: 'analog', pressed: true, angle: 0, distance: 1 });
      }
    });

    expect(
      screen
        .getByRole('button', {
          name: /settings\.shortcuts\.workLouderCodex\.layout\.keyboard\.encoder/,
        })
        .querySelector('[data-encoder-turns]')
        ?.getAttribute('data-encoder-turns'),
    ).toBe('2');
    expect(screen.getByTestId('worklouder-codex-stick-cap').getAttribute('style')).toContain(
      'translate(10px, 0px)',
    );
  });

  it('tells Creator Micro 2 users that enabling rewrites the current layer', () => {
    mocks.deviceType = 'creator-micro-2';
    mocks.deviceEnabled = false;
    render(<WorkLouderCodexSettings model="creator-micro-2" onBack={vi.fn()} />);

    expect(
      screen.getByText(
        'settings.shortcuts.workLouderCodex.models.creatorMicro2.connection.descriptions.disabled',
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText('settings.shortcuts.workLouderCodex.connection.descriptions.disabled'),
    ).toBeNull();
  });

  it('shows occupancy contention instead of Input Monitoring for Creator Micro 2', () => {
    mocks.deviceType = 'creator-micro-2';
    mocks.connectionStatus = 'error';
    mocks.connectionReason = 'device-in-use';
    render(<WorkLouderCodexSettings model="creator-micro-2" onBack={vi.fn()} />);

    expect(
      screen.getByText(
        'settings.shortcuts.workLouderCodex.models.creatorMicro2.connection.descriptions.device-in-use',
      ),
    ).toBeTruthy();
    expect(
      screen.queryByText(
        'settings.shortcuts.workLouderCodex.connection.descriptions.permission-required',
      ),
    ).toBeNull();
    expect(
      screen.queryByText('settings.shortcuts.workLouderCodex.device.inputMonitoring.label'),
    ).toBeNull();
  });

  it('promotes a Codex command key into the task-key set', () => {
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /^FAST/ }));
    fireEvent.click(
      screen.getByRole('radio', {
        name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task',
      }),
    );
    expect(mocks.setSettings).not.toHaveBeenCalled();
    expect(
      screen.getByRole('radio', {
        name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task',
      }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
      }),
    );
    expect(mocks.setSettings).toHaveBeenCalledTimes(1);
    expect(mocks.setSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({
          taskKeys: expect.arrayContaining(['ACT06']),
        }),
      }),
    );
  });

  it('promotes a Creator command key into the task-key set', () => {
    mocks.deviceType = 'creator-micro-2';
    mocks.layout = createWorkLouderCodexDefaultSettings('creator-micro-2').layout;
    render(<WorkLouderCodexSettings model="creator-micro-2" onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /Toggle Fast Mode/ }));
    expect(
      screen.getByRole('radio', {
        name: 'settings.shortcuts.workLouderCodex.agentKeys.role.action',
      }),
    ).toBeTruthy();
    fireEvent.click(
      screen.getByRole('radio', {
        name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task',
      }),
    );
    expect(mocks.setSettings).not.toHaveBeenCalled();
    fireEvent.click(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
      }),
    );
    expect(mocks.setSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({
          taskKeys: expect.arrayContaining(['ACT06']),
        }),
      }),
    );
  });

  it('describes Creator task order without the six-key AG limit', () => {
    mocks.deviceType = 'creator-micro-2';
    mocks.layout = createWorkLouderCodexDefaultSettings('creator-micro-2').layout;
    render(<WorkLouderCodexSettings model="creator-micro-2" onBack={vi.fn()} />);

    expect(
      screen.getByText('settings.shortcuts.workLouderCodex.agentKeys.source.descriptions.sidebar'),
    ).toBeTruthy();
  });

  it('offers 2U merge on Creator action keys', () => {
    mocks.deviceType = 'creator-micro-2';
    mocks.layout = createWorkLouderCodexDefaultSettings('creator-micro-2').layout;
    render(<WorkLouderCodexSettings model="creator-micro-2" onBack={vi.fn()} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.workLouderCodex\.actions\.voice/,
      }),
    );
    expect(
      screen.getByRole('button', {
        name: 'settings.shortcuts.workLouderCodex.layout.merge.right',
      }),
    ).toBeTruthy();
  });

  it('writes a custom Codex task to the remapped slot after AG00 is demoted', async () => {
    mocks.agentSource = 'custom';
    const layout = createWorkLouderCodexDefaultSettings().layout;
    layout.taskKeys = ['AG01', 'AG02', 'AG03', 'AG04', 'AG05', 'ACT07'];
    mocks.layout = layout;
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /AG01/ }));
    await chooseSelectOption('settings.shortcuts.workLouderCodex.actions.choose', 'New Task');
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
    );
    expect(mocks.setSettings).toHaveBeenCalledWith({
      customAgentKeys: [{ type: 'command', commandId: 'newTask' }, null, null, null, null, null],
    });
  });

  // Unit, modal entry consistency across both Work Louder models. Verifies all programmable
  // keys (task, action, buddy, 2U) share the baseline "Edit key" title without visible slot IDs
  // and consistent Cancel/Save footer, while non-key controls (analog/encoder) keep Done.
  it.each(['codex-micro', 'creator-micro-2'] as const)(
    'uses baseline Edit key title without slot IDs and consistent footer buttons per entry category for %s',
    (model) => {
      mocks.deviceType = model;
      const defaults = createWorkLouderCodexDefaultSettings(model).layout;
      defaults.taskKeys = ['AG00', 'AG01', 'AG03', 'AG04', 'AG05'];
      defaults.slots.AG02 = { keycapId: 'EMPT1', action: { type: 'bot', botId: 'bot_1' } };
      mocks.layout = defaults;
      mocks.profiles = [{ id: 'bot_1', name: 'Sample Buddy', enabled: true }];
      render(<WorkLouderCodexSettings model={model} onBack={vi.fn()} />);

      const assertKeyEntry = (buttonMatcher: RegExp) => {
        fireEvent.click(screen.getByRole('button', { name: buttonMatcher }));
        const heading = screen.getByRole('heading', { level: 2 });
        expect(heading.textContent).toBe('settings.shortcuts.workLouderCodex.layout.editor.keyTitle');
        expect(heading.textContent).not.toMatch(/AG0|ACT/);
        expect(
          screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.cancel' }),
        ).toBeTruthy();
        expect(
          screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
        ).toBeTruthy();
        expect(
          screen.queryByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.done' }),
        ).toBeNull();
        fireEvent.click(
          screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.cancel' }),
        );
      };

      // Task key, buddy key, action key, and (on Codex) 2U merged MIC key.
      assertKeyEntry(/^AG00/);
      assertKeyEntry(/^AG02/);
      assertKeyEntry(model === 'codex-micro' ? /^FAST/ : /Toggle Fast Mode/);
      if (model === 'codex-micro') assertKeyEntry(/^MIC/);

      // Non-key hardware parts keep baseline WorkLouderCodexPartEditor title + single Done button.
      for (const [partButton, expectedTitle] of [
        [
          /settings\.shortcuts\.workLouderCodex\.layout\.keyboard\.analogStick/,
          'settings.shortcuts.workLouderCodex.analog.title',
        ],
        [
          /settings\.shortcuts\.workLouderCodex\.layout\.keyboard\.encoder/,
          'settings.shortcuts.workLouderCodex.encoder.title',
        ],
      ] as const) {
        fireEvent.click(screen.getByRole('button', { name: partButton }));
        expect(screen.getByRole('heading', { level: 2 }).textContent).toBe(expectedTitle);
        expect(
          screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.done' }),
        ).toBeTruthy();
        expect(
          screen.queryByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
        ).toBeNull();
        fireEvent.click(
          screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.done' }),
        );
      }
    },
  );

  it('does not offer a custom assignment for extra task keys', () => {
    mocks.agentSource = 'custom';
    const layout = createWorkLouderCodexDefaultSettings().layout;
    layout.taskKeys = ['AG00', 'AG01', 'AG02', 'AG03', 'AG04', 'AG05', 'ACT07'];
    mocks.layout = layout;
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(screen.getByRole('button', { name: /ACT07/ }));
    expect(
      screen.queryByRole('combobox', {
        name: 'settings.shortcuts.workLouderCodex.actions.choose',
      }),
    ).toBeNull();
  });

  it('places hidden remote buddies in the Hidden group as available, avoids duplicate device descriptions, and sorts multiple pinned buddies by activity', () => {
    const t = (key: string) => key;
    const catalog = buildWorkLouderBotCatalog({
      profiles: [
        {
          id: 'pin-older-active',
          name: 'PinOlderActive',
          enabled: true,
          status: 'active',
          pinnedAt: 900,
          lastMessageAt: 100,
          createdAt: 1,
          sessions: [],
        } as never,
        {
          id: 'pin-more-active',
          name: 'PinMoreActive',
          enabled: true,
          status: 'active',
          pinnedAt: 500,
          lastMessageAt: 400,
          createdAt: 2,
          sessions: [],
        } as never,
      ],
      loadState: 'ready',
      remoteBots: [
        {
          id: 'remote-visible',
          deviceId: 'mac-studio',
          deviceName: 'Mac Studio',
          name: 'VisiblePal',
          avatar: 'bot',
          avatarColor: '#000',
          description: '',
          preview: '',
          activityAt: 300,
          sessionId: null,
          online: true,
          connectionKnown: true,
        },
        {
          id: 'remote-hidden',
          deviceId: 'mac-studio',
          deviceName: 'Mac Studio',
          name: 'HiddenPal',
          avatar: 'bot',
          avatarColor: '#000',
          description: '',
          preview: '',
          activityAt: 200,
          sessionId: null,
          online: false,
          connectionKnown: true,
        },
      ],
      cloud: {
        enabled: false,
        selfDeviceId: null,
        actors: [],
      } as never,
      devices: [{ deviceId: 'mac-studio', name: 'Mac Studio' }],
      hiddenRemoteKeys: new Set(['mac-studio:remote-hidden']),
      revokedDeviceIds: new Set(),
      t: t as never,
    });

    // Multiple pinned buddies sort by activity (matching sidebar sortBotRoster), not pinnedAt order.
    expect(catalog.localVisible.map((entry) => entry.target.botId)).toEqual([
      'pin-more-active',
      'pin-older-active',
    ]);
    // Online remote buddy omits redundant second-line device description.
    expect(catalog.remoteVisible).toHaveLength(1);
    expect(catalog.remoteVisible[0]?.label).toBe('VisiblePal · Mac Studio');
    expect(catalog.remoteVisible[0]?.description).toBeUndefined();
    // Hidden remote buddy stays selectable in the Hidden group and resolves as available (not unavailable).
    expect(catalog.remoteHidden).toHaveLength(1);
    expect(catalog.remoteHidden[0]?.label).toBe('HiddenPal · Mac Studio');
    expect(catalog.remoteHidden[0]?.description).toBe(
      'settings.shortcuts.workLouderCodex.actions.botOffline',
    );
    const resolvedHidden = resolveWorkLouderBotBinding(
      { botId: 'remote-hidden', deviceId: 'mac-studio' },
      catalog,
      t as never,
    );
    expect(resolvedHidden.status).toBe('available');
    expect(resolvedHidden.selectable).toBe(true);
    expect(resolvedHidden.label).toBe('HiddenPal · Mac Studio');
  });

  it('omits bot options from Work Louder analogStick and encoder editors even if raw layout contains a bot', () => {
    const layout = createWorkLouderCodexDefaultSettings().layout;
    layout.analogStick.up = { type: 'bot', botId: 'bad-stick-bot' };
    layout.encoderMode = 'custom';
    layout.encoder.click = { type: 'bot', botId: 'bad-encoder-bot' };
    mocks.layout = layout;
    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    fireEvent.click(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.workLouderCodex\.layout\.keyboard\.analogStick/,
      }),
    );
    const stickCombos = screen.getAllByRole('combobox', {
      name: 'settings.shortcuts.workLouderCodex.actions.choose',
    });
    expect(stickCombos[0]?.textContent).toBe('settings.shortcuts.workLouderCodex.actions.none');
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.done' }),
    );

    fireEvent.click(
      screen.getByRole('button', {
        name: /settings\.shortcuts\.workLouderCodex\.layout\.keyboard\.encoder/,
      }),
    );
    const encoderCombos = screen.getAllByRole('combobox', {
      name: 'settings.shortcuts.workLouderCodex.actions.choose',
    });
    expect(
      encoderCombos.some((combo) =>
        combo.textContent?.includes('settings.shortcuts.workLouderCodex.actions.botUnavailable'),
      ),
    ).toBe(false);
  });

  it('preserves existing customAgentKeys when restoring a buddy key to task key unless explicitly cleared', async () => {
    mocks.agentSource = 'custom';
    mocks.customAgentKeys = [
      { type: 'command', commandId: 'newTask' },
      null,
      null,
      null,
      null,
      null,
    ];
    mocks.profiles = [{ id: 'bot-a', name: 'Alpha', enabled: true, status: 'active' }];
    const layout = createWorkLouderCodexDefaultSettings().layout;
    layout.taskKeys = ['AG01', 'AG02', 'AG03', 'AG04', 'AG05'];
    layout.slots.AG00 = { keycapId: 'EMPT1', action: { type: 'bot', botId: 'bot-a' } };
    mocks.layout = layout;

    render(<WorkLouderCodexSettings onBack={vi.fn()} />);

    // Open AG00 (currently a buddy key) and switch back to Task key without touching the custom action dropdown.
    fireEvent.click(screen.getByRole('button', { name: /^AG00/ }));
    fireEvent.click(
      screen.getByRole('radio', { name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task' }),
    );
    const customSelect = screen.getByRole('combobox', {
      name: 'settings.shortcuts.workLouderCodex.actions.choose',
    });
    expect(customSelect.textContent).toBe('New Task');
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
    );

    expect(mocks.setSettings).toHaveBeenCalledTimes(1);
    const firstPatch = mocks.setSettings.mock.calls[0]?.[0] as Record<string, unknown>;
    expect(firstPatch).toHaveProperty('layout');
    expect(firstPatch).not.toHaveProperty('customAgentKeys');

    // Re-open AG00, switch to Task key, and actively select "New task" (null) -> must persist null.
    mocks.setSettings.mockClear();
    fireEvent.click(screen.getByRole('button', { name: /^AG00/ }));
    fireEvent.click(
      screen.getByRole('radio', { name: 'settings.shortcuts.workLouderCodex.agentKeys.role.task' }),
    );
    await chooseSelectOption(
      'settings.shortcuts.workLouderCodex.actions.choose',
      'settings.shortcuts.workLouderCodex.agentKeys.newTask',
    );
    fireEvent.click(
      screen.getByRole('button', { name: 'settings.shortcuts.workLouderCodex.layout.editor.save' }),
    );

    expect(mocks.setSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        customAgentKeys: [null, null, null, null, null, null],
      }),
    );
  });

  it('resolves cloud buddy migrations across remote computers (B->C), local<->remote, and local recovery while keeping Save enabled', () => {
    const t = (key: string, params?: Record<string, unknown>) =>
      params && 'name' in params ? `${key}:${String(params.name)}` : key;
    const cloud = {
      enabled: true,
      selfDeviceId: 'mac-a',
      demotedBotIds: ['cloud-recovery'],
      actors: [
        {
          externalId: 'cloud-bc',
          name: 'CloudBC',
          homeDeviceId: 'mac-c',
          homeDevice: { name: 'Mac C' },
        },
        {
          externalId: 'cloud-back-local',
          name: 'CloudLocal',
          homeDeviceId: 'mac-a',
          homeDevice: { name: 'Mac A' },
        },
        {
          externalId: 'cloud-back-paused',
          name: 'CloudPaused',
          homeDeviceId: 'mac-a',
          homeDevice: { name: 'Mac A' },
        },
        {
          externalId: 'cloud-recovery',
          name: 'CloudRecovery',
          homeDeviceId: 'mac-a',
          homeDevice: { name: 'Mac A' },
        },
      ],
    };
    const profiles = [
      {
        id: 'cloud-back-local',
        name: 'CloudLocal',
        enabled: true,
        status: 'active' as const,
        createdAt: 1,
        sessions: [],
      },
      {
        id: 'cloud-back-paused',
        name: 'CloudPaused',
        enabled: false,
        status: 'paused' as const,
        createdAt: 2,
        sessions: [],
      },
      {
        id: 'cloud-recovery',
        name: 'CloudRecovery',
        enabled: true,
        status: 'active' as const,
        createdAt: 3,
        sessions: [],
      },
    ];
    const remoteBots = [
      {
        id: 'cloud-bc',
        deviceId: 'mac-c',
        deviceName: 'Mac C',
        name: 'CloudBC',
        avatar: 'bot',
        avatarColor: '#000',
        description: '',
        preview: '',
        activityAt: 300,
        sessionId: null,
        online: true,
        connectionKnown: true,
      },
    ];
    const devices = [
      { deviceId: 'mac-a', name: 'Mac A' },
      { deviceId: 'mac-b', name: 'Mac B' },
      { deviceId: 'mac-c', name: 'Mac C' },
    ];
    const catalog = buildWorkLouderBotCatalog({
      profiles: profiles as never,
      loadState: 'ready',
      remoteBots,
      cloud: cloud as never,
      devices,
      hiddenRemoteKeys: new Set(),
      revokedDeviceIds: new Set(),
      t: t as never,
    });

    // Remote B -> Remote C migration follows latest homeDeviceId.
    const migratedBC = resolveWorkLouderBotBinding(
      { botId: 'cloud-bc', deviceId: 'mac-b' },
      catalog,
      t as never,
    );
    expect(migratedBC).toMatchObject({
      status: 'available',
      selectable: true,
      label: 'CloudBC · Mac C',
      target: { botId: 'cloud-bc', deviceId: 'mac-c' },
    });

    // Local A -> Remote C migration follows latest homeDeviceId.
    expect(resolveWorkLouderBotBinding({ botId: 'cloud-bc' }, catalog, t as never)).toMatchObject({
      status: 'available',
      selectable: true,
      target: { botId: 'cloud-bc', deviceId: 'mac-c' },
    });

    // Remote B -> Local A (active) and Remote B -> Local A (paused).
    expect(
      resolveWorkLouderBotBinding({ botId: 'cloud-back-local', deviceId: 'mac-b' }, catalog, t as never),
    ).toMatchObject({
      status: 'available',
      selectable: true,
      target: { botId: 'cloud-back-local' },
    });
    expect(
      resolveWorkLouderBotBinding({ botId: 'cloud-back-paused', deviceId: 'mac-b' }, catalog, t as never),
    ).toMatchObject({
      status: 'paused',
      label: 'settings.shortcuts.workLouderCodex.actions.botPausedNamed:CloudPaused',
    });

    // Local copy needing recovery resolves through the self-device remote recovery entry (both local & stale remote bindings).
    expect(
      resolveWorkLouderBotBinding({ botId: 'cloud-recovery' }, catalog, t as never),
    ).toMatchObject({
      status: 'available',
      selectable: true,
      target: { botId: 'cloud-recovery', deviceId: 'mac-a' },
    });
    expect(
      resolveWorkLouderBotBinding({ botId: 'cloud-recovery', deviceId: 'mac-b' }, catalog, t as never),
    ).toMatchObject({
      status: 'available',
      selectable: true,
      target: { botId: 'cloud-recovery', deviceId: 'mac-a' },
    });

    // In WorkLouderCodexSettings, a B->C migrated binding keeps Save enabled and upgrades deviceId to mac-c.
    mocks.cloud = cloud;
    mocks.profiles = profiles;
    mocks.remoteBots = remoteBots;
    mocks.devices = devices;
    const layout = createWorkLouderCodexDefaultSettings().layout;
    layout.taskKeys = ['AG01', 'AG02', 'AG03', 'AG04', 'AG05'];
    layout.slots.AG00 = {
      keycapId: 'EMPT1',
      action: { type: 'bot', botId: 'cloud-bc', deviceId: 'mac-b' },
    };
    mocks.layout = layout;

    render(<WorkLouderCodexSettings onBack={vi.fn()} />);
    fireEvent.click(screen.getByRole('button', { name: /^AG00/ }));
    const saveButton = screen.getByRole('button', {
      name: 'settings.shortcuts.workLouderCodex.layout.editor.save',
    }) as HTMLButtonElement;
    expect(saveButton.disabled).toBe(false);
    fireEvent.click(saveButton);
    expect(mocks.setSettings).toHaveBeenCalledWith(
      expect.objectContaining({
        layout: expect.objectContaining({
          slots: expect.objectContaining({
            AG00: expect.objectContaining({
              action: { type: 'bot', botId: 'cloud-bc', deviceId: 'mac-c' },
            }),
          }),
        }),
      }),
    );
  });
});

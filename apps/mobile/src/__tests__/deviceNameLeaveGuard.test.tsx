// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

type Action = { type: string; payload?: object };
type AlertButton = { text: string; style?: string; onPress?: () => void };

const h = vi.hoisted(() => {
  const nav = {
    guardRequested: false,
    guardActive: false,
    onPrevented: undefined as ((action: Action) => void) | undefined,
    removedBy: [] as Action[],
    dispatch: (action: Action): void => {
      if (nav.guardActive) nav.onPrevented?.(action);
      else nav.removedBy.push(action);
    },
  };
  const directory = {
    name: 'Old Phone',
    listeners: new Set<() => void>(),
    publish: (name: string): void => {
      directory.name = name;
      directory.listeners.forEach((listener) => listener());
    },
    subscribe: (listener: () => void) => {
      directory.listeners.add(listener);
      return () => { directory.listeners.delete(listener); };
    },
  };
  return {
    nav,
    directory,
    alert: vi.fn<(title: string, body: string, buttons: AlertButton[]) => void>(),
    auth: { accountGeneration: 1, deviceId: 'self-device', apiFetch: vi.fn() },
    router: { back: () => nav.dispatch({ type: 'GO_BACK' }), canGoBack: () => true, replace: vi.fn() },
  };
});

vi.mock('react-native', async () => {
  const { createElement: el } = await import('react');
  return {
    Alert: { alert: h.alert },
    Platform: { OS: 'ios' },
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
    View: ({ children }: any) => el('div', null, children),
    Pressable: ({ onPress, testID }: any) => el('button', { onClick: onPress, 'data-testid': testID }),
  };
});
vi.mock('react-native-safe-area-context', () => ({ SafeAreaView: ({ children }: any) => <div>{children}</div> }));
vi.mock('lucide-react-native', () => ({ X: () => null }));
vi.mock('expo-router', () => ({
  useNavigation: () => ({ dispatch: h.nav.dispatch }),
  useRouter: () => h.router,
}));
vi.mock('expo-router/react-navigation', async () => {
  const { useLayoutEffect } = await import('react');
  return {
    usePreventRemove: (
      preventRemove: boolean,
      callback: (event: { data: { action: Action }; repeat: () => void }) => void,
    ) => {
      useLayoutEffect(() => {
        h.nav.guardRequested = preventRemove;
        h.nav.guardActive = preventRemove;
        return () => { h.nav.guardActive = false; };
      }, [preventRemove]);
      useLayoutEffect(() => {
        h.nav.onPrevented = (action) => callback({
          data: { action },
          repeat: () => {
            h.nav.guardActive = false;
            h.nav.dispatch(action);
          },
        });
      });
    },
  };
});
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => h.auth }));
vi.mock('@/config/env', () => ({ DEVICE_LINK_API_BASE_URL: 'https://relay.example.invalid' }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: (error: Error) => error.message }));
vi.mock('@/session/settingsDeviceDirectory', async () => {
  const { useSyncExternalStore } = await import('react');
  return {
    SETTINGS_DEVICE_TIMEOUT_MS: 12_000,
    selfDeviceNameKey: (generation: number, deviceId: string) => `${generation}:${deviceId}`,
    publishSavedSelfDeviceName: (_key: string, name: string) => h.directory.publish(name),
    useSettingsDeviceDirectory: () => ({
      selfDeviceName: useSyncExternalStore(h.directory.subscribe, () => h.directory.name),
    }),
  };
});
vi.mock('@/theme', () => ({ useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/components/mobileInteractionStyles', () => ({ mobileInteractionStyles: {} }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: ({ value, onChangeText, editable, testID }: any) => (
    <input
      data-testid={testID}
      onChange={(event) => onChangeText(event.target.value)}
      readOnly={!editable}
      value={value}
    />
  ),
}));
vi.mock('@/components/MobilePrimitives', () => ({
  MainWindowActionGroup: ({ primaryActions }: any) => primaryActions.map((action: any) => (
    <button data-testid={action.testID} disabled={action.disabled} key={action.testID} onClick={action.onPress} />
  )),
}));
vi.mock('@/platform/chrome', () => ({
  SimpleStackHeader: ({ backTestID, onBack }: any) => <button data-testid={backTestID} onClick={onBack} />,
  simpleScreenSafeAreaEdges: () => [],
}));

import RenameSelfDeviceScreen from '../../app/settings/device-name';

const control = (name: string) => screen.getByTestId(`settings.renameSelfDevice.${name}`);
const draft = () => (control('input') as HTMLInputElement).value;
const rename = (value: string) => fireEvent.change(control('input'), { target: { value } });
const pressBack = () => fireEvent.click(control('backButton'));

function answerAlert(label: 'keepEditing' | 'discardConfirm') {
  const button = h.alert.mock.lastCall![2]
    .find(({ text }) => text === `settings.deviceNameEditor.${label}`)!;
  act(() => { button.onPress?.(); });
}

beforeEach(() => {
  h.alert.mockReset();
  h.auth.apiFetch.mockReset();
  h.nav.removedBy = [];
  h.directory.name = 'Old Phone';
  render(<RenameSelfDeviceScreen />);
});
afterEach(cleanup);

it('leaves without a prompt when the name is unchanged', () => {
  pressBack();
  expect(h.alert).not.toHaveBeenCalled();
  expect(h.nav.removedBy).toEqual([{ type: 'GO_BACK' }]);
});

it('keeps the draft on "keep editing" and leaves once on "discard" without prompting again', () => {
  rename('New Phone');
  pressBack();
  expect(h.alert).toHaveBeenCalledExactlyOnceWith(
    'settings.deviceNameEditor.discardTitle',
    'settings.deviceNameEditor.discardBody',
    expect.any(Array),
  );
  answerAlert('keepEditing');
  expect(h.nav.removedBy).toEqual([]);
  expect(draft()).toBe('New Phone');

  const nativePop = { type: 'POP', payload: { count: 1 } };
  act(() => h.nav.dispatch(nativePop));
  expect(h.alert).toHaveBeenCalledTimes(2);
  expect(h.nav.removedBy).toEqual([]);

  answerAlert('discardConfirm');
  expect(h.nav.removedBy).toEqual([nativePop]);
  expect(h.alert).toHaveBeenCalledTimes(2);
  expect(h.nav.guardRequested).toBe(false);
  expect(h.auth.apiFetch).not.toHaveBeenCalled();
});

it('blocks leaving while saving, then returns automatically once saved', async () => {
  let finishSave!: (saved: { deviceId: string; name: string }) => void;
  h.auth.apiFetch.mockReturnValueOnce(new Promise((resolve) => { finishSave = resolve; }));
  rename('New Phone');
  fireEvent.click(control('save'));
  expect(h.auth.apiFetch).toHaveBeenCalledExactlyOnceWith(
    '/api/device-link/devices/self-device',
    expect.objectContaining({ method: 'PATCH', body: { name: 'New Phone' } }),
  );

  pressBack();
  expect(h.nav.removedBy).toEqual([]);
  expect(h.alert).not.toHaveBeenCalled();

  await act(async () => { finishSave({ deviceId: 'self-device', name: 'New Phone' }); });
  expect(h.nav.removedBy).toEqual([{ type: 'GO_BACK' }]);
  expect(h.alert).not.toHaveBeenCalled();
});

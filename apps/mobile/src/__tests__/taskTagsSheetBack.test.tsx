// @vitest-environment jsdom
import type { PropsWithChildren } from 'react';
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { GeometryContext } from '@/platform/AdaptiveWindowContext';
import { TaskTagsSheet } from '@/session/TaskTagsSheet';
import { resetTaskTagCatalogCache } from '@/session/taskTagCatalogCache';
import type { RemoteSession } from '@/session/types';

const device = vi.hoisted(() => ({
  invoke: vi.fn(), close: vi.fn(), closed: vi.fn(),
  window: { width: 1024, height: 768 },
}));
vi.mock('react-native', () => {
  const box = ({ children }: PropsWithChildren) => <div>{children}</div>;
  return {
    Platform: { OS: 'android' }, View: box, KeyboardAvoidingView: box, ScrollView: box,
    useWindowDimensions: () => device.window, Dimensions: { get: () => device.window },
    StyleSheet: { absoluteFill: {} }, Easing: { bezier: () => 0 },
    Animated: { View: box, Value: class { interpolate() { return 0; } }, timing: () => ({ start: vi.fn() }) },
    Modal: ({ children, visible, onRequestClose }: PropsWithChildren<{ visible: boolean; onRequestClose(): void }>) =>
      visible ? <div><button onClick={() => onRequestClose()}>Android Back</button>{children}</div> : null,
    Pressable: ({ children, onPress, disabled, accessibilityLabel }: PropsWithChildren<{
      onPress?(): void; disabled?: boolean; accessibilityLabel?: string;
    }>) => <button onClick={onPress} disabled={disabled} aria-label={accessibilityLabel}>{children}</button>,
  };
});
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 0, bottom: 0 }) }));
vi.mock('react-native-reanimated', async () => ({
  default: { View: (await import('react-native')).View },
  useSharedValue: (value: unknown) => ({ value }), useAnimatedStyle: () => ({}), cancelAnimation: vi.fn(),
}));
vi.mock('@/platform/gestureHandler', () => {
  const builder: object = new Proxy({}, { get: () => () => builder });
  const wrap = ({ children }: PropsWithChildren) => children;
  return { Gesture: { Pan: () => builder }, GestureDetector: wrap, GestureHandlerRootView: wrap };
});
vi.mock('lucide-react-native', () => ({ GripVertical: () => null, Pencil: () => null }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/theme', async () => ({
  ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
}));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: PropsWithChildren) => <span>{children}</span>,
  TextInput: ({ value, onChangeText }: { value: string; onChangeText(text: string): void }) =>
    <input value={value} onChange={event => onChangeText(event.target.value)} />,
}));
vi.mock('@/components/MobilePrimitives', () => ({
  ScreenBackButton: ({ onPress }: { onPress?: () => void }) => <button disabled={!onPress} onClick={onPress}>Editor Back</button>,
}));
vi.mock('@/session/TaskTagsNative', () => ({ NativeTaskTagsExpanded: () => null }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/session/useMobileKeyboardState', () => ({ useMobileKeyboardState: () => ({ height: 0 }) }));
vi.mock('@/hooks/useReduceMotion', () => ({ useReduceMotionEnabled: () => true }));
vi.mock('@/session/NativeBottomSheet', () => ({
  NativeBottomSheet: ({ onClose }: { onClose(): void }) => <button onClick={onClose}>Native dismiss</button>,
}));
vi.mock('@/auth/AuthContext', () => ({ useAuth: () => ({ user: { id: 'owner' } }) }));
vi.mock('@/device-link/DeviceLinkContext', () => ({
  useDeviceLink: () => ({
    status: 'online', connectionEpoch: 1, recoveringDeviceIds: new Set(), getPresenceAvailability: () => true,
    invoke: device.invoke,
  }),
  subscribeRemoteTaskTagsChanged: () => () => {},
}));
vi.mock('@/session/remoteSessionStore', () => ({
  remoteSessionStore: { getSessions: () => [], subscribe: () => () => {} },
}));

const session: RemoteSession = {
  id: 'task', canonicalDeviceId: 'computer', userId: 'owner', title: 'Task', tags: [],
  workingDir: null, workspaceKind: 'dialogue', model: 'test', effort: 'medium', permissionMode: 'default',
  fastMode: false, status: 'active', agentKind: 'pi', userSendAt: null, createdAt: '', updatedAt: '',
};
const catalog = { tags: [{ id: 'tag', name: 'Work', color: 'red', revision: 1, favoriteOrder: null }], sessions: [] };
function sheet(width: number, height: number, divided = false) {
  device.window = { width, height };
  return <GeometryContext.Provider value={{
    width, height, barEdge: 'none', insets: { left: 0, right: 0, top: 0, bottom: 0 },
    regularWidth: width >= 600, regularHeight: height >= 600, reservedRegionsSupported: divided,
    regions: divided ? [{ kind: 'division', x: 250, y: 0, width: 10, height }] : [],
  }}>
    <TaskTagsSheet session={session} visible onClose={device.close} onClosed={device.closed} />
  </GeometryContext.Provider>;
}
async function press(name: string) {
  await act(async () => { fireEvent.click(screen.getByRole('button', { name })); });
}
beforeEach(() => {
  vi.stubGlobal('requestAnimationFrame', vi.fn());
  vi.clearAllMocks();
  resetTaskTagCatalogCache();
  device.invoke.mockReset().mockResolvedValue(catalog);
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('steps back from delete preview to the same draft, then to the list before closing', async () => {
  let page!: ReturnType<typeof render>;
  await act(async () => { page = render(sheet(1024, 768)); });
  await press('taskTags.editLabel');
  fireEvent.change(screen.getByRole('textbox'), { target: { value: 'Edited name' } });
  device.invoke.mockResolvedValueOnce({ ...catalog, deletion: { tagId: 'tag', revision: 1, count: 2 } });
  await press('taskTags.delete');
  expect(screen.getByText('taskTags.deleteConfirm')).toBeTruthy();
  page.rerender(sheet(720, 480));
  await press('Android Back');
  expect(device.close).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('Edited name')).toBeTruthy();
  await press('Android Back');
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(screen.getByText('Work')).toBeTruthy();
  expect(device.close).not.toHaveBeenCalled();
  await press('Android Back');
  expect(device.close).toHaveBeenCalledOnce();
  expect(device.invoke.mock.calls.map(call => call[2][0].action)).toEqual(['get', 'previewDelete']);
});

it('backs out of Add in a divided Android window without leaving tag management', async () => {
  await act(async () => { render(sheet(540, 800, true)); });
  await press('taskTags.add');
  expect(screen.getByRole('textbox')).toBeTruthy();
  await press('Android Back');
  expect(device.close).not.toHaveBeenCalled();
  expect(screen.queryByRole('textbox')).toBeNull();
  expect(device.invoke).toHaveBeenCalledOnce();
});

it('does not dismiss a saving editor before the request finishes', async () => {
  await act(async () => { render(sheet(900, 700)); });
  await press('taskTags.editLabel');
  let finish!: (result: typeof catalog) => void;
  device.invoke.mockImplementationOnce(() => new Promise(resolve => { finish = resolve; }));
  await press('taskTags.save');
  expect(screen.getByRole('button', { name: 'Editor Back' })).toHaveProperty('disabled', true);
  await press('Android Back');
  expect(device.close).not.toHaveBeenCalled();
  expect(screen.getByDisplayValue('Work')).toBeTruthy();
  await act(async () => finish(catalog));
  expect(screen.queryByRole('textbox')).toBeNull();
  await press('Android Back');
  expect(device.close).toHaveBeenCalledOnce();
});

it('retains the explicit backdrop dismissal from an editor', async () => {
  await act(async () => { render(sheet(900, 700)); });
  await press('taskTags.editLabel');
  await press('shared.closePanel');
  expect(device.close).toHaveBeenCalledOnce();
});

it('keeps native dismissal on compact Android phones', async () => {
  await act(async () => { render(sheet(390, 844)); });
  await press('Native dismiss');
  expect(device.close).toHaveBeenCalledOnce();
});

// @vitest-environment jsdom
import type { ReactNode } from 'react';
import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { AutomationFormSheet } from '@/scheduler/AutomationFormSheet';

const h = vi.hoisted(() => ({
  screen: { width: 1280, height: 800 },
  height: 240,
  bottom: 0,
  submit: vi.fn(async () => {}),
}));

vi.mock('react-native', () => {
  type Props = {
    children?: ReactNode;
    testID?: string;
    onPress?: () => void;
    disabled?: boolean;
    onChangeText?: (v: string) => void;
    onFocus?: () => void;
    onBlur?: () => void;
    value?: string;
  };
  const Box = ({ testID, children }: Props) => <div data-testid={testID}>{children}</div>;
  return {
    Platform: { OS: 'android' },
    Dimensions: { get: () => h.screen },
    useWindowDimensions: () => ({ width: 720, height: h.height }),
    StyleSheet: { create: (v: unknown) => v, hairlineWidth: 1 },
    ActivityIndicator: () => null,
    View: Box,
    Text: Box,
    Pressable: ({ testID, children, onPress, disabled }: Props) => (
      <div data-testid={testID} onClick={disabled ? undefined : onPress}>{children}</div>
    ),
    TextInput: ({ testID, value, onChangeText, onFocus, onBlur }: Props) => (
      <input data-testid={testID} value={value} onFocus={onFocus} onBlur={onBlur}
        onChange={(event) => onChangeText?.(event.target.value)} />
    ),
  };
});
vi.mock('react-native-safe-area-context', () => ({
  useSafeAreaInsets: () => ({ top: 0, bottom: h.bottom, left: 0, right: 0 }),
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('lucide-react-native', () => ({
  Check: () => null, ChevronRight: () => null, ChevronUp: () => null, ChevronsUpDown: () => null, X: () => null,
}));
vi.mock('@/theme', () => ({
  fontWeight: {}, iconSize: {}, iconStroke: {}, lineHeight: {}, radius: {}, spacing: {}, typeScale: {},
  useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}),
}));
vi.mock('@/theme/monoFont', () => ({ monoFont: 'monospace' }));
vi.mock('@/components/AppText', async () => {
  const { Text, TextInput } = await import('react-native');
  return { Text, TextInput };
});
vi.mock('@/components/ErrorNotice', () => ({ ErrorNotice: ({ message }: { message: string }) => <div>{message}</div> }));
vi.mock('@/platform/chrome', () => ({ usesNativePullDownMenu: () => false }));
vi.mock('@/device-link/remoteStatus', () => ({ formatRemoteError: String }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/SheetSurface', () => ({
  SheetSurface: ({ children, headerTrailing }: { children: ReactNode; headerTrailing: ReactNode }) =>
    <div>{headerTrailing}{children}</div>,
}));
vi.mock('@/scheduler/automationsLocalizer', () => ({
  automationsPresentationLocalizer: { locale: 'en', translate: (_key: string, fallback: string) => fallback },
}));
vi.mock('@/scheduler/AutomationModelPickerSheet', () => ({
  automationDraftModelLabel: () => '', AutomationModelPickerSheet: () => null,
}));
vi.mock('@/scheduler/AutomationTimePickerDialog', () => import('@/scheduler/AutomationTimePickerDialog.android'));
vi.mock('@expo/ui/jetpack-compose', () => ({
  Host: ({ children }: { children: ReactNode }) => children,
  TimePickerDialog: () => <div data-testid="native-clock" />,
}));

function form(days = '1-5') {
  return (
    <AutomationFormSheet
      visible
      mode="edit"
      initialDeviceId="desktop"
      initialSchedule={{
        id: 'schedule', name: 'Digest', prompt: 'Summarize', kind: 'cron',
        cronExpr: `37 18 * * ${days}`, timezone: 'Asia/Shanghai', recurring: true, status: 'active',
      }}
      targets={[{ deviceId: 'desktop', deviceName: 'Desktop', online: true }]}
      onSubmit={h.submit}
      onClose={vi.fn()}
    />
  );
}

describe('Android automation clock in a short window', () => {
  const field = 'automations.form.clockInput';
  const picker = 'automations.form.timePicker';
  const save = 'automations.form.submit';

  beforeEach(() => {
    h.submit.mockClear();
    h.bottom = 0;
    h.height = 240;
    h.screen = { width: 1280, height: 800 };
  });
  afterEach(cleanup);

  it.each(['*', '1-5'])('keeps exact minutes and partial edits through tablet resizes (%s)', async (days) => {
    const view = render(form(days));
    const clock = () => view.getByTestId(field) as HTMLInputElement;
    expect(clock().value).toBe('18:37');
    expect(view.queryByTestId(picker)).toBeNull();
    fireEvent.change(clock(), { target: { value: '23:' } });
    h.height = 720;
    view.rerender(form(days));
    expect(clock().value).toBe('23:');
    fireEvent.click(view.getByTestId(save));
    expect(h.submit).not.toHaveBeenCalled();
    fireEvent.focus(clock());
    fireEvent.change(clock(), { target: { value: '2359' } });
    expect(clock().value).toBe('23:59');
    fireEvent.blur(clock());
    expect(view.getByTestId(picker).textContent).toContain('23:59');
    await act(async () => { fireEvent.click(view.getByTestId(save)); });
    expect(h.submit).toHaveBeenCalledWith('desktop', expect.objectContaining({
      cronExpr: `59 23 * * ${days}`, timezone: 'Asia/Shanghai',
    }));
  });

  it('allows a new automation to be saved in the short window without rounding minutes', async () => {
    const view = render(
      <AutomationFormSheet
        visible
        mode="create"
        targets={[{ deviceId: 'desktop', deviceName: 'Desktop', online: true }]}
        onSubmit={h.submit}
        onClose={vi.fn()}
      />,
    );
    fireEvent.change(view.getByTestId('automations.form.name'), { target: { value: 'New' } });
    fireEvent.change(view.getByTestId('automations.form.prompt'), { target: { value: 'Describe' } });
    fireEvent.change(view.getByTestId(field), { target: { value: '24:00' } });
    fireEvent.click(view.getByTestId(save));
    expect(view.queryByText('automations.form.invalidTime')).not.toBeNull();
    expect(h.submit).not.toHaveBeenCalled();
    fireEvent.change(view.getByTestId(field), { target: { value: '07:03' } });
    expect(view.queryByText('automations.form.invalidTime')).toBeNull();
    await act(async () => { fireEvent.click(view.getByTestId(save)); });
    expect(h.submit).toHaveBeenCalledWith('desktop', expect.objectContaining({ cronExpr: '3 7 * * *' }));
  });

  it('closes the native picker on shrink and does not reopen it on expansion', () => {
    h.height = 720;
    const view = render(form());
    fireEvent.click(view.getByTestId(picker));
    expect(view.queryByTestId('native-clock')).not.toBeNull();
    h.height = 240;
    view.rerender(form());
    expect(view.queryByTestId('native-clock')).toBeNull();
    fireEvent.change(view.getByTestId(field), { target: { value: '00：00' } });
    h.height = 720;
    view.rerender(form());
    expect(view.queryByTestId('native-clock')).toBeNull();
    expect(view.getByTestId(picker).textContent).toContain('00:00');
  });

  it('uses the available height after system insets when deciding if the dial fits', () => {
    h.height = 540;
    h.bottom = 25;
    const view = render(form());
    expect(view.queryByTestId(field)).not.toBeNull();
    h.bottom = 24;
    view.rerender(form());
    expect(view.queryByTestId(picker)).not.toBeNull();
  });

  it('keeps the native picker on a phone in landscape', () => {
    h.screen = { width: 844, height: 390 };
    const view = render(form());
    fireEvent.click(view.getByTestId(picker));
    expect(view.queryByTestId('native-clock')).not.toBeNull();
    expect(view.queryByTestId(field)).toBeNull();
  });
});

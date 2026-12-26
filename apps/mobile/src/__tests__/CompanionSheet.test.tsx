// @vitest-environment jsdom
import { act, createContext, createElement, useEffect, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ modal: null as any, surface: null as any, mounts: 0, renderSurface: false,
  layouts: new WeakMap<Element, (event: { nativeEvent: { layout: { width: number } } }) => void>(),
}));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: ({ action }: { action: { label: string; tone?: string } }) => <button data-tone={action.tone}>{action.label}</button> }));
vi.mock('@/components/AppText', () => ({ Text: ({ children }: { children: ReactNode }) => <span>{children}</span> }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: (make: (colors: object) => unknown) => make({}) }));
vi.mock('lucide-react-native', () => ({ X: () => null, ChevronLeft: () => null }));
vi.mock('react-native', () => ({
  useWindowDimensions: () => ({ width: 400, height: 800 }),
  Pressable: ({ children }: { children: ReactNode }) => <button>{children}</button>,
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  View: ({ children, style, onLayout }: { children: ReactNode; style?: unknown; onLayout?: (event: { nativeEvent: { layout: { width: number } } }) => void }) => {
    const { position, width, flex, flexShrink } = Object.assign({}, ...[style].flat(2));
    return <div ref={node => { if (node && onLayout) h.layouts.set(node, onLayout); }}
      style={{ position, width, flexGrow: flex, flexShrink }}>{children}</div>;
  },
}));
vi.mock('react-native-safe-area-context', () => ({ useSafeAreaInsets: () => ({ top: 40, bottom: 20, left: 0, right: 0 }) }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('react-native-reanimated', () => ({ default: { View: ({ children }: { children: ReactNode }) => <div>{children}</div> } }));
vi.mock('@/platform/AdaptiveWindowContext', () => ({ FloatingSheetContext: createContext(null), usePaneViewport: () => ({ width: 320, height: 800 }) }));
vi.mock('@/platform/gestureHandler', () => ({ GestureDetector: ({ children }: { children: ReactNode }) => children }));
vi.mock('@/session/BlurBackdrop', () => ({ BlurBackdrop: () => null }));
vi.mock('@/session/useContextSheetDrag', () => ({ useContextSheetDrag: () => ({ gesture: { enabled: () => ({}) } }) }));
vi.mock('@/session/SheetModal', () => ({ SheetModal: (props: any) => { h.modal = props; return props.children; } }));
vi.mock('@/session/SheetSurface', async importOriginal => {
  const { SheetSurface } = await importOriginal<typeof import('@/session/SheetSurface')>();
  return { SheetSurface: (props: any) => {
    h.surface = props;
    useEffect(() => { h.mounts++; }, []);
    return h.renderSurface ? <SheetSurface {...props} /> : props.children;
  } };
});
import { CompanionSheet, type CompanionSheetProps } from '@/session/CompanionSheet';
import { FormSheet } from '@/session/FormSheet';
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

let root: Root;
let container: HTMLDivElement;
const close = vi.fn(); const back = vi.fn();
async function render(props: { preventDismiss?: boolean; onBack?: () => void }) {
  await act(async () => root.render(createElement(CompanionSheet, { visible: true, title: 'Teammate', onClose: close, children: null, ...props })));
}
beforeEach(() => { vi.clearAllMocks(); h.mounts = 0; h.renderSurface = false; container = document.createElement('div'); root = createRoot(container); });
afterEach(() => { act(() => root.unmount()); });

it('closes from the backdrop, the grabber and the system back key when nothing is at risk', async () => {
  await render({});
  expect(h.modal.keyboardAvoiding).toBe(true);
  expect(h.modal.keyboardAvoidingBehavior).toBe('padding');
  h.modal.onBackdropPress(); h.surface.onClose(); h.modal.onRequestClose();
  expect(close).toHaveBeenCalledTimes(3);
});

it('keeps an explicitly selected keyboard behavior for callers with a different layout contract', async () => {
  await act(async () => root.render(createElement(CompanionSheet, { visible: true, title: 'Teammate', onClose: close, keyboardAvoidingBehavior: 'height', children: null })));
  expect(h.modal.keyboardAvoidingBehavior).toBe('height');
});

it('ignores backdrop, grabber and system back without prompting while the form is protected (iOS interactiveDismissDisabled)', async () => {
  await render({ preventDismiss: true });
  const mounts = h.mounts;
  h.modal.onBackdropPress(); h.modal.onRequestClose();
  await act(async () => h.surface.onClose());
  expect(close).not.toHaveBeenCalled();
  expect(h.mounts).toBe(mounts + 1);
});

it.each([false, true])('treats the system back key as the in-page Back on a secondary page (protected: %s)', async preventDismiss => {
  await render({ preventDismiss, onBack: back });
  h.modal.onRequestClose();
  expect(back).toHaveBeenCalledOnce(); expect(close).not.toHaveBeenCalled();
  expect(h.surface.onBack).toBe(back);
});

it('keeps the long Android title between header controls and follows the measured Save width', async () => {
  h.renderSurface = true;
  const props = { visible: true, title: 'Aktionsberechtigungen', onClose: close, onBack: back, children: null,
    trailingAction: { label: 'Speichern', onPress: vi.fn() }, balanceTitleForTrailingAction: true };
  const renderSheet = (next: CompanionSheetProps) => act(async () => root.render(<CompanionSheet {...next} />));
  await renderSheet(props);
  const title = container.querySelector('span')!;
  const slot = title.parentElement!;
  const save = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Speichern')!;
  expect(title.textContent).toBe(props.title);
  expect(slot.style.position).not.toBe('absolute');
  expect(slot.style.flexGrow).toBe('1');
  const spacer = slot.previousElementSibling as HTMLDivElement;
  expect(spacer.style.flexShrink).toBe('1');
  const layout = h.layouts.get(save.parentElement!)!;
  await act(() => layout({ nativeEvent: { layout: { width: 96 } } }));
  expect(spacer.style.width).toBe('60px');
  await act(() => layout({ nativeEvent: { layout: { width: 124 } } }));
  expect(spacer.style.width).toBe('88px');

  await renderSheet({ ...props, balanceTitleForTrailingAction: false });
  expect(container.querySelector('span')?.parentElement?.style.position).toBe('absolute');
});

it('keeps the title clear of a wide form action when the header has a leading close button', async () => {
  h.renderSurface = true;
  await act(async () => root.render(<FormSheet visible title="New project" onClose={close}
    leadingAction={{ label: 'Cancel', onPress: close }} trailingAction={{ label: 'Create project', onPress: vi.fn() }}>{null}</FormSheet>));
  const slot = container.querySelector('span')!.parentElement!;
  expect(slot.style.position).not.toBe('absolute');
  expect(slot.style.flexGrow).toBe('1');
});

it('shows the Android form submit action as the primary button', async () => {
  h.renderSurface = true;
  await act(async () => root.render(<FormSheet visible title="New project" onClose={close}
    leadingAction={{ label: 'Cancel', onPress: close }} trailingAction={{ label: 'Create', onPress: vi.fn() }}>{null}</FormSheet>));
  const submit = Array.from(container.querySelectorAll('button')).find(button => button.textContent === 'Create')!;
  expect(submit.dataset.tone).toBe('primary');
});

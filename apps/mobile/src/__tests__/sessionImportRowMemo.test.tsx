// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  rowRenders: 0,
  invoke: vi.fn(),
  openLink: vi.fn(),
  candidates: Array.from({ length: 60 }, (_, index) => ({
    key: `claude:task-${index}`, source: 'claude', title: `Task ${index}`, group: 'g1', groupName: 'cindy', dialogue: false,
    updatedAt: 1793250000000 - index, archived: false, sizeBytes: 1024, missingDir: false, unsupported: false,
  })),
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (v: unknown) => v }, View: ({ children }: any) => <div>{children}</div>,
  Pressable: ({ testID, onPress, disabled, accessibilityState, accessibilityLabel, children }: any) => {
    if (typeof testID === 'string' && testID.startsWith('sessionImport.row.')) h.rowRenders += 1;
    return <button data-testid={testID} aria-label={accessibilityLabel} aria-checked={accessibilityState?.checked} disabled={disabled} onClick={onPress}>{children}</button>;
  },
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string, options?: Record<string, unknown>) => options ? `${key} ${Object.values(options).join(' ')}` : key, i18n: { language: 'en' } }) }));
vi.mock('react-native-svg', () => ({ default: 'svg', G: 'g', Path: 'path' }));
vi.mock('lucide-react-native', () => ({ Check: () => null, CircleCheck: () => null, CircleX: () => null, Clock: () => null, TriangleAlert: () => null }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: any) => <span>{children}</span>,
  TextInput: ({ value, onChangeText }: any) => <input value={value} onInput={(e: any) => onChangeText(e.target.value)} onChange={() => {}} />,
}));
vi.mock('@/components/MobilePrimitives', () => ({ MainWindowActionButton: () => null }));
vi.mock('@/components/MobileAgentMark', () => ({ MobileAgentMark: () => null }));
vi.mock('@/device-link/useDeviceLinkActions', () => ({ useDeviceLinkActions: () => ({ invoke: h.invoke, openLink: h.openLink }) }));
vi.mock('@/theme', async () => ({ ...await import('@/theme/tokens'), useTheme: () => ({ colors: {} }), useThemedStyles: () => ({}) }));
vi.mock('@/session/CompanionSheet', () => ({ CompanionSheet: ({ children }: { children: ReactNode }) => children }));
import { SessionImportSheet } from '@/session/SessionImportSheet';

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
let root: Root | undefined;
let container: HTMLDivElement;
const rows = () => [...container.querySelectorAll<HTMLButtonElement>('button[data-testid^="sessionImport.row."]')];
const mount = async () => {
  container = document.createElement('div'); root = createRoot(container);
  await act(async () => root!.render(<SessionImportSheet visible deviceId="pc" deviceName="Computer" online onClose={() => {}} onOpenSession={() => {}} />));
};
const type = async (text: string) => {
  const input = container.querySelector('input') as HTMLInputElement;
  await act(async () => {
    Object.getOwnPropertyDescriptor(HTMLInputElement.prototype, 'value')!.set!.call(input, text);
    input.dispatchEvent(new Event('input', { bubbles: true }));
  });
};
const press = async (index: number) => { await act(async () => rows()[index]!.click()); };
beforeEach(() => {
  h.rowRenders = 0;
  h.invoke.mockReset().mockImplementation(async (_deviceId: string, _channel: string, args: Array<{ ref: { id: string } }>) => args[0]?.ref.id === 'scan'
    ? { blocks: [{ primitive: 'session-import', data: { kind: 'scan', total: h.candidates.length, candidates: h.candidates, hiddenTotal: 0 } }] }
    : undefined);
  h.openLink.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; });

it('renders no candidate row again while the search text still matches every row', async () => {
  await mount();
  expect(rows()).toHaveLength(60);
  expect(h.rowRenders).toBe(60);
  await type('Task');
  expect(rows()).toHaveLength(60);
  expect(h.rowRenders).toBe(60);
});

it('renders again only the row that moves to the top when the search narrows the list', async () => {
  await mount();
  await type('Task 1');
  expect(rows().map(row => row.getAttribute('aria-label'))).toEqual(['Task 1', 'Task 10', 'Task 11', 'Task 12', 'Task 13', 'Task 14', 'Task 15', 'Task 16', 'Task 17', 'Task 18', 'Task 19']);
  expect(h.rowRenders).toBe(61);
});

it('renders again only the toggled row when a candidate is selected and then cleared', async () => {
  await mount();
  let before = h.rowRenders;
  await press(7);
  expect(rows()[7]!.getAttribute('aria-checked')).toBe('true');
  expect(h.rowRenders - before).toBe(1);
  before = h.rowRenders;
  await press(7);
  expect(rows()[7]!.getAttribute('aria-checked')).toBe('false');
  expect(h.rowRenders - before).toBe(1);
});

// @vitest-environment jsdom
import { act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({
  invoke: vi.fn(),
  openLink: vi.fn(),
  candidates: [] as Array<Record<string, unknown>>,
}));
vi.mock('react-native', () => ({
  StyleSheet: { create: (v: unknown) => v }, View: ({ children }: any) => <div>{children}</div>,
  Pressable: ({ testID, onPress, disabled, accessibilityState, accessibilityLabel, accessibilityValue, children }: any) => {
    return <button data-testid={testID} aria-label={accessibilityLabel} aria-valuetext={accessibilityValue?.text} aria-checked={accessibilityState?.checked} disabled={disabled} onClick={onPress}>{children}</button>;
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
beforeEach(() => {
  h.invoke.mockReset().mockImplementation(async (_deviceId: string, _channel: string, args: Array<{ ref: { id: string } }>) => args[0]?.ref.id === 'scan'
    ? { blocks: [{ primitive: 'session-import', data: { kind: 'scan', total: h.candidates.length, candidates: h.candidates, hiddenTotal: 0 } }] }
    : undefined);
  h.openLink.mockReset().mockResolvedValue(undefined);
});
afterEach(() => { act(() => root?.unmount()); root = undefined; });

const candidate = (key: string, source: unknown, title: string, extra: Record<string, unknown> = {}) => ({
  key, source, title, group: 'g1', groupName: 'app', dialogue: false, updatedAt: 1793250000000, archived: false, sizeBytes: 1024, missingDir: false, unsupported: false, ...extra,
});
const show = async (...candidates: Array<Record<string, unknown>>) => {
  h.candidates.splice(0, h.candidates.length, ...candidates);
  await mount();
};
const described = () => rows().map(row => [row.getAttribute('aria-label'), row.getAttribute('aria-valuetext'), row.textContent]);
const archived = 'devices.sessionImport.archived';
const unsupported = 'devices.sessionImport.unsupported';

it('tells same-titled candidates apart by source and status, on screen and to screen readers', async () => {
  await show(
    candidate('a', 'claude', 'Same'),
    candidate('b', 'codex', 'Same', { archived: true }),
    candidate('c', 'pi', 'Same', { unsupported: true, group: 'g2' }),
  );
  expect(described()).toEqual([
    ['Same', 'Claude Code', 'SameClaude Code'],
    ['Same', `Codex, ${archived}`, `SameCodex · ${archived}`],
    ['Same', `Pi, ${unsupported}`, `SamePi · ${unsupported}`],
  ]);
  expect(rows().map(row => [row.getAttribute('aria-checked'), row.disabled])).toEqual([['false', false], ['false', false], ['false', true]]);
});

it('leaves candidates with their own title as they were', async () => {
  await show(candidate('a', 'claude', 'One'), candidate('b', 'codex', 'Two', { archived: true }));
  expect(described()).toEqual([['One', null, 'One'], ['Two', null, `Two${archived}`]]);
});

it('keeps the source while search hides the other candidate with the same title', async () => {
  await show(candidate('a', 'claude', 'Same'), candidate('b', 'codex', 'Same', { group: 'g2', groupName: 'other' }));
  await type('other');
  expect(described()).toEqual([['Same', 'Codex', 'SameCodex']]);
});

it('does not repeat a source name that the title already shows', async () => {
  await show(candidate('a', 'claude', 'Claude Code'), candidate('b', 'cursor', 'Claude Code', { archived: true }), candidate('c', 'claude', 'Claude Code', { archived: true }));
  expect(described()).toEqual([
    ['Claude Code', null, 'Claude Code'],
    ['Claude Code', `Cursor, ${archived}`, `Claude CodeCursor · ${archived}`],
    ['Claude Code', archived, `Claude Code${archived}`],
  ]);
});

it('omits a source or status it cannot name from what the host sent', async () => {
  await show(
    candidate('a', 'future-tool', 'Same'),
    candidate('b', 'other-tool', 'Same', { archived: undefined, unsupported: undefined }),
    candidate('c', undefined, 'Same', { archived: true }),
  );
  expect(described()).toEqual([['Same', null, 'Same'], ['Same', null, 'Same'], ['Same', archived, `Same${archived}`]]);
});

it('distinguishes unconfirmed folders from missing and legacy folders while filtering', async () => {
  await show(
    candidate('a', 'claude', 'Slow', { directoryUnconfirmed: true }),
    candidate('b', 'codex', 'Gone', { missingDir: true }),
    candidate('c', 'pi', 'Legacy', { group: 'g2' }),
  );
  expect(container.textContent).toContain('devices.sessionImport.folderMissing');
  expect(container.textContent).not.toContain('devices.sessionImport.folderUnconfirmed');
  await type('Slow');
  expect(container.textContent).toContain('devices.sessionImport.folderUnconfirmed');
  expect(container.textContent).not.toContain('devices.sessionImport.folderMissing');
  expect(rows()[0]?.disabled).toBe(false);
  await type('Legacy');
  expect(container.textContent).not.toContain('devices.sessionImport.folderUnconfirmed');
});

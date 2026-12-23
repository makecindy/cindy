// @vitest-environment jsdom
import { createElement, forwardRef, act, type ReactNode } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { TextDocumentPreview } from '@/session/TextDocumentPreview';

const state = vi.hoisted(() => ({
  list: null as { data?: readonly string[] } | null,
  clipboard: vi.fn<(text: string) => Promise<void>>(),
}));

vi.mock('@legendapp/list/react-native', () => ({
  LegendList: forwardRef((props: { data: readonly string[]; renderItem: (info: { item: string; index: number }) => ReactNode }, _ref) => {
    state.list = props;
    return createElement('div', null, props.data.map((item, index) => props.renderItem({ item, index })));
  }),
}));

vi.mock('react-native', async () => {
  const { createElement } = await import('react');
  const View = ({ children, testID }: { children?: ReactNode; testID?: string }) =>
    createElement('div', { 'data-testid': testID }, children);
  return {
    View,
    Text: View,
    TextInput: View,
    ScrollView: View,
    Alert: {},
    StyleSheet: { create: (styles: unknown) => styles, hairlineWidth: 1 },
  };
});

vi.mock('@/components/AppText', async () => ({
  Text: (await import('react-native')).Text,
  TextInput: (await import('react-native')).TextInput,
}));

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('lucide-react-native', () => ({
  Copy: () => null,
  Search: () => null,
  WrapText: () => null,
  ListOrdered: () => null,
  ChevronLeft: () => null,
  ChevronRight: () => null,
  X: () => null,
}));

vi.mock('@/theme', async () => {
  const tokens = await import('@/theme/tokens');
  return { ...tokens, monoFont: 'monospace', useTheme: () => ({ colors: tokens.darkColors }), useThemedStyles: (make: any) => make(tokens.darkColors) };
});

vi.mock('@/session/messageActions', () => ({
  writeClipboardText: state.clipboard,
}));

vi.mock('@/session/PreviewChrome', () => ({
  PreviewToolbar: ({ children }: { children?: ReactNode }) => createElement('div', null, children),
  PreviewIconButton: ({ label, onPress }: { label?: string; onPress?: () => void }) =>
    createElement('button', { 'aria-label': label, onClick: onPress }),
}));

const LINE_COUNT = 3000;
const LINES = Array.from({ length: LINE_COUNT }, (_, index) => `line-${String(index).padStart(4, '0')}-${'x'.repeat(40)}`);
const joined = LINES.join('\n');
const LONG_LINE = 'x'.repeat(5_000);

let root: Root;
let host: HTMLDivElement;
beforeEach(() => {
  Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
  state.list = null;
  state.clipboard.mockReset();
  state.clipboard.mockResolvedValue(undefined);
  host = document.createElement('div');
  root = createRoot(host);
});
afterEach(() => { act(() => root.unmount()); });

async function renderPreview(props: { text: string; lines?: readonly string[] }) {
  await act(async () => { root.render(createElement(TextDocumentPreview, props)); });
}

describe('TextDocumentPreview lines contract', () => {
  it('renders every provided line without any truncation notice', async () => {
    await renderPreview({ text: joined, lines: LINES });
    expect(state.list?.data).toHaveLength(LINE_COUNT);
    expect(host.textContent).not.toContain('groupChat.server.attachmentPreviewTruncated');
    expect(host.textContent).not.toContain('files.preview.truncatedLongLines');
  });

  it('shortens overlong lines with the file notice instead of the chat one', async () => {
    await renderPreview({ text: `${LONG_LINE}\ntail`, lines: [LONG_LINE, 'tail'] });
    expect(host.textContent).toContain('files.preview.truncatedLongLines');
    expect(host.textContent).not.toContain('groupChat.server.attachmentPreviewTruncated');
    expect(state.list?.data).toEqual([LONG_LINE.slice(0, 4_096), 'tail']);
  });

  it('keeps the string preview capped with the chat truncation notice', async () => {
    await renderPreview({ text: joined });
    expect(state.list?.data).toHaveLength(2000);
    expect(host.textContent).toContain('groupChat.server.attachmentPreviewTruncated');
  });

  it('copies the full text when lines are provided', async () => {
    await renderPreview({ text: joined, lines: LINES });
    const copy = host.querySelector<HTMLButtonElement>('button[aria-label="message.renderer.copyDetailContent"]');
    await act(async () => { copy!.click(); });
    expect(state.clipboard).toHaveBeenCalledExactlyOnceWith(joined);
  });
});

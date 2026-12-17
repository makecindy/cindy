// @vitest-environment jsdom
import { fireEvent, render } from '@testing-library/react';
import { memo, useLayoutEffect, useImperativeHandle, useRef, type ReactNode, type Ref } from 'react';
import { describe, expect, it, vi } from 'vitest';
import { TextDocumentPreview } from '@/session/TextDocumentPreview';

const { scrollToIndex } = vi.hoisted(() => ({ scrollToIndex: vi.fn() }));

vi.mock('@legendapp/list/react-native', () => {
  type RowProps = {
    item: string;
    index: number;
    extraData?: number;
    renderItem(row: { item: string; index: number }): ReactNode;
  };
  const Row = memo(
    ({ item, index, renderItem }: RowProps) => renderItem({ item, index }),
    (before, after) =>
      before.item === after.item && before.index === after.index && before.extraData === after.extraData,
  );
  return {
    LegendList: ({
      ref, data, extraData, onLoad, renderItem,
    }: Pick<RowProps, 'extraData' | 'renderItem'> & {
      ref: Ref<{ scrollToIndex: typeof scrollToIndex }>;
      data: string[];
      onLoad(): void;
    }) => {
      useImperativeHandle(ref, () => ({ scrollToIndex }), []);
      const loaded = useRef(false);
      useLayoutEffect(() => {
        if (loaded.current) return;
        loaded.current = true;
        onLoad();
      }, [onLoad]);
      return data.map((item, index) => (
        <Row key={index} index={index} item={item} extraData={extraData} renderItem={renderItem} />
      ));
    },
  };
});

vi.mock('react-native', () => ({
  Alert: { alert: vi.fn() },
  ScrollView: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  View: ({ children, style }: { children: ReactNode; style?: { backgroundColor?: string } }) => (
    <div data-line-fill={style?.backgroundColor}>{children}</div>
  ),
}));
vi.mock('lucide-react-native', () => ({
  Copy: () => null, Search: () => null, WrapText: () => null, ListOrdered: () => null,
  ChevronLeft: () => null, ChevronRight: () => null, X: () => null,
}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('@/components/AppText', () => ({
  Text: ({ children }: { children: ReactNode }) => <span>{children}</span>,
  TextInput: ({ value, onChangeText, placeholder }: {
    value: string; onChangeText(value: string): void; placeholder: string;
  }) => <input placeholder={placeholder} value={value} onChange={(event) => onChangeText(event.currentTarget.value)} />,
}));
vi.mock('@/theme', () => ({
  monoFont: 'monospace', spacing: { md: 12, sm: 8 },
  textStyles: { caption: {}, bodySmall: {} },
  useTheme: () => ({ colors: { surfaceChip: 'highlight' } }),
}));
vi.mock('@/session/messageActions', () => ({ writeClipboardText: vi.fn() }));
vi.mock('@/session/PreviewChrome', () => ({
  PreviewToolbar: ({ children }: { children: ReactNode }) => <div>{children}</div>,
  PreviewIconButton: ({ label, onPress, disabled }: {
    label: string; onPress(): void; disabled?: boolean;
  }) => <button aria-label={label} onClick={onPress} disabled={disabled} />,
}));

const text = 'First line\nLinked source\nSearch match\nAnother search match';
const find = 'message.attachmentPreview.find';
const filledRows = (container: HTMLElement) => Array.from(container.querySelectorAll('[data-line-fill="highlight"]'),
  (row) => row.lastElementChild?.textContent,
);

describe('plain-text source line marker', () => {
  it('marks only the linked line, follows the link, and clears for an invalid or absent anchor', () => {
    scrollToIndex.mockClear();
    const { container, rerender, unmount } = render(<TextDocumentPreview text={text} initialLine={2} />);
    expect(filledRows(container)).toEqual(['Linked source']);
    expect(scrollToIndex).toHaveBeenCalledWith({ index: 1, viewPosition: 0.3, animated: false });
    rerender(<TextDocumentPreview text={text} initialLine={4} />);
    expect(filledRows(container)).toEqual(['Another search match']);
    rerender(<TextDocumentPreview text={text} initialLine={50} />);
    expect(filledRows(container)).toEqual([]);
    rerender(<TextDocumentPreview text={text} />);
    expect(filledRows(container)).toEqual([]);
    unmount();
  });

  it('gives the active find result precedence and restores the line marker when find closes', () => {
    const { container, getByRole, getByPlaceholderText, unmount } =
      render(<TextDocumentPreview text={text} initialLine={2} />);
    fireEvent.click(getByRole('button', { name: find }));
    let input = getByPlaceholderText(find) as HTMLInputElement;
    fireEvent.change(input, { target: { value: 'search match' } });
    expect(filledRows(container)).toEqual(['Search match']);
    fireEvent.click(getByRole('button', { name: 'message.attachmentPreview.next' }));
    expect(filledRows(container)).toEqual(['Another search match']);
    fireEvent.click(getByRole('button', { name: find }));
    expect(filledRows(container)).toEqual(['Linked source']);
    fireEvent.click(getByRole('button', { name: find }));
    input = getByPlaceholderText(find) as HTMLInputElement;
    expect(input.value).toBe('search match');
    expect(filledRows(container)).toEqual(['Another search match']);
    fireEvent.change(input, { target: { value: 'no match' } });
    expect(filledRows(container)).toEqual([]);
    fireEvent.click(getByRole('button', { name: 'message.attachmentPreview.close' }));
    expect(filledRows(container)).toEqual(['Linked source']);
    unmount();
  });

  it('retains the current find selection when the toolbar hides search in a neutral preview', () => {
    const { container, getByRole, getByPlaceholderText, unmount } = render(<TextDocumentPreview text={text} />);
    fireEvent.click(getByRole('button', { name: find }));
    fireEvent.change(getByPlaceholderText(find), { target: { value: 'search match' } });
    expect(filledRows(container)).toEqual(['Search match']);
    fireEvent.click(getByRole('button', { name: find }));
    expect(filledRows(container)).toEqual(['Search match']);
    unmount();
  });
});

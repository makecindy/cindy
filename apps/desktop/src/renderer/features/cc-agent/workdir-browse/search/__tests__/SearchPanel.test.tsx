// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, values?: { files: number; max: number }) =>
      key === 'ccAgent.workdirBrowse.searchPanel.truncated' ? `${values?.files} files, ${values?.max}+` : key,
    i18n: { language: 'en' },
  }),
}));

import { SearchPanel } from '../SearchPanel';
import { registerProjectSearchEscape } from '../projectSearchEscape';

function Harness({ truncatedCount = 0 }: { truncatedCount?: number }) {
  const [query, setQuery] = useState(truncatedCount ? 'needle' : '');
  const [caseSensitive, setCaseSensitive] = useState(false);
  return (
    <SearchPanel
      query={query}
      onQueryChange={setQuery}
      caseSensitive={caseSensitive}
      onCaseSensitiveChange={setCaseSensitive}
      results={[]}
      totalMatches={truncatedCount}
      totalFiles={truncatedCount ? 4 : 0}
      status={truncatedCount ? 'truncated' : 'idle'}
      errorMessage={null}
      onOpenMatch={() => {}}
    />
  );
}

describe('SearchPanel content search box', () => {
  afterEach(cleanup);

  it.each([500, 1000])('shows the returned count when search stops at %i matches', (count) => {
    render(<Harness truncatedCount={count} />);
    expect(screen.getByText(`4 files, ${count}+`)).toBeTruthy();
  });

  it.each([0, 1])('shows an incomplete warning with %i matches', (count) => {
    render(<SearchPanel query="needle" onQueryChange={() => {}} caseSensitive={false}
      onCaseSensitiveChange={() => {}} results={[]} totalMatches={count} totalFiles={count}
      skippedPaths status="done" errorMessage={null} onOpenMatch={() => {}} />);
    expect(screen.getByText('rightSidebar.fileBrowser.skippedPaths')).toBeTruthy();
  });

  it('lets the input clear before exiting search and leaves composition to the input method', () => {
    render(<Harness />);
    const box = screen.getByRole('textbox') as HTMLInputElement;
    const exit = vi.fn();
    const unsubscribe = registerProjectSearchEscape(exit);
    try {
      box.focus();
      fireEvent.change(box, { target: { value: '项目' } });
      expect(fireEvent.keyDown(box, { key: 'Escape', isComposing: true })).toBe(true);
      expect(fireEvent.keyDown(box, { key: 'Escape', keyCode: 229 })).toBe(true);
      expect(box.value).toBe('项目');
      fireEvent.keyDown(box, { key: 'Escape' });
      expect(box.value).toBe('');
      expect(document.activeElement).toBe(box);
      expect(exit).not.toHaveBeenCalled();
      fireEvent.keyDown(box, { key: 'Escape' });
      expect(exit).toHaveBeenCalledTimes(1);
    } finally {
      unsubscribe();
    }
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(exit).toHaveBeenCalledTimes(1);
  });

  it('keeps Escape-to-clear, gains the clear button and keeps the match-case toggle and focus hook', () => {
    render(<Harness />);
    const box = screen.getByRole('textbox', {
      name: 'ccAgent.workdirBrowse.searchPanel.placeholderSearch',
    }) as HTMLInputElement;
    expect(box.hasAttribute('data-workdir-search-input')).toBe(true);

    fireEvent.change(box, { target: { value: 'foo' } });
    fireEvent.keyDown(box, { key: 'Escape' });
    expect(box.value).toBe('');

    fireEvent.change(box, { target: { value: 'bar' } });
    fireEvent.click(screen.getByRole('button', { name: 'commonUi.clearSearch' }));
    expect(box.value).toBe('');
    expect(document.activeElement).toBe(box);

    const toggle = screen.getByRole('button', { name: 'ccAgent.workdirBrowse.searchPanel.matchCaseAria' });
    expect(toggle.getAttribute('aria-pressed')).toBe('false');
    fireEvent.click(toggle);
    expect(toggle.getAttribute('aria-pressed')).toBe('true');
  });
});

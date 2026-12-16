// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

import { SearchPanel } from '../SearchPanel';
import { registerProjectSearchEscape } from '../projectSearchEscape';

function Harness() {
  const [query, setQuery] = useState('');
  const [caseSensitive, setCaseSensitive] = useState(false);
  return (
    <SearchPanel
      query={query}
      onQueryChange={setQuery}
      caseSensitive={caseSensitive}
      onCaseSensitiveChange={setCaseSensitive}
      results={[]}
      totalMatches={0}
      totalFiles={0}
      status="idle"
      errorMessage={null}
      maxMatches={1000}
      onOpenMatch={() => {}}
    />
  );
}

describe('SearchPanel content search box', () => {
  afterEach(cleanup);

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

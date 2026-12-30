// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key, i18n: { language: 'en' } }),
}));

import { READER_DISPLAY_STORAGE_KEY, useReaderEditorProps } from '@/hooks/useReaderDisplay';
import { ReaderDisplayMenu } from '../ReaderDisplayMenu';
import { ReaderSurface } from '../ReaderSurface';

function EditorProbe() {
  const { colorMode, layoutKey } = useReaderEditorProps();
  return <output data-testid="editor">{`${colorMode ?? 'app'} ${layoutKey}`}</output>;
}

function renderReader() {
  render(
    <>
      <ReaderDisplayMenu />
      <ReaderSurface data-testid="surface">
        <EditorProbe />
      </ReaderSurface>
    </>,
  );
  fireEvent.click(screen.getByTestId('reader-display-trigger'));
  return screen.getByTestId('surface');
}

describe('reader display options', () => {
  beforeEach(() => localStorage.clear());
  afterEach(cleanup);

  it('leaves the reader on the app theme until something is chosen', () => {
    const surface = renderReader();
    expect(surface.hasAttribute('data-reader-palette')).toBe(false);
    expect(surface.style.getPropertyValue('--reader-scale')).toBe('1');
    expect(screen.getByTestId('editor').textContent).toBe('app 1|standard');
  });

  it('applies and saves size, spacing and background, then restores the default', () => {
    const surface = renderReader();
    fireEvent.click(screen.getByRole('button', { name: 'readerDisplay.larger' }));
    fireEvent.click(screen.getByText('readerDisplay.spacing.relaxed'));
    fireEvent.click(screen.getByText('readerDisplay.palette.night'));
    expect(surface.style.getPropertyValue('--reader-scale')).toBe('1.15');
    expect(surface.style.getPropertyValue('--reader-leading')).toBe('1.15');
    expect(surface.dataset.readerPalette).toBe('night');
    expect(screen.getByTestId('editor').textContent).toBe('dark 1.15|relaxed');
    expect(JSON.parse(localStorage.getItem(READER_DISPLAY_STORAGE_KEY)!)).toEqual({
      fontScale: 1.15,
      lineSpacing: 'relaxed',
      palette: 'night',
    });
    fireEvent.click(screen.getByRole('button', { name: 'settings.defaults.restore' }));
    expect(surface.hasAttribute('data-reader-palette')).toBe(false);
    expect(localStorage.getItem(READER_DISPLAY_STORAGE_KEY)).toBeNull();
  });

  it('opens the next document with the last choice', () => {
    renderReader();
    fireEvent.click(screen.getByRole('button', { name: 'readerDisplay.larger' }));
    fireEvent.click(screen.getByText('readerDisplay.spacing.loose'));
    fireEvent.click(screen.getByText('readerDisplay.palette.green'));
    cleanup();
    const surface = renderReader();
    expect(surface.style.getPropertyValue('--reader-scale')).toBe('1.15');
    expect(surface.dataset.readerPalette).toBe('green');
    expect(screen.getByTestId('editor').textContent).toBe('light 1.15|loose');
  });

  it('follows a choice made in another window', () => {
    const surface = renderReader();
    localStorage.setItem(READER_DISPLAY_STORAGE_KEY, JSON.stringify({ fontScale: 2, palette: 'sepia' }));
    act(() => {
      window.dispatchEvent(new StorageEvent('storage', { key: READER_DISPLAY_STORAGE_KEY }));
    });
    expect(surface.style.getPropertyValue('--reader-scale')).toBe('2');
    expect(surface.dataset.readerPalette).toBe('sepia');
  });
});

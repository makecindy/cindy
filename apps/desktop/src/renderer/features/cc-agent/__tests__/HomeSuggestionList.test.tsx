// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import React from 'react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { HomePluginRecommendationsSnapshot } from '../../../../shared/homePluginRecommendations';
import { HomeSuggestionList } from '../HomeSuggestionList';
import { HOME_SUGGESTION_CATALOG, HOME_SUGGESTION_IDS } from '../homeSuggestions';

vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

beforeEach(() => localStorage.clear());
afterEach(() => {
  cleanup();
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
});

describe('HomeSuggestionList', () => {
  it('draws hydrated Host recommendations after a cold read without reshuffling for ordinary usage updates', () => {
    let snapshot: HomePluginRecommendationsSnapshot = { ownerId: null, sources: [], recentIds: [], newlyInstalledId: null };
    let listener: ((payload: { ids: string[] }) => void) | undefined;
    const unsubscribe = vi.fn();
    vi.stubGlobal('electronAPI', { ghosts: {
      recommendationsSync: () => snapshot,
      onRecentUsageChanged: (callback: typeof listener) => { listener = callback; return unsubscribe; },
    } });
    const { unmount } = render(<HomeSuggestionList narrow={false} onSelect={vi.fn()} onPluginSelect={vi.fn()} />);
    expect(screen.queryByText('Review my notes')).toBeNull();
    snapshot = {
      ownerId: 'owner-a',
      sources: [{ ghostId: 'notes', name: 'Notes', enabled: true, items: [{ id: 'review', label: 'Review my notes', prompt: 'Review notes' }] }],
      recentIds: ['notes'],
      newlyInstalledId: 'notes',
    };
    act(() => listener?.({ ids: ['notes'] }));
    expect(screen.getByText('Review my notes')).toBeTruthy();
    const rows = screen.getAllByTestId(/^home-suggestion-/);
    act(() => listener?.({ ids: ['notes'] }));
    expect(screen.getAllByTestId(/^home-suggestion-/)).toEqual(rows);
    unmount();
    expect(unsubscribe).toHaveBeenCalledOnce();
  });

  it.each([false, true])(
    'shows distinct categories and reaches every topic through shuffle (narrow=%s)',
    (narrow) => {
      const onSelect = vi.fn();
      render(<HomeSuggestionList narrow={narrow} onSelect={onSelect} />);
      const seen = new Set<string>();
      let previousIds: string[] = [];
      for (let index = 0; index < HOME_SUGGESTION_IDS.length; index++) {
        const rows = screen.getAllByTestId(/^home-suggestion-/);
        expect(rows).toHaveLength(narrow ? 2 : 4);
        const ids = rows.map((row) =>
          row.getAttribute('data-testid')!.replace('home-suggestion-', ''),
        );
        expect(ids.some((id) => previousIds.includes(id))).toBe(false);
        previousIds = ids;
        ids.forEach((id) => seen.add(id));
        const categories = ids.map(
          (id) => HOME_SUGGESTION_CATALOG.find((entry) => entry.id === id)!.category,
        );
        expect(new Set(categories).size).toBe(rows.length);
        fireEvent.click(rows[0]);
        expect(onSelect).toHaveBeenLastCalledWith(ids[0]);
        fireEvent.click(screen.getByTestId('home-suggestions-shuffle'));
      }
      expect(seen).toEqual(new Set(HOME_SUGGESTION_IDS));
    },
  );

  it('keeps the visible batch stable through rerenders and width changes', () => {
    const onSelect = vi.fn();
    const { rerender } = render(<HomeSuggestionList narrow={false} onSelect={onSelect} />);
    const ids = () =>
      screen.getAllByTestId(/^home-suggestion-/).map((row) => row.getAttribute('data-testid'));
    const wide = ids();
    rerender(<HomeSuggestionList narrow={false} onSelect={vi.fn()} />);
    expect(ids()).toEqual(wide);
    rerender(<HomeSuggestionList narrow onSelect={onSelect} />);
    expect(ids()).toEqual(wide.slice(0, 2));
    rerender(<HomeSuggestionList narrow={false} onSelect={onSelect} />);
    expect(ids()).toEqual(wide);
  });

  it('does not forget topics exposed by expanding and then shrinking the window', () => {
    vi.spyOn(Math, 'random').mockReturnValue(0);
    const onSelect = vi.fn();
    const { rerender } = render(<HomeSuggestionList narrow onSelect={onSelect} />);
    const ids = () =>
      screen.getAllByTestId(/^home-suggestion-/).map((row) => row.getAttribute('data-testid'));
    rerender(<HomeSuggestionList narrow={false} onSelect={onSelect} />);
    const seen = ids();
    rerender(<HomeSuggestionList narrow onSelect={onSelect} />);
    fireEvent.click(screen.getByTestId('home-suggestions-shuffle'));
    rerender(<HomeSuggestionList narrow={false} onSelect={onSelect} />);
    expect(ids().some((id) => seen.includes(id))).toBe(false);
  });

  it('previews only the hovered suggestion and clears it on leave, click and unmount', () => {
    const onSelect = vi.fn();
    const onPreviewChange = vi.fn();
    const { unmount } = render(
      <HomeSuggestionList narrow={false} onSelect={onSelect} onPreviewChange={onPreviewChange} />,
    );
    const row = screen.getAllByTestId(/^home-suggestion-/)[0];
    const id = row.getAttribute('data-testid')!.replace('home-suggestion-', '');

    fireEvent.mouseEnter(row);
    expect(onPreviewChange).toHaveBeenLastCalledWith(
      expect.objectContaining({ id, prompt: `newChat.homeSuggestions.${id}.prompt` }),
    );
    fireEvent.mouseLeave(row);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);

    fireEvent.focus(row);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
    fireEvent.mouseEnter(row);
    fireEvent.click(row);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
    expect(onSelect).toHaveBeenCalledWith(id);

    fireEvent.mouseEnter(row);
    onPreviewChange.mockClear();
    unmount();
    expect(onPreviewChange).toHaveBeenCalledWith(null);
  });

  it('exposes each full prompt to assistive technology as the row description', () => {
    render(<HomeSuggestionList narrow={false} onSelect={vi.fn()} />);
    const row = screen.getAllByTestId(/^home-suggestion-/)[0];
    const id = row.getAttribute('data-testid')!.replace('home-suggestion-', '');
    const description = document.getElementById(row.getAttribute('aria-describedby')!);
    expect(description?.textContent).toBe(`newChat.homeSuggestions.${id}.prompt`);
    expect(row.contains(description)).toBe(false);
  });

  it('clears the preview when the window narrows past the hovered row', () => {
    const onPreviewChange = vi.fn();
    const { rerender } = render(
      <HomeSuggestionList narrow={false} onSelect={vi.fn()} onPreviewChange={onPreviewChange} />,
    );
    const rows = screen.getAllByTestId(/^home-suggestion-/);
    fireEvent.mouseEnter(rows[3]);
    onPreviewChange.mockClear();
    rerender(<HomeSuggestionList narrow onSelect={vi.fn()} onPreviewChange={onPreviewChange} />);
    expect(onPreviewChange).toHaveBeenLastCalledWith(null);
  });

  it('describes each row with the exact text a click will fill, not the raw prompt', () => {
    render(
      <HomeSuggestionList
        narrow={false}
        onSelect={vi.fn()}
        composerTextFor={(item) => `$mail ${item.prompt}`}
      />,
    );
    const row = screen.getAllByTestId(/^home-suggestion-/)[0];
    const id = row.getAttribute('data-testid')!.replace('home-suggestion-', '');
    const description = document.getElementById(row.getAttribute('aria-describedby')!);
    expect(description?.textContent).toBe(`$mail newChat.homeSuggestions.${id}.prompt`);
  });
});

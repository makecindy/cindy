import { expect, it } from 'vitest';
import fixture from './ui-page.mjs';

it('rejects consecutive copying if the quote button stays visible after the first copy', async () => {
  const stillVisible = new Error('Quote button is still visible after copy');
  const selectedTexts = [];
  let selection = '';
  let clipboard = '';
  let pasted = '';
  const pasteTarget = {
    fill: async (value) => { pasted = value; },
    focus: async () => {},
    inputValue: async () => pasted,
  };
  const quoteButton = {
    waitFor: async ({ state } = {}) => {
      if (state === 'hidden') throw stillVisible;
    },
  };
  const page = {
    context: () => ({ grantPermissions: async () => {} }),
    url: () => 'http://localhost/',
    getByRole: (role) => role === 'button' ? quoteButton : pasteTarget,
    getByText: (text) => ({ evaluate: async () => ({ x: text, y: 0 }) }),
    mouse: {
      move: async (text) => { selection = text; },
      down: async () => {},
      up: async () => { selectedTexts.push(selection); },
    },
    evaluate: async () => selection,
    keyboard: {
      press: async (shortcut) => {
        if (shortcut.endsWith('+c')) clipboard = selection;
        if (shortcut.endsWith('+v')) pasted = clipboard;
      },
    },
  };
  const ui = {
    case: 'consecutive-copy',
    t: async () => 'Add to chat',
    capture: async () => {},
  };

  await expect(fixture.check(page, ui)).rejects.toBe(stillVisible);
  expect(clipboard).toBe('乙丙');
  expect(selectedTexts).toEqual(['乙丙']);
});

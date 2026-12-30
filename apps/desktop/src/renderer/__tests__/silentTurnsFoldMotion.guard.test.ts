// @vitest-environment jsdom
import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { act, cleanup, render, screen } from '@testing-library/react';
import { createSilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import { createElement } from 'react';
import { afterEach, expect, it, vi } from 'vitest';
import { SilentTurnsBlock } from '@/components/chat/SilentTurnsBlock';
import type { RenderItem, SilentTurnsRenderItem } from '@/components/chat/messageWorkGroups';
import { __test_internals as memory } from '@/hooks/useExpandedBlockMemory';

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => false }));

const reply = { type: 'message', key: 'reply', message: { clientId: 'reply', role: 'assistant', content: 'Filed' } } as RenderItem;
const item: SilentTurnsRenderItem = { type: 'silent_turns', key: 'silent-turns:one', turns: [{ turnId: 'one', items: [reply] }], preview: 'Filed' };

afterEach(() => { cleanup(); memory.reset(); vi.unstubAllGlobals(); });

it('keeps the motion of a folding row while following the latest message scrolls the chat', () => {
  const frames: FrameRequestCallback[] = [];
  vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => frames.push(callback));
  vi.stubGlobal('cancelAnimationFrame', () => undefined);
  const css = readFileSync(resolve(__dirname, '../styles/globals.css'), 'utf8');
  const stilled = /\[data-message-scrolling\] \.msg-stream-items \*[^{]*/.exec(css)![0].trim();
  const gate = createSilentTurnGate();
  gate.noteShown(['one']);
  gate.release(['one'], true);
  const row = createElement(SilentTurnsBlock, { item, gate, renderItem: () => createElement('p', { key: 'reply' }, 'Full reply') });
  render(createElement('div', { 'data-message-scrolling': '' }, createElement('div', { className: 'msg-stream-items' }, row)));
  for (let frame = 0; frame < 4; frame += 1) act(() => { for (const callback of frames.splice(0)) callback(0); });
  const moving = [...document.querySelectorAll('[data-silent-turns], [data-silent-turns] > .grid, [data-silent-turns] > .grid > *')];
  expect(moving).toHaveLength(5);
  expect(moving.filter(element => element.matches(stilled))).toEqual([]);
  expect(screen.getByRole('button').matches(stilled)).toBe(true);
});

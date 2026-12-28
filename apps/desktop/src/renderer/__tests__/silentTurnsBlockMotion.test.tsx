// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { createSilentTurnGate } from '@cindy/maker-shared/silent-turn-fold';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { SilentTurnsBlock } from '@/components/chat/SilentTurnsBlock';
import type { RenderItem, SilentTurnsRenderItem } from '@/components/chat/messageWorkGroups';
import { __test_internals as memory } from '@/hooks/useExpandedBlockMemory';

vi.mock('@/hooks/useReducedMotion', () => ({ useReducedMotion: () => false }));

let frames: Map<number, FrameRequestCallback>;
let nextFrame: number;
function paintFrame() {
  const pending = [...frames.values()];
  frames.clear();
  act(() => { for (const callback of pending) callback(0); });
}

const reply = { type: 'message', key: 'reply', message: { clientId: 'reply', role: 'assistant', content: 'Filed' } } as RenderItem;
const item: SilentTurnsRenderItem = { type: 'silent_turns', key: 'silent-turns:one', turns: [{ turnId: 'one', items: [reply] }], preview: 'Filed' };
const block = (gate = createSilentTurnGate()) => <SilentTurnsBlock item={item} gate={gate} renderItem={() => <p key="reply">Full reply</p>} />;
const bodyIsOpen = () => screen.getByText('Full reply').closest('.grid')!.classList.contains('grid-rows-[1fr]');

describe('motion of a folded row of background turns', () => {
  beforeEach(() => {
    frames = new Map();
    nextFrame = 0;
    vi.stubGlobal('requestAnimationFrame', (callback: FrameRequestCallback) => {
      frames.set(++nextFrame, callback);
      return nextFrame;
    });
    vi.stubGlobal('cancelAnimationFrame', (id: number) => frames.delete(id));
  });
  afterEach(() => { cleanup(); memory.reset(); vi.unstubAllGlobals(); });

  it('paints the closed row before it opens', () => {
    render(block());
    fireEvent.click(screen.getByRole('button'));
    expect(bodyIsOpen()).toBe(false);
    paintFrame();
    expect(bodyIsOpen()).toBe(false);
    paintFrame();
    expect(bodyIsOpen()).toBe(true);
  });

  it('paints a turn as it was before folding it on screen', () => {
    const gate = createSilentTurnGate();
    gate.noteShown(['one']);
    gate.release(['one'], true);
    render(block(gate));
    expect(bodyIsOpen()).toBe(true);
    paintFrame();
    expect(bodyIsOpen()).toBe(true);
    paintFrame();
    expect(bodyIsOpen()).toBe(false);
  });

  it('clips the turns while they move instead of fading them out of a tall gap', () => {
    render(block());
    fireEvent.click(screen.getByRole('button'));
    for (let frame = 0; frame < 3; frame += 1) paintFrame();
    fireEvent.click(screen.getByRole('button'));
    paintFrame();
    expect(bodyIsOpen()).toBe(false);
    expect(screen.getByText('Full reply').closest('.opacity-100')).toBeTruthy();
    expect(screen.getByText('Full reply').closest('.opacity-0')).toBeNull();
    const [frame, clip] = [screen.getByText('Full reply').closest('.grid')!, screen.getByText('Full reply').closest('.min-h-0')!];
    expect([frame.classList.contains('overflow-hidden'), clip.classList.contains('overflow-hidden')]).toEqual([true, false]);
  });
});

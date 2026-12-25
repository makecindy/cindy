// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';

import { useRoutingReturn } from '../useRoutingReturn';

afterEach(() => cleanup());

const mount = () => renderHook(({ routing, selection }: { routing: boolean; selection: string }) => useRoutingReturn(routing, selection),
  { initialProps: { routing: true, selection: 'openai' } });

it('offers the way back once the provider page shows, even though routing turns off one render late', () => {
  const hook = mount();
  act(() => hook.result.current.begin('anthropic'));
  hook.rerender({ routing: true, selection: 'anthropic' });
  expect(hook.result.current.shown).toBe(false);
  hook.rerender({ routing: false, selection: 'anthropic' });
  expect(hook.result.current.shown).toBe(true);
});

it('ends when the user picks another provider, returns to Smart routing or presses back', () => {
  const picked = mount();
  act(() => picked.result.current.begin('anthropic'));
  picked.rerender({ routing: false, selection: 'anthropic' });
  picked.rerender({ routing: false, selection: 'xai' });
  picked.rerender({ routing: false, selection: 'anthropic' });
  expect(picked.result.current.shown).toBe(false);

  const returned = mount();
  act(() => returned.result.current.begin('anthropic'));
  returned.rerender({ routing: false, selection: 'anthropic' });
  returned.rerender({ routing: true, selection: 'anthropic' });
  returned.rerender({ routing: false, selection: 'anthropic' });
  expect(returned.result.current.shown).toBe(false);

  const back = mount();
  act(() => back.result.current.begin('anthropic'));
  back.rerender({ routing: false, selection: 'anthropic' });
  act(() => back.result.current.end());
  expect(back.result.current.shown).toBe(false);
});

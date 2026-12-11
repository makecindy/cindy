// @vitest-environment jsdom

import { act, renderHook } from '@testing-library/react';
import { expect, it, vi } from 'vitest';
import { afterComposerChoice, useComposerChoice } from '../composerChoice';

it('marks only accepted choices and keeps independently mounted toolbars in sync', async () => {
  const first = renderHook(() => useComposerChoice('session-one', 'model'));
  const second = renderHook(() => useComposerChoice('session-one', 'model'));
  const other = renderHook(() => useComposerChoice('session-two', 'model'));
  const accept = vi.fn(() => first.result.current[1]('example'));
  await act(async () => {
    await afterComposerChoice(Promise.resolve(false), accept);
    await expect(afterComposerChoice(Promise.reject(new Error('closed')), accept)).rejects.toThrow('closed');
  });
  expect(accept).not.toHaveBeenCalled();
  await act(async () => { await afterComposerChoice(Promise.resolve(true), accept); });
  expect(second.result.current[0]).toBe('example');
  expect(other.result.current[0]).toBeNull();
  first.unmount();
  second.unmount();
  other.unmount();
  localStorage.clear();
});

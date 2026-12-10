// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { getUserPrompt, setUserPromptOwner } from '@/lib/userPromptStore';
import { useUserPrompt } from '../useUserPrompt';

beforeEach(() => {
  vi.stubGlobal('navigator', { locks: { request: async (_key: string, write: () => unknown) => write() } });
  localStorage.clear();
  setDataOwnerGeneration('owner-a', 1);
  setUserPromptOwner('owner-a');
});
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null, 0);
  setUserPromptOwner(null);
  vi.unstubAllGlobals();
});

describe('local prompt editor saves', () => {
  it('rejects a save based on an outdated value even before the storage event arrives', async () => {
    const { result } = renderHook(useUserPrompt);
    localStorage.setItem('userPrompt.value.owner-a', 'other window');
    await expect(result.current.setValue('my draft')).rejects.toThrow('USER_PROMPT_CONFLICT');
    expect(getUserPrompt()).toBe('other window');
  });

  it('rejects a save callback retained by an earlier account generation', async () => {
    const { result } = renderHook(useUserPrompt);
    const save = result.current.setValue;
    act(() => {
      setDataOwnerGeneration('owner-b', 2);
      setUserPromptOwner('owner-b');
    });
    await expect(save('old account draft')).rejects.toThrow('USER_PROMPT_OWNER_CHANGED');
    expect(getUserPrompt()).toBe('');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBeNull();
  });
});

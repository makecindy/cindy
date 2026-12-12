// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getUserPrompt, setUserPrompt, setUserPromptOwner } from '@/lib/userPromptStore';

afterEach(() => {
  localStorage.clear();
  setUserPromptOwner(null);
});

describe('userPromptStore legacy migration', () => {
  it('imports the legacy prompt into the first owner namespace', () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');

    setUserPromptOwner('owner-a');

    expect(getUserPrompt()).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value')).toBeNull();
  });

  it('does not overwrite an existing owner prompt', () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    localStorage.setItem('userPrompt.value.owner-a', 'owner prompt');

    setUserPromptOwner('owner-a');

    expect(getUserPrompt()).toBe('owner prompt');
    expect(localStorage.getItem('userPrompt.value')).toBe('legacy prompt');
  });
});

describe('userPromptStore mutation notify', () => {
  const mutated = vi.fn(async () => ({ requested: 0, deferred: 0, failed: 0 }));

  beforeEach(() => {
    mutated.mockClear();
    (window as { electronAPI?: unknown }).electronAPI = {
      userPromptRuntime: { mutated },
    };
  });

  afterEach(() => {
    delete (window as { electronAPI?: unknown }).electronAPI;
  });

  it('notifies the host runtime bridge when the value changes', () => {
    setUserPrompt('fresh instructions');
    expect(mutated).toHaveBeenCalledTimes(1);
  });

  it('skips the notify when saving an identical value', () => {
    setUserPrompt('fresh instructions');
    mutated.mockClear();

    setUserPrompt('fresh instructions');

    expect(mutated).not.toHaveBeenCalled();
  });

  it('skips the notify when the write fails', () => {
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => {
      throw new Error('quota');
    });
    try {
      setUserPrompt('fresh instructions');
      expect(mutated).not.toHaveBeenCalled();
    } finally {
      setItem.mockRestore();
    }
  });

  it('does not throw when the host bridge is missing', () => {
    delete (window as { electronAPI?: unknown }).electronAPI;
    expect(() => setUserPrompt('fresh instructions')).not.toThrow();
  });
});

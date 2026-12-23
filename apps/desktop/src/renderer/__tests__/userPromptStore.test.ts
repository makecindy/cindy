// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { getUserPrompt, setUserPrompt, setUserPromptOwner, subscribeUserPrompt } from '@/lib/userPromptStore';

afterEach(() => {
  vi.restoreAllMocks();
  vi.unstubAllGlobals();
  localStorage.clear();
  setUserPromptOwner(null);
});

describe('userPromptStore conditional saves', () => {
  let release: () => void;
  beforeEach(() => {
    const gate = new Promise<void>(resolve => { release = resolve; });
    let tail = gate;
    vi.stubGlobal('navigator', { locks: { request: (_key: string, write: () => unknown) => {
      const result = tail.then(write);
      tail = result.then(() => {}, () => {});
      return result;
    } } });
    setUserPromptOwner('owner-a');
  });

  it('checks the stored value inside the write lock', async () => {
    const first = setUserPrompt('first', '', () => true);
    const second = setUserPrompt('second', '', () => true);
    release();
    await expect(first).resolves.toBe('saved');
    await expect(second).resolves.toBe('conflict');
    expect(getUserPrompt()).toBe('first');
  });

  it('does not write when the request expires while waiting', async () => {
    let active = true;
    const save = setUserPrompt('new', '', () => active);
    active = false;
    release();
    await expect(save).rejects.toThrow('USER_PROMPT_REQUEST_EXPIRED');
    expect(getUserPrompt()).toBe('');
  });

  it('does not write into another account after a switch', async () => {
    const save = setUserPrompt('new', '', () => true);
    setUserPromptOwner('owner-b');
    release();
    await expect(save).rejects.toThrow('USER_PROMPT_REQUEST_EXPIRED');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBeNull();
    expect(localStorage.getItem('userPrompt.value.owner-b')).toBeNull();
  });

  it('propagates persistence failure without notifying subscribers', async () => {
    const subscriber = vi.fn();
    const unsubscribe = subscribeUserPrompt(subscriber);
    try {
      vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('storage failure'); });
      const save = setUserPrompt('new', '', () => true);
      release();
      await expect(save).rejects.toThrow('storage failure');
      expect(subscriber).not.toHaveBeenCalled();
    } finally { unsubscribe(); }
  });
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

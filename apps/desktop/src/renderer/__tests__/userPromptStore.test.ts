// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureUserPromptReady, getUserPrompt, getUserPromptSnapshot, readLegacyUserPrompt, setUserPrompt, setUserPromptOwner, subscribeUserPromptSnapshot } from '@/lib/userPromptStore';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { personalization: {
    get: vi.fn().mockResolvedValue({ initialized: false, userPrompt: '', revision: 'initial' }),
    migrate: vi.fn().mockImplementation(async (_owner, value) => ({ initialized: true, userPrompt: value, revision: 'saved' })),
    save: vi.fn(), onChanged: vi.fn().mockReturnValue(() => {}),
  } } });
});

afterEach(() => {
  localStorage.clear();
  setDataOwnerGeneration(null);
  setUserPromptOwner(null);
});

describe('userPromptStore legacy migration', () => {
  it('imports the legacy prompt into the first owner namespace', async () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');

    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();

    expect(getUserPrompt()).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value.owner-a')).toBe('legacy prompt');
    expect(localStorage.getItem('userPrompt.value')).toBeNull();
  });

  it('does not overwrite an existing owner prompt', async () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    localStorage.setItem('userPrompt.value.owner-a', 'owner prompt');

    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();

    expect(getUserPrompt()).toBe('owner prompt');
    expect(localStorage.getItem('userPrompt.value')).toBe('legacy prompt');
  });

  it('does not apply an unscoped prompt while signed out', () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    expect(readLegacyUserPrompt()).toBeNull();
    expect(localStorage.getItem('userPrompt.value')).toBe('legacy prompt');
  });

  it('keeps the signed-out prompt separate from the unscoped legacy prompt', async () => {
    localStorage.setItem('userPrompt.value', 'account prompt');
    localStorage.setItem('userPrompt.value.signed-out', 'signed-out prompt');
    setDataOwnerGeneration(null);
    setUserPromptOwner(null);
    await ensureUserPromptReady();
    expect(getUserPrompt()).toBe('signed-out prompt');
    expect(localStorage.getItem('userPrompt.value')).toBe('account prompt');
  });

  it('does not expose an old prompt between owner generation change and cache reset', async () => {
    localStorage.setItem('userPrompt.value.owner-a', 'private');
    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();
    const changed = vi.fn();
    const unsubscribe = subscribeUserPromptSnapshot(changed);
    setDataOwnerGeneration('owner-b');
    expect(getUserPrompt()).toBe('');
    expect(() => readLegacyUserPrompt()).toThrow('PERSONALIZATION_OWNER_CHANGED');
    expect(getUserPromptSnapshot()).toEqual({ status: 'pending', value: '', revision: null });
    expect(changed).toHaveBeenCalled();
    unsubscribe();
    await expect(ensureUserPromptReady()).rejects.toThrow('PERSONALIZATION_OWNER_CHANGED');
  });

  it('does not report an old owner save as successful after an account change', async () => {
    localStorage.setItem('userPrompt.value.owner-a', 'private');
    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();
    let finish!: () => void;
    vi.mocked(window.electronAPI.personalization.save).mockImplementationOnce(() => new Promise(resolve => {
      finish = () => resolve({ initialized: true, userPrompt: 'new', revision: 'r2', acceptsLegacy: false });
    }));
    const saving = setUserPrompt('new', 'saved');
    setDataOwnerGeneration('owner-b');
    finish();
    await expect(saving).rejects.toThrow('PERSONALIZATION_OWNER_CHANGED');
    expect(getUserPrompt()).toBe('');
  });

  it('checks for a legacy change made by another window', async () => {
    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();
    const get = vi.mocked(window.electronAPI.personalization.get);
    const calls = get.mock.calls.length;
    window.dispatchEvent(new StorageEvent('storage', { key: 'userPrompt.value.owner-a', newValue: 'from older window' }));
    await vi.waitFor(() => expect(get.mock.calls.length).toBeGreaterThan(calls));
  });

  it('surfaces storage read errors so migration can be retried', () => {
    const read = vi.spyOn(Storage.prototype, 'getItem').mockImplementation(() => { throw new Error('storage unavailable'); });
    try { expect(() => readLegacyUserPrompt()).toThrow('storage unavailable'); }
    finally { read.mockRestore(); }
  });
});

describe('userPromptStore conditional saves', () => {
  it('rejects a stale save and refreshes the prompt written by another window', async () => {
    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();
    vi.mocked(window.electronAPI.personalization.get).mockResolvedValueOnce({ initialized: true, userPrompt: 'other window', revision: 'r2', acceptsLegacy: false });
    vi.mocked(window.electronAPI.personalization.save).mockRejectedValueOnce(new Error('Personalization changed; reload and retry'));
    await expect(setUserPrompt('my draft', 'saved')).rejects.toThrow('Personalization changed');
    expect(getUserPrompt()).toBe('other window');
  });
});

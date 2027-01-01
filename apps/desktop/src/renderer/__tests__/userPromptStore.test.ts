// @vitest-environment jsdom

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ensureUserPromptReady, getUserPrompt, getUserPromptRevision, getUserPromptSnapshot, readLegacyUserPrompt, setUserPrompt, setUserPromptOwner, subscribeUserPromptSnapshot } from '@/lib/userPromptStore';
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

  it('does not import a legacy prompt that could not be claimed', async () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota full'); });
    try {
      setDataOwnerGeneration('owner-a');
      setUserPromptOwner('owner-a');
      await expect(ensureUserPromptReady()).rejects.toThrow('quota full');
      expect(window.electronAPI.personalization.migrate).not.toHaveBeenCalled();
      expect(localStorage.getItem('userPrompt.value')).toBe('legacy prompt');
    } finally {
      setItem.mockRestore();
    }
  });

  it('lets a single account claim the legacy prompt after storage recovers', async () => {
    localStorage.setItem('userPrompt.value', 'legacy prompt');
    const setItem = vi.spyOn(Storage.prototype, 'setItem').mockImplementation(() => { throw new Error('quota full'); });
    try {
      setDataOwnerGeneration('owner-a');
      setUserPromptOwner('owner-a');
      await expect(ensureUserPromptReady()).rejects.toThrow('quota full');
      setDataOwnerGeneration('owner-b');
      setUserPromptOwner('owner-b');
      await expect(ensureUserPromptReady()).rejects.toThrow('quota full');
    } finally {
      setItem.mockRestore();
    }
    const migrate = vi.mocked(window.electronAPI.personalization.migrate);
    expect(migrate).not.toHaveBeenCalled();
    await ensureUserPromptReady();
    expect(migrate).toHaveBeenCalledTimes(1);
    expect(migrate).toHaveBeenCalledWith(expect.objectContaining({ dataOwnerId: 'owner-b' }), 'legacy prompt');
    expect(localStorage.getItem('userPrompt.value')).toBeNull();
    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();
    expect(migrate).toHaveBeenCalledTimes(2);
    expect(migrate).toHaveBeenCalledWith(expect.objectContaining({ dataOwnerId: 'owner-a' }), null);
    expect(migrate).not.toHaveBeenCalledWith(expect.objectContaining({ dataOwnerId: 'owner-a' }), 'legacy prompt');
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
    expect(getUserPromptRevision()).toBeUndefined();
    expect(() => readLegacyUserPrompt()).toThrow('PERSONALIZATION_OWNER_CHANGED');
    expect(getUserPromptSnapshot()).toEqual({ status: 'pending', value: '', revision: null });
    expect(changed).toHaveBeenCalled();
    unsubscribe();
    await expect(ensureUserPromptReady()).rejects.toThrow('PERSONALIZATION_OWNER_CHANGED');
  });

  it('exposes the saved revision only while the ready snapshot belongs to the current owner', async () => {
    setDataOwnerGeneration('owner-a');
    setUserPromptOwner('owner-a');
    await ensureUserPromptReady();
    expect(getUserPromptRevision()).toBe(getUserPromptSnapshot().revision);
    await setUserPrompt('next', getUserPromptRevision()!);
    expect(getUserPromptRevision()).toBe('saved');
    setDataOwnerGeneration('owner-b');
    expect(getUserPromptRevision()).toBeUndefined();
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

  it('stamps the migrated marker with the UTF-16 code-unit SHA-256 of the legacy prompt', async () => {
    const legacy = '自定义提示词 with emoji 😀 and ASCII';
    localStorage.setItem('userPrompt.value', legacy);
    setDataOwnerGeneration('owner-digest');
    setUserPromptOwner('owner-digest');
    await ensureUserPromptReady();
    const bytes = new Uint8Array(legacy.length * 2);
    for (let index = 0; index < legacy.length; index++) {
      const unit = legacy.charCodeAt(index);
      bytes[index * 2] = unit & 255;
      bytes[index * 2 + 1] = unit >>> 8;
    }
    const digest = Array.from(new Uint8Array(await crypto.subtle.digest('SHA-256', bytes)), byte => byte.toString(16).padStart(2, '0')).join('');
    expect(localStorage.getItem('userPrompt.value.owner-digest.migrated')).toBe(digest);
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

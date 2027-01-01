// @vitest-environment jsdom
import { act, cleanup, renderHook } from '@testing-library/react';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { setUserPromptOwner } from '@/lib/userPromptStore';
import { useUserPrompt } from '../useUserPrompt';

beforeEach(() => {
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { personalization: {
    get: vi.fn().mockResolvedValue({ initialized: true, userPrompt: 'first', revision: 'r1', acceptsLegacy: false }),
    migrate: vi.fn(),
    save: vi.fn().mockResolvedValue({ initialized: true, userPrompt: 'saved', revision: 'r2', acceptsLegacy: false }),
    onChanged: vi.fn().mockReturnValue(() => {}),
  } } });
  setDataOwnerGeneration('owner-a', 1);
  setUserPromptOwner('owner-a');
});
afterEach(() => {
  cleanup();
  setDataOwnerGeneration(null, 0);
  setUserPromptOwner(null);
  vi.restoreAllMocks();
});

describe('local prompt editor saves', () => {
  it('rejects a save based on an outdated revision without overwriting the newer prompt', async () => {
    vi.mocked(window.electronAPI.personalization.save).mockRejectedValueOnce(new Error('Personalization changed; reload and retry'));
    const { result } = renderHook(useUserPrompt);
    await vi.waitFor(() => expect(result.current.revision).toBe('r1'));
    await expect(result.current.setValue('my draft', 'stale-revision')).rejects.toThrow('Personalization changed');
    expect(window.electronAPI.personalization.save).toHaveBeenCalledWith({ dataOwnerId: 'owner-a', ownerGeneration: 1 }, 'my draft', 'stale-revision');
  });

  it('exposes the owner key and revision so drafts cannot be saved into another account', async () => {
    const { result } = renderHook(useUserPrompt);
    await vi.waitFor(() => expect(result.current.ready).toBe(true));
    expect(result.current.ownerKey).toBe('owner-a:1');
    act(() => { setDataOwnerGeneration('owner-b', 2); setUserPromptOwner('owner-b'); });
    expect(result.current.ownerKey).toBe('owner-b:2');
  });
});

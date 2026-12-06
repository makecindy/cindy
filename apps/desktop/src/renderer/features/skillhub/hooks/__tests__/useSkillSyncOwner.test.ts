// @vitest-environment jsdom

import { beforeEach, describe, expect, it, vi } from 'vitest';
import { renderHook, waitFor } from '@testing-library/react';

import {
  invalidateSkillSyncRequests,
  registerSyncStoreSetters,
  triggerIncrementalSync,
  useSkillSync,
} from '../useSkillSync';

describe('SkillHub sync owner boundaries', () => {
  const mergeSyncResults = vi.fn();

  beforeEach(() => {
    vi.clearAllMocks();
    registerSyncStoreSetters({
      setSyncResults: vi.fn(),
      mergeSyncResults,
      setSyncError: vi.fn(),
    });
  });

  it('keeps valid names when a full or incremental sync includes an overlong local name', async () => {
    const sync = vi.fn().mockResolvedValue({ success: true, results: [] });
    (window as unknown as { electronAPI: unknown }).electronAPI = { skillhub: { sync } };
    const overlong = 'a'.repeat(129);
    const skills = [{ kind: 'skill', name: overlong }, { kind: 'skill', name: 'valid' }] as SkillhubSkill[];
    renderHook(() => useSkillSync(skills));
    await waitFor(() => expect(sync).toHaveBeenCalledTimes(1));
    await triggerIncrementalSync([overlong, 'valid']);
    expect(sync.mock.calls).toEqual([[{ skills: [{ slug: 'valid' }] }], [{ skills: [{ slug: 'valid' }] }]]);
  });

  it('drops an in-flight sync result after the owner is invalidated', async () => {
    let resolveSync: ((value: unknown) => void) | undefined;
    const sync = vi.fn(
      () =>
        new Promise((resolve) => {
          resolveSync = resolve;
        }),
    );
    (window as unknown as { electronAPI: unknown }).electronAPI = {
      skillhub: { sync },
    };

    const pending = triggerIncrementalSync(['owner-skill']);
    await vi.waitFor(() => expect(resolveSync).toBeDefined());
    invalidateSkillSyncRequests();
    resolveSync!({
      success: true,
      results: [{ name: 'owner-skill', status: 'synced' }],
    });
    await pending;

    expect(mergeSyncResults).not.toHaveBeenCalled();
  });
});

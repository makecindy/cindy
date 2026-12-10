// @vitest-environment jsdom

import { renderHook } from '@testing-library/react';
import { describe, expect, it, vi } from 'vitest';

const confirmThree = vi.hoisted(() => vi.fn(async () => 'cancel'));
vi.mock('@/components/ui/confirm-dialog-provider', () => ({
  useConfirmDialog: () => ({ confirmThree }),
}));
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

import { setActiveFileBodyHandle, getActiveFileBodyHandle } from '../../lib/activeFileBodyHandle';
import { useConfirmSwitchAwayIfDirty } from '../useConfirmSwitchAwayIfDirty';

function handle(name: string, hasPreview: boolean) {
  return {
    isDirty: () => true,
    save: async () => true,
    hasUnsavedAnnotationPreview: () => hasPreview,
    name,
  } as never;
}

describe('active file body handles', () => {
  it('resolves annotation ownership by file-body host', async () => {
    setActiveFileBodyHandle('host-a', handle('a', true));
    setActiveFileBodyHandle('host-b', handle('b', false));
    expect(getActiveFileBodyHandle('host-a')?.hasUnsavedAnnotationPreview()).toBe(true);

    const { result } = renderHook(() => useConfirmSwitchAwayIfDirty('host-a'));
    await expect(result.current('a.png', 'b.png')).resolves.toBe(false);

    setActiveFileBodyHandle('host-a', null);
    setActiveFileBodyHandle('host-b', null);
  });
});

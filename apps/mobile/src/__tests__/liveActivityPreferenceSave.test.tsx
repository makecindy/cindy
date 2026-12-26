// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { expect, it, vi } from 'vitest';
import { resetLiveActivityPreferenceForTests, useLiveActivityPreferenceSave } from '@/widgets/liveActivityPreference';

const storage = vi.hoisted(() => ({ setItem: vi.fn() }));
vi.mock('@react-native-async-storage/async-storage', () => ({ default: storage }));

it.each(['earlier-fails', 'latest-fails', 'unmount'] as const)(
  'shows only the current notification preference save error: %s',
  async (scenario) => {
    resetLiveActivityPreferenceForTests();
    storage.setItem.mockReset();
    const writes: Array<{ resolve(): void; reject(error: Error): void }> = [];
    storage.setItem.mockImplementation(() => new Promise<void>((resolve, reject) => {
      writes.push({ resolve, reject });
    }));
    const host = document.createElement('div');
    const root = createRoot(host);
    let mounted = true;
    let save!: (enabled: boolean) => void;
    function Fixture() {
      const state = useLiveActivityPreferenceSave();
      save = state.save;
      return <span>{state.saveFailed ? 'Save failed' : 'No error'}</span>;
    }
    vi.stubGlobal('IS_REACT_ACT_ENVIRONMENT', true);
    try {
      await act(async () => { root.render(<Fixture />); });
      await act(async () => { save(false); save(true); });
      expect(writes).toHaveLength(1);
      expect(storage.setItem.mock.calls.map(([, value]) => value)).toEqual(['0']);
      await act(async () => {
        if (scenario === 'earlier-fails') writes[0]!.reject(new Error('fixture earlier write'));
        else writes[0]!.resolve();
      });
      expect(storage.setItem.mock.calls.map(([, value]) => value)).toEqual(['0', '1']);
      if (scenario === 'unmount') {
        act(() => root.unmount());
        mounted = false;
      }
      await act(async () => {
        if (scenario === 'earlier-fails') writes[1]!.resolve();
        else writes[1]!.reject(new Error('fixture final write'));
      });
      expect(host.textContent).toBe(scenario === 'unmount' ? '' : scenario === 'latest-fails' ? 'Save failed' : 'No error');
    } finally {
      if (mounted) act(() => root.unmount());
      vi.unstubAllGlobals();
    }
  },
);

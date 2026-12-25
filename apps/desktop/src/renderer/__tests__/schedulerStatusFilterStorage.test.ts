import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  loadStatusFilter,
  persistStatusFilter,
} from '@/features/scheduler/lib/statusFilterStorage';

function createMemStorage() {
  const map = new Map<string, string>();
  return {
    getItem: (key: string) => map.get(key) ?? null,
    setItem: (key: string, value: string) => {
      map.set(key, String(value));
    },
    removeItem: (key: string) => {
      map.delete(key);
    },
  };
}

let memStorage: ReturnType<typeof createMemStorage>;

beforeEach(() => {
  memStorage = createMemStorage();
  vi.stubGlobal('window', { localStorage: memStorage });
});

afterEach(() => {
  vi.unstubAllGlobals();
});

describe('scheduler statusFilter persistence', () => {
  it('falls back to the default "all" when nothing is stored', () => {
    expect(loadStatusFilter()).toBe('all');
  });

  it('restores the last persisted value across reloads', () => {
    persistStatusFilter('all');
    expect(loadStatusFilter()).toBe('all');

    persistStatusFilter('paused');
    expect(loadStatusFilter()).toBe('paused');
  });

  it('ignores invalid stored values and falls back to the default', () => {
    memStorage.setItem('xdt:scheduler.statusFilter', 'expired');
    expect(loadStatusFilter()).toBe('all');

    memStorage.setItem('xdt:scheduler.statusFilter', 'garbage');
    expect(loadStatusFilter()).toBe('all');
  });

  it('does not throw when localStorage is unavailable', () => {
    vi.stubGlobal('window', {
      localStorage: {
        getItem: () => {
          throw new Error('storage disabled');
        },
        setItem: () => {
          throw new Error('quota exceeded');
        },
      },
    });

    expect(loadStatusFilter()).toBe('all');
    expect(() => persistStatusFilter('all')).not.toThrow();
  });
});

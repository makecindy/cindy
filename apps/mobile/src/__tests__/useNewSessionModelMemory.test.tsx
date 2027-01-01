// @vitest-environment jsdom
import { act, createElement } from 'react';
import { createRoot, type Root } from 'react-dom/client';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { __testing as authTesting } from '@/auth/authOwnerGeneration';
import { __STORAGE_KEY as DRAFT_STORAGE_KEY, draftModelMemoryFor, __resetForTest as resetDraftMemory } from '@/session/draftModelMemory';
import { __STORAGE_KEY as REMOTE_STORAGE_KEY, remoteAgentModelMemoryFor, __resetForTest as resetRemoteMemory } from '@/session/remoteAgentModelMemory';
import { useNewSessionModelMemory } from '@/session/useNewSessionModelMemory';

const disk = vi.hoisted(() => new Map<string, string>());
vi.mock('@react-native-async-storage/async-storage', () => ({
  default: {
    getItem: vi.fn(async (key: string) => disk.get(key) ?? null),
    setItem: vi.fn(async (key: string, value: string) => { disk.set(key, value); }),
    removeItem: vi.fn(async (key: string) => { disk.delete(key); }),
  },
}));

function Probe() {
  const { draftMemoryVersion, remoteMemoryVersion } = useNewSessionModelMemory();
  const local = draftModelMemoryFor('host').getEffort('codex', 'home', 'gpt-6');
  const remote = remoteAgentModelMemoryFor('studio-mac').getEffort('codex', 'work', 'gpt-6-work');
  return createElement('span', {
    'data-local': local ?? '',
    'data-remote': remote ?? '',
    'data-draft-version': draftMemoryVersion,
    'data-remote-version': remoteMemoryVersion,
  });
}

let root: Root;
let container: HTMLDivElement;

beforeEach(() => {
  (globalThis as { IS_REACT_ACT_ENVIRONMENT?: boolean }).IS_REACT_ACT_ENVIRONMENT = true;
  disk.clear();
  authTesting.reset();
  resetDraftMemory();
  resetRemoteMemory();
  container = document.createElement('div');
  document.body.append(container);
  root = createRoot(container);
});

afterEach(() => {
  act(() => root.unmount());
  container.remove();
});

describe('useNewSessionModelMemory', () => {
  it('hydrates both local and remote execution-device memory on a cold start and rerenders when they arrive', async () => {
    disk.set(DRAFT_STORAGE_KEY, JSON.stringify({
      host: { 'codex:home': { effortByModel: { 'gpt-6': 'low' }, effortChangedAt: { 'gpt-6': 100 }, fastByModel: {} } },
    }));
    disk.set(REMOTE_STORAGE_KEY, JSON.stringify({
      'studio-mac': { 'codex:work': { effortByModel: { 'gpt-6-work': 'high' }, effortChangedAt: { 'gpt-6-work': 200 }, fastByModel: {} } },
    }));

    await act(async () => {
      root.render(createElement(Probe));
    });
    await act(async () => {
      await vi.waitFor(() => {
        const node = container.querySelector('span');
        expect(node?.getAttribute('data-local')).toBe('low');
        expect(node?.getAttribute('data-remote')).toBe('high');
        expect(Number(node?.getAttribute('data-draft-version'))).toBeGreaterThan(0);
        expect(Number(node?.getAttribute('data-remote-version'))).toBeGreaterThan(0);
      });
    });
  });
});

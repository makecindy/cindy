// @vitest-environment jsdom
import { act, createRef } from 'react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { cleanup, render, screen, waitFor } from '@testing-library/react';
import { MemoryEntriesPanel } from '../MemoryEntriesPanel';
import { __testing, setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';

vi.mock('react-i18next', () => {
  const value = { t: (key: string) => key };
  return { useTranslation: () => value };
});
vi.mock('@/hooks/useMemorySettings', () => ({ useMemorySettings: () => ({ makerEnabled: true }) }));
vi.mock('@/components/memory/MemoryEntriesView', () => ({
  MemoryEntriesView: ({ source, listHeader }: { source: { key: string }; listHeader: React.ReactNode }) => (
    <div>view:{source.key}{listHeader}</div>
  ),
}));
vi.mock('@/components/ui/select', () => ({
  Select: ({ options }: { options: { value: string; label: string }[] }) => (
    <ul>{options.map((option) => <li key={option.value}>{option.label}</li>)}</ul>
  ),
}));

const scope = (scopeKey: string, name: string) => ({ scopeKey, kind: 'project', name, count: 1, host: null, path: `/${name}` });

beforeEach(() => { __testing.reset(); });
afterEach(cleanup);

function mount() {
  return render(
    <MemoryEntriesPanel onBack={vi.fn()} backRef={createRef() as never} leaveRef={createRef() as never} />,
  );
}

it('drops the previous owner scopes and reloads for the new owner without remounting', async () => {
  const scopes = vi.fn()
    .mockResolvedValueOnce({ scopes: [scope('a', 'ProjectA')], taskScopeKey: null })
    .mockResolvedValueOnce({ scopes: [scope('b', 'ProjectB')], taskScopeKey: null });
  Object.defineProperty(window, 'electronAPI', { configurable: true, value: { maker: { memoryEntries: { scopes } } } });
  setDataOwnerGeneration('owner-a', 1);
  mount();
  await screen.findByText('ProjectA');

  act(() => setDataOwnerGeneration('owner-b', 2));
  await waitFor(() => expect(screen.queryByText('ProjectA')).toBeNull());
  await screen.findByText('ProjectB');
  await screen.findByText('view:b');
  expect(scopes).toHaveBeenCalledTimes(2);
});

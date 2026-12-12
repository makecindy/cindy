// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { MemoryReadsFooter } from '../MemoryReadsFooter';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, args?: { count?: number }) =>
      args?.count !== undefined ? `${key}:${args.count}` : key,
  }),
}));

Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });

function Route() {
  const location = useLocation();
  return <output>{location.pathname + location.search}</output>;
}

it('renders collapsed by default, expands to show titles/scopes, and deep-links local task entries', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const reads = [
    { key: 'user_pref.md', title: 'Global Pref', scope: 'user' },
    { key: 'project_rule.md', title: 'Repo Rule', scope: 'project' },
    { key: 'other_rule.md', title: 'Other Project' },
  ];
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/session/s']}>
        <MemoryReadsFooter reads={reads} surface="task" task={{ workingDir: '/repo/apps' }} />
        <Route />
      </MemoryRouter>,
    ),
  );

  const toggle = host.querySelector('[data-memory-reads-toggle]') as HTMLButtonElement;
  expect(toggle.textContent).toBe('bots.learning.memoryReads:3');
  expect(toggle.getAttribute('aria-expanded')).toBe('false');
  expect(host.querySelector('[data-memory-reads-list]')).toBeNull();

  await act(async () => toggle.click());
  expect(toggle.getAttribute('aria-expanded')).toBe('true');
  const itemButtons = host.querySelectorAll('[data-memory-reads-list] button');
  expect(itemButtons).toHaveLength(3);
  expect(itemButtons[0].textContent).toContain('Global Pref');
  expect(itemButtons[0].textContent).toContain('settings.memory.entries.userScope');
  expect(itemButtons[1].textContent).toContain('Repo Rule');
  expect(itemButtons[1].textContent).toContain('bots.learning.memoryScopeProject');

  await act(async () => (itemButtons[0] as HTMLButtonElement).click());
  expect(host.querySelector('output')!.textContent).toBe(
    '/settings?tab=personalization&openPanel=memory&memoryEntry=user_pref.md',
  );

  await act(async () => (itemButtons[1] as HTMLButtonElement).click());
  expect(host.querySelector('output')!.textContent).toBe(
    '/settings?tab=personalization&openPanel=memory&memoryTask=%2Frepo%2Fapps&memoryEntry=project_rule.md',
  );

  await act(async () => (itemButtons[2] as HTMLButtonElement).click());
  expect(host.querySelector('output')!.textContent).toBe(
    '/settings?tab=personalization&openPanel=memory',
  );

  await act(async () => root.unmount());
  host.remove();
});

it('allows expanding on task-readonly surfaces without making items clickable', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/session/s']}>
        <MemoryReadsFooter
          reads={[{ key: 'project_rule.md', title: 'Repo Rule', scope: 'project' }]}
          surface="task-readonly"
          task={{ workingDir: '/repo/apps' }}
        />
      </MemoryRouter>,
    ),
  );

  const toggle = host.querySelector('[data-memory-reads-toggle]') as HTMLButtonElement;
  await act(async () => toggle.click());
  expect(host.querySelector('[data-memory-reads-list]')!.textContent).toContain('Repo Rule');
  expect(host.querySelectorAll('[data-memory-reads-list] button')).toHaveLength(0);

  await act(async () => root.unmount());
});

it('renders nothing when reads are empty or malformed', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () => root.render(<MemoryReadsFooter reads={[]} surface="task" />));
  expect(host.querySelector('[data-memory-reads-footer]')).toBeNull();
  await act(async () => root.unmount());
});

it('keeps remote read receipts plain text without an inspector provider', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/session/remote']}>
        <MemoryReadsFooter
          reads={[
            { key: 'user_pref.md', title: 'Global Pref', scope: 'user' },
            { key: 'other_rule.md', title: 'Other Project' },
          ]}
          surface="task"
          remoteDeviceId="mac-studio"
        />
      </MemoryRouter>,
    ),
  );

  await act(async () => (host.querySelector('[data-memory-reads-toggle]') as HTMLButtonElement).click());
  expect(host.querySelectorAll('[data-memory-reads-list] button')).toHaveLength(0);
  await act(async () => root.unmount());
});

// @vitest-environment jsdom
import { act } from 'react';
import { createRoot } from 'react-dom/client';
import { MemoryRouter, useLocation } from 'react-router-dom';
import { expect, it, vi } from 'vitest';
import { BotLearningFooter } from '../BotLearningFooter';
import { MemoryEntryInspectorContext } from '@/components/memory/memoryEntryInspectorContext';
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args: { title: string }) => `${key}: ${args.title}` }),
}));
Object.assign(globalThis, { IS_REACT_ACT_ENVIRONMENT: true });
function Location() {
  return <output>{useLocation().search}</output>;
}
function Route() {
  const location = useLocation();
  return <output>{location.pathname + location.search}</output>;
}
it('renders two footer rows after content and opens only the existing settings pages', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const receipts = [
    { kind: 'memory', key: 'a', title: 'Preference', action: 'created' },
    { kind: 'skill', key: 'b', title: 'Workflow', action: 'updated' },
  ];
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/bots/b/session/s']}>
        <article>
          <p>Reply</p>
          <BotLearningFooter receipts={receipts} />
        </article>
        <Location />
      </MemoryRouter>,
    ),
  );
  expect(host.querySelector('article')!.firstElementChild!.textContent).toBe('Reply');
  expect(
    host.querySelector('[data-bot-learning-footer]')!.previousElementSibling!.textContent,
  ).toBe('Reply');
  const buttons = host.querySelectorAll('button');
  expect(buttons.length).toBe(2);
  await act(async () => buttons[0].click());
  expect(host.querySelector('output')!.textContent).toBe('?settings=1&settingsPage=memory');
  await act(async () => buttons[1].click());
  expect(host.querySelector('output')!.textContent).toBe('?settings=1&settingsPage=capabilities');
  await act(async () => root.unmount());
  host.remove();
});
it.each([
  ['task', 'project', '/settings?tab=personalization&openPanel=memory&memoryTask=%2Frepo%2Fapps&memoryEntry=a'],
  ['task', 'user', '/settings?tab=personalization&openPanel=memory&memoryEntry=a'],
  ['task-readonly', 'project', null],
] as const)('an ordinary task receipt (%s, %s memory) shows the memory row only and opens %s', async (surface, scope, opened) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const receipts = [
    { kind: 'memory', key: 'a', title: 'Preference', action: 'created', scope },
    { kind: 'skill', key: 'b', title: 'Workflow', action: 'updated' },
  ];
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/session/s']}>
        <BotLearningFooter receipts={receipts} surface={surface} task={{ workingDir: '/repo/apps' }} />
        <Route />
      </MemoryRouter>,
    ),
  );
  const footer = host.querySelector('[data-bot-learning-footer]')!;
  expect(footer.textContent).toBe('bots.learning.memory: Preference');
  const buttons = footer.querySelectorAll('button');
  expect(buttons.length).toBe(opened ? 1 : 0);
  if (opened) {
    await act(async () => buttons[0].click());
    expect(host.querySelector('output')!.textContent).toBe(opened);
  }
  await act(async () => root.unmount());
  host.remove();
});
it.each([null, 'mac-studio'])('uses no entry target for an unscoped save on device %s', async (remoteDeviceId) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const open = vi.fn();
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/session/s']}>
        <MemoryEntryInspectorContext.Provider value={{ open }}>
          <BotLearningFooter receipts={[{ kind: 'memory', key: 'a', title: 'Preference', action: 'created' }]}
            surface="task" task={{ workingDir: '/repo/apps' }} remoteDeviceId={remoteDeviceId} />
          <Route />
        </MemoryEntryInspectorContext.Provider>
      </MemoryRouter>,
    ),
  );
  const button = host.querySelector<HTMLButtonElement>('[data-bot-learning-footer] button');
  if (remoteDeviceId) {
    expect(button).toBeNull();
  } else {
    await act(async () => button!.click());
    expect(host.querySelector('output')!.textContent).toBe('/settings?tab=personalization&openPanel=memory');
  }
  expect(host.textContent).toContain('Preference');
  expect(open).not.toHaveBeenCalled();
  await act(async () => root.unmount());
  host.remove();
});
it('keeps individual keys when multiple memories are saved in one ordinary task turn', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  const receipts = [
    { kind: 'memory', key: 'user_lang.md', title: 'Language', action: 'created', scope: 'user' },
    { kind: 'memory', key: 'project_cmd.md', title: 'Build Cmd', action: 'updated', scope: 'project' },
  ];
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/session/s']}>
        <BotLearningFooter receipts={receipts} surface="task" task={{ workingDir: '/repo/apps' }} />
        <Route />
      </MemoryRouter>,
    ),
  );
  const buttons = host.querySelectorAll('[data-bot-learning-footer] button');
  expect(buttons).toHaveLength(2);
  await act(async () => (buttons[0] as HTMLButtonElement).click());
  expect(host.querySelector('output')!.textContent).toBe(
    '/settings?tab=personalization&openPanel=memory&memoryEntry=user_lang.md',
  );
  await act(async () => (buttons[1] as HTMLButtonElement).click());
  expect(host.querySelector('output')!.textContent).toBe(
    '/settings?tab=personalization&openPanel=memory&memoryTask=%2Frepo%2Fapps&memoryEntry=project_cmd.md',
  );
  await act(async () => root.unmount());
  host.remove();
});
it.each([
  ['user', '/settings?tab=personalization&openPanel=memory&memoryEntry=a'],
  ['project', '/bots/b/session/s?settings=1&settingsPage=memory'],
] as const)('a teammate receipt for %s memory opens %s', async (scope, opened) => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/bots/b/session/s']}>
        <BotLearningFooter receipts={[{ kind: 'memory', key: 'a', title: 'Preference', action: 'created', scope }]} />
        <Route />
      </MemoryRouter>,
    ),
  );
  await act(async () => host.querySelector('button')!.click());
  expect(host.querySelector('output')!.textContent).toBe(opened);
  await act(async () => root.unmount());
  host.remove();
});
it('renders a receipt as plain text where there is no router to navigate with', async () => {
  const host = document.createElement('div');
  const root = createRoot(host);
  const receipts = [{ kind: 'memory', key: 'a', title: 'Preference', action: 'created' }];
  await act(async () => root.render(<BotLearningFooter receipts={receipts} surface="task" />));
  expect(host.textContent).toBe('bots.learning.memory: Preference');
  expect(host.querySelectorAll('button').length).toBe(0);
  await act(async () => root.unmount());
});
it('does not navigate to local settings for remote user memory when no inspector is mounted', async () => {
  const host = document.createElement('div');
  document.body.append(host);
  const root = createRoot(host);
  await act(async () =>
    root.render(
      <MemoryRouter initialEntries={['/bots/remote/mac-studio/b']}>
        <BotLearningFooter
          receipts={[{ kind: 'memory', key: 'user_lang.md', title: 'Language', action: 'created', scope: 'user' }]}
          surface="teammate"
          remoteDeviceId="mac-studio"
        />
        <Route />
      </MemoryRouter>,
    ),
  );
  expect(host.querySelectorAll('button')).toHaveLength(0);
  await act(async () => root.unmount());
  host.remove();
});

// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import type { OriginalSession, OriginalSessionList, OriginalSessionOpening } from '../../../../shared/sessionImport';
import { MemoryRouter } from 'react-router-dom';
import { SystemCard } from '@/components/chat/SystemCard';
import { OriginalSessionsCard } from '../OriginalSessionsCard';

const h = vi.hoisted(() => ({ engines: [] as unknown[] }));
const key = 'settings.sessionImport.original.';

vi.mock('react-i18next', async original => ({ ...await original<typeof import('react-i18next')>(), useTranslation: () => ({ t: (name: string) => name, i18n: { language: 'en' } }) }));
vi.mock('@/hooks/usePluginEngines', () => ({ usePluginEngines: () => h.engines }));

afterEach(() => { cleanup(); vi.unstubAllGlobals(); });

const engine = (name: string, extra = {}) => ({
  key: `${name}:e`, providerId: `acp-plugin:${name}:e`, name, availability: { state: 'available' }, models: [], ...extra,
});
const session = (id: string, extra: Partial<OriginalSession> = {}): OriginalSession =>
  ({ id, title: `Title ${id}`, cwd: `/work/${id}`, updatedAt: 1, taskId: null, copied: false, ...extra });
const listing = (extra: Partial<OriginalSessionList> = {}): OriginalSessionList =>
  ({ listable: true, canContinue: true, sessions: [session('a')], truncated: false, issue: null, detail: null, ...extra });

function show(result: OriginalSessionList, opening?: OriginalSessionOpening, cwd: string | null = null) {
  const listOriginal = vi.fn(async () => result);
  const openOriginal = vi.fn(async () => opening);
  const onOpenTask = vi.fn();
  vi.stubGlobal('electronAPI', { localDb: { sessionImport: { listOriginal, openOriginal } } });
  render(<OriginalSessionsCard cwd={cwd} onOpenTask={onOpenTask} />);
  return { listOriginal, openOriginal, onOpenTask };
}
const click = async (element: HTMLElement) => { await act(async () => { fireEvent.click(element); }); };
const expand = (name = 'Sample') => click(screen.getByRole('button', { name }));

it('shows only engines that can be used and asks one only when it is expanded or refreshed', async () => {
  h.engines = [
    engine('Sample'), engine('Paused', { suspended: true }), engine('Hidden', { hidden: true }),
    engine('Missing', { availability: { state: 'unavailable' } }), engine('Second account', { accountProviderOf: 'Sample:e' }),
  ];
  const { listOriginal } = show(listing(), undefined, '/work/a');
  expect(screen.getAllByRole('button').map(button => button.textContent)).toEqual(['Sample']);
  expect(listOriginal).not.toHaveBeenCalled();
  await expand();
  expect(listOriginal.mock.calls).toEqual([[{ providerId: 'acp-plugin:Sample:e', cwd: '/work/a' }]]);
  await expand();
  await expand();
  expect(listOriginal).toHaveBeenCalledTimes(1);
  await click(screen.getByRole('button', { name: `${key}refresh` }));
  expect(listOriginal).toHaveBeenCalledTimes(2);
});

it('explains the write-back before opening and goes straight to a task that is already linked', async () => {
  h.engines = [engine('Sample')];
  const f = show(listing({ sessions: [session('a', { copied: true }), session('b', { taskId: 'task-b' })] }),
    { taskId: 'task-a', history: 'shown', issue: null, detail: null });
  await expand();
  expect(screen.getAllByText(`${key}copied`)).toHaveLength(1);
  await click(await screen.findByRole('button', { name: `${key}openTask` }));
  expect(f.onOpenTask).toHaveBeenLastCalledWith('task-b');
  await click(await screen.findByRole('button', { name: `${key}open` }));
  expect(f.openOriginal).not.toHaveBeenCalled();
  const dialog = screen.getByRole('alertdialog');
  expect(dialog.textContent).toContain(`${key}confirm.body`);
  await click(Array.from(dialog.querySelectorAll('button')).find(button => button.textContent === `${key}open`)!);
  expect(f.openOriginal).toHaveBeenCalledExactlyOnceWith({ providerId: 'acp-plugin:Sample:e', id: 'a' });
  expect(f.onOpenTask).toHaveBeenLastCalledWith('task-a');
});

it('lists without an open action when the engine cannot continue its sessions', async () => {
  h.engines = [engine('Sample')];
  show(listing({ canContinue: false }));
  await expand();
  expect(screen.getByText('Title a')).toBeTruthy();
  expect(screen.getByText(`${key}cannotContinue`)).toBeTruthy();
  expect(screen.queryByRole('button', { name: `${key}open` })).toBeNull();
});

it('keeps the list visible and gives the reason when opening or refreshing fails', async () => {
  h.engines = [engine('Sample')];
  const f = show(listing(), { taskId: null, history: null, issue: 'failed', detail: 'session is gone' });
  await expand();
  await click(await screen.findByRole('button', { name: `${key}open` }));
  await click(Array.from(screen.getByRole('alertdialog').querySelectorAll('button')).find(button => button.textContent === `${key}open`)!);
  expect((await screen.findByRole('alert')).textContent).toBe(`${key}issue.failedsession is gone`);
  expect(f.onOpenTask).not.toHaveBeenCalled();
  f.listOriginal.mockResolvedValueOnce(listing({ sessions: [], issue: 'timeout' }));
  await click(screen.getByRole('button', { name: `${key}refresh` }));
  expect((await screen.findByRole('alert')).textContent).toBe(`${key}issue.timeout`);
  expect(screen.getByText('Title a')).toBeTruthy();
});

it.each(['shown', 'unavailable'])('marks a linked conversation in the task, with history %s', (originalHistory) => {
  const data = { source: 'acp-plugin:Sample:e', sourceLabel: 'Sample', importedAt: 1, mode: 'native', harness: 'acp', originalHistory };
  render(<MemoryRouter>
    <SystemCard cardType="session-import" data={{ ...data, phase: 'start' }} />
    <SystemCard cardType="session-import" data={{ ...data, phase: 'end' }} />
  </MemoryRouter>);
  expect(screen.getByText(`${key}marker.from`)).toBeTruthy();
  expect(screen.getByText(`${key}marker.${originalHistory}`)).toBeTruthy();
});

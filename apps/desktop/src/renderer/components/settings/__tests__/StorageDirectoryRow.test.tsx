// @vitest-environment jsdom
import { act, cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import type { ProjectsRootState } from '@/../shared/projectsRoot';
import { ProjectsRootSection } from '../ProjectsRootSection';

const mocks = vi.hoisted(() => ({ owner: 1, toast: vi.fn() }));
vi.mock('@/contexts/AuthContext', () => ({ useOptionalDataOwnerGeneration: () => mocks.owner }));
vi.mock('@/lib/toast', () => ({ toast: { error: mocks.toast } }));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));

const dir = (path: string): ProjectsRootState => ({ path, source: 'setting', exists: true });
const choose = () => screen.getByRole<HTMLButtonElement>('button', { name: 'settings.about.storage.projectsRootChoose' });

function stubProjectsRoot() {
  const api = {
    get: vi.fn(async () => dir('/example/first')),
    choose: vi.fn(async () => dir('/example/chosen')),
    reset: vi.fn(async () => dir('/example/default')),
  };
  vi.stubGlobal('electronAPI', { projectsRoot: api });
  return api;
}

beforeEach(() => {
  mocks.owner = 1;
  mocks.toast.mockClear();
});
afterEach(() => {
  cleanup();
  vi.unstubAllGlobals();
});

it('lets a new owner select a directory without waiting on the previous owner', async () => {
  const api = stubProjectsRoot();
  const oldSelection = Promise.withResolvers<ProjectsRootState>();
  const nextSelection = Promise.withResolvers<ProjectsRootState>();
  api.choose.mockReturnValueOnce(oldSelection.promise).mockReturnValueOnce(nextSelection.promise);
  api.get.mockResolvedValueOnce(dir('/example/first')).mockResolvedValueOnce(dir('/example/second'));
  const view = render(<ProjectsRootSection />);
  await screen.findByText('/example/first');
  fireEvent.click(choose());
  expect(choose().disabled).toBe(true);

  mocks.owner = 2;
  view.rerender(<ProjectsRootSection />);
  await screen.findByText('/example/second');
  expect(screen.queryByText('/example/first')).toBeNull();
  expect(choose().disabled).toBe(false);
  fireEvent.click(choose());
  await act(async () => oldSelection.reject(new Error('Old account is no longer active')));
  expect(mocks.toast).not.toHaveBeenCalled();
  expect(choose().disabled).toBe(true);
  fireEvent.click(choose());
  expect(api.choose).toHaveBeenCalledTimes(2);

  await act(async () => nextSelection.resolve(dir('/example/new-choice')));
  expect(screen.getByText('/example/new-choice')).toBeTruthy();
  expect(choose().disabled).toBe(false);
  expect(api.get).toHaveBeenCalledTimes(2);
});

it('does not report a failed initial read after a later directory selection succeeded', async () => {
  const api = stubProjectsRoot();
  const oldRead = Promise.withResolvers<ProjectsRootState>();
  api.get.mockReturnValueOnce(oldRead.promise);
  render(<ProjectsRootSection />);
  fireEvent.click(choose());
  await screen.findByText('/example/chosen');
  await act(async () => oldRead.reject(new Error('Settings not ready')));
  expect(mocks.toast).not.toHaveBeenCalled();
  expect(screen.getByText('/example/chosen')).toBeTruthy();
  expect(api.get).toHaveBeenCalledOnce();
});

it('does not emit an error toast when a directory operation fails after closing settings', async () => {
  const api = stubProjectsRoot();
  const closingSelection = Promise.withResolvers<ProjectsRootState>();
  api.choose.mockReturnValueOnce(closingSelection.promise);
  const { unmount } = render(<ProjectsRootSection />);
  await screen.findByText('/example/first');
  fireEvent.click(choose());
  unmount();
  await act(async () => closingSelection.reject(new Error('Window went away')));
  expect(mocks.toast).not.toHaveBeenCalled();
});

it('reports a failed action in the current scope and re-enables the directory selector', async () => {
  const api = stubProjectsRoot();
  const rejected = Promise.withResolvers<ProjectsRootState>();
  api.choose.mockReturnValueOnce(rejected.promise);
  render(<ProjectsRootSection />);
  await screen.findByText('/example/first');
  fireEvent.click(choose());
  expect(choose().disabled).toBe(true);
  await act(async () => rejected.reject(new Error('Directory is unavailable')));
  expect(mocks.toast).toHaveBeenCalledOnce();
  expect(choose().disabled).toBe(false);
  expect(screen.getByText('/example/first')).toBeTruthy();
});

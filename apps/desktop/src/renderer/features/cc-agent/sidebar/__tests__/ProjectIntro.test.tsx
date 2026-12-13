// @vitest-environment jsdom

import { act, fireEvent, render } from '@testing-library/react';
import { beforeEach, describe, expect, it, vi } from 'vitest';

import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import { recentWorkdirsStore, type RecentWorkdirEntry } from '@/lib/recentWorkdirsStore';
import { ProjectIntro, useProjectIntro } from '../ProjectIntro';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

function NewProjectEntrance({ create }: { create: boolean }) {
  const [intro, closeIntro] = useProjectIntro(create);
  return intro ? <ProjectIntro open onClose={closeIntro} /> : <form data-project-form="" />;
}

const intro = () => document.querySelector('[data-feature-intro]');
const form = () => document.querySelector('[data-project-form]');

async function loadProjects(projects: RecentWorkdirEntry[]) {
  Object.assign(window, { electronAPI: { localDb: { recentWorkdirs: { list: async () => projects } } } });
  await recentWorkdirsStore.forceRefresh();
}

describe('project introduction', () => {
  beforeEach(() => {
    localStorage.clear();
    remoteProjectsStore.clear();
  });

  it('does not treat a project list that has not loaded as empty, and keeps its turn', async () => {
    const early = render(<NewProjectEntrance create />);
    expect(intro()).toBeNull();
    expect(form()).not.toBeNull();
    early.unmount();

    await loadProjects([]);
    render(<NewProjectEntrance create />);
    expect(intro()).not.toBeNull();
  });

  it.each(['discovery', 'loading', 'failed'] as const)(
    'keeps the introduction unseen while remote projects are unknown (%s)',
    async (state) => {
      await loadProjects([]);
      const settleDiscovery = state === 'discovery'
        ? remoteProjectsStore.beginInitialDiscovery()
        : undefined;
      if (state === 'loading') remoteProjectsStore.markBootstrapLoading('remote-computer');
      if (state === 'failed') remoteProjectsStore.markBootstrapFailed('remote-computer');
      const early = render(<NewProjectEntrance create />);
      expect(intro()).toBeNull();
      expect(form()).not.toBeNull();
      expect(localStorage.getItem('featureIntro.project.seen')).toBeNull();
      early.unmount();

      if (settleDiscovery) settleDiscovery();
      else remoteProjectsStore.setDeviceSessions('remote-computer', 'Remote computer', []);
      render(<NewProjectEntrance create />);
      expect(intro()).not.toBeNull();
    },
  );

  it('comes before the first project, leads on to the form, then never again', async () => {
    await loadProjects([]);
    const first = render(<NewProjectEntrance create />);
    expect(intro()).not.toBeNull();
    expect(form()).toBeNull();
    act(() => { fireEvent.keyDown(intro()!, { key: 'Escape' }); });
    expect(intro()).toBeNull();
    expect(form()).not.toBeNull();
    first.unmount();

    render(<NewProjectEntrance create />);
    expect(intro()).toBeNull();
    expect(form()).not.toBeNull();
  });

  it('is skipped for someone who already has a project', async () => {
    await loadProjects([{ path: '/Projects/Cindy', lastUsedAt: '2026-11-18T00:00:00.000Z', exists: true }]);
    render(<NewProjectEntrance create />);
    expect(intro()).toBeNull();
    expect(form()).not.toBeNull();
  });

  it('stays out of the settings of an existing project', async () => {
    await loadProjects([]);
    render(<NewProjectEntrance create={false} />);
    expect(intro()).toBeNull();
    expect(form()).not.toBeNull();
  });
});

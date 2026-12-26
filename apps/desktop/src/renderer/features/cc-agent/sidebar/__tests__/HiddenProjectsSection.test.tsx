// @vitest-environment jsdom

import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';

import { HiddenProjectsSection } from '../sections/HiddenProjectsSection';
import type { ProjectNode } from '../../lib/projectGrouping';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({
    t: (key: string, options?: { name?: string }) =>
      options?.name ? `${key}:${options.name}` : key,
  }),
}));

function hiddenProject(
  projectKey: string,
  overrides: Partial<ProjectNode> = {},
): ProjectNode {
  return {
    projectKey,
    scope: 'local',
    workingDir: projectKey.replace(/^local:/, ''),
    remoteHostId: null,
    deviceLinkDeviceId: null,
    deviceLinkDeviceName: null,
    deviceLinkConnectionStatus: null,
    displayName: projectKey.replace(/^local:/, '').split('/').pop() ?? projectKey,
    segments: 1,
    sessions: [],
    latestActivityAt: '2026-08-02T08:00:00.000Z',
    ...overrides,
  } as ProjectNode;
}

describe('HiddenProjectsSection', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders nothing when no project is hidden', () => {
    const { container } = render(
      <HiddenProjectsSection projects={[]} restoringProjectKey={null} onRestore={vi.fn()} />,
    );

    expect(container.firstChild).toBeNull();
  });

  it('keeps the list collapsed until the user opens the section', () => {
    render(
      <HiddenProjectsSection
        projects={[hiddenProject('local:/work/alpha')]}
        restoringProjectKey={null}
        onRestore={vi.fn()}
      />,
    );

    const toggle = screen.getByRole('button', {
      name: 'ccAgent.sidebar.hiddenProjects.title',
    });
    expect(toggle.getAttribute('aria-expanded')).toBe('false');
    expect(screen.queryByText('alpha')).toBeNull();

    fireEvent.click(toggle);

    expect(toggle.getAttribute('aria-expanded')).toBe('true');
    expect(screen.getByText('alpha')).toBeTruthy();
  });

  it('restores the chosen project through the row action', () => {
    const onRestore = vi.fn();
    const alpha = hiddenProject('local:/work/alpha');
    render(
      <HiddenProjectsSection
        projects={[alpha, hiddenProject('local:/work/beta')]}
        restoringProjectKey={null}
        onRestore={onRestore}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.hiddenProjects.title' }));
    fireEvent.click(
      screen.getByRole('button', {
        name: 'ccAgent.sidebar.hiddenProjects.restoreLabel:alpha',
      }),
    );

    expect(onRestore).toHaveBeenCalledTimes(1);
    expect(onRestore).toHaveBeenCalledWith(alpha);
  });

  it('disables only the restoring row while the write is in flight', () => {
    render(
      <HiddenProjectsSection
        projects={[hiddenProject('local:/work/alpha'), hiddenProject('local:/work/beta')]}
        restoringProjectKey="local:/work/alpha"
        onRestore={vi.fn()}
      />,
    );

    fireEvent.click(screen.getByRole('button', { name: 'ccAgent.sidebar.hiddenProjects.title' }));

    const alphaButton = screen.getByRole('button', {
      name: 'ccAgent.sidebar.hiddenProjects.restoreLabel:alpha',
    }) as HTMLButtonElement;
    const betaButton = screen.getByRole('button', {
      name: 'ccAgent.sidebar.hiddenProjects.restoreLabel:beta',
    }) as HTMLButtonElement;

    expect(alphaButton.disabled).toBe(true);
    expect(alphaButton.getAttribute('aria-busy')).toBe('true');
    expect(betaButton.disabled).toBe(false);
  });
});

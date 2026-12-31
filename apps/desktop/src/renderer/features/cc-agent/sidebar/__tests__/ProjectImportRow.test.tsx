// @vitest-environment jsdom

import { act, cleanup, fireEvent, render } from '@testing-library/react';
import { afterEach, describe, expect, it, vi } from 'vitest';
import type { TFunction } from 'i18next';
import type { ProjectImportJob } from '@cindy/maker-shared/project-alias-sync';
import {
  formatProjectCloneProgress,
  formatProjectImportFailure,
} from '../../lib/projectImportStore';
import { ProjectImportRow } from '../sections/ProjectImportRow';

vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string) => key }),
}));

vi.mock('@/components/ui/tooltip', () => ({
  Tip: ({ children }: { children: React.ReactNode }) => <>{children}</>,
}));

vi.mock('@/hooks/useReducedMotion', () => ({
  useReducedMotion: () => false,
}));

vi.mock('../ProjectIcon', () => ({
  ProjectIcon: () => <span data-testid="project-icon" />,
}));

function makeJob(overrides: Partial<ProjectImportJob> = {}): ProjectImportJob {
  return {
    id: 'imp-1',
    name: 'Cindy',
    repositoryUrl: 'https://github.com/makecindy/cindy.git',
    directory: '/Users/dev/Projects/Cindy',
    shallow: false,
    icon: null,
    status: 'cloning',
    progress: {
      phase: 'receiving',
      percent: 64,
      done: 640,
      total: 1000,
      bytesText: '42.00 MiB',
      rateText: '5.50 MiB/s',
    },
    startedAt: 1000,
    updatedAt: 2000,
    ...overrides,
  };
}

describe('ProjectImportRow', () => {
  afterEach(() => {
    cleanup();
  });

  it('renders live progress and triggers cancel while cloning', async () => {
    const onCancel = vi.fn();
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    const view = render(
      <ProjectImportRow
        deviceId={null}
        job={makeJob()}
        onCancel={onCancel}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );

    expect(view.getByText('Cindy')).toBeTruthy();
    expect(
      view.getByText('projectSettings.importProgress.phase.receiving 64% · 42.00 MiB · 5.50 MiB/s'),
    ).toBeTruthy();

    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'projectSettings.importActions.cancel' }));
    });
    expect(onCancel).toHaveBeenCalledWith(null, 'imp-1');
    expect(onRetry).not.toHaveBeenCalled();
    expect(onDismiss).not.toHaveBeenCalled();
  });

  it('renders cancelling status with disabled cancel button', () => {
    const view = render(
      <ProjectImportRow
        deviceId="dev-1"
        deviceName="Mac Studio"
        job={makeJob({ status: 'cancelling' })}
        onCancel={vi.fn()}
        onRetry={vi.fn()}
        onDismiss={vi.fn()}
      />,
    );

    expect(view.getByText('projectSettings.importProgress.cancelling')).toBeTruthy();
    expect(
      (view.getByRole('button', { name: 'projectSettings.importActions.cancel' }) as HTMLButtonElement)
        .disabled,
    ).toBe(true);
  });

  it('renders failed reason with retry and dismiss actions', async () => {
    const onRetry = vi.fn();
    const onDismiss = vi.fn();
    const failedJob = makeJob({
      status: 'failed',
      errorCode: 'auth_failed',
      progress: undefined,
    });
    const view = render(
      <ProjectImportRow
        deviceId="dev-1"
        job={failedJob}
        onCancel={vi.fn()}
        onRetry={onRetry}
        onDismiss={onDismiss}
      />,
    );

    expect(view.getByText('projectSettings.importErrors.authFailed')).toBeTruthy();
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'projectSettings.importActions.retry' }));
    });
    expect(onRetry).toHaveBeenCalledWith('dev-1', failedJob);
    await act(async () => {
      fireEvent.click(view.getByRole('button', { name: 'projectSettings.importActions.dismiss' }));
    });
    expect(onDismiss).toHaveBeenCalledWith('dev-1', 'imp-1');
  });

  it('formats progress and failure reasons cleanly', () => {
    const t = ((key: string) => key) as unknown as TFunction;
    expect(formatProjectCloneProgress(undefined, t)).toBe(
      'projectSettings.importProgress.connecting',
    );
    expect(formatProjectCloneProgress({ phase: 'enumerating', done: 120 }, t)).toBe(
      'projectSettings.importProgress.phase.enumerating 120',
    );
    expect(formatProjectImportFailure('stalled_timeout', t)).toBe(
      'projectSettings.importErrors.stalledTimeout',
    );
    expect(formatProjectImportFailure('disk_full', t)).toBe(
      'projectSettings.importErrors.diskFull',
    );
    expect(formatProjectImportFailure(undefined, t)).toBe(
      'projectSettings.importErrors.unknown',
    );
  });
});

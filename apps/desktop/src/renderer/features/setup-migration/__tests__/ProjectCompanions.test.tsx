// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { it, expect, vi, afterEach } from 'vitest';
import ProjectCompanions from '../ProjectCompanions';

const cloud = vi.hoisted(() => ({
  enabled: true,
  actors: [] as object[],
  selfDeviceId: 'new',
  demotedBotIds: [] as string[],
}));
const refresh = vi.hoisted(() => vi.fn(async () => {}));
vi.mock('react-i18next', () => ({ useTranslation: () => ({ t: (key: string) => key }) }));
vi.mock('../../bots/companionCloudStore', () => ({
  useCompanionCloud: () => cloud,
  refreshCompanionCloudSettled: refresh,
}));
vi.mock('../../bots/CompanionShadowBanner', () => ({
  CompanionShadowBanner: () => <p>Pending</p>,
}));
vi.mock('../../bots/BotHomeComputerSetting', () => ({ BotHomeComputerSetting: () => null }));
vi.mock('../../bots/BotProjectsSettings', () => ({ BotProjectsSettings: () => <p>Projects</p> }));
afterEach(() => {
  cloud.demotedBotIds = [];
  vi.unstubAllGlobals();
  cleanup();
});

it('clears a stale offline warning and shows local project settings when the companion returns', async () => {
  const actor = {
    externalId: 'a',
    name: 'Ada',
    homeDeviceId: 'old',
    homeDevice: { name: 'Mac', isSelf: false, online: false },
  };
  cloud.actors = [actor];
  const view = render(<ProjectCompanions source="old" />);
  expect(screen.getByText('setupMigration.projects.offline')).toBeTruthy();
  expect(screen.queryByText('Projects')).toBeNull();
  fireEvent.click(screen.getByRole('button', { name: 'setupMigration.projects.refresh' }));
  await waitFor(() => expect(refresh).toHaveBeenCalledOnce());
  cloud.actors = [
    { ...actor, homeDeviceId: 'new', homeDevice: { name: 'Mini', isSelf: true, online: true } },
  ];
  view.rerender(<ProjectCompanions source="old" />);
  expect(screen.queryByText('setupMigration.projects.offline')).toBeNull();
  expect(screen.getByText('Projects')).toBeTruthy();
});

it('shows the last local takeover only and distinguishes older history from missing attachments', () => {
  const actor = {
    externalId: 'b',
    name: 'Ada',
    homeDeviceId: 'new',
    restoreReport: {
      completedAt: 100,
      profile: true,
      memories: 2,
      restoredMemories: 2,
      skills: 2,
      restoredSkills: 1,
      inserted: 4,
      hasMoreOlder: true,
      missingAttachments: 1,
      missingModelAtArrival: true,
      incomplete: true,
    },
  };
  cloud.actors = [actor];
  const view = render(<ProjectCompanions source="old" />);
  for (const key of ['arrival', 'profile', 'companion', 'missingModelAtArrival', 'older', 'attachments']) {
    expect(screen.getByText('setupMigration.projects.integrity.' + key)).toBeTruthy();
  }
  expect(screen.getByText('setupMigration.projects.needsSetup')).toBeTruthy();
  cloud.actors = [{ ...actor, homeDeviceId: 'old' }];
  view.rerender(<ProjectCompanions source="old" />);
  expect(screen.queryByText('setupMigration.projects.integrity.arrival')).toBeNull();
  expect(screen.queryByText('setupMigration.projects.needsSetup')).toBeNull();
});

it('reads the migration report separately and never attributes a stale actor report to a replacement', async () => {
  const actor = { id: 'current', externalId: 'a', name: 'A', homeDeviceId: 'new' };
  const getCompanionMigrationState = vi.fn(async () => ({
    enabled: true, selfDeviceId: 'new', actors: [{ ...actor, restoreReport: { completedAt: 100, profile: true } }],
  }));
  vi.stubGlobal('electronAPI', { maker: { getCompanionMigrationState } });
  cloud.actors = [actor];
  const view = render(<ProjectCompanions source="old" />);
  expect(await screen.findByText('setupMigration.projects.integrity.arrival')).toBeTruthy();
  cloud.actors = [{ ...actor, id: 'replacement' }];
  view.rerender(<ProjectCompanions source="old" />);
  expect(screen.queryByText('setupMigration.projects.integrity.arrival')).toBeNull();
});

it('offers the existing takeover flow while the cloud home is local but restoration is pending', () => {
  cloud.actors = [
    {
      externalId: 'pending',
      name: 'Ada',
      homeDeviceId: 'new',
      needsModelSetup: true,
      restoreReport: { completedAt: 100, profile: true },
    },
  ];
  cloud.demotedBotIds = ['pending'];
  const view = render(<ProjectCompanions source="old" />);
  expect(screen.getByText('Pending')).toBeTruthy();
  expect(screen.queryByText('Projects')).toBeNull();
  expect(screen.queryByText('setupMigration.projects.integrity.arrival')).toBeNull();
  cloud.demotedBotIds = [];
  view.rerender(<ProjectCompanions source="old" />);
  expect(screen.queryByText('Pending')).toBeNull();
  expect(screen.getByText('setupMigration.projects.integrity.arrival')).toBeTruthy();
  expect(screen.getByText('Projects')).toBeTruthy();
});

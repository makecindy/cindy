// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen } from '@testing-library/react';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import type { TaskMigrationView } from '@cindy/device-link';
import en from '@/i18n/locales/en/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import ja from '@/i18n/locales/ja/common.json';
import es from '@/i18n/locales/es/common.json';
import type { Session } from '@/lib/ccAgent.types';
import { setDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { TaskMoveBanner } from '../TaskMoveBanner';

vi.mock('@/features/device-link/remoteProjectsStore', () => ({ remoteProjectsStore: {} }));

const session = { id: 'task', status: 'active' } as Session;
let status: TaskMigrationView;
const move = (patch: Partial<TaskMigrationView>): TaskMigrationView => ({
  supported: true,
  deviceId: 'self',
  moving: true,
  targetDeviceId: 'B',
  targetSessionId: 'moved-task',
  targetDeviceName: 'Studio',
  ...patch,
});

beforeEach(() => {
  window.localStorage.clear();
  setDataOwnerGeneration('owner');
  Object.assign(window, {
    electronAPI: {
      deviceLink: {
        getState: async () => ({ linkStatus: 'online' }),
        onStatusChanged: () => () => {},
        taskMigration: async () => status,
        listDevices: async () => ({ devices: [] }),
      },
    },
  });
});
afterEach(cleanup);

const resources = [
  ['en', en],
  ['zh-CN', zhCN],
  ['ja', ja],
  ['es', es],
] as const;

async function mount(locale: string, resource: object) {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng: locale,
    resources: { [locale]: { translation: resource } },
    interpolation: { escapeValue: false },
  });
  render(
    <I18nextProvider i18n={i18n}>
      <MemoryRouter>
        <TaskMoveBanner session={session} />
      </MemoryRouter>
    </I18nextProvider>,
  );
}

const fill = (text: string, values: Record<string, string>) =>
  text.replace(/\{\{(\w+)\}\}/g, (_, key: string) => values[key] ?? `{{${key}}}`);

it.each(resources)(
  'keeps the code of an error without dedicated copy visible in %s',
  async (locale, resource) => {
    status = move({ stage: 'cancelled', error: 'MIGRATION_SNAPSHOT_MISSING' });
    await mount(locale, resource);
    const alert = await screen.findByRole('alert');
    expect(alert.textContent).toContain(
      fill(resource.taskMove.banner.failed, {
        name: 'Studio',
        reason: fill(resource.taskMigration.failed, { code: 'MIGRATION_SNAPSHOT_MISSING' }),
      }),
    );
  },
);

it.each(resources)('names the blocking project entry in %s', async (locale, resource) => {
  status = move({
    stage: 'cancelled',
    error: 'MIGRATION_NONPORTABLE_PATH',
    errorPath: 'apps/desktop/C:',
  });
  await mount(locale, resource);
  const alert = await screen.findByRole('alert');
  expect(alert.textContent).toContain(resource.taskMigration.errors.MIGRATION_NONPORTABLE_PATH);
  expect(alert.textContent).toContain(
    fill(resource.taskMigration.errorPath, { path: 'apps/desktop/C:' }),
  );
  expect(alert.textContent).not.toMatch(/MIGRATION_|taskMove\./);
});

it.each(resources)('says what did not go along in %s', async (locale, resource) => {
  status = move({
    stage: 'complete',
    left: { files: 'rebuildable', history: true, entries: 1, images: 2, queued: 2 },
    skipped: { total: 1, entries: [{ path: 'secrets/key.pem', code: 'MIGRATION_FILE_UNREADABLE' }] },
  });
  await mount(locale, resource);
  const banner = await screen.findByRole('status');
  const parts = resource.taskMove.left as Record<string, string>;
  const plural = new Intl.PluralRules(locale).select(2);
  expect(banner.textContent).toContain(
    fill(resource.taskMove.banner.left, {
      list: [
        parts.rebuildable,
        parts.history,
        parts[`images_${plural}`].replace('{{count}}', '2'),
        parts[`queued_${plural}`].replace('{{count}}', '2'),
      ].join(resource.taskMove.banner.listSeparator),
    }),
  );
  fireEvent.click(banner.querySelector('[aria-expanded]')!);
  expect(banner.textContent).toContain(resource.taskMigration.skippedReasons.MIGRATION_FILE_UNREADABLE);
  expect(banner.textContent).not.toMatch(/MIGRATION_|taskMove\./);
});

it.each(resources)(
  'lists what a move paused here, in the plural form the count needs, in %s',
  async (locale, resource) => {
    status = move({ stage: 'complete', pausedBindings: [{ kind: 'schedule' }, { kind: 'goal' }] });
    await mount(locale, resource);
    const banner = await screen.findByRole('status');
    const plural = new Intl.PluralRules(locale).select(2) as 'one' | 'other' | 'many';
    const key = `pausedBindings_${plural}` as const;
    expect(banner.textContent).toContain(fill(resource.taskMove.banner.moved, { name: 'Studio' }));
    expect(banner.textContent).toContain(
      fill(resource.taskMove.banner[key as 'pausedBindings_other'], {
        name: 'Studio',
        list: [resource.taskMove.bindings.schedule, resource.taskMove.bindings.goal].join(
          resource.taskMove.banner.listSeparator,
        ),
      }),
    );
  },
);

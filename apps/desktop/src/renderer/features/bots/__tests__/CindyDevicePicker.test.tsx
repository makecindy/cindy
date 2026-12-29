// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, within } from '@testing-library/react';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import { afterAll, beforeAll, afterEach, describe, expect, it, vi } from 'vitest';

import zhCN from '@/i18n/locales/zh-CN/common.json';
import zhTW from '@/i18n/locales/zh-TW/common.json';
import en from '@/i18n/locales/en/common.json';
import ja from '@/i18n/locales/ja/common.json';
import ko from '@/i18n/locales/ko/common.json';

vi.mock('../useRemoteBots', () => ({ useRemoteBots: () => [] }));
vi.mock('@/features/device-link/useDeviceLinkDeviceList', () => ({
  useDeviceLinkDeviceList: () => [],
}));

import { CindyDevicePicker } from '../CindyDevicePicker';
import { CindyDeviceRow } from '../CindyDeviceRow';
import { cindyDeviceOptions, type CindyDeviceOption } from '../cindyDeviceRoster';
import type { BotProfile } from '../botStore';
import { LIVE_BLACK_CAT_AVATAR } from '../botAvatarIdentity';
import { remoteTeammateStatus } from '../teammateRosterStatus';
import type { RemoteBot } from '../remoteBotRoster';

const localCindy = {
  id: 'cindy-default',
  name: 'Cindy',
  status: 'active',
  sessions: [
    { id: 'old-chat', role: 'history', kind: 'history', title: 'Previous', updatedAt: 2 },
    { id: 'local-chat', role: 'canonical', kind: 'chat', title: 'Cindy', updatedAt: 1 },
  ],
} as BotProfile;

const originalScrollIntoView = HTMLElement.prototype.scrollIntoView;
beforeAll(() => {
  HTMLElement.prototype.scrollIntoView = vi.fn();
});
afterAll(() => {
  HTMLElement.prototype.scrollIntoView = originalScrollIntoView;
});

afterEach(cleanup);

it.each([
  ['row', 0],
  ['row', 1],
  ['row', 5],
  ['menu', 0],
  ['menu', 1],
  ['menu', 5],
] as const)(
  'keeps connectivity separate from unread through updates (%s, unread=%s)',
  async (surface, unreadCount) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
    const onSelect = vi.fn();
    const makeOptions = (online: boolean, connectionKnown?: boolean): CindyDeviceOption[] => {
      const options = cindyDeviceOptions(
        [localCindy],
        [
          {
            id: 'cindy-default',
            deviceId: 'remote',
            deviceName: 'Mac mini',
            name: 'Cindy',
            avatar: '',
            avatarColor: '',
            description: '',
            preview: '',
            activityAt: 0,
            sessionId: 'remote-chat',
            online,
            connectionKnown,
            lastReplyAt: 20,
            readAt: 10,
          },
        ],
        [],
        {},
        'This Device',
      );
      options[1] = {
        ...options[1],
        unread: unreadCount > 0,
        unreadCount: unreadCount > 1 ? unreadCount : undefined,
      };
      return options;
    };
    const renderSurface = (options: CindyDeviceOption[]) => (
      <I18nextProvider i18n={i18n}>
        {surface === 'row' ? (
          <CindyDeviceRow
            status={remoteTeammateStatus(options[1].bot as RemoteBot, options[1].unread)}
            current={options[1]}
            options={options}
            selected={false}
            subtitle="Ready"
            timestamp=""
            onOpen={vi.fn()}
            onSelect={onSelect}
          />
        ) : (
          <CindyDevicePicker current={options[1]} options={options} onSelect={onSelect} />
        )}
      </I18nextProvider>
    );
    const view = render(renderSurface(makeOptions(false, false)));
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    await screen.findByRole('option', { name: /Mac mini/ });
    for (const [online, connectionKnown, offline] of [
      [false, false, false],
      [false, true, true],
      [true, true, false],
      [true, false, false],
      [false, undefined, true],
      [false, false, false],
    ] as const) {
      view.rerender(renderSurface(makeOptions(online, connectionKnown)));
      const option = screen.getByRole('option', { name: /Mac mini/ });
      expect(within(option).queryByText(en.bots.remote.offline) !== null).toBe(offline);
      expect(screen.queryByText(en.bots.remote.unknown)).toBeNull();
      expect(screen.queryByText(en.bots.remote.online)).toBeNull();
      if (surface === 'row') {
        const row = within(screen.getByTestId('cindy-device-row'));
        expect(row.queryByLabelText(en.bots.devicePicker.unread)).toBeNull();
        if (unreadCount > 1) {
          expect(row.getByLabelText(i18n.t('sidebar.teammateUnreadMessageCount', { count: unreadCount }))).toBeTruthy();
        }
        expect(
          view.container.querySelector('[data-teammate-status="error"]') !==
            null,
        ).toBe(offline);
      }
      if (unreadCount > 0) {
        const label =
          unreadCount > 1
            ? i18n.t('bots.list.unread', { count: unreadCount })
            : en.bots.devicePicker.unread;
        expect(within(option).getByLabelText(label)).toBeTruthy();
      } else {
        expect(within(option).queryByLabelText(en.bots.devicePicker.unread)).toBeNull();
      }
    }
    fireEvent.click(screen.getByRole('option', { name: /This Device/ }));
    expect(onSelect).toHaveBeenCalledWith(expect.objectContaining({ label: 'This Device' }));
  },
);

it('binds the local sidebar cat to the canonical chat even when history comes first', async () => {
  const i18n = createInstance();
  await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
  const options = cindyDeviceOptions(
    [{ ...localCindy, avatar: LIVE_BLACK_CAT_AVATAR }],
    [],
    [],
    {},
    'This Device',
  );
  render(
    <I18nextProvider i18n={i18n}>
      <CindyDeviceRow
        status="idle"
        current={options[0]}
        options={options}
        selected={false}
        subtitle="Ready"
        timestamp=""
        onOpen={vi.fn()}
        onSelect={vi.fn()}
      />
    </I18nextProvider>,
  );
  const row = screen.getByTestId('cindy-device-row');
  expect(row.querySelector('[data-mini-cat-key]')?.getAttribute('data-mini-cat-key')).toBe(
    JSON.stringify([null, 'local-chat']),
  );
});

it.each([true, false])(
  'keeps the sidebar device picker on its row surface (selected=%s)',
  async (selected) => {
    const i18n = createInstance();
    await i18n.init({ lng: 'en', resources: { en: { translation: en } } });
    const options = cindyDeviceOptions(
      [localCindy],
      [
        {
          id: 'cindy-default',
          deviceId: 'remote',
          deviceName: 'Mac mini',
          name: 'Cindy',
          avatar: '',
          avatarColor: '',
          description: '',
          preview: '',
          activityAt: 0,
          sessionId: 'remote-chat',
          online: false,
          lastReplyAt: 20,
          readAt: 10,
        },
      ],
      [],
      {},
      'This Device',
    );
    expect(options).toHaveLength(2);
    const onSelect = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <CindyDeviceRow status="idle"
          current={options[0]}
          options={options}
          selected={selected}
          subtitle="Ready"
          timestamp="12:00"
          onOpen={vi.fn()}
          onSelect={onSelect}
        />
      </I18nextProvider>,
    );
    expect(screen.getByTestId('cindy-device-row').className).toContain(
      selected ? 'bg-sidebar-item-active' : 'text-[var(--sidebar-nav-text)]',
    );
    const trigger = screen.getByRole('combobox');
    expect(trigger.className.split(/\s+/)).toContain('h-6');
    expect(trigger.className).toContain('text-inherit');
    expect(trigger.className).toContain('[--button-face-bg:transparent]');
    expect(trigger.className).toContain('[--button-face-border:transparent]');
    expect(trigger.className).not.toContain('[--button-face-bg:var(--surface-elevated)]');
    expect(trigger.className).not.toContain('text-[var(--text-primary)]');
    expect(trigger.className).not.toContain(
      'hover:[--button-face-bg:var(--button-secondary-hover)]',
    );
    expect(trigger.className).toContain(
      selected
        ? 'hover:[--button-face-bg:color-mix(in_srgb,currentColor_10%,transparent)]'
        : 'hover:[--button-face-bg:hsl(var(--sidebar-item-hover))]',
    );
    fireEvent.keyDown(trigger, { key: 'ArrowDown' });
    fireEvent.click(await screen.findByRole('option', { name: /Mac mini/ }));
    expect(onSelect).toHaveBeenCalledWith(options[1]);
  },
);

describe('Cindy device menu with real translations', () => {
  it.each([
    ['zh-CN', zhCN, '本机'],
    ['zh-TW', zhTW, '本機'],
    ['en', en, 'This Device'],
    ['ja', ja, 'この端末'],
    ['ko', ko, '이 기기'],
  ] as const)('renders usable %s labels and keyboard switching', async (lng, common, label) => {
    const i18n = createInstance();
    await i18n.init({
      lng,
      fallbackLng: false,
      resources: { [lng]: { translation: common } },
      interpolation: { escapeValue: false },
    });
    const options = cindyDeviceOptions(
      [localCindy],
      [
        {
          id: 'cindy-default',
          deviceId: 'remote',
          deviceName: 'Mac mini',
          name: 'Cindy',
          avatar: '',
          avatarColor: '',
          description: '',
          preview: '',
          activityAt: 0,
          sessionId: 'remote-chat',
          online: false,
          lastReplyAt: 20,
          readAt: 10,
        },
      ],
      [],
      {},
      i18n.t('bots.devicePicker.local'),
    );
    const onSelect = vi.fn();
    render(
      <I18nextProvider i18n={i18n}>
        <CindyDevicePicker options={options} current={options[0]} onSelect={onSelect} />
      </I18nextProvider>,
    );
    expect(screen.getByRole('combobox').textContent).toContain(label);
    expect(screen.getByRole('combobox').textContent).not.toMatch(/[?]{2,}|bots[.]/);
    expect(screen.getByLabelText(common.bots.devicePicker.otherUnread)).toBeTruthy();
    fireEvent.keyDown(screen.getByRole('combobox'), { key: 'ArrowDown' });
    const remote = await screen.findByRole('option', { name: /Mac mini/ });
    expect(screen.getByRole('listbox')).toBeTruthy();
    expect(screen.queryByText(common.bots.devicePicker.title)).toBeNull();
    expect(screen.queryByText(common.bots.remote.online)).toBeNull();
    expect(remote.textContent).toContain(common.bots.remote.offline);
    expect(remote.hasAttribute('data-disabled')).toBe(false);
    expect(
      screen.getByRole('option', { name: new RegExp(label) }).getAttribute('aria-selected'),
    ).toBe('true');
    fireEvent.click(remote);
    expect(onSelect).toHaveBeenCalledWith(options[1]);
  });
});

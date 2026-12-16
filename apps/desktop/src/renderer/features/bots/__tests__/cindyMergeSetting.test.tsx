// @vitest-environment jsdom
import { cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { afterEach, expect, it, vi } from 'vitest';
import { MemoryRouter } from 'react-router-dom';
import { createInstance } from 'i18next';
import { I18nextProvider } from 'react-i18next';
import type { CompanionCloudSnapshot } from '../../../../shared/companionCloud';
import { MODEL_GROUPS_DEFAULTS } from '../../../../shared/modelGroups';
import en from '../../../i18n/locales/en/common.json';
import zh from '../../../i18n/locales/zh-CN/common.json';
import { ConfirmDialogProvider } from '@/components/ui/confirm-dialog-provider';
import { BotSettings } from '../BotsHomeView';
import { RemoteBotSettings } from '../RemoteBotSettings';
import { resetCompanionCloudStoreForTests } from '../companionCloudStore';
import type { BotProfile } from '../botStore';

const target = vi.hoisted(() => ({
  kind: 'local', deviceId: undefined as string | undefined, pages: new Set(['profile']),
  useRoster: () => [], useHiddenVendors: () => [], useModelDefaults: () => ({ modelChain: [] }),
}));
vi.mock('../useBotSettingsTarget', () => ({ useBotSettingsTarget: () => target }));
vi.mock('../botStore', async importOriginal => ({
  ...await importOriginal<typeof import('../botStore')>(), useBotProfiles: () => [],
}));

const cloud: CompanionCloudSnapshot = {
  enabled: true, selfDeviceId: 'desk', humanActorId: 'human', demotedBotIds: [],
  actors: [
    { id: 'a1', externalId: 'cindy-default', name: 'Cindy', avatar: null, homeDeviceId: 'desk', homeDevice: { deviceId: 'desk', name: 'Desk', online: true, isSelf: true } },
    { id: 'a2', externalId: 'bot_laptop', name: 'Cindy', avatar: null, homeDeviceId: 'laptop', homeDevice: { deviceId: 'laptop', name: 'Laptop', online: true, isSelf: false } },
  ],
};
const copies = [{ botId: 'cindy-default', name: 'Cindy', homeDeviceId: 'desk' }, { botId: 'bot_laptop', name: 'Cindy', homeDeviceId: 'laptop' }];


afterEach(() => {
  cleanup();
  resetCompanionCloudStoreForTests();
  vi.unstubAllGlobals();
  document.documentElement.classList.remove('dark');
});

for (const lng of ['zh-CN', 'en'] as const) {
  for (const mode of ['light', 'dark']) {
    it.each(['local', 'remote-target', 'remote-settings'])(
      `keeps the computer switcher and omits copy merging in %s settings (${lng}, ${mode})`, async branch => {
        document.documentElement.classList.toggle('dark', mode === 'dark');
        const locale = createInstance();
        await locale.init({ lng, resources: { en: { translation: en }, 'zh-CN': { translation: zh } } });
        const remote = branch !== 'local';
        const id = remote ? 'bot_laptop' : 'cindy-default';
        target.kind = remote ? 'remote' : 'local';
        target.deviceId = remote ? 'laptop' : undefined;
        const listCindyCopies = vi.fn(async () => copies);
        const getCompanionHomeChoices = vi.fn(async () => ({
          mode: remote ? 'remote' : 'local', targets: [{ name: 'Laptop', deviceId: remote ? 'desk' : 'laptop', isSelf: remote }],
        }));
        vi.stubGlobal('electronAPI', {
          maker: { getCompanionCloudState: async () => cloud, onCompanionCloudChanged: () => () => {},
            listCindyCopies, getCompanionHomeChoices },
          modelGroups: { get: async () => MODEL_GROUPS_DEFAULTS },
          deviceLink: { onRemotePush: () => () => {}, invoke: async () => ({}) },
        });
        resetCompanionCloudStoreForTests(cloud);
        const bot: BotProfile = {
          id, name: 'Cindy', status: 'active', enabled: true, avatar: '', avatarColor: '', description: '',
          skills: [], sessions: [], createdAt: 0, currentVersion: 1, capabilities: {
            model: 'fixture', providerId: null, effort: 'medium', fastMode: false, harness: 'claude',
            modelChain: [], modelChainOverride: null, skillMode: 'inherit', skillsExcluded: [],
            toolsetMode: 'inherit', toolsets: [], mcpMode: 'inherit', mcpServers: [], memory: true, permissions: 'ask',
          },
        };
        render(<MemoryRouter><I18nextProvider i18n={locale}><ConfirmDialogProvider>
          {branch === 'remote-settings'
            ? <RemoteBotSettings bot={{ ...bot, deviceId: 'laptop', deviceName: 'Laptop', activityAt: 0,
              preview: '', online: true, sessionId: 'fixture' }} beforeCloseRef={{ current: null }} onDeleted={() => {}} />
            : <BotSettings bot={bot} onBack={() => {}} onOpenSession={() => {}} />}
        </ConfirmDialogProvider></I18nextProvider></MemoryRouter>);
        const move = await screen.findByTestId('bot-home-computer-row');
        expect(move.textContent).toContain(locale.t('bots.cloud.homeLabel'));
        fireEvent.keyDown(move, { key: 'ArrowDown' });
        await waitFor(() => expect(getCompanionHomeChoices).toHaveBeenCalledWith(id));
        expect(await screen.findByRole('menuitem')).toHaveProperty('textContent',
          remote ? locale.t('bots.cloud.switchHere') : locale.t('bots.cloud.switchTo', { device: 'Laptop' }));
        expect(listCindyCopies).not.toHaveBeenCalled();
        expect(screen.queryByTestId('cindy-merge-row')).toBeNull();
        expect(screen.queryByRole('dialog')).toBeNull();
      });
  }
}

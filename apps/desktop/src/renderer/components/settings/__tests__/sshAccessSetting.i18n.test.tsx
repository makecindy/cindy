// @vitest-environment jsdom
import { act, cleanup, render, screen } from '@testing-library/react';
import { afterEach, expect, it } from 'vitest';
import { createInstance } from 'i18next';
import { I18nextProvider, initReactI18next } from 'react-i18next';
import en from '@/i18n/locales/en/common.json';
import ja from '@/i18n/locales/ja/common.json';
import zhCN from '@/i18n/locales/zh-CN/common.json';
import type { SshAccessLocalState } from '../../../../shared/sshAccess';
import { SshAccessSetting } from '../SshAccessSetting';

type Catalog = { settings: { remoteControl: { sshAccess: { description: string; defaultOn: string; aliasIntro: string } } } };

const state: SshAccessLocalState = {
  supported: true, remoteControlEnabled: true, setting: true, defaultSetting: true, customized: false, cloudGuest: true,
  enabled: true, blocked: null, endpoint: null, devices: [], manualKeys: [], recordUnreadable: false, lastSessionCleanup: null,
  endsDeviceSessions: true,
};

afterEach(cleanup);

it.each([
  ['en', en, ' ', ': ssh '],
  ['zh-CN', zhCN, '', '：ssh '],
  ['ja', ja, '', ': ssh '],
] as const)('spaces the sentences and the command the way %s writes them', async (locale, catalog: Catalog, between, intoCommand) => {
  const i18n = createInstance();
  await i18n.use(initReactI18next).init({
    lng: locale,
    resources: { [locale]: { translation: catalog } },
    interpolation: { escapeValue: false },
  });
  Object.assign(window, { electronAPI: { sshAccess: { read: async () => state, onChanged: () => () => {} } } });
  render(
    <I18nextProvider i18n={i18n}>
      <SshAccessSetting selfName="VM-4-7-ubuntu" selfDeviceId="abc" deviceNames={new Map()} />
    </I18nextProvider>,
  );
  await act(async () => {});

  const copy = catalog.settings.remoteControl.sshAccess;
  expect(screen.getByText(`${copy.description}${between}${copy.defaultOn}`)).toBeTruthy();
  const command = screen.getByText('ssh cindy-vm-4-7-ubuntu');
  expect(command.tagName).toBe('CODE');
  const line = command.parentElement?.textContent;
  expect(line).toBe(copy.aliasIntro.replace(/<command>.*<\/command>/, 'ssh cindy-vm-4-7-ubuntu'));
  expect(line).toContain(`${intoCommand}cindy-vm-4-7-ubuntu`);
});

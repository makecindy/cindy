// @vitest-environment jsdom

import { act, cleanup, fireEvent, render, screen, waitFor } from '@testing-library/react';
import { useState } from 'react';
import { afterEach, expect, it, vi } from 'vitest';

import { DEFAULT_FEISHU_GROUP_SETTINGS, type FeishuGroupSettings } from '../../../../shared/feishuGroupSettings';
import type { SlackHookView } from '../../../../shared/hookControlIpc';
import { FeishuGroupSettingsPanel } from '../FeishuGroupSettingsPanel';

const root = 'settings.remoteControl.hook.feishu.groupSettings';
const appId = 'cli_fixture';
const group = { chatId: 'oc_group', name: 'Test group' };
vi.mock('react-i18next', () => ({
  useTranslation: () => ({ t: (key: string, args?: { count?: number }) => key + (args?.count ?? '') }),
}));
afterEach(cleanup);

function view(settings: FeishuGroupSettings) {
  return { feishu: { feishuGroupSettings: { [appId]: settings } } } as unknown as SlackHookView;
}

it('only loads on list disclosure and offers an inline retry', async () => {
  const listGroups = vi.fn()
    .mockRejectedValueOnce(new Error('offline'))
    .mockResolvedValueOnce({ groups: [group] });
  render(<FeishuGroupSettingsPanel appId={appId} searchTarget listGroups={listGroups}
    save={vi.fn()} onSaved={vi.fn()} />);
  const button = screen.getByRole('button', { name: new RegExp(root + '\\.title') });
  expect(button.textContent).toContain(root + '.default');
  fireEvent.click(button);
  expect(button.textContent).not.toContain(root + '.default');
  expect(listGroups).not.toHaveBeenCalled();
  const overridesButton = await screen.findByRole('button', { name: new RegExp(root + '\\.overrides') });
  expect(overridesButton.textContent).toContain(root + '.groupsHint');
  fireEvent.click(overridesButton);
  expect((await screen.findByRole('alert')).textContent).toBe(root + '.listFailed');
  fireEvent.click(screen.getByRole('button', { name: root + '.retry' }));
  expect(await screen.findByRole('combobox', { name: group.name })).toBeTruthy();
  expect(listGroups).toHaveBeenCalledTimes(2);
});

it('displays concurrent edits immediately and only rolls back the failed edit', async () => {
  let rejectFirst!: (error: Error) => void;
  const first = new Promise<{ hook: SlackHookView }>((_resolve, reject) => { rejectFirst = reject; });
  const save = vi.fn(async (_appId: string, settings: FeishuGroupSettings) => ({ hook: view(settings) }))
    .mockImplementationOnce(() => first);
  const listGroups = vi.fn(async () => ({ groups: [] }));
  function Fixture() {
    const [settings, setSettings] = useState(DEFAULT_FEISHU_GROUP_SETTINGS);
    return <FeishuGroupSettingsPanel appId={appId} settings={settings} searchTarget activation={1}
      listGroups={listGroups} save={save} onSaved={hook => setSettings(hook.feishu.feishuGroupSettings![appId])} />;
  }
  render(<Fixture />);
  const mention = await screen.findByRole('switch', { name: root + '.requireMention' });
  const thread = screen.getByRole('switch', { name: root + '.alwaysUseThread' });
  fireEvent.click(mention);
  fireEvent.click(thread);
  expect(mention.getAttribute('aria-checked')).toBe('true');
  expect(thread.getAttribute('aria-checked')).toBe('true');

  await act(async () => rejectFirst(new Error('offline')));
  await waitFor(() => expect(save).toHaveBeenNthCalledWith(2, appId, {
    ...DEFAULT_FEISHU_GROUP_SETTINGS, alwaysUseThread: true,
  }));
  expect(mention.getAttribute('aria-checked')).toBe('false');
  expect(thread.getAttribute('aria-checked')).toBe('true');
  expect(screen.getByRole('alert').textContent).toBe(root + '.saveFailed');
});

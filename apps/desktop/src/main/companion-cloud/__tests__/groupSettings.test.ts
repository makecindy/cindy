import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { readGroupBotSettingsEntry, saveGroupBotSettingsPatch } from '../../maker-ipc/groupBotSettingsStore.js';
import { applyCompanionGroupSettings, readCompanionGroupSettingsValues } from '../groupSettings.js';

const GROUP_A = '20000000-0000-4000-8000-00000000000a';
const GROUP_B = '20000000-0000-4000-8000-00000000000b';

describe('companion group settings carry-over', () => {
  let laptop: string;
  let desktop: string;

  beforeEach(async () => {
    laptop = await fs.mkdtemp(path.join(os.tmpdir(), 'group-settings-laptop-'));
    desktop = await fs.mkdtemp(path.join(os.tmpdir(), 'group-settings-desktop-'));
  });

  afterEach(async () => {
    await fs.rm(laptop, { recursive: true, force: true });
    await fs.rm(desktop, { recursive: true, force: true });
  });

  it('uploads only this teammate\'s portable group settings, without local paths or model routes', () => {
    saveGroupBotSettingsPatch(GROUP_A, 'bot_mia', {
      guestPermission: 'same-as-owner', whoCanAsk: 'trusted', trustedMemberIds: ['u_1', 'u_2'], systemPrompt: '群里说中文',
      projectMode: 'project', projectDir: 'C:\\work\\repo',
      modelRoute: { agentKind: 'codex', model: 'gpt-x', agentDeviceId: 'laptop-1' },
    }, laptop);
    saveGroupBotSettingsPatch(GROUP_B, 'bot_other', { guestPermission: 'auto' }, laptop);

    const values = readCompanionGroupSettingsValues('bot_mia', laptop);
    expect(values).toEqual([{
      key: `companion.group-settings.v1:${GROUP_A}`,
      value: {
        systemPrompt: '群里说中文', allowGuestMemory: false, whoCanAsk: 'trusted', trustedMemberIds: ['u_1', 'u_2'],
        guestPermission: 'same-as-owner', idleGuestLimitEnabled: false, idleGuestLimitMax: 5,
      },
    }]);
    expect(readCompanionGroupSettingsValues('bot_mia', desktop)).toEqual([]);
  });

  it('restores permissions on the new home while keeping that computer\'s project and model choices', () => {
    saveGroupBotSettingsPatch(GROUP_A, 'bot_mia', {
      projectMode: 'project', projectDir: 'D:\\here', modelRoute: { agentKind: 'pi', model: 'local-model' },
    }, desktop);
    saveGroupBotSettingsPatch(GROUP_A, 'bot_mia', { guestPermission: 'auto', whoCanAsk: 'trusted', trustedMemberIds: ['u_9'] }, laptop);
    const [uploaded] = readCompanionGroupSettingsValues('bot_mia', laptop);
    const assertCurrent = vi.fn();

    applyCompanionGroupSettings('bot_mia', [
      { groupId: GROUP_A, value: uploaded!.value },
      { groupId: GROUP_B, value: null },
      { groupId: 'not-a-group', value: uploaded!.value },
      { groupId: GROUP_B, value: { guestPermission: 'root' } },
    ], assertCurrent, desktop);

    expect(readGroupBotSettingsEntry(GROUP_A, 'bot_mia', desktop).settings).toMatchObject({
      guestPermission: 'auto', whoCanAsk: 'trusted', trustedMemberIds: ['u_9'],
      projectMode: 'project', projectDir: 'D:\\here', modelRoute: { agentKind: 'pi', model: 'local-model' },
    });
    expect(readCompanionGroupSettingsValues('bot_mia', desktop).map(value => value.key))
      .toEqual([`companion.group-settings.v1:${GROUP_A}`]);
    expect(assertCurrent).toHaveBeenCalledTimes(1);
  });

  it('stops before writing when the restore is no longer current', () => {
    saveGroupBotSettingsPatch(GROUP_A, 'bot_mia', { guestPermission: 'auto' }, laptop);
    const [uploaded] = readCompanionGroupSettingsValues('bot_mia', laptop);
    expect(() => applyCompanionGroupSettings('bot_mia', [{ groupId: GROUP_A, value: uploaded!.value }], () => {
      throw new Error('OWNER_CHANGED');
    }, desktop)).toThrow('OWNER_CHANGED');
    expect(readGroupBotSettingsEntry(GROUP_A, 'bot_mia', desktop).settings.guestPermission).toBe('chat');
  });
});

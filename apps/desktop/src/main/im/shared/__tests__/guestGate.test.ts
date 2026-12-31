import fs from 'node:fs/promises';
import { createHash } from 'node:crypto';
import os from 'node:os';
import path from 'node:path';

import type { IMMessageEvent } from '@cindy/im';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

const h = vi.hoisted(() => ({ root: '' }));

vi.mock('../../ownerScopedStorage', () => ({
  ownerScopedImUserDataPath: (...parts: string[]) => path.join(h.root, 'owners', 'owner-1', ...parts),
}));
vi.mock('../../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));
vi.mock('../chatSources', () => ({ imChatSource: () => null, locallyUsedImChats: async () => [] }));

const { createPersonalGuestGate, imChatMemberSettingsBotId, imCompanionChatSettingsBotId, __testing } = await import('../guestGate');
const { readImChatSettings, writeImChatSettings, __testing: storeTesting } = await import('../chatSettingsStore');
const { writePersonalChannelChoice } = await import('../personalChannelStore');

function event(speakerIsOwner: boolean, chatId = 'oc_g1'): IMMessageEvent {
  return {
    channelName: 'feishu',
    senderId: `g/${chatId}`,
    chatId,
    contextId: 'cli_bot',
    messageId: `om_${Math.random()}`,
    text: '问一下',
    speaker: { id: speakerIsOwner ? 'ou_owner' : 'ou_guest', name: '', isOwner: speakerIsOwner },
    attachments: [],
    unsupported: [],
  };
}

beforeEach(async () => {
  h.root = await fs.mkdtemp(path.join(os.tmpdir(), 'im-guest-gate-'));
  __testing.reset();
  storeTesting.resetCache();
});

afterEach(async () => {
  await fs.rm(h.root, { recursive: true, force: true });
});

describe('personal guest gate', () => {
  it('derives companion settings keys from an explicit root and keeps the default root behavior', async () => {
    const otherRoot = path.join(h.root, 'other-root');
    const key = (botId: string, buddy: string) =>
      'companion.' + createHash('sha256').update(JSON.stringify([botId, buddy])).digest('hex');
    writePersonalChannelChoice('feishu', { companionBotId: 'buddy-b' }, otherRoot);
    writePersonalChannelChoice('telegram', { companionBotId: 'buddy-tg' }, otherRoot);
    expect(imCompanionChatSettingsBotId('feishu', 'cli_bot', otherRoot)).toBe(key('cli_bot', 'buddy-b'));
    expect(imChatMemberSettingsBotId('feishu', 'cli_bot', otherRoot)).toBe(key('cli_bot', 'buddy-b'));
    expect(imChatMemberSettingsBotId('telegram', 'cli_bot', otherRoot)).toBe(key('cli_bot', 'buddy-tg'));
    expect(imCompanionChatSettingsBotId('feishu', 'cli_bot')).toBe('cli_bot');
    expect(imChatMemberSettingsBotId('feishu', 'cli_bot')).toBe('cli_bot');
  });

  it('scopes dedicated companion guest gate per companionBotId and lets iMessage DMs pass through', async () => {
    const companionKey = 'companion.' + createHash('sha256').update(JSON.stringify(['cli_bot', 'buddy-c'])).digest('hex');
    writeImChatSettings('feishu', companionKey, 'oc_g1', { members: true }, '群');
    const gateC = createPersonalGuestGate('feishu', () => 'paused', { companionBotId: 'buddy-c' });
    const gateD = createPersonalGuestGate('feishu', () => 'paused', { companionBotId: 'buddy-d' });
    expect(await gateC.admit(event(false), vi.fn())).toBe(true);
    expect(await gateD.admit(event(false), vi.fn())).toBe(false);

    const imessageGate = createPersonalGuestGate('imessage', () => 'paused', { companionBotId: 'buddy-c' });
    const dmEvent: IMMessageEvent = {
      channelName: 'imessage',
      senderId: 'any;-;guest@example.com',
      chatId: 'any;-;guest@example.com',
      contextId: 'imsg_bot',
      messageId: 'im_1',
      text: 'hi',
      speaker: { id: 'guest@example.com', name: 'Guest', isOwner: false },
      attachments: [],
      unsupported: [],
    };
    expect(await imessageGate.admit(dmEvent, vi.fn())).toBe(true);
  });

  it('没勾「群成员也能提问」的群不回答成员', async () => {
    const gate = createPersonalGuestGate('feishu', () => 'paused');
    expect(await gate.admit(event(false), vi.fn())).toBe(false);
  });

  it('连续 10 次仍回答, 第 10 次暂停并在群里说一次; 用户说话后清零', async () => {
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: true }, '项目群');
    const gate = createPersonalGuestGate('feishu', () => 'paused-notice');
    const notify = vi.fn(async () => {});

    for (let i = 1; i <= 10; i += 1) expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).toHaveBeenCalledExactlyOnceWith('paused-notice');
    expect(readImChatSettings('feishu', 'cli_bot', 'oc_g1')?.membersPaused).toBe(true);
    expect(await createPersonalGuestGate('feishu', () => 'x').admit(event(false), notify)).toBe(false);
    expect(await gate.admit(event(false, 'oc_other'), notify)).toBe(false);

    await gate.ownerSpoke(event(true));
    expect(readImChatSettings('feishu', 'cli_bot', 'oc_g1')?.membersPaused).toBe(false);
    expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('does not count the same durable input again and preserves the tenth admission across restart', async () => {
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: true }, null);
    const gate = createPersonalGuestGate('feishu', () => 'paused');
    const guest = event(false), notify = vi.fn(async () => {});
    const grant = gate.authority!(guest);
    for (let i = 1; i <= 10; i++) {
      expect(await gate.admit(guest, notify, 'input-' + i)).toBe(true);
      expect(await gate.admit(guest, notify, 'input-' + i)).toBe(true);
    }
    expect(notify).toHaveBeenCalledTimes(1);
    __testing.reset();
    storeTesting.resetCache();
    const restored = createPersonalGuestGate('feishu', () => 'paused');
    expect(restored.authority!(guest)).toBe(grant);
    expect(await restored.admit(guest, notify, 'input-10')).toBe(true);
    expect(await restored.admit(guest, notify, 'input-11')).toBe(false);
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: false }, null);
    expect(restored.authority!(guest)).toBeUndefined();
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: true }, null);
    expect(restored.authority!(guest)).not.toBe(grant);
  });

  it('用户中途说话会清零连续计数', async () => {
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: true }, null);
    const gate = createPersonalGuestGate('feishu', () => 'paused');
    const notify = vi.fn(async () => {});
    for (let i = 0; i < 9; i += 1) await gate.admit(event(false), notify);
    await gate.ownerSpoke(event(true));
    for (let i = 0; i < 9; i += 1) expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it('按群调高上限: 问满该群的次数才暂停, 其他群仍是 10 次', async () => {
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: true, memberLimit: 30 }, null);
    writeImChatSettings('feishu', 'cli_bot', 'oc_g2', { members: true }, null);
    const gate = createPersonalGuestGate('feishu', () => 'paused');
    const notify = vi.fn(async () => {});
    for (let i = 0; i < 29; i += 1) expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
    expect(await gate.admit(event(false), notify)).toBe(false);

    for (let i = 0; i < 10; i += 1) expect(await gate.admit(event(false, 'oc_g2'), notify)).toBe(true);
    expect(await gate.admit(event(false, 'oc_g2'), notify)).toBe(false);
  });

  it('设为不限的群不会自动暂停, 但没开放成员提问时仍不回答', async () => {
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: true, memberLimit: 0 }, null);
    const gate = createPersonalGuestGate('feishu', () => 'paused');
    const notify = vi.fn(async () => {});
    for (let i = 0; i < 120; i += 1) expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
    expect(readImChatSettings('feishu', 'cli_bot', 'oc_g1')?.membersPaused).toBe(false);

    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: false }, null);
    expect(await gate.admit(event(false), notify)).toBe(false);
  });
});

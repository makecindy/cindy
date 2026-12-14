import fs from 'node:fs/promises';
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

const { createPersonalGuestGate, __testing } = await import('../guestGate');
const { readImChatSettings, writeImChatSettings, __testing: storeTesting } = await import('../chatSettingsStore');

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

    gate.ownerSpoke(event(true));
    expect(readImChatSettings('feishu', 'cli_bot', 'oc_g1')?.membersPaused).toBe(false);
    expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).toHaveBeenCalledTimes(1);
  });

  it('用户中途说话会清零连续计数', async () => {
    writeImChatSettings('feishu', 'cli_bot', 'oc_g1', { members: true }, null);
    const gate = createPersonalGuestGate('feishu', () => 'paused');
    const notify = vi.fn(async () => {});
    for (let i = 0; i < 9; i += 1) await gate.admit(event(false), notify);
    gate.ownerSpoke(event(true));
    for (let i = 0; i < 9; i += 1) expect(await gate.admit(event(false), notify)).toBe(true);
    expect(notify).not.toHaveBeenCalled();
  });

  it('Discord 白名单机器人不受人类群成员开关限制，但仍遵守连续 10 次暂停并在绑定用户发言后恢复', async () => {
    const discordEvent = (opts: { isOwner?: boolean; isBot?: boolean }): IMMessageEvent => ({
      channelName: 'discord',
      senderId: 'g/200000000000000001/300000000000000001',
      chatId: '300000000000000001',
      contextId: '100000000000000999',
      messageId: `300000000000000001|${Math.random()}`,
      text: 'dispatch task',
      speaker: {
        id: opts.isOwner ? '100000000000000001' : opts.isBot ? '100000000000000888' : '100000000000000002',
        name: opts.isBot ? 'Orchestrator' : 'User',
        isOwner: opts.isOwner === true,
        ...(opts.isBot ? { isBot: true } : {}),
      },
      attachments: [],
      unsupported: [],
    });

    const gate = createPersonalGuestGate('discord', () => 'paused-notice');
    const notify = vi.fn(async () => {});

    expect(await gate.admit(discordEvent({ isOwner: false, isBot: false }), notify)).toBe(false);

    for (let i = 1; i <= 10; i += 1) {
      expect(await gate.admit(discordEvent({ isOwner: false, isBot: true }), notify)).toBe(true);
    }
    expect(notify).toHaveBeenCalledExactlyOnceWith('paused-notice');
    expect(await gate.admit(discordEvent({ isOwner: false, isBot: true }), notify)).toBe(false);

    gate.ownerSpoke(discordEvent({ isOwner: true }));
    expect(await gate.admit(discordEvent({ isOwner: false, isBot: true }), notify)).toBe(true);

    writeImChatSettings('discord', '100000000000000999', '200000000000000001/300000000000000001', { members: false }, null);
    __testing.reset();
    for (let i = 1; i <= 10; i += 1) {
      expect(await gate.admit(discordEvent({ isOwner: false, isBot: true }), notify)).toBe(true);
    }
    expect(await gate.admit(discordEvent({ isOwner: false, isBot: true }), notify)).toBe(false);
    gate.ownerSpoke(discordEvent({ isOwner: true }));
    expect(await gate.admit(discordEvent({ isOwner: false, isBot: true }), notify)).toBe(true);
  });
});

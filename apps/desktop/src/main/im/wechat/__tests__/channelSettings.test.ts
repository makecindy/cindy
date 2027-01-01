import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { commitVolatileAppSession, getActiveAppSession, ownerScopedUserDataPath } from '../../../appSessionState.js';
import { configureUserDataDir, getUserDataDir } from '../../../userDataPath.js';
import {
  captureWechatSettings,
  readWechatChannelSettings,
  resetWechatWorkingDir,
  resolveWechatWorkingDir,
  writeWechatWorkingDir,
  writeWechatCompanionBinding,
  writeWechatSyncDesktopReplies,
  writeWechatLongTaskProcessingNotice,
} from '../channelSettings';

let root = '';

beforeEach(() => {
  root = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-wechat-channel-settings-'));
});

afterEach(() => {
  fs.rmSync(root, { recursive: true, force: true });
});

describe('WeChat settings in a linked profile', () => {
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  let profile: string;
  let target: string;
  let owner: string;

  beforeEach(() => {
    const previous = getUserDataDir();
    profile = path.join(root, 'profile');
    target = path.join(root, 'data');
    owner = path.join(profile, 'owners', 'A');
    fs.mkdirSync(path.join(target, 'owners', 'A'), { recursive: true });
    fs.symlinkSync(target, profile, linkType);
    configureUserDataDir(profile);
    return () => configureUserDataDir(previous);
  });

  it('uses the active owner when no root is supplied and rejects a stale snapshot', () => {
    const previous = getActiveAppSession();
    try {
      commitVolatileAppSession('local');
      writeWechatCompanionBinding('first');
      const stale = captureWechatSettings();
      writeWechatWorkingDir(root);
      expect(() => writeWechatCompanionBinding('second', undefined, undefined, stale)).toThrow('WECHAT_SETTINGS_CHANGED');
      const physical = fs.realpathSync.native(ownerScopedUserDataPath());
      expect(readWechatChannelSettings(physical)).toMatchObject({
        companionBotId: 'first', workingDir: fs.realpathSync.native(root).replace(/\\/g, '/'),
      });
    } finally { commitVolatileAppSession(previous.mode, previous.dataOwnerId); }
  });

  it('rejects an unregistered alias, a linked child and a multiply linked settings file', () => {
    const alias = path.join(root, 'alias');
    const child = path.join(profile, 'owners', 'B');
    fs.symlinkSync(target, alias, linkType);
    fs.symlinkSync(owner, child, linkType);
    for (const dir of [path.join(alias, 'owners', 'A'), child]) {
      expect(() => writeWechatCompanionBinding('blocked', dir)).toThrow('WECHAT_SETTINGS_CHANGED');
    }
    expect(fs.readdirSync(owner)).toEqual([]);
    writeWechatCompanionBinding('first', owner);
    fs.linkSync(path.join(owner, 'wechat-channel.json'), path.join(root, 'copy'));
    expect(() => writeWechatCompanionBinding('blocked', owner)).toThrow('WECHAT_SETTINGS_CHANGED');
    expect(readWechatChannelSettings(owner).companionBotId).toBe('first');
  });

  it('aborts a staged write after retargeting and only cleans its own files', () => {
    const original = path.join(target, 'owners', 'A');
    const replacement = path.join(root, 'replacement');
    const successor = path.join(replacement, 'owners', 'A');
    fs.mkdirSync(successor, { recursive: true });
    fs.writeFileSync(path.join(successor, 'wechat-channel.json.lock'), 'successor');
    writeWechatCompanionBinding('first', owner);
    expect(() => writeWechatCompanionBinding('blocked', owner, () => {
      if (!fs.readdirSync(original).some(name => name.endsWith('.tmp'))) return;
      fs.renameSync(profile, path.join(root, 'retired'));
      fs.symlinkSync(replacement, profile, linkType);
    })).toThrow('WECHAT_SETTINGS_CHANGED');
    expect(fs.readdirSync(original)).toEqual(['wechat-channel.json']);
    expect(readWechatChannelSettings(original).companionBotId).toBe('first');
    expect(fs.readdirSync(successor)).toEqual(['wechat-channel.json.lock']);
    expect(fs.readFileSync(path.join(owner, 'wechat-channel.json.lock'), 'utf8')).toBe('successor');
  });
});

describe('personal WeChat channel settings', () => {
  it('preserves teammate binding across directory changes and removes only the requested override', () => {
    const selected = path.join(root, 'project');
    fs.mkdirSync(selected);
    writeWechatCompanionBinding('bot-cindy', root);
    expect(writeWechatWorkingDir(selected, root).companionBotId).toBe('bot-cindy');
    expect(resetWechatWorkingDir(root).companionBotId).toBe('bot-cindy');
    writeWechatWorkingDir(selected, root);
    const detached = writeWechatCompanionBinding(null, root);
    expect(detached.companionBotId).toBeUndefined();
    expect(detached.workingDir).toBe(fs.realpathSync.native(selected).replace(/\\/g, '/'));
  });

  it('rejects malformed teammate identities without replacing the existing binding', () => {
    writeWechatCompanionBinding('bot-cindy', root);
    expect(() => writeWechatCompanionBinding('../another', root)).toThrow('WECHAT_COMPANION_INVALID');
    expect(readWechatChannelSettings(root).companionBotId).toBe('bot-cindy');
  });
  it('persists only a directory selected from an absolute existing path', () => {
    const selected = path.join(root, 'project');
    const replacement = path.join(root, 'replacement');
    fs.mkdirSync(selected);
    fs.mkdirSync(replacement);

    writeWechatWorkingDir(selected, root);
    const state = writeWechatWorkingDir(replacement, root);

    expect(state.workingDir).toBe(fs.realpathSync.native(replacement).replace(/\\/g, '/'));
    expect(state.workingDirAvailable).toBe(true);
    expect(readWechatChannelSettings(root)).toEqual(state);
  });

  it('falls back to a managed directory when the selected directory disappears', () => {
    const selected = path.join(root, 'project');
    fs.mkdirSync(selected);
    writeWechatWorkingDir(selected, root);
    fs.rmSync(selected, { recursive: true });

    expect(readWechatChannelSettings(root).workingDirAvailable).toBe(false);
    const resolved = resolveWechatWorkingDir('bot-1', root);
    expect(resolved).toBe(path.join(root, 'im-working-dir', 'wechat-bot-1'));
    expect(fs.statSync(resolved).isDirectory()).toBe(true);
  });

  it('maps unsafe external bot ids to stable managed directory names', () => {
    const managedRoot = path.join(root, 'im-working-dir');
    const unsafeIds = ['../../escape', 'nested/bot', 'nested\\bot', 'bot:name'];

    for (const botId of unsafeIds) {
      const first = resolveWechatWorkingDir(botId, root);
      const second = resolveWechatWorkingDir(botId, root);
      expect(first).toBe(second);
      expect(path.dirname(first)).toBe(managedRoot);
      expect(path.basename(first)).toMatch(/^wechat-external-[a-f0-9]{24}$/);
      expect(fs.statSync(first).isDirectory()).toBe(true);
    }

    expect(resolveWechatWorkingDir('bot-1', root)).toBe(
      path.join(managedRoot, 'wechat-bot-1'),
    );
    expect(fs.existsSync(path.join(root, 'escape'))).toBe(false);
  });

  it('reset removes the override and restores the managed directory', () => {
    const selected = path.join(root, 'project');
    fs.mkdirSync(selected);
    writeWechatWorkingDir(selected, root);

    expect(resetWechatWorkingDir(root)).toEqual({
      version: 1,
      workingDir: null,
      syncDesktopReplies: false,
      longTaskProcessingNotice: true,
      workingDirAvailable: true,
    });
    expect(resolveWechatWorkingDir('bot-2', root)).toBe(
      path.join(root, 'im-working-dir', 'wechat-bot-2'),
    );
  });

  it('rejects relative paths and files', () => {
    expect(() => writeWechatWorkingDir('relative', root)).toThrow('WECHAT_WORKING_DIR_INVALID');
    const file = path.join(root, 'file.txt');
    fs.writeFileSync(file, 'x');
    expect(() => writeWechatWorkingDir(file, root)).toThrow('WECHAT_WORKING_DIR_NOT_DIRECTORY');
  });
});

describe('personal WeChat desktop reply sync switch', () => {
  it('defaults to off for missing files, old files and non-boolean values', () => {
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(false);
    fs.writeFileSync(path.join(root, 'wechat-channel.json'), JSON.stringify({ version: 1, workingDir: null }));
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(false);
    fs.writeFileSync(path.join(root, 'wechat-channel.json'), JSON.stringify({
      version: 1, workingDir: null, syncDesktopReplies: 'yes',
    }));
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(false);
  });

  it('persists the switch without dropping existing settings and rejects non-boolean updates', () => {
    const selected = path.join(root, 'project');
    fs.mkdirSync(selected);
    writeWechatWorkingDir(selected, root);
    writeWechatCompanionBinding('bot-cindy', root);

    const enabled = writeWechatSyncDesktopReplies(true, root);
    expect(enabled.syncDesktopReplies).toBe(true);
    expect(enabled.companionBotId).toBe('bot-cindy');
    expect(enabled.workingDir).toBe(fs.realpathSync.native(selected).replace(/\\/g, '/'));

    expect(writeWechatWorkingDir(selected, root).syncDesktopReplies).toBe(true);
    expect(resetWechatWorkingDir(root).syncDesktopReplies).toBe(true);
    expect(writeWechatCompanionBinding(null, root).syncDesktopReplies).toBe(true);
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(true);

    expect(writeWechatSyncDesktopReplies(false, root).syncDesktopReplies).toBe(false);
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(false);
    expect(() => writeWechatSyncDesktopReplies('yes' as unknown as boolean, root)).toThrow('WECHAT_SYNC_DESKTOP_REPLIES_INVALID');
  });

  it('rejects a stale snapshot when another window changes the switch first', () => {
    const snapshot = captureWechatSettings(root);
    writeWechatSyncDesktopReplies(true, root);
    expect(() => writeWechatSyncDesktopReplies(false, root, undefined, snapshot)).toThrow('WECHAT_SETTINGS_CHANGED');
    expect(readWechatChannelSettings(root).syncDesktopReplies).toBe(true);
  });
});

describe('personal WeChat long-task processing notice switch', () => {
  it('defaults to on for missing files, old files and non-boolean values', () => {
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(true);
    fs.writeFileSync(path.join(root, 'wechat-channel.json'), JSON.stringify({ version: 1, workingDir: null }));
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(true);
    for (const invalid of ['no', 0, null, {}]) {
      fs.writeFileSync(path.join(root, 'wechat-channel.json'), JSON.stringify({
        version: 1, workingDir: null, longTaskProcessingNotice: invalid,
      }));
      expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(true);
    }
    fs.writeFileSync(path.join(root, 'wechat-channel.json'), JSON.stringify({
      version: 1, workingDir: null, longTaskProcessingNotice: false,
    }));
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(false);
  });

  it('persists the switch without dropping existing settings and rejects non-boolean updates', () => {
    const selected = path.join(root, 'project');
    fs.mkdirSync(selected);
    writeWechatWorkingDir(selected, root);
    writeWechatCompanionBinding('bot-cindy', root);
    writeWechatSyncDesktopReplies(true, root);

    const disabled = writeWechatLongTaskProcessingNotice(false, root);
    expect(disabled.longTaskProcessingNotice).toBe(false);
    expect(disabled.syncDesktopReplies).toBe(true);
    expect(disabled.companionBotId).toBe('bot-cindy');
    expect(disabled.workingDir).toBe(fs.realpathSync.native(selected).replace(/\\/g, '/'));

    expect(writeWechatWorkingDir(selected, root).longTaskProcessingNotice).toBe(false);
    expect(resetWechatWorkingDir(root).longTaskProcessingNotice).toBe(false);
    expect(writeWechatCompanionBinding(null, root).longTaskProcessingNotice).toBe(false);
    expect(writeWechatSyncDesktopReplies(false, root).longTaskProcessingNotice).toBe(false);
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(false);

    expect(writeWechatLongTaskProcessingNotice(true, root).longTaskProcessingNotice).toBe(true);
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(true);
    expect(() => writeWechatLongTaskProcessingNotice('no' as unknown as boolean, root))
      .toThrow('WECHAT_LONG_TASK_PROCESSING_NOTICE_INVALID');
  });

  it('keeps the switch when resetting a working directory with no other stored settings', () => {
    const onlyNotice = path.join(root, 'only-notice');
    fs.mkdirSync(onlyNotice);
    writeWechatLongTaskProcessingNotice(false, onlyNotice);
    expect(resetWechatWorkingDir(onlyNotice).longTaskProcessingNotice).toBe(false);
    expect(readWechatChannelSettings(onlyNotice).longTaskProcessingNotice).toBe(false);
  });

  it('rejects a stale snapshot when another window changes the switch first', () => {
    const snapshot = captureWechatSettings(root);
    writeWechatLongTaskProcessingNotice(false, root);
    expect(() => writeWechatLongTaskProcessingNotice(true, root, undefined, snapshot)).toThrow('WECHAT_SETTINGS_CHANGED');
    expect(readWechatChannelSettings(root).longTaskProcessingNotice).toBe(false);
  });
});

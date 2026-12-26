import fs from 'node:fs';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { activeOwnerScopeKey, commitVolatileAppSession, ownerScopedUserDataPath } from '../../appSessionState.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { addBotImConnectionRecord, listBotImConnections } from '../../im/shared/botImConnectionStore.js';
import { parseBotImConnectionAddInput } from '../../im/shared/botImConnectionAddCore.js';
import { createTeammateImRuntime, type BotImRuntimePorts } from '../../im/shared/botImConnectionRuntimeCore.js';

const h = vi.hoisted(() => ({
  runtime: null as ReturnType<typeof createTeammateImRuntime> | null,
}));

vi.mock('../../logger.js', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), error: vi.fn(), debug: vi.fn() }),
}));

vi.mock('../../im/shared/botImConnectionRuntime.js', () => ({
  parseBotImConnectionAddInput,
  findBotImConnectionByIdentity: (channel: Parameters<ReturnType<typeof createTeammateImRuntime>['findBotImConnectionByIdentity']>[0], identity: string) =>
    h.runtime!.findBotImConnectionByIdentity(channel, identity),
  assertBotImConnectionAddable: (input: Parameters<ReturnType<typeof createTeammateImRuntime>['assertBotImConnectionAddable']>[0]) =>
    h.runtime!.assertBotImConnectionAddable(input),
  addBotImConnection: (
    input: Parameters<ReturnType<typeof createTeammateImRuntime>['addBotImConnection']>[0],
    options?: Parameters<ReturnType<typeof createTeammateImRuntime>['addBotImConnection']>[1],
  ) => h.runtime!.addBotImConnection(input, options),
}));

import { importedImBotTarget } from '../imBotConnections.js';
import { takeOverImportedBot, type ImportBotRecord } from '../botTakeover.js';
import type { ImportItem, ImportSource } from '../types.js';

describe('importedImBotTarget preflight', () => {
  let directory: string;

  beforeEach(async () => {
    directory = await mkdtemp(join(tmpdir(), 'cindy-import-im-preflight-'));
    configureUserDataDir(directory);
    commitVolatileAppSession('cloud', 'fixture-owner', true);
    const ports: BotImRuntimePorts = {
      activeOwnerScopeKey,
      isAppSessionBoundaryPending: () => false,
      captureWriter: () => () => {},
      assertWritable: () => {},
      credentials: { read: () => null, remove: () => false },
      readBotProfileStatus: async () => 'active',
      archiveLanes: async () => [],
      directDeliveryDirectory: () => directory,
      clearDirectDeliveries: () => {},
      readWechatChannelSettings: () => ({ version: 1, workingDir: null, workingDirAvailable: true }),
      writeWechatBinding: () => ({ version: 1 as const, workingDir: null, workingDirAvailable: true }),
      updateRoutingIdentity: async () => null,
      onConnectionsChanged: () => {},
      onWechatSettingsChanged: () => {},
      log: { info: vi.fn(), warn: vi.fn(), error: vi.fn() },
    };
    h.runtime = createTeammateImRuntime(ports, {
      create: () => { throw new Error('unexpected transport creation'); },
      settingsIdentity: () => ({ telegramToken: null, feishuAppId: null, discordToken: null, wecomBotId: null, dingtalkAppKey: null }),
      listKnownGroups: async () => [],
      removeWechatCompanionBinding: async () => {},
    });
  });

  afterEach(async () => {
    h.runtime = null;
    await rm(directory, { recursive: true, force: true });
  });

  it('rejects preflight when bot-im-connections.json is unreadable and succeeds once readable', async () => {
    await addBotImConnectionRecord({ botId: 'bot-existing', channel: 'telegram' }, { id: () => 'a1b2c3d4e5f6' });
    const targetPath = ownerScopedUserDataPath('bot-im-connections.json');
    const before = fs.readFileSync(targetPath, 'utf8');

    commitVolatileAppSession('cloud', 'other-owner', true);
    expect(listBotImConnections()).toEqual([]);
    commitVolatileAppSession('cloud', 'fixture-owner', true);

    const target = importedImBotTarget('bot-new', {
      format: 'telegram',
      value: { token: '123456:abcdefghijklmnopqrstuvwxyz', ownerUserId: '42' },
    });
    if (typeof target === 'string') throw new Error(`unexpected target error: ${target}`);

    const origRead = fs.readFileSync.bind(fs);
    let failRead = true;
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (failRead && p === targetPath) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return origRead(p, opts as never);
    }) as typeof fs.readFileSync);

    try {
      await expect(target.preflight()).resolves.toBe('IMPORT_IM_BOT_CONNECT_FAILED');
      expect(origRead(targetPath, 'utf8')).toBe(before);

      failRead = false;
      await expect(target.preflight()).resolves.toBeUndefined();
    } finally {
      readSpy.mockRestore();
    }
  });

  it('aborts existing() and takeover retry without restoring the source bot when bot-im-connections.json is unreadable', async () => {
    await addBotImConnectionRecord({ botId: 'bot-new', channel: 'telegram' }, { id: () => 'a1b2c3d4e5f6' });
    const targetPath = ownerScopedUserDataPath('bot-im-connections.json');
    const before = fs.readFileSync(targetPath, 'utf8');

    const configFile = join(directory, 'config.yaml');
    fs.writeFileSync(configFile, JSON.stringify({
      platforms: { telegram: { enabled: false } },
    }), 'utf8');

    commitVolatileAppSession('cloud', 'other-owner', true);
    expect(listBotImConnections()).toEqual([]);
    commitVolatileAppSession('cloud', 'fixture-owner', true);

    const target = importedImBotTarget('bot-new', {
      format: 'telegram',
      value: { token: '123456:abcdefghijklmnopqrstuvwxyz', ownerUserId: '42' },
    });
    if (typeof target === 'string') throw new Error(`unexpected target error: ${target}`);

    const source: ImportSource = {
      kind: 'hermes',
      agentId: 'default',
      name: 'Hermes',
      root: directory,
      workspace: directory,
      configFile,
    };
    const item: ImportItem = {
      view: {
        id: 'bot-telegram',
        category: 'bots',
        name: 'Telegram',
        selected: true,
      },
      bot: {
        platform: 'telegram',
        account: 'default',
        enabledPath: ['platforms', 'telegram', 'enabled'],
      },
      credential: {
        format: 'telegram',
        value: { token: '123456:abcdefghijklmnopqrstuvwxyz', ownerUserId: '42' },
      },
    };
    const record: ImportBotRecord = {
      phase: 'stopped',
      changed: true,
      original: { present: true, value: true },
      wasLive: false,
    };
    const save = vi.fn(async () => {});

    const origRead = fs.readFileSync.bind(fs);
    const readSpy = vi.spyOn(fs, 'readFileSync').mockImplementation(((p: fs.PathOrFileDescriptor, opts?: unknown) => {
      if (p === targetPath) {
        throw Object.assign(new Error('EMFILE: too many open files'), { code: 'EMFILE' });
      }
      return origRead(p, opts as never);
    }) as typeof fs.readFileSync);

    try {
      expect(() => target.existing()).toThrow(/unreadable/);
      await expect(takeOverImportedBot({
        source,
        item,
        target,
        record,
        save,
        readers: { home: directory, env: {}, readCronDatabase: async () => [] },
        assertOwner: () => {},
      })).rejects.toThrow(/unreadable/);
      expect(save).not.toHaveBeenCalled();
      expect(origRead(targetPath, 'utf8')).toBe(before);
    } finally {
      readSpy.mockRestore();
    }
  });
});

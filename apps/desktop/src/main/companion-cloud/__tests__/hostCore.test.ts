import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import Database from 'better-sqlite3';
import { drizzle } from 'drizzle-orm/better-sqlite3';
import { expect, it, vi } from 'vitest';
import { commitVolatileAppSession, ownerScopedUserDataPath } from '../../appSessionState.js';
import { clearCurrentDbClient, setCurrentDbClient } from '../../localDb/client/current.js';
import type { DbClient } from '../../localDb/client/DbClient.js';
import { configureUserDataDir } from '../../userDataPath.js';
import { createCompanionValuesReader } from '../hostCore.js';
import { COMPANION_PROFILE_KEY } from '../uploader.js';

it('reads through a relocated profile and rejects an in-flight snapshot when it changes', async () => {
  const temp = await fs.mkdtemp(path.join(os.tmpdir(), 'companion-profile-'));
  const profile = path.join(temp, 'profile');
  const original = path.join(temp, 'original');
  const replacement = path.join(temp, 'replacement');
  const emptyReplacement = path.join(temp, 'empty-replacement');
  const linkType = process.platform === 'win32' ? 'junction' : 'dir';
  const raw = new Database(':memory:');
  try {
    await fs.mkdir(original);
    await fs.mkdir(replacement);
    await fs.mkdir(emptyReplacement);
    await fs.symlink(original, profile, linkType);
    configureUserDataDir(profile);
    commitVolatileAppSession('cloud', 'sync-owner');
    const soul = path.join(ownerScopedUserDataPath(), 'bots', 'test-bot', 'SOUL.md');
    await fs.mkdir(path.dirname(soul), { recursive: true });
    await fs.writeFile(soul, 'Original companion');
    raw.exec(`
      CREATE TABLE bot_profiles (id TEXT, display_name TEXT, description TEXT, current_version INTEGER);
      CREATE TABLE bot_profile_versions (bot_id TEXT, version INTEGER, capabilities_json TEXT);
      INSERT INTO bot_profiles VALUES ('test-bot', 'Test companion', '', 1);
      INSERT INTO bot_profile_versions VALUES ('test-bot', 1, 'null');
    `);
    setCurrentDbClient({ drizzle: drizzle(raw) } as unknown as DbClient, 'sync-owner');
    const readValues = createCompanionValuesReader({
      listMcpServers: async () => [],
      readModelChain: () => null,
      projectIo: {
        hasRetiredReviewCheck: async () => false, projectDir: async () => null,
        prepareProject: async () => { throw new Error('Unexpected project creation'); },
        readRules: async () => null, writeRules: async () => {},
        readCarryover: async () => null, writeCarryover: async () => {},
        snapshot: async () => {}, automations: async () => [],
        upsertAutomation: async () => {}, removeAutomation: async () => {}, setAutomationPaused: async () => {},
      },
    });
    const snapshot = await readValues('test-bot');
    expect(snapshot).toContainEqual(expect.objectContaining({
      key: COMPANION_PROFILE_KEY, value: expect.objectContaining({ soul: 'Original companion' }),
    }));
    expect(typeof snapshot.assertWorkspaceCurrent).toBe('function');

    const readFile = fs.readFile.bind(fs);
    const parallelReads: Promise<unknown>[] = [];
    const permissionError = Object.assign(new Error('Profile file became unavailable'), { code: 'EPERM' });
    let replaceProfile = false;
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(async (...args) => {
      const read = readFile(...args);
      if (args[0] !== soul) {
        parallelReads.push(read);
        return read;
      }
      await read;
      await Promise.allSettled(parallelReads);
      if (replaceProfile) {
        await fs.unlink(profile);
        await fs.symlink(replacement, profile, linkType);
      }
      throw permissionError;
    });
    await expect(readValues('test-bot')).rejects.toBe(permissionError);
    replaceProfile = true;
    await expect(readValues('test-bot')).rejects.toThrow('Directory changed');
    expect(() => snapshot.assertWorkspaceCurrent?.()).toThrow('Directory changed');
    raw.exec("DELETE FROM bot_profiles WHERE id = 'test-bot'");
    const emptySnapshot = await readValues('test-bot');
    expect(emptySnapshot).toHaveLength(0);
    expect(typeof emptySnapshot.assertWorkspaceCurrent).toBe('function');
    await fs.unlink(profile);
    await fs.symlink(emptyReplacement, profile, linkType);
    expect(() => emptySnapshot.assertWorkspaceCurrent?.()).toThrow('Directory changed');
    expect(spy).toHaveBeenCalledWith(soul, 'utf8');
  } finally {
    vi.restoreAllMocks();
    clearCurrentDbClient();
    raw.close();
    await fs.rm(temp, { recursive: true, force: true });
  }
});

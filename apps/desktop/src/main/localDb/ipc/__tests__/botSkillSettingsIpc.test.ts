import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, expect, it, vi } from 'vitest';

const owner = vi.hoisted(() => ({ root: '' }));
vi.mock('../../../appSessionState.js', () => ({
  activeOwnerScopeKey: () => 'owner', isAppSessionBoundaryPending: () => false, ownerScopedUserDataPath: () => owner.root,
}));
vi.mock('../../../userDataPath.js', () => ({ getUserDataDir: () => owner.root }));
vi.mock('../../../maker-ipc/botWorkspaceRuntime.js', () => ({ readTeammateProjectMode: async () => false }));
vi.mock('../../../maker-ipc/botRuntimeEpochRefreshSignal.js', () => ({ requestBotRuntimeEpochRefresh: vi.fn(async () => true) }));
vi.mock('../../client/current.js', () => {
  const query = { from: () => query, innerJoin: () => query, where: () => query,
    limit: async () => [{ botId: 'bot-1', canonicalSessionId: 'chat', sessionStatus: 'active', profileStatus: 'active', linkArchivedAt: null, remoteHostId: null }] };
  return { getDbClient: () => ({ drizzle: { select: () => query } }) };
});
vi.mock('../bots', () => ({
  getBotRemoteResourceSource: async () => ({ canonicalSessionId: 'chat' }),
  getBotRemoteSettingsSource: async () => ({ source: { canonicalSessionId: 'chat' } }),
}));

import { botSkillsDir } from '../../../maker-ipc/botSkillStore.js';
import { readBotSkillForSettings, saveBotSkillForSettings } from '../botSkillSettingsIpc.js';

beforeEach(async () => { owner.root = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-skill-settings-')); });
afterEach(async () => { await fs.rm(owner.root, { recursive: true, force: true }); });

async function write(extra: string, body: Buffer) {
  const dir = path.join(botSkillsDir(owner.root, 'bot-1'), 'weekly-report');
  await fs.mkdir(dir, { recursive: true });
  const file = path.join(dir, 'SKILL.md');
  const bytes = Buffer.concat([Buffer.from(`---\nname: weekly-report\ndescription: report\n${extra}---\n\n`), body]);
  await fs.writeFile(file, bytes);
  return { dir, file, bytes };
}

async function changeDescription(remote: boolean) {
  const shown = (await readBotSkillForSettings('bot-1', 'weekly-report', { remote }))!;
  return saveBotSkillForSettings('bot-1', { slug: shown.slug, name: shown.name, description: 'New description', body: shown.body }, { remote });
}

it.each([
  [true, ''], [true, 'license: MIT\n'], [false, ''], [false, 'license: MIT\n'],
])('refuses to save over a skill that is not UTF-8 (from a phone: %s, extra frontmatter: %j)', async (remote, extra) => {
  const { dir, file, bytes } = await write(extra, Buffer.from('bcbcc4dccbb5c3f7', 'hex'));

  const saved = await changeDescription(remote).catch((error: unknown) => error);

  expect((await fs.readFile(file)).toString('hex')).toBe(bytes.toString('hex'));
  expect(await fs.readdir(dir)).toEqual(['SKILL.md']);
  expect(String(saved)).toContain('UTF-8');
});

it.each(['', 'license: MIT\n'])('still saves a UTF-8 skill (extra frontmatter: %j)', async (extra) => {
  const { file } = await write(extra, Buffer.from('技能说明\n'));

  await changeDescription(true);

  const saved = await fs.readFile(file, 'utf8');
  expect(saved).toContain('New description');
  expect(saved).toContain('技能说明');
});

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';
import * as botProfileFolder from '../botProfileFolder.js';

vi.mock('drizzle-orm', () => ({
  and: () => ({}),
  eq: () => ({}),
}));
vi.mock('../../localDb/client/current.js', () => ({
  getDbClient: () => {
    throw new Error('localDb should not be touched in botSkillService unit tests');
  },
}));
vi.mock('../../localDb/schema.js', () => ({
  botProfiles: {},
  botSessionLinks: {},
  sessions: {},
}));
vi.mock('../botWorkspaceRuntime.js', () => ({
  readTeammateProjectMode: async () => {
    throw new Error('botWorkspaceRuntime should not be touched in botSkillService unit tests');
  },
}));

import {
  collectBotOwnSkillMounts,
  deleteBotSkillForBot,
  listBotSkillsForBot,
  listBotSkillsForSession,
  readBotSkillForBot,
  saveBotSkillForSession,
  setBotSkillEnabledForBot,
} from '../botSkillService';

let suiteRoot = '';
let caseIndex = 0;
let userDataDir = '';

beforeAll(async () => {
  suiteRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bot-skill-svc-'));
});

beforeEach(() => {
  userDataDir = path.join(suiteRoot, `case-${++caseIndex}`);
});

afterAll(async () => {
  if (suiteRoot) {
    await fs.rm(suiteRoot, { recursive: true, force: true });
  }
});

const depsFor = (botId: string) => ({
  userDataDir,
  resolveBotId: async () => ({ ok: true as const, botId }),
});

const SAVE = {
  callerSessionId: 'session-1',
  name: 'weekly-report',
  description: 'How I put the weekly report together',
  body: '1. Pull merged PRs\n2. Group by author',
};

describe('saveBotSkillForSession', () => {
  it('confirms the canonical chat refresh after a delegated task learns a Skill', async () => {
    const requestRefresh = vi.fn(async () => true);
    const result = await saveBotSkillForSession(SAVE, { ...depsFor('bot-1'), requestRefresh,
      resolveBotId: async () => ({ ok: true, botId: 'bot-1', canonicalSessionId: 'main-chat' }),
    });
    expect(result).toMatchObject({ ok: true, effective: 'next-turn' });
    expect(requestRefresh).toHaveBeenCalledExactlyOnceWith('main-chat', 'resource');
    expect(await readBotSkillForBot('bot-1', 'weekly-report', { userDataDir })).not.toBeNull();
  });

  it('waits for refresh completion and reports a failed refresh without losing the saved Skill', async () => {
    let complete!: (refreshed: boolean) => void;
    const refresh = new Promise<boolean>(resolve => { complete = resolve; });
    const requestRefresh = vi.fn(() => refresh);
    let settled = false;
    const saving = saveBotSkillForSession(SAVE, { ...depsFor('bot-1'), requestRefresh })
      .then(result => { settled = true; return result; });
    await vi.waitFor(() => expect(requestRefresh).toHaveBeenCalledOnce());
    expect(settled).toBe(false);
    complete(false);
    expect(await saving).toMatchObject({ ok: true, effective: 'next-session' });
    expect(await readBotSkillForBot('bot-1', 'weekly-report', { userDataDir })).not.toBeNull();
  });

  it('does not request a runtime refresh when saving fails', async () => {
    const requestRefresh = vi.fn(async () => true);
    expect(await saveBotSkillForSession({ ...SAVE, name: '无有效名字' }, { ...depsFor('bot-1'), requestRefresh }))
      .toMatchObject({ ok: false });
    expect(requestRefresh).not.toHaveBeenCalled();
  });

  it.each(['MIGRATION_BUSY', 'MIGRATION_LOCK_UNAVAILABLE'])('refuses skill access on %s and allows retry after migration succeeds', async (message) => {
    const deps = { ...depsFor('bot-1'), requestRefresh: vi.fn(async () => true) };
    const migration = vi.spyOn(botProfileFolder, 'migrateBotSkillsIntoProfileFolder');
    try {
      migration.mockRejectedValue(new Error(message));
      expect(await saveBotSkillForSession(SAVE, deps)).toMatchObject({ ok: false, message });
      expect(deps.requestRefresh).not.toHaveBeenCalled();
      expect(await listBotSkillsForSession({ callerSessionId: SAVE.callerSessionId }, deps)).toMatchObject({ ok: false, message });
      await expect(readBotSkillForBot('bot-1', 'weekly-report', deps)).rejects.toThrow(message);
    } finally {
      migration.mockRestore();
    }
    expect(await readBotSkillForBot('bot-1', 'weekly-report', deps)).toBeNull();
    expect(await saveBotSkillForSession(SAVE, deps)).toMatchObject({ ok: true, created: true });
    expect((await readBotSkillForBot('bot-1', 'weekly-report', deps))?.body).toBe(SAVE.body);
  });

  it('tells the model the skill only takes effect next session', async () => {
    const result = await saveBotSkillForSession(SAVE, depsFor('bot-1'));

    expect(result).toMatchObject({
      ok: true,
      created: true,
      effective: 'next-session',
      skill: { slug: 'weekly-report', name: 'weekly-report' },
    });
  });

  it('reports the second save on the same name as an update', async () => {
    await saveBotSkillForSession(SAVE, depsFor('bot-1'));
    const second = await saveBotSkillForSession(
      { ...SAVE, body: 'now with a step 3' },
      depsFor('bot-1'),
    );

    expect(second).toMatchObject({ ok: true, created: false });
    expect((await readBotSkillForBot('bot-1', 'weekly-report', { userDataDir }))?.body).toBe(
      'now with a step 3',
    );
  });

  it('keeps one Bot out of another Bot\'s shelf', async () => {
    await saveBotSkillForSession({ ...SAVE, name: 'mine' }, depsFor('bot-1'));
    await saveBotSkillForSession({ ...SAVE, name: 'theirs' }, depsFor('bot-2'));

    const first = await listBotSkillsForSession({ callerSessionId: 'x' }, depsFor('bot-1'));
    const second = await listBotSkillsForSession({ callerSessionId: 'x' }, depsFor('bot-2'));
    expect(first.ok && first.skills.map((item) => item.name)).toEqual(['mine']);
    expect(second.ok && second.skills.map((item) => item.name)).toEqual(['theirs']);
  });

  it('passes the ownership refusal straight through without touching the disk', async () => {
    const refused = await saveBotSkillForSession(SAVE, {
      userDataDir,
      resolveBotId: async () => ({
        ok: false as const,
        errorCode: 'BOT_SESSION_INACTIVE',
        message: '已归档的 Bot 任务不能沉淀技能',
      }),
    });

    expect(refused).toMatchObject({ ok: false, errorCode: 'BOT_SESSION_INACTIVE' });
    await expect(fs.readdir(path.join(userDataDir, 'bot-skills'))).rejects.toThrow();
  });

  it('fails closed when the active owner changes while session ownership is resolving', async () => {
    let scope = 'owner-a:1';
    const result = await saveBotSkillForSession(SAVE, {
      userDataDir,
      ownerScopeKey: () => scope,
      ownerBoundaryPending: () => false,
      resolveBotId: async () => {
        scope = 'owner-b:2';
        return { ok: true as const, botId: 'bot-1' };
      },
    });

    expect(result).toMatchObject({ ok: false, errorCode: 'OWNER_SCOPE_CHANGED' });
    await expect(fs.access(path.join(userDataDir, 'bots', 'bot-1'))).rejects.toBeTruthy();
  });

  it('does not return a Skill receipt to a different owner after awaiting runtime refresh', async () => {
    let scope = 'owner-a:1';
    const result = await saveBotSkillForSession(SAVE, {
      ...depsFor('bot-1'), ownerScopeKey: () => scope, ownerBoundaryPending: () => false,
      requestRefresh: async () => { scope = 'owner-b:2'; return true; },
    });
    expect(result).toMatchObject({ ok: false, errorCode: 'OWNER_SCOPE_CHANGED' });
  });

  it('turns a store rejection into an errorCode instead of throwing at the MCP boundary', async () => {
    const result = await saveBotSkillForSession({ ...SAVE, name: '周报怎么写' }, depsFor('bot-1'));
    expect(result).toMatchObject({ ok: false, errorCode: 'SKILL_NAME_UNUSABLE' });
  });
});

describe('设置页与会话挂载读的是同一份磁盘事实', () => {
  it('mounts exactly the same managed baseline for Cindy and a fresh named Bot, outside learned shelves', async () => {
    const cindy = await collectBotOwnSkillMounts('bot-cindy', { userDataDir });
    const fresh = await collectBotOwnSkillMounts('bot-fresh', { userDataDir });
    expect(cindy.baseline).toEqual(fresh.baseline);
    expect(cindy.baseline.skill.name).toBe('teammate-guide');
    expect(cindy.baseline.pluginRoot).not.toContain('bot-cindy');
    const source = await fs.readFile(fresh.baseline.skill.filePath, 'utf8');
    for (const tool of ['send_to_session', 'get_app_default_model', 'update_teammate_profile', 'set_teammate_capability', 'ghost_list', 'read_teammate_skill'])
      expect(source).toContain(tool);
    expect(source).not.toContain('routine_list');
    expect(cindy.skills).toEqual([]);
    expect(fresh.skills).toEqual([]);
    await saveBotSkillForSession(SAVE, depsFor('bot-fresh'));
    expect((await collectBotOwnSkillMounts('bot-cindy', { userDataDir })).skills).toEqual([]);
    expect((await collectBotOwnSkillMounts('bot-fresh', { userDataDir })).baseline).toEqual(cindy.baseline);
  });
  it('exposes every saved skill as a mountable directory plus a CC plugin root', async () => {
    await saveBotSkillForSession(SAVE, depsFor('bot-1'));

    const mounts = await collectBotOwnSkillMounts('bot-1', { userDataDir });
    expect(mounts.skills).toHaveLength(1);
    expect(mounts.skills[0].path).toBe(
      path.join(userDataDir, 'bots', 'bot-1', 'skills', 'weekly-report'),
    );
    expect(mounts.pluginRoot).toBe(path.join(userDataDir, 'bots', 'bot-1'));
    await expect(
      fs.stat(path.join(mounts.pluginRoot, '.claude-plugin', 'plugin.json')),
    ).resolves.toBeTruthy();
  });

  it('does not authorize an empty sync when the skill home cannot be determined', async () => {
    const deps = { userDataDir, readProjectMode: async () => { throw new Error('db unavailable'); } };
    expect(await listBotSkillsForBot('bot-1', deps)).toEqual([]);
    await expect(listBotSkillsForBot('bot-1', { ...deps, forConfigSync: true })).rejects.toMatchObject({ errorCode: 'READ_FAILED' });
    const migration = vi.spyOn(botProfileFolder, 'migrateBotSkillsIntoProfileFolder').mockRejectedValueOnce(new Error('EIO'));
    try {
      await expect(listBotSkillsForBot('bot-1', { userDataDir, forConfigSync: true })).rejects.toMatchObject({ errorCode: 'READ_FAILED' });
    } finally { migration.mockRestore(); }
  });

  it('drops the skill from both the settings list and the mount set after a delete', async () => {
    await saveBotSkillForSession(SAVE, depsFor('bot-1'));

    expect(await deleteBotSkillForBot('bot-1', 'weekly-report', { userDataDir })).toBe(true);
    expect(await listBotSkillsForBot('bot-1', { userDataDir })).toEqual([]);
    expect((await collectBotOwnSkillMounts('bot-1', { userDataDir })).skills).toEqual([]);
  });

  it('mounts a V2 teammate\'s project Skills, never its old copies, and follows later project edits', async () => {
    await saveBotSkillForSession({ ...SAVE, body: 'OLD COPY' }, { ...depsFor('bot-2'), readProjectMode: async () => false });
    const v2 = { ...depsFor('bot-2'), readProjectMode: async () => true };
    const projectSkills = path.join(userDataDir, 'bots', 'bot-2', 'workspace', '.agents', 'skills');
    await saveBotSkillForSession(SAVE, v2);

    const mounts = await collectBotOwnSkillMounts('bot-2', v2);
    expect(mounts.pluginRoot).not.toBe(path.join(userDataDir, 'bots', 'bot-2'));
    const catalog = await fs.readFile(path.join(mounts.pluginRoot, 'catalog.jsonl'), 'utf8');
    expect(catalog).toContain(JSON.stringify(path.join(projectSkills, 'weekly-report', 'SKILL.md')).slice(1, -1));
    expect(catalog).not.toContain(JSON.stringify(path.join(userDataDir, 'bots', 'bot-2', 'skills')).slice(1, -1));

    await fs.mkdir(path.join(projectSkills, 'standup'));
    await fs.writeFile(path.join(projectSkills, 'standup', 'SKILL.md'), '---\nname: standup\ndescription: Daily standup notes\n---\nSteps');
    const later = await fs.readFile(path.join((await collectBotOwnSkillMounts('bot-2', v2)).pluginRoot, 'catalog.jsonl'), 'utf8');
    expect(later).toContain(JSON.stringify(path.join(projectSkills, 'standup', 'SKILL.md')).slice(1, -1));

    await saveBotSkillForSession({ ...SAVE, description: 'Updated weekly report steps' }, v2);
    const updated = await fs.readFile(path.join((await collectBotOwnSkillMounts('bot-2', v2)).pluginRoot, 'catalog.jsonl'), 'utf8');
    expect(updated).toContain('Updated weekly report steps');
  });

  it('returns nothing to mount for a Bot that never learned anything', async () => {
    const mounts = await collectBotOwnSkillMounts('bot-fresh', { userDataDir });
    expect(mounts.skills).toEqual([]);
  });

  it('flags skills with sidecar files only when listing for config sync and ignores skipped entries', async () => {
    await saveBotSkillForSession(SAVE, depsFor('bot-1'));
    await saveBotSkillForSession(
      { ...SAVE, slug: 'clean-skill', name: 'Clean Skill', body: 'Only markdown.' },
      depsFor('bot-1'),
    );
    await saveBotSkillForSession(
      { ...SAVE, slug: 'disabled-with-asset', name: 'Disabled Asset', body: 'Uses template.' },
      depsFor('bot-1'),
    );
    await setBotSkillEnabledForBot('bot-1', 'disabled-with-asset', false, { userDataDir });

    const weeklyScript = path.join(userDataDir, 'bots', 'bot-1', 'skills', 'weekly-report', 'scripts', 'helper.sh');
    await fs.mkdir(path.dirname(weeklyScript), { recursive: true });
    await fs.writeFile(weeklyScript, '#!/bin/sh\necho ok\n', 'utf8');

    const cleanDir = path.join(userDataDir, 'bots', 'bot-1', 'skills', 'clean-skill');
    await fs.writeFile(path.join(cleanDir, '.DS_Store'), 'junk', 'utf8');
    await fs.mkdir(path.join(cleanDir, 'node_modules'), { recursive: true });
    await fs.writeFile(path.join(cleanDir, 'node_modules', 'dep.js'), 'module.exports = 1;', 'utf8');
    await fs.writeFile(path.join(cleanDir, 'secret.pem'), 'ignored', 'utf8');

    const disabledAsset = path.join(
      userDataDir,
      'bots',
      'bot-1',
      'disabled-skills',
      'disabled-with-asset',
      'assets',
      'template.txt',
    );
    await fs.mkdir(path.dirname(disabledAsset), { recursive: true });
    await fs.writeFile(disabledAsset, 'template', 'utf8');

    const regular = await listBotSkillsForBot('bot-1', { userDataDir });
    expect(regular.every((item) => item.hasSidecarFiles === undefined)).toBe(true);

    const forSync = await listBotSkillsForBot('bot-1', { userDataDir, forConfigSync: true });
    const bySlug = new Map(forSync.map((item) => [item.slug, item]));
    expect(bySlug.get('weekly-report')?.hasSidecarFiles).toBe(true);
    expect(bySlug.get('disabled-with-asset')?.hasSidecarFiles).toBe(true);
    expect(bySlug.get('clean-skill')?.hasSidecarFiles).toBeUndefined();
  });
});

/**
 * 会话绑定层的单测:归属拒绝口径 + 「一个伙伴写的技能只落在自己名下」。
 *
 * 归属解析(`resolveBotId`)与 userData 根都由 deps 注入,所以这里不碰 localDb、
 * 不碰 Electron 真 userData —— 数据库那半由 botDurableNoteService 的同款判据覆盖。
 */

import { createHash } from 'node:crypto';
import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterAll, beforeAll, beforeEach, describe, expect, it, vi } from 'vitest';

// 归属解析与项目模式在本单测全部经 deps 注入，不触碰 localDb；桩掉重型 DB 图避免
// collect 阶段在 Linux 并发 shard 下把整套 drizzle / localDb 拉进共享 Vite transform。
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
  applyBotSkillFilesForBot,
  collectBotOwnSkillMounts,
  deleteBotSkillForBot,
  listBotSkillsForBot,
  listBotSkillsForSession,
  readBotSkillForBot,
  readBotSkillSourceForBot,
  saveBotSkillForSession,
  saveBotSkillSourceForBot,
} from '../botSkillService';
import { botSkillRootDir, withBotSkillWrite } from '../botSkillStore';

// 文件级 temp 根 + 每例独立子目录：保持完整用例隔离，消除 15 轮 per-test mkdtemp / rm -rf hook I/O。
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
  it('tells the model the skill only takes effect next session', async () => {
    const result = await saveBotSkillForSession(SAVE, depsFor('bot-1'));

    expect(result).toMatchObject({
      ok: true,
      created: true,
      // harness 的技能面在 spawn 时冻结 —— 不说清楚模型会转头去调一个还没挂上的技能。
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
    // The mounted core mirrors the preloaded one: orchestration plus the read_teammate_skill index.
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
    // 技能住在伙伴自己的家里,与 SOUL.md、config.json 同一个目录。
    expect(mounts.pluginRoot).toBe(path.join(userDataDir, 'bots', 'bot-1'));
    // plugin 根必须真的带清单,否则 Claude Code 不会把它当 local plugin 挂上。
    await expect(
      fs.stat(path.join(mounts.pluginRoot, '.claude-plugin', 'plugin.json')),
    ).resolves.toBeTruthy();
  });

  it('drops the skill from both the settings list and the mount set after a delete', async () => {
    await saveBotSkillForSession(SAVE, depsFor('bot-1'));

    expect(await deleteBotSkillForBot('bot-1', 'weekly-report', { userDataDir })).toBe(true);
    expect(await listBotSkillsForBot('bot-1', { userDataDir })).toEqual([]);
    expect((await collectBotOwnSkillMounts('bot-1', { userDataDir })).skills).toEqual([]);
  });

  it('mounts a V2 teammate\'s project Skills, never its old copies, and follows later project edits', async () => {
    // The V1 copy stays in the teammate's old folder after the upgrade.
    await saveBotSkillForSession({ ...SAVE, body: 'OLD COPY' }, { ...depsFor('bot-2'), readProjectMode: async () => false });
    const v2 = { ...depsFor('bot-2'), readProjectMode: async () => true };
    const projectSkills = path.join(userDataDir, 'bots', 'bot-2', 'workspace', '.agents', 'skills');
    await saveBotSkillForSession(SAVE, v2);

    const mounts = await collectBotOwnSkillMounts('bot-2', v2);
    // A Claude Code plugin root of the old folder would load `skills/` (the V1 copies).
    expect(mounts.pluginRoot).not.toBe(path.join(userDataDir, 'bots', 'bot-2'));
    const catalog = await fs.readFile(path.join(mounts.pluginRoot, 'catalog.jsonl'), 'utf8');
    expect(catalog).toContain(JSON.stringify(path.join(projectSkills, 'weekly-report', 'SKILL.md')).slice(1, -1));
    expect(catalog).not.toContain(JSON.stringify(path.join(userDataDir, 'bots', 'bot-2', 'skills')).slice(1, -1));

    // The teammate edits its own project directly, without the save tool.
    await fs.mkdir(path.join(projectSkills, 'standup'));
    await fs.writeFile(path.join(projectSkills, 'standup', 'SKILL.md'), '---\nname: standup\ndescription: Daily standup notes\n---\nSteps');
    const later = await fs.readFile(path.join((await collectBotOwnSkillMounts('bot-2', v2)).pluginRoot, 'catalog.jsonl'), 'utf8');
    expect(later).toContain(JSON.stringify(path.join(projectSkills, 'standup', 'SKILL.md')).slice(1, -1));

    // Updating a Skill through the save tool refreshes what the next turn mounts right away.
    await saveBotSkillForSession({ ...SAVE, description: 'Updated weekly report steps' }, v2);
    const updated = await fs.readFile(path.join((await collectBotOwnSkillMounts('bot-2', v2)).pluginRoot, 'catalog.jsonl'), 'utf8');
    expect(updated).toContain('Updated weekly report steps');
  });

  it('returns nothing to mount for a Bot that never learned anything', async () => {
    const mounts = await collectBotOwnSkillMounts('bot-fresh', { userDataDir });
    expect(mounts.skills).toEqual([]);
  });
});

// #11999 review (zqchris, 2026-12-01T23:28Z P1-3), unit tier through botSkillService/botSkillStore/botSkillFiles:
// a cancelled cloud companion restore must re-check assertCurrent after directory lookup, write-queue waits,
// and attachment downloads so a rebound replacement companion's SKILL.md, scripts, and folder are never overwritten or deleted.
describe('cloud companion write guard across botSkillService / botSkillStore / botSkillFiles', () => {
  it('aborts attachment apply after fetch when actor rebinds, preserving replacement file contents and directory', async () => {
    const skillDir = path.join(userDataDir, 'bots', 'bot-1', 'skills', 'deploy');
    await saveBotSkillSourceForBot('bot-1', 'deploy', '---\nname: deploy\ndescription: Deploy\n---\ninitial', { enabled: true }, { userDataDir });
    await fs.mkdir(path.join(skillDir, 'scripts'), { recursive: true });
    await fs.writeFile(path.join(skillDir, 'scripts', 'run.sh'), '#!/bin/sh\necho initial\n', 'utf8');

    const staleDownload = path.join(userDataDir, 'stale-download.sh');
    const staleBody = '#!/bin/sh\necho stale-old-actor\n';
    await fs.writeFile(staleDownload, staleBody, 'utf8');
    const staleSha = createHash('sha256').update(staleBody).digest('hex');

    let valid = true;
    const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
    let notifyFetchStarted!: () => void;
    const fetchStarted = new Promise<void>(resolve => { notifyFetchStarted = resolve; });
    let releaseFetch!: (downloadedPath: string) => void;

    const applying = applyBotSkillFilesForBot(
      'bot-1',
      'deploy',
      [{ path: 'scripts/run.sh', size: Buffer.byteLength(staleBody), sha256: staleSha, executable: true }],
      async () => {
        notifyFetchStarted();
        return new Promise<string>(resolve => { releaseFetch = resolve; });
      },
      { removeOthers: false, assertCurrent },
      { userDataDir },
    );
    await fetchStarted;

    // Replacement actor writes its own script and extra file while the old attachment download is in flight.
    await fs.writeFile(path.join(skillDir, 'scripts', 'run.sh'), '#!/bin/sh\necho replacement\n', 'utf8');
    await fs.mkdir(path.join(skillDir, 'notes'), { recursive: true });
    await fs.writeFile(path.join(skillDir, 'notes', 'keep.md'), 'replacement notes', 'utf8');
    valid = false;

    releaseFetch(staleDownload);
    await expect(applying).rejects.toThrow('COMPANION_CHANGED');
    expect(await fs.readFile(path.join(skillDir, 'scripts', 'run.sh'), 'utf8')).toBe('#!/bin/sh\necho replacement\n');
    expect(await fs.readFile(path.join(skillDir, 'notes', 'keep.md'), 'utf8')).toBe('replacement notes');
    expect((await fs.readdir(path.join(skillDir, 'scripts'))).filter(name => name.startsWith('.skill-'))).toEqual([]);
  });

  it('aborts queued saveBotSkillSourceForBot and deleteBotSkillForBot when actor rebinds before write queue runs', async () => {
    const replacementSource = '---\nname: deploy\ndescription: Replacement\n---\nreplacement body';
    await saveBotSkillSourceForBot('bot-1', 'deploy', replacementSource, { enabled: true }, { userDataDir });

    let releaseQueue!: () => void;
    let notifyQueueHeld!: () => void;
    const queueHeld = new Promise<void>(resolve => { notifyQueueHeld = resolve; });
    const root = botSkillRootDir(userDataDir, 'bot-1');
    const blocker = withBotSkillWrite(root, async () => {
      notifyQueueHeld();
      await new Promise<void>(resolve => { releaseQueue = resolve; });
    });
    await queueHeld;

    let valid = true;
    const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
    const staleSave = saveBotSkillSourceForBot(
      'bot-1',
      'deploy',
      '---\nname: deploy\ndescription: Stale\n---\nstale overwrite',
      { enabled: true, assertCurrent },
      { userDataDir },
    );
    const staleDelete = deleteBotSkillForBot('bot-1', 'deploy', { userDataDir, assertCurrent });

    // Wait a tick so both calls pass skillHomeOf and enter the store write queue.
    for (let i = 0; i < 4; i += 1) await new Promise(resolve => setImmediate(resolve));
    valid = false;
    releaseQueue();
    await blocker;

    await expect(staleSave).rejects.toThrow('COMPANION_CHANGED');
    await expect(staleDelete).rejects.toThrow('COMPANION_CHANGED');
    expect(await readBotSkillSourceForBot('bot-1', 'deploy', { userDataDir })).toBe(replacementSource);
  });
});

import { createHash } from 'node:crypto';
import fsSync, { constants, promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  applyBotSkillFiles,
  listBotSkillFiles,
  BOT_SKILL_MAX_BODY_BYTES,
  BotSkillStoreError,
  botSkillRootDir,
  botSkillsDir,
  deleteBotSkill,
  listBotSkills,
  importBotSkillFiles,
  normalizeBotSkillSlug,
  parseBotSkillFile,
  patchCustomBotSkillSource,
  readBotSkill,
  readBotSkillSource,
  readCompatibleBotSkillSource,
  listBotSkillSources,
  renderBotSkillFile,
  saveBotSkill,
  saveBotSkillSource,
  seedBotSkillIfMissing,
  setBotSkillEnabled,
} from '../botSkillStore';
import { cachedBotSkillRuntime } from '../botSkillRuntimeCache';

const ORIGINAL_PLATFORM_DESCRIPTOR = Object.getOwnPropertyDescriptor(process, 'platform')!;

let userDataDir = '';

beforeEach(async () => {
  userDataDir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-bot-skills-'));
});

afterEach(async () => {
  Object.defineProperty(process, 'platform', ORIGINAL_PLATFORM_DESCRIPTOR);
  vi.useRealTimers();
  vi.restoreAllMocks();
  await fs.rm(userDataDir, { recursive: true, force: true });
});

const SAMPLE = {
  name: 'weekly-report',
  description: 'How I put together the weekly report',
  body: '1. Pull the merged PRs\n2. Group by author\n3. Write it in plain language',
};

describe('normalizeBotSkillSlug', () => {
  it('turns a human name into a directory-safe slug', () => {
    expect(normalizeBotSkillSlug('Weekly Report Shape')).toBe('weekly-report-shape');
    expect(normalizeBotSkillSlug('  PR review__flow  ')).toBe('pr-review-flow');
  });

  it('refuses a name that leaves nothing usable instead of inventing one', () => {
    expect(normalizeBotSkillSlug('周报怎么写')).toBeNull();
    expect(normalizeBotSkillSlug('---')).toBeNull();
    expect(normalizeBotSkillSlug('')).toBeNull();
  });
});

describe('SKILL.md frontmatter', () => {
  it('round-trips name / description / updatedAt / body', () => {
    const source = renderBotSkillFile({
      slug: 'quoted-name',
      name: 'a "quoted" name',
      description: 'line one\nline two',
      updatedAt: '2026-08-19T00:00:00.000Z',
      body: 'do the thing',
    });
    const parsed = parseBotSkillFile(source);
    expect(parsed.name).toBe('a "quoted" name');
    expect(parsed.description).toBe('line one line two');
    expect(parsed.updatedAt).toBe('2026-08-19T00:00:00.000Z');
    expect(parsed.body).toBe('do the thing');
    expect(source).toContain('name: "quoted-name"');
    expect(source).toContain('metadata:');
    expect(source).not.toContain('\nupdatedAt:');
  });

  it('migrates Cindy\'s legacy top-level metadata without changing the body', async () => {
    const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'weekly-report');
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(
      filePath,
      [
        '---',
        'name: "周报"',
        'description: "整理本周进展时使用。"',
        'updatedAt: "2026-08-19T00:00:00.000Z"',
        '---',
        '',
        '# 用户改过的正文',
        '',
      ].join('\n'),
    );

    const record = await readBotSkill(userDataDir, 'bot-1', 'weekly-report');

    expect(record).toMatchObject({ name: '周报', body: '# 用户改过的正文' });
    const migrated = await fs.readFile(filePath, 'utf8');
    expect(migrated).toContain('name: "weekly-report"');
    expect(migrated).toContain('displayName: "周报"');
    expect(migrated).not.toContain('\nupdatedAt:');
  });

  it('still yields a body for a hand-written file without frontmatter', () => {
    const parsed = parseBotSkillFile('just some steps\n');
    expect(parsed.name).toBe('');
    expect(parsed.body).toBe('just some steps');
  });
});

describe('saveBotSkill — 形成', () => {
  it('writes a real SKILL.md under the per-bot skills dir', async () => {
    const { record, created } = await saveBotSkill(userDataDir, 'bot-1', SAMPLE);

    expect(created).toBe(true);
    expect(record.slug).toBe('weekly-report');
    expect(record.dirPath).toBe(path.join(botSkillsDir(userDataDir, 'bot-1'), 'weekly-report'));
    const onDisk = await fs.readFile(record.filePath, 'utf8');
    expect(onDisk).toContain('name: "weekly-report"');
    expect(onDisk).toContain('Pull the merged PRs');
  });

  it('lays the root out as a Claude Code local plugin so CC can mount it', async () => {
    await saveBotSkill(userDataDir, 'bot-1', SAMPLE);

    const manifest = JSON.parse(
      await fs.readFile(
        path.join(botSkillRootDir(userDataDir, 'bot-1'), '.claude-plugin', 'plugin.json'),
        'utf8',
      ),
    ) as { name: string };
    expect(manifest.name).toBe('cindy-bot-bot-1');
  });

  it('updates in place on the same slug and refreshes updatedAt', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
    const second = await saveBotSkill(userDataDir, 'bot-1', {
      ...SAMPLE,
      body: 'now with a step 4',
      now: 1_800_000_000_000,
    });

    expect(first.created).toBe(true);
    expect(second.created).toBe(false);
    expect(second.record.updatedAt).not.toBe(first.record.updatedAt);
    expect((await listBotSkills(userDataDir, 'bot-1')).length).toBe(1);
    expect((await readBotSkill(userDataDir, 'bot-1', 'weekly-report'))?.body).toBe(
      'now with a step 4',
    );
  });

  it('rejects an empty field, an oversize body and an unusable name', async () => {
    await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: '  ' })).rejects.toThrow(
      BotSkillStoreError,
    );
    await expect(
      saveBotSkill(userDataDir, 'bot-1', {
        ...SAMPLE,
        body: 'x'.repeat(BOT_SKILL_MAX_BODY_BYTES + 1),
      }),
    ).rejects.toMatchObject({ errorCode: 'SKILL_BODY_TOO_LARGE' });
    await expect(
      saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, name: '周报怎么写' }),
    ).rejects.toMatchObject({ errorCode: 'SKILL_NAME_UNUSABLE' });
  });

  it('preserves more than 142 skills and allows continued learning', async () => {
    const testUserDataDir = userDataDir;
    for (let index = 0; index < 142 - 1; index += 1) {
      const slug = `skill-${index}`;
      const skillDir = path.join(botSkillsDir(testUserDataDir, 'bot-1'), slug);
      await fs.mkdir(skillDir, { recursive: true });
      await fs.writeFile(path.join(skillDir, 'SKILL.md'), renderBotSkillFile({
        ...SAMPLE,
        slug,
        name: slug,
        updatedAt: '2026-08-19T00:00:00.000Z',
      }));
    }
    const lastSkill = { ...SAMPLE, name: `skill-${142 - 1}` };
    expect((await saveBotSkill(testUserDataDir, 'bot-1', lastSkill)).created).toBe(true);
    await expect(
      saveBotSkill(testUserDataDir, 'bot-1', { ...SAMPLE, name: 'one-too-many' }),
    ).resolves.toMatchObject({ created: true });
    expect((await saveBotSkill(testUserDataDir, 'bot-1', lastSkill)).created).toBe(false);
    expect(await listBotSkills(testUserDataDir, 'bot-1')).toHaveLength(143);
  });

  it('never lets a slug escape the per-bot skills dir', async () => {
    const { record } = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, slug: '../../evil' });
    expect(record.slug).toBe('evil');
    expect(record.dirPath).toBe(path.join(botSkillsDir(userDataDir, 'bot-1'), 'evil'));
    await expect(readBotSkill(userDataDir, 'bot-1', '../../../etc')).rejects.toBeInstanceOf(
      BotSkillStoreError,
    );
    await expect(deleteBotSkill(userDataDir, 'bot-1', '..')).rejects.toBeInstanceOf(
      BotSkillStoreError,
    );
    await expect(
      deleteBotSkill(userDataDir, 'bot-1', path.join('nested', 'deep')),
    ).rejects.toBeInstanceOf(BotSkillStoreError);
  });
});

describe('seedBotSkillIfMissing — 内置模板安装', () => {
  const seed = {
    name: '决策与审批',
    description: '处理重要工作审批时使用。',
    body: '先给结论，再写理由、风险和下一步。',
    slug: 'executive-decision-review',
    now: 1_700_000_000_000,
  };

  it('writes a real skill once and preserves later user edits', async () => {
    const first = await seedBotSkillIfMissing(userDataDir, 'bot-dash', seed);
    expect(first.created).toBe(true);

    await saveBotSkill(userDataDir, 'bot-dash', {
      ...seed,
      body: '这是用户改过的审批方法。',
      now: 1_800_000_000_000,
    });
    const second = await seedBotSkillIfMissing(userDataDir, 'bot-dash', {
      ...seed,
      body: '新版内置内容也不应覆盖用户。',
    });

    expect(second.created).toBe(false);
    expect(second.record.body).toBe('这是用户改过的审批方法。');
  });

  it('is atomic when two creation paths seed the same skill together', async () => {
    const results = await Promise.all([
      seedBotSkillIfMissing(userDataDir, 'bot-dash', seed),
      seedBotSkillIfMissing(userDataDir, 'bot-dash', seed),
    ]);

    expect(results.filter((result) => result.created)).toHaveLength(1);
    expect(await readBotSkill(userDataDir, 'bot-dash', seed.slug)).toMatchObject({
      name: seed.name,
      body: seed.body,
    });
  });
});

describe('listBotSkills / deleteBotSkill — 取与删', () => {
  it('returns an empty list before the Bot ever learned anything', async () => {
    expect(await listBotSkills(userDataDir, 'bot-1')).toEqual([]);
  });

  it('distinguishes failed metadata reads from missing skill files during config sync', async () => {
    await saveBotSkill(userDataDir, 'bot-1', SAMPLE);
    const dir = botSkillsDir(userDataDir, 'bot-1');
    await fs.mkdir(path.join(dir, 'without-manifest'));
    const unreadable = new Set<string>();
    const stat = vi.spyOn(fs, 'lstat').mockRejectedValueOnce(Object.assign(new Error('denied'), { code: 'EACCES' }));
    try {
      const skills = await listBotSkills(userDataDir, 'bot-1', true, true, { projectMode: false }, unreadable);
      expect(skills).toEqual([]);
      expect([...unreadable]).toEqual(['weekly-report']);
    } finally { stat.mockRestore(); }
    unreadable.clear();
    await listBotSkills(userDataDir, 'bot-1', true, true, { projectMode: false }, unreadable);
    expect(unreadable.size).toBe(0);
  });

  it('lists metadata without reading bodies, sorted by name', async () => {
    await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, name: 'zeta-flow' });
    await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, name: 'alpha-flow' });

    const skills = await listBotSkills(userDataDir, 'bot-1');
    expect(skills.map((item) => item.name)).toEqual(['alpha-flow', 'zeta-flow']);
    expect(skills[0]).not.toHaveProperty('body');
    expect(skills[0].description).toBe(SAMPLE.description);
  });

  it('deletes one skill and reports a repeated delete as a no-op', async () => {
    await saveBotSkill(userDataDir, 'bot-1', SAMPLE);

    expect(await deleteBotSkill(userDataDir, 'bot-1', 'weekly-report')).toBe(true);
    expect(await deleteBotSkill(userDataDir, 'bot-1', 'weekly-report')).toBe(false);
    expect(await listBotSkills(userDataDir, 'bot-1')).toEqual([]);
  });
});

describe('隔离 — 一个伙伴的技能不进另一个伙伴的目录', () => {
  it('keeps each Bot inside its own directory', async () => {
    await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, name: 'mine' });
    await saveBotSkill(userDataDir, 'bot-2', { ...SAMPLE, name: 'theirs' });

    expect((await listBotSkills(userDataDir, 'bot-1')).map((item) => item.name)).toEqual(['mine']);
    expect((await listBotSkills(userDataDir, 'bot-2')).map((item) => item.name)).toEqual([
      'theirs',
    ]);
    expect(botSkillRootDir(userDataDir, 'bot-1')).not.toBe(botSkillRootDir(userDataDir, 'bot-2'));
  });

  it('sanitises a botId that would otherwise walk out of the bot home', async () => {
    const root = botSkillRootDir(userDataDir, '../escape');
    expect(path.relative(path.join(userDataDir, 'bots'), root)).toBe('-escape');
  });
});

it('imports real skill resources and preserves a user edit when the import is retried', async () => {
  const files = [
    { name: 'SKILL.md', bytes: Buffer.from('---\nname: imported\ndescription: A source skill\n---\nRun scripts/report.sh'), executable: false },
    { name: 'scripts/report.sh', bytes: Buffer.from('#!/bin/sh\ncat ../templates/report.txt'), executable: true },
    { name: 'templates/report.txt', bytes: Buffer.from('Source template'), executable: false },
  ];
  await importBotSkillFiles(userDataDir, 'bot-1', 'imported', files, () => {});
  await importBotSkillFiles(userDataDir, 'bot-1', 'imported', files, () => {});
  expect((await listBotSkills(userDataDir, 'bot-1')).map(row => row.slug)).toEqual(['imported']);
  const folder = path.join(botSkillsDir(userDataDir, 'bot-1'), 'imported');
  expect(await fs.readFile(path.join(folder, 'scripts/report.sh'))).toEqual(files[1]!.bytes);
  if (process.platform !== 'win32') expect((await fs.stat(path.join(folder, 'scripts/report.sh'))).mode & 0o100).toBe(0o100);
  await fs.writeFile(path.join(folder, 'templates/report.txt'), 'User changed it');
  await expect(importBotSkillFiles(userDataDir, 'bot-1', 'imported', files, () => {})).rejects.toThrow('Imported skill was edited');
  expect(await fs.readFile(path.join(folder, 'templates/report.txt'), 'utf8')).toBe('User changed it');
});

it('retains a disabled imported skill without mounting or re-enabling it when edited', async () => {
  await importBotSkillFiles(userDataDir, 'bot-1', 'disabled', [{ name: 'SKILL.md', bytes: Buffer.from('# Original'), executable: false }], () => {}, false);
  expect(await listBotSkills(userDataDir, 'bot-1', false)).toEqual([]);
  expect(await listBotSkills(userDataDir, 'bot-1')).toMatchObject([{ slug: 'disabled', enabled: false }]);
  const updated = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, slug: 'disabled' });
  expect(updated.record.enabled).toBe(false);
  expect(await listBotSkills(userDataDir, 'bot-1', false)).toEqual([]);
  expect(await deleteBotSkill(userDataDir, 'bot-1', 'disabled')).toBe(true);
  expect(await listBotSkills(userDataDir, 'bot-1')).toEqual([]);
});

it.each([false, true])('preserves the other skill when an import collides across enabled stores (%s)', async enabled => {
  const files = [{ name: 'SKILL.md', bytes: Buffer.from('# Existing'), executable: false }];
  await importBotSkillFiles(userDataDir, 'bot-1', 'report', files, () => {}, enabled);
  await expect(importBotSkillFiles(userDataDir, 'bot-1', 'report', [{ ...files[0]!, bytes: Buffer.from('# Different') }], () => {}, !enabled)).rejects.toThrow('conflicts with an existing skill');
  expect(await listBotSkills(userDataDir, 'bot-1')).toHaveLength(1);
  expect((await readBotSkill(userDataDir, 'bot-1', 'report'))?.body).toBe('# Existing');
});

it('deletes only the read/edit target if older data contains duplicate enabled and disabled slugs', async () => {
  await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, slug: 'report' });
  const disabled = path.join(botSkillRootDir(userDataDir, 'bot-1'), 'disabled-skills', 'report');
  await fs.mkdir(disabled, { recursive: true });
  await fs.writeFile(path.join(disabled, 'SKILL.md'), '# Retain disabled copy');
  expect(await deleteBotSkill(userDataDir, 'bot-1', 'report')).toBe(true);
  expect(await fs.readFile(path.join(disabled, 'SKILL.md'), 'utf8')).toBe('# Retain disabled copy');
  expect(await readBotSkill(userDataDir, 'bot-1', 'report')).toMatchObject({ enabled: false, body: '# Retain disabled copy' });
});

it('preserves native interpreter links across save/retry and rejects a changed alias', async ctx => {
  const runtime = path.join(userDataDir, 'runtime-python');
  await fs.writeFile(runtime, 'fixture-runtime');
  const probe = path.join(userDataDir, 'link-probe');
  try { await fs.symlink(runtime, probe, 'file'); }
  catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { ctx.skip(); return; } throw error; }
  await fs.unlink(probe);
  const interpreterName = `.venv/${process.platform === 'win32' ? 'Scripts' : 'bin'}/python`;
  const files = [
    { name: 'SKILL.md', bytes: Buffer.from('# Imported'), executable: false },
    { name: interpreterName, bytes: Buffer.from('fixture-runtime'), executable: true, interpreterLink: runtime },
  ];
  await importBotSkillFiles(userDataDir, 'bot', 'native', files, () => {});
  const alias = path.join(botSkillsDir(userDataDir, 'bot'), 'native', interpreterName);
  expect(await fs.readlink(alias)).toBe(runtime);
  await importBotSkillFiles(userDataDir, 'bot', 'native', files, () => {});
  await fs.unlink(alias); await fs.symlink(path.join(userDataDir, 'other-python'), alias, 'file');
  await expect(importBotSkillFiles(userDataDir, 'bot', 'native', files, () => {})).rejects.toThrow('Imported interpreter was edited');
  expect(await fs.readFile(runtime, 'utf8')).toBe('fixture-runtime');
  await expect(importBotSkillFiles(userDataDir, 'bot', 'unsafe', [{ ...files[0]!, interpreterLink: runtime }], () => {})).rejects.toThrow('Invalid imported interpreter');
});


it('preserves a foreground edit when background learning uses an older snapshot', async () => {
  const initial = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: Date.parse('2026-09-01T00:00:00.000Z') });
  const results = await Promise.allSettled([
    saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'Human corrected workflow', now: Date.parse('2026-09-02T00:00:00.000Z') }),
    saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'Outdated background proposal', expectedUpdatedAt: initial.record.updatedAt }),
  ]);
  expect(results.map(result => result.status)).toEqual(['fulfilled', 'rejected']);
  expect((await readBotSkill(userDataDir, 'bot-1', 'weekly-report'))?.body).toBe('Human corrected workflow');
  await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, expectedUpdatedAt: null })).rejects.toThrow('Skill changed during review');
});

describe('verbatim SKILL.md (cloud companions)', () => {
  it.each([
    { label: 'boundary', body: 'x'.repeat(BOT_SKILL_MAX_BODY_BYTES), accepted: true },
    { label: 'Windows newlines', body: 'x\r\n'.repeat(26_000) + 'x', accepted: true },
    { label: 'oversized', body: 'x'.repeat(BOT_SKILL_MAX_BODY_BYTES + 1), accepted: false },
    { label: 'multibyte', body: '界'.repeat(Math.ceil(BOT_SKILL_MAX_BODY_BYTES / 3)), accepted: false },
  ])('keeps the custom skill edit limit ($label)', ({ body, accepted }) => {
    const source = '---\nname: brew\ndescription: Brew\nlicense: MIT\n---\n\nsteps\n';
    const edit = () => patchCustomBotSkillSource(source, { name: 'brew', description: 'Brew', body, updatedAt: '2026-11-23' });
    if (accepted) expect(parseBotSkillFile(edit()!).body).toBe(body.replace(/\r\n/g, '\n'));
    else expect(edit).toThrow(expect.objectContaining({ errorCode: 'SKILL_BODY_TOO_LARGE' }));
  });

  it('round-trips native frontmatter the settings model does not know', async () => {
    const source = '---\nname: brew\ndescription: Brew tea\nallowed-tools: Bash(git:*)\ndisable-model-invocation: true\nmetadata:\n  displayName: Brew\n---\n\nsteps\n';
    await saveBotSkillSource(userDataDir, 'bot_a', 'brew', source);
    expect(await readBotSkillSource(userDataDir, 'bot_a', 'brew')).toBe(source);
    expect((await readBotSkill(userDataDir, 'bot_a', 'brew'))?.body).toBe('steps');
    expect(await readBotSkillSource(userDataDir, 'bot_a', 'missing')).toBeNull();
    await expect(saveBotSkillSource(userDataDir, 'bot_a', '../x', source)).rejects.toBeInstanceOf(BotSkillStoreError);
    const large = `---\nname: big\n---\n${'x'.repeat(BOT_SKILL_MAX_BODY_BYTES + 1)}`;
    await saveBotSkillSource(userDataDir, 'bot_a', 'big', large);
    expect(await readBotSkillSource(userDataDir, 'bot_a', 'big')).toBe(large);
  });

  it('applies the requested enabled state, moving the whole skill folder', async () => {
    const source = '---\nname: brew\ndescription: Brew\n---\n\nsteps\n';
    await saveBotSkillSource(userDataDir, 'bot_c', 'brew', source);
    await fs.writeFile(path.join(botSkillsDir(userDataDir, 'bot_c'), 'brew', 'helper.sh'), 'echo hi');
    await saveBotSkillSource(userDataDir, 'bot_c', 'brew', source, { enabled: false });
    expect((await readBotSkill(userDataDir, 'bot_c', 'brew'))?.enabled).toBe(false);
    expect(await listBotSkillSources(userDataDir, 'bot_c')).toEqual([{ slug: 'brew', source, enabled: false }]);
    await saveBotSkillSource(userDataDir, 'bot_c', 'brew', source, { enabled: true });
    expect((await readBotSkill(userDataDir, 'bot_c', 'brew'))?.enabled).toBeUndefined();
    expect(await fs.readFile(path.join(botSkillsDir(userDataDir, 'bot_c'), 'brew', 'helper.sh'), 'utf8')).toBe('echo hi');
  });

  it('turns a skill off and on by moving it, and refuses a skill that no longer exists', async () => {
    const source = '---\nname: brew\ndescription: Brew\nlicense: MIT\n---\n\nsteps\n';
    await saveBotSkillSource(userDataDir, 'bot_d', 'brew', source);
    await setBotSkillEnabled(userDataDir, 'bot_d', 'brew', false);
    expect(await listBotSkillSources(userDataDir, 'bot_d')).toEqual([{ slug: 'brew', source, enabled: false }]);
    await setBotSkillEnabled(userDataDir, 'bot_d', 'brew', true);
    expect(await listBotSkillSources(userDataDir, 'bot_d')).toEqual([{ slug: 'brew', source, enabled: true }]);
    await deleteBotSkill(userDataDir, 'bot_d', 'brew');
    await expect(setBotSkillEnabled(userDataDir, 'bot_d', 'brew', false)).rejects.toMatchObject({ errorCode: 'NOT_FOUND' });
    expect(await listBotSkillSources(userDataDir, 'bot_d')).toEqual([]);
  });

  it('patches an imported skill in place and refuses a save based on an older read', async () => {
    const own = '---\nname: brew\ndescription: Old\nallowed-tools:\n  - Bash\nmetadata:\n  author: me\n---\n\nold steps\n';
    const edit = { name: 'Brew tea', description: 'New "tea"', body: 'new steps', updatedAt: '2026-11-01T00:00:00.000Z' };
    const patched = patchCustomBotSkillSource(own, edit)!;
    expect(patched).toBe('---\nname: brew\ndescription: "New \\"tea\\""\nallowed-tools:\n  - Bash\nmetadata:\n  author: me\n  displayName: "Brew tea"\n  updatedAt: "2026-11-01T00:00:00.000Z"\n---\n\nnew steps\n');
    expect(parseBotSkillFile(patched)).toMatchObject({ name: 'Brew tea', description: 'New "tea"', updatedAt: edit.updatedAt });
    expect(patchCustomBotSkillSource(renderBotSkillFile({ slug: 'brew', name: 'Brew', description: 'd', updatedAt: 'now', body: 'b' }),
      { ...edit, description: 'x', body: 'y' })).toBeNull();
    const block = '---\nname: brew\ndescription: >\n  Long\nlicense: MIT\n---\n\nsteps\n';
    expect(() => patchCustomBotSkillSource(block, { ...edit, description: 'Other' })).toThrow(BotSkillStoreError);

    await saveBotSkillSource(userDataDir, 'bot_e', 'brew', own);
    await saveBotSkillSource(userDataDir, 'bot_e', 'brew', patched, { expectedUpdatedAt: '' });
    await expect(saveBotSkillSource(userDataDir, 'bot_e', 'brew', own, { expectedUpdatedAt: '' })).rejects.toThrow('Skill changed during review');
    expect(await readBotSkillSource(userDataDir, 'bot_e', 'brew')).toBe(patched);
  });
});

describe('strict skill reads (cloud companions)', () => {
  it.skipIf(process.platform === 'win32')('lists every skill source, empty without a folder, and fails instead of hiding an unreadable one', async () => {
    expect(await listBotSkillSources(userDataDir, 'bot_b')).toEqual([]);
    const source = '---\nname: brew\ndescription: Brew\n---\n\nsteps\n';
    await saveBotSkillSource(userDataDir, 'bot_b', 'brew', source);
    expect(await listBotSkillSources(userDataDir, 'bot_b')).toEqual([{ slug: 'brew', source, enabled: true }]);
    const dir = botSkillsDir(userDataDir, 'bot_b');
    await fs.chmod(dir, 0o000);
    try {
      await expect(listBotSkillSources(userDataDir, 'bot_b')).rejects.toMatchObject({ code: 'EACCES' });
      await expect(readBotSkillSource(userDataDir, 'bot_b', 'brew')).rejects.toMatchObject({ code: 'EACCES' });
      expect(await listBotSkills(userDataDir, 'bot_b')).toEqual([]);
    } finally {
      await fs.chmod(dir, 0o700);
    }
  });
});

describe('skill files for cloud companions', () => {
  const skillDir = () => path.join(botSkillsDir(userDataDir, 'bot_a'), 'brew');
  const write = async (relative: string, content: string, mode = 0o644) => {
    const file = path.join(skillDir(), relative);
    await fs.mkdir(path.dirname(file), { recursive: true });
    await fs.writeFile(file, content);
    await fs.chmod(file, mode);
  };
  const source = async (content: string) => {
    const file = path.join(userDataDir, `download-${createHash('sha256').update(content).digest('hex')}`);
    await fs.writeFile(file, content);
    return file;
  };
  const sha = (content: string) => createHash('sha256').update(content).digest('hex');
  const entry = (relative: string, content: string, executable = false) =>
    ({ path: relative, size: content.length, sha256: sha(content), ...(executable ? { executable: true as const } : {}) });

  beforeEach(async () => { await saveBotSkillSource(userDataDir, 'bot_a', 'brew', '---\nname: "brew"\n---\n\nsteps\n'); });

  it('lists what belongs to the skill, leaving hidden files, dependencies and keys behind', async () => {
    await write('scripts/run.sh', '#!/bin/sh\n', 0o755);
    await write('references/a.md', 'a');
    await write('.env', 'TOKEN=1');
    await write('node_modules/x/index.js', 'x');
    await write('deploy.pem', 'secret');
    await write('Skill.MD', 'another spelling of the entry file');
    await fs.symlink('/etc/hosts', path.join(skillDir(), 'link'));
    const files = await listBotSkillFiles(userDataDir, 'bot_a', 'brew', true);
    expect(files.map(file => file.path)).toEqual(['references/a.md', 'scripts/run.sh']);
    expect(files[1]).toMatchObject({ sha256: sha('#!/bin/sh\n'), executable: true });
    expect(files[0]?.executable).toBeUndefined();
  });

  it('restores files with their executable bit and removes the ones the home no longer has', async () => {
    await write('old.md', 'old');
    await write('.env', 'TOKEN=1');
    const content = '#!/bin/sh\n';
    await applyBotSkillFiles(userDataDir, 'bot_a', 'brew', [entry('scripts/run.sh', content, true)], async () => source(content), { removeOthers: true });
    const restored = path.join(skillDir(), 'scripts/run.sh');
    expect(await fs.readFile(restored, 'utf8')).toBe(content);
    if (process.platform !== 'win32') expect((await fs.stat(restored)).mode & 0o111).not.toBe(0);
    await expect(fs.access(path.join(skillDir(), 'old.md'))).rejects.toThrow();
    expect(await fs.readFile(path.join(skillDir(), '.env'), 'utf8')).toBe('TOKEN=1');
    expect(await readBotSkillSource(userDataDir, 'bot_a', 'brew')).toContain('steps');
  });

  it('keeps the local copy when a file is gone for good, its bytes are wrong, or the list is incomplete', async () => {
    await write('a.md', 'local a');
    await write('b.md', 'local b');
    await write('c.md', 'local c');
    expect(await applyBotSkillFiles(userDataDir, 'bot_a', 'brew', [entry('a.md', 'cloud a'), entry('b.md', 'cloud b')],
      async file => (file.path === 'a.md' ? null : source('tampered')), { removeOthers: false })).toEqual(['a.md', 'b.md']);
    expect(await fs.readFile(path.join(skillDir(), 'a.md'), 'utf8')).toBe('local a');
    expect(await fs.readFile(path.join(skillDir(), 'b.md'), 'utf8')).toBe('local b');
    expect(await fs.readFile(path.join(skillDir(), 'c.md'), 'utf8')).toBe('local c');
  });

  it('creates an empty file without fetching it, and keeps what the list says exists elsewhere', async () => {
    await write('big.bin', 'never reached the cloud');
    await write('stale.md', 'removed at the home');
    const fetch = vi.fn(async () => null);
    await applyBotSkillFiles(userDataDir, 'bot_a', 'brew', [entry('pkg/__init__.py', '')], fetch, { removeOthers: true, keep: ['big.bin'] });
    expect(fetch).not.toHaveBeenCalled();
    expect(await fs.readFile(path.join(skillDir(), 'pkg/__init__.py'), 'utf8')).toBe('');
    expect(await fs.readFile(path.join(skillDir(), 'big.bin'), 'utf8')).toBe('never reached the cloud');
    await expect(fs.access(path.join(skillDir(), 'stale.md'))).rejects.toThrow();
  });

  it('replaces an empty folder with the file, and does not stall on one that holds something', async () => {
    await fs.mkdir(path.join(skillDir(), 'data'));
    await write('kept/.env', 'TOKEN=1');
    const fetch = async (file: { sha256: string }) => source(file.sha256 === sha('d') ? 'd' : 'k');
    expect(await applyBotSkillFiles(userDataDir, 'bot_a', 'brew', [entry('data', 'd'), entry('kept', 'k')], fetch, { removeOthers: true })).toEqual(['kept']);
    expect(await fs.readFile(path.join(skillDir(), 'data'), 'utf8')).toBe('d');
    expect(await fs.readFile(path.join(skillDir(), 'kept/.env'), 'utf8')).toBe('TOKEN=1');
  });

  it('restores a file whose name is as long as the disk allows', async () => {
    const name = `${'n'.repeat(250)}.md`;
    expect(await applyBotSkillFiles(userDataDir, 'bot_a', 'brew', [entry(name, '')], async () => null, { removeOthers: false })).toEqual([]);
    expect(await fs.readFile(path.join(skillDir(), name), 'utf8')).toBe('');
  });

  it('never writes outside the skill folder', async () => {
    const outside = await fs.mkdtemp(path.join(userDataDir, 'outside-'));
    await fs.symlink(outside, path.join(skillDir(), 'linked'));
    const fetch = async () => source('x');
    for (const unsafe of ['../escape.md', '/abs.md', 'a\\b.md', '.hidden/a.md', 'SKILL.md', 'Skill.MD', 'node_modules/a.js']) {
      await applyBotSkillFiles(userDataDir, 'bot_a', 'brew', [entry(unsafe, 'x')], fetch, { removeOthers: false });
    }
    expect(await applyBotSkillFiles(userDataDir, 'bot_a', 'brew', [entry('linked/a.md', 'x')], fetch, { removeOthers: false })).toEqual(['linked/a.md']);
    expect(await fs.readdir(outside)).toEqual([]);
    await expect(fs.access(path.join(botSkillsDir(userDataDir, 'bot_a'), 'escape.md'))).rejects.toThrow();
    expect(await readBotSkillSource(userDataDir, 'bot_a', 'brew')).toContain('steps');
  });
});

describe('atomic SKILL.md writes and failure recovery', () => {
  const LEGACY_SOURCE = [
    '---',
    'name: "Legacy Skill"',
    'description: "Legacy description"',
    'updatedAt: "2026-08-19T00:00:00.000Z"',
    '---',
    '',
    'keep legacy body intact',
    '',
  ].join('\n');

  const CURRENT_SOURCE = [
    '---',
    'name: "demo"',
    'description: "Demo"',
    '---',
    '',
    'initial body',
    '',
  ].join('\n');

  const mockPlatform = (value: NodeJS.Platform) => {
    Object.defineProperty(process, 'platform', {
      value,
      configurable: true,
      enumerable: true,
      writable: false,
    });
  };

  const listTempFiles = async (dir: string) =>
    (await fs.readdir(dir).catch(() => [])).filter(name => name.endsWith('.tmp'));

  const isCaseInsensitiveFs = async (dir: string): Promise<boolean> => {
    const upper = path.join(dir, 'CaseProbe.tmp');
    const lower = path.join(dir, 'caseprobe.tmp');
    await fs.writeFile(upper, 'ok', 'utf8');
    try {
      const a = await fs.lstat(upper, { bigint: true });
      const b = await fs.lstat(lower, { bigint: true }).catch(() => null);
      return b !== null && a.dev === b.dev && a.ino === b.ino;
    } finally {
      await fs.rm(upper, { force: true });
    }
  };

  const injectPartialWriteEnospc = (alsoFailClose = false) => {
    const realWriteFile = fs.writeFile.bind(fs);
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'writeFile').mockImplementation(async (target, data, options) => {
      const targetPath = String(target);
      if (targetPath.endsWith('SKILL.md') || targetPath.endsWith('.tmp')) {
        await realWriteFile(target, '', options);
        throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
      }
      return realWriteFile(target, data, options);
    });
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      const targetPath = String(target);
      const numericFlags = typeof flags === 'number' ? flags : 0;
      if (targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
        const realHandleWrite = handle.writeFile.bind(handle);
        const realClose = handle.close.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementation(async () => {
          await realHandleWrite('partial', 'utf8');
          throw Object.assign(new Error('no space left on device'), { code: 'ENOSPC' });
        });
        if (alsoFailClose) {
          vi.spyOn(handle, 'close').mockImplementation(async () => {
            await realClose();
            throw Object.assign(new Error('close failed'), { code: 'EIO' });
          });
        }
      }
      return handle;
    });
  };

  const injectRenameSyncFailure = (
    code: 'EPERM' | 'EBUSY' | 'EACCES' | 'EXDEV',
    match: (to: string) => boolean = to => to.endsWith('SKILL.md'),
  ) => {
    const realRenameSync = fsSync.renameSync.bind(fsSync);
    return vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      if (match(String(to))) {
        throw Object.assign(new Error(`rename ${code} '${String(to)}'`), { code });
      }
      return realRenameSync(from, to);
    });
  };

  it.each(['saveBotSkill', 'saveBotSkillSource', 'readCompatibleBotSkillSource'] as const)(
    'preserves SKILL.md byte-for-byte and removes temp files on ENOSPC (%s)',
    async entry => {
      let filePath = '';
      let before: Buffer;
      if (entry === 'readCompatibleBotSkillSource') {
        const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy');
        await fs.mkdir(skillDir, { recursive: true });
        filePath = path.join(skillDir, 'SKILL.md');
        await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');
        before = await fs.readFile(filePath);
      } else if (entry === 'saveBotSkillSource') {
        const initial = '---\nname: "brew"\ndescription: "Brew"\n---\n\noriginal steps\n';
        await saveBotSkillSource(userDataDir, 'bot-1', 'brew', initial);
        filePath = path.join(botSkillsDir(userDataDir, 'bot-1'), 'brew', 'SKILL.md');
        before = await fs.readFile(filePath);
      } else {
        const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
        filePath = first.record.filePath;
        before = await fs.readFile(filePath);
      }
      injectPartialWriteEnospc(entry === 'saveBotSkill');
      if (entry === 'readCompatibleBotSkillSource') {
        await expect(readCompatibleBotSkillSource(filePath, 'legacy')).rejects.toMatchObject({ code: 'ENOSPC' });
      } else if (entry === 'saveBotSkillSource') {
        await expect(saveBotSkillSource(userDataDir, 'bot-1', 'brew', '---\nname: "brew"\n---\n\nnew\n'))
          .rejects.toMatchObject({ code: 'ENOSPC' });
      } else {
        await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'updated body', now: 1_800_000_000_000 }))
          .rejects.toMatchObject({ code: 'ENOSPC' });
      }
      expect(await fs.readFile(filePath)).toEqual(before);
      expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
    },
  );

  it.each([
    ['saveBotSkill', 'EPERM'],
    ['saveBotSkill', 'EBUSY'],
    ['saveBotSkillSource', 'EPERM'],
    ['saveBotSkillSource', 'EBUSY'],
  ] as const)('preserves SKILL.md and cleans temp files when renameSync fails (%s, %s)', async (entry, code) => {
    let filePath = '';
    if (entry === 'saveBotSkillSource') {
      await saveBotSkillSource(userDataDir, 'bot-1', 'brew', '---\nname: "brew"\ndescription: "Brew"\n---\n\norig\n');
      filePath = path.join(botSkillsDir(userDataDir, 'bot-1'), 'brew', 'SKILL.md');
    } else {
      const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
      filePath = first.record.filePath;
    }
    const before = await fs.readFile(filePath);
    mockPlatform('darwin');
    const renameSpy = injectRenameSyncFailure(code);
    if (entry === 'saveBotSkillSource') {
      await expect(saveBotSkillSource(userDataDir, 'bot-1', 'brew', '---\nname: "brew"\n---\n\nnew\n'))
        .rejects.toMatchObject({ code });
    } else {
      await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'updated body', now: 1_800_000_000_000 }))
        .rejects.toMatchObject({ code });
    }
    expect(renameSpy).toHaveBeenCalledTimes(1);
    expect(await fs.readFile(filePath)).toEqual(before);
    expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
  });

  it.each(['saveBotSkill', 'saveBotSkillSource', 'readCompatibleBotSkillSource'] as const)(
    'preserves SKILL.md and cleans temp files on EXDEV (%s)',
    async entry => {
      let filePath = '';
      if (entry === 'readCompatibleBotSkillSource') {
        const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy');
        await fs.mkdir(skillDir, { recursive: true });
        filePath = path.join(skillDir, 'SKILL.md');
        await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');
      } else if (entry === 'saveBotSkillSource') {
        await saveBotSkillSource(userDataDir, 'bot-1', 'brew', '---\nname: "brew"\ndescription: "Brew"\n---\n\norig\n');
        filePath = path.join(botSkillsDir(userDataDir, 'bot-1'), 'brew', 'SKILL.md');
      } else {
        const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
        filePath = first.record.filePath;
      }
      const before = await fs.readFile(filePath);
      const renameSpy = injectRenameSyncFailure('EXDEV');
      if (entry === 'readCompatibleBotSkillSource') {
        await expect(readCompatibleBotSkillSource(filePath, 'legacy')).rejects.toMatchObject({ code: 'EXDEV' });
      } else if (entry === 'saveBotSkillSource') {
        await expect(saveBotSkillSource(userDataDir, 'bot-1', 'brew', '---\nname: "brew"\n---\n\nnew\n'))
          .rejects.toMatchObject({ code: 'EXDEV' });
      } else {
        await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'updated body', now: 1_800_000_000_000 }))
          .rejects.toMatchObject({ code: 'EXDEV' });
      }
      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(filePath)).toEqual(before);
      expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
    },
  );

  it('keeps legacy skill readable and listed without retrying when migration rename fails with busy codes', async () => {
    const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy');
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');

    for (const code of ['EPERM', 'EBUSY', 'EACCES'] as const) {
      mockPlatform('win32');
      const renameSpy = injectRenameSyncFailure(code);
      const migrated = await readCompatibleBotSkillSource(filePath, 'legacy');
      expect(migrated).toContain('displayName: "Legacy Skill"');
      expect(migrated).toContain('keep legacy body intact');
      expect(renameSpy).toHaveBeenCalledTimes(1);
      expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
      expect(await listTempFiles(skillDir)).toEqual([]);

      const record = await readBotSkill(userDataDir, 'bot-1', 'legacy');
      expect(record).toMatchObject({ slug: 'legacy', name: 'Legacy Skill', body: 'keep legacy body intact' });

      const unreadable = new Set<string>();
      const listed = await listBotSkills(userDataDir, 'bot-1', true, true, undefined, unreadable);
      expect(listed.map(item => item.slug)).toEqual(['legacy']);
      expect([...unreadable]).toEqual([]);
      expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
      expect(await listTempFiles(skillDir)).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('keeps legacy skill readable and listed when skill directory is not writable while SKILL.md is writable', async () => {
    const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy-ro-dir');
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');

    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const targetPath = String(target);
      const numericFlags = typeof flags === 'number' ? flags : 0;
      if (targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
        throw Object.assign(new Error('permission denied'), { code: 'EACCES' });
      }
      return realOpen(target, flags, mode);
    });
    const migratedMock = await readCompatibleBotSkillSource(filePath, 'legacy-ro-dir');
    expect(migratedMock).toContain('displayName: "Legacy Skill"');
    const unreadableMock = new Set<string>();
    const listedMock = await listBotSkills(userDataDir, 'bot-1', true, true, undefined, unreadableMock);
    expect(listedMock.map(item => item.slug)).toEqual(['legacy-ro-dir']);
    expect([...unreadableMock]).toEqual([]);
    expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
    expect(await listTempFiles(skillDir)).toEqual([]);
    vi.restoreAllMocks();

    if (process.platform !== 'win32' && typeof process.getuid === 'function' && process.getuid() !== 0) {
      await fs.chmod(skillDir, 0o555);
      try {
        const record = await readBotSkill(userDataDir, 'bot-1', 'legacy-ro-dir');
        expect(record).toMatchObject({ slug: 'legacy-ro-dir', name: 'Legacy Skill', body: 'keep legacy body intact' });
        const unreadable = new Set<string>();
        const listed = await listBotSkills(userDataDir, 'bot-1', true, true, undefined, unreadable);
        expect(listed.map(item => item.slug)).toEqual(['legacy-ro-dir']);
        expect([...unreadable]).toEqual([]);
        expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
      } finally {
        await fs.chmod(skillDir, 0o755);
      }
    }
  });

  it('keeps existing migration failure behavior for ENOSPC and separates migration from later save failure', async () => {
    const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy');
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');
    injectPartialWriteEnospc();
    await expect(readBotSkill(userDataDir, 'bot-1', 'legacy')).rejects.toMatchObject({ code: 'ENOSPC' });
    await expect(readBotSkillSource(userDataDir, 'bot-1', 'legacy')).rejects.toMatchObject({ code: 'ENOSPC' });
    const unreadable = new Set<string>();
    expect(await listBotSkills(userDataDir, 'bot-1', true, true, undefined, unreadable)).toEqual([]);
    expect([...unreadable]).toEqual(['legacy']);
    expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
    expect(await listTempFiles(skillDir)).toEqual([]);

    vi.restoreAllMocks();
    mockPlatform('darwin');
    const realRenameSync = fsSync.renameSync.bind(fsSync);
    let renameCalls = 0;
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('SKILL.md') && ++renameCalls === 2) {
        throw Object.assign(new Error('save rename failed'), { code: 'EBUSY' });
      }
      return realRenameSync(from, to);
    });
    await expect(saveBotSkill(userDataDir, 'bot-1', {
      slug: 'legacy', name: 'Legacy Skill', description: 'New', body: 'replacement',
    })).rejects.toMatchObject({ code: 'EBUSY' });
    const onDisk = await fs.readFile(filePath, 'utf8');
    expect(onDisk).toContain('displayName: "Legacy Skill"');
    expect(onDisk).toContain('keep legacy body intact');
    expect(onDisk).not.toContain('replacement');
    expect(await listTempFiles(skillDir)).toEqual([]);
  });

  it('retries transient busy rename on Windows and succeeds once released', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
    const filePath = first.record.filePath;
    mockPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const realRenameSync = fsSync.renameSync.bind(fsSync);
    let attempts = 0;
    let signalFirstBusy!: () => void;
    const firstBusy = new Promise<void>(resolve => { signalFirstBusy = resolve; });
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('SKILL.md')) {
        attempts += 1;
        if (attempts === 1) signalFirstBusy();
        if (attempts <= 4) {
          throw Object.assign(new Error(`EPERM: rename '${String(to)}'`), { code: 'EPERM' });
        }
      }
      return realRenameSync(from, to);
    });

    const savePromise = saveBotSkill(userDataDir, 'bot-1', {
      ...SAMPLE,
      body: 'saved after transient lock',
      now: 1_800_000_000_000,
    });
    await firstBusy;
    await vi.advanceTimersByTimeAsync(250);
    const saved = await savePromise;
    expect(saved.record.body).toBe('saved after transient lock');
    expect(attempts).toBe(5);
    expect(await fs.readFile(filePath, 'utf8')).toContain('saved after transient lock');
    expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
  });

  it('aborts Windows retry with EEXIST without overwriting when target changes during wait', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
    const filePath = first.record.filePath;
    mockPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const realRenameSync = fsSync.renameSync.bind(fsSync);
    let attempts = 0;
    let signalFirstBusy!: () => void;
    const firstBusy = new Promise<void>(resolve => { signalFirstBusy = resolve; });
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('SKILL.md')) {
        attempts += 1;
        if (attempts === 1) {
          signalFirstBusy();
          fsSync.writeFileSync(filePath, 'external edit during retry wait', 'utf8');
          throw Object.assign(new Error(`EPERM: rename '${String(to)}'`), { code: 'EPERM' });
        }
      }
      return realRenameSync(from, to);
    });

    const resultPromise = saveBotSkill(userDataDir, 'bot-1', {
      ...SAMPLE,
      body: 'stale user save',
      now: 1_800_000_000_000,
    }).then(() => null, error => error);
    await firstBusy;
    await vi.advanceTimersByTimeAsync(100);
    const error = await resultPromise;
    expect(error).toMatchObject({ code: 'EEXIST' });
    expect(attempts).toBe(1);
    expect(await fs.readFile(filePath, 'utf8')).toBe('external edit during retry wait');
    expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
  });

  it('fails with FILE_BUSY without local path and preserves original file and cause after persistent busy on Windows', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
    const filePath = first.record.filePath;
    const before = await fs.readFile(filePath);
    mockPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    let signalFirstBusy!: () => void;
    const firstBusy = new Promise<void>(resolve => { signalFirstBusy = resolve; });
    const realRenameSync = fsSync.renameSync.bind(fsSync);
    let calls = 0;
    const renameSpy = vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('SKILL.md')) {
        calls += 1;
        if (calls === 1) signalFirstBusy();
        throw Object.assign(new Error(`rename EPERM '${String(to)}'`), { code: 'EPERM' });
      }
      return realRenameSync(from, to);
    });

    const resultPromise = saveBotSkill(userDataDir, 'bot-1', {
      ...SAMPLE,
      body: 'cannot save while locked',
      now: 1_800_000_000_000,
    }).then(() => null, error => error);
    await firstBusy;
    await vi.advanceTimersByTimeAsync(1100);
    const error = await resultPromise;
    expect(error).toBeInstanceOf(BotSkillStoreError);
    expect((error as BotSkillStoreError).errorCode).toBe('FILE_BUSY');
    expect((error as BotSkillStoreError).message).toBe(
      'Skill file is in use by another program. Close it and try again; the previous version is unchanged.',
    );
    expect((error as BotSkillStoreError).message).not.toContain(userDataDir);
    expect((error as BotSkillStoreError).message).not.toContain(filePath);
    expect((error as BotSkillStoreError).message).not.toContain('SKILL.md');
    expect(((error as BotSkillStoreError).cause as NodeJS.ErrnoException)?.code).toBe('EPERM');
    expect(renameSpy).toHaveBeenCalledTimes(21);
    expect(await fs.readFile(filePath)).toEqual(before);
    expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
  });

  it('skips legacy migration while a Windows user save is waiting on retry so the user save succeeds', async () => {
    const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy-retry');
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');

    mockPlatform('win32');
    vi.useFakeTimers({ toFake: ['setTimeout', 'clearTimeout', 'Date'] });
    const realRenameSync = fsSync.renameSync.bind(fsSync);
    let busy = true;
    let enteredSaveRetry!: () => void;
    const saveRetryStarted = new Promise<void>(resolve => { enteredSaveRetry = resolve; });
    let renameCalls = 0;
    vi.spyOn(fsSync, 'renameSync').mockImplementation((from, to) => {
      if (String(to).endsWith('SKILL.md') && busy) {
        renameCalls += 1;
        if (renameCalls === 2) enteredSaveRetry();
        throw Object.assign(new Error(`EPERM: rename '${String(to)}'`), { code: 'EPERM' });
      }
      return realRenameSync(from, to);
    });

    const savePromise = saveBotSkill(userDataDir, 'bot-1', {
      slug: 'legacy-retry',
      name: 'Legacy Retry',
      description: 'Updated',
      body: 'user save wins after wait',
      now: 1_800_000_000_000,
    });
    await saveRetryStarted;

    busy = false;
    const listed = await listBotSkills(userDataDir, 'bot-1');
    expect(listed.map(item => item.slug)).toEqual(['legacy-retry']);
    const readDuringRetry = await readCompatibleBotSkillSource(filePath, 'legacy-retry', true);
    expect(readDuringRetry).toContain('displayName: "Legacy Skill"');
    expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);

    await vi.advanceTimersByTimeAsync(100);
    const saved = await savePromise;
    expect(saved.record.body).toBe('user save wins after wait');
    expect(await fs.readFile(filePath, 'utf8')).toContain('user save wins after wait');
    expect(await listTempFiles(skillDir)).toEqual([]);
  });

  it('does not retry busy rename errors on non-Windows platforms', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
    const filePath = first.record.filePath;
    const before = await fs.readFile(filePath);

    for (const platform of ['darwin', 'linux'] as const) {
      for (const code of ['EPERM', 'EBUSY', 'EACCES'] as const) {
        mockPlatform(platform);
        const renameSpy = injectRenameSyncFailure(code);
        await expect(saveBotSkill(userDataDir, 'bot-1', {
          ...SAMPLE,
          body: 'no retry off windows',
          now: 1_800_000_000_000,
        })).rejects.toMatchObject({ code });
        expect(renameSpy).toHaveBeenCalledTimes(1);
        expect(await fs.readFile(filePath)).toEqual(before);
        expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
        vi.restoreAllMocks();
      }
    }
  });

  it('does not overwrite a concurrent save when legacy migration races with saveBotSkill without deadlocking', async () => {
    const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy');
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');
    const realOpen = fs.open.bind(fs);
    let triggeredConcurrentSave = false;
    let concurrentSavePromise: Promise<unknown> | undefined;
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      const targetPath = String(target);
      const numericFlags = typeof flags === 'number' ? flags : 0;
      if (!triggeredConcurrentSave && targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
        triggeredConcurrentSave = true;
        const realWrite = handle.writeFile.bind(handle);
        vi.spyOn(handle, 'writeFile').mockImplementation(async (data, encoding) => {
          await realWrite(data, encoding);
          concurrentSavePromise = saveBotSkill(userDataDir, 'bot-1', {
            slug: 'legacy',
            name: 'Fresh Save',
            description: 'Updated concurrently',
            body: 'concurrently saved body',
            now: 1_900_000_000_000,
          });
          await concurrentSavePromise;
        });
      }
      return handle;
    });
    await readCompatibleBotSkillSource(filePath, 'legacy', true);
    expect(concurrentSavePromise).toBeDefined();
    const after = await fs.readFile(filePath, 'utf8');
    expect(after).toContain('concurrently saved body');
    expect(after).not.toContain('keep legacy body intact');
    expect(await listTempFiles(skillDir)).toEqual([]);
  });

  it('does not let legacy migration overwrite a concurrent save completed right before synchronous publish', async () => {
    const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'legacy-late');
    await fs.mkdir(skillDir, { recursive: true });
    const filePath = path.join(skillDir, 'SKILL.md');
    await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');
    const asyncRenameSpy = vi.spyOn(fs, 'rename');
    let raced = false;
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      const targetPath = String(target);
      const numericFlags = typeof flags === 'number' ? flags : 0;
      if (!raced && targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
        raced = true;
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose();
          await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, slug: 'legacy-late', body: 'FRESH' });
          expect(await fs.readFile(filePath, 'utf8')).toContain('FRESH');
        };
      }
      return handle;
    });
    await readCompatibleBotSkillSource(filePath, 'legacy-late');
    expect(raced).toBe(true);
    expect(asyncRenameSpy).not.toHaveBeenCalled();
    expect(await fs.readFile(filePath, 'utf8')).toContain('FRESH');
    expect(await listTempFiles(skillDir)).toEqual([]);
  });

  it('saves lowercase skill.md on first and second save via saveBotSkill and saveBotSkillSource', async ctx => {
    if (!(await isCaseInsensitiveFs(userDataDir))) {
      ctx.skip();
      return;
    }

    const dirA = path.join(botSkillsDir(userDataDir, 'bot-1'), 'lower-a');
    await fs.mkdir(dirA, { recursive: true });
    const fileA = path.join(dirA, 'skill.md');
    await fs.writeFile(fileA, CURRENT_SOURCE, 'utf8');

    await saveBotSkill(userDataDir, 'bot-1', {
      slug: 'lower-a',
      name: 'Lower A',
      description: 'First',
      body: 'first save body',
      now: 1_700_000_000_000,
    });
    expect(await fs.readFile(fileA, 'utf8')).toContain('first save body');

    await saveBotSkill(userDataDir, 'bot-1', {
      slug: 'lower-a',
      name: 'Lower A',
      description: 'Second',
      body: 'second save body',
      now: 1_700_000_001_000,
    });
    expect(await fs.readFile(fileA, 'utf8')).toContain('second save body');
    expect(await listTempFiles(dirA)).toEqual([]);

    const dirB = path.join(botSkillsDir(userDataDir, 'bot-1'), 'lower-b');
    await fs.mkdir(dirB, { recursive: true });
    const fileB = path.join(dirB, 'skill.md');
    await fs.writeFile(fileB, CURRENT_SOURCE, 'utf8');

    await saveBotSkillSource(
      userDataDir,
      'bot-1',
      'lower-b',
      CURRENT_SOURCE.replace('initial body', 'source first save'),
    );
    expect(await fs.readFile(fileB, 'utf8')).toContain('source first save');

    await saveBotSkillSource(
      userDataDir,
      'bot-1',
      'lower-b',
      CURRENT_SOURCE.replace('initial body', 'source second save'),
    );
    expect(await fs.readFile(fileB, 'utf8')).toContain('source second save');
    expect(await listTempFiles(dirB)).toEqual([]);
  });

  it('migrates legacy lowercase skill.md to disk on read', async ctx => {
    if (!(await isCaseInsensitiveFs(userDataDir))) {
      ctx.skip();
      return;
    }

    const dir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'lower-legacy');
    await fs.mkdir(dir, { recursive: true });
    const file = path.join(dir, 'skill.md');
    await fs.writeFile(file, LEGACY_SOURCE, 'utf8');

    await listBotSkills(userDataDir, 'bot-1');
    const migrated = await fs.readFile(file, 'utf8');
    expect(migrated).toContain('displayName: "Legacy Skill"');
    expect(migrated).toContain('keep legacy body intact');
    expect(await listTempFiles(dir)).toEqual([]);
  });

  it('saves when parent directory path differs in letter case from disk', async ctx => {
    if (!(await isCaseInsensitiveFs(userDataDir))) {
      ctx.skip();
      return;
    }

    const altBase = path.basename(userDataDir).replace('cindy-bot', 'CINDY-BOT');
    expect(altBase).not.toBe(path.basename(userDataDir));
    const rawParent = path.dirname(userDataDir);
    const altParent = process.platform === 'win32' && /^[A-Za-z]:/.test(rawParent)
      ? (rawParent[0] === rawParent[0].toLowerCase() ? rawParent[0].toUpperCase() : rawParent[0].toLowerCase()) + rawParent.slice(1)
      : rawParent;
    const altUserDataDir = path.join(altParent, altBase);
    const origStat = await fs.stat(userDataDir, { bigint: true });
    const altStat = await fs.stat(altUserDataDir, { bigint: true });
    expect(altStat.dev).toBe(origStat.dev);
    expect(altStat.ino).toBe(origStat.ino);

    await saveBotSkill(altUserDataDir, 'bot-1', {
      slug: 'case-parent',
      name: 'Case Parent',
      description: 'New under alt case',
      body: 'created with alt case',
      now: 1_700_000_000_000,
    });
    const file = path.join(botSkillsDir(userDataDir, 'bot-1'), 'case-parent', 'SKILL.md');
    expect(await fs.readFile(file, 'utf8')).toContain('created with alt case');

    await saveBotSkill(altUserDataDir, 'bot-1', {
      slug: 'case-parent',
      name: 'Case Parent',
      description: 'Updated under alt case',
      body: 'updated with alt case',
      now: 1_700_000_001_000,
    });
    expect(await fs.readFile(file, 'utf8')).toContain('updated with alt case');

    await saveBotSkillSource(
      altUserDataDir,
      'bot-1',
      'case-parent',
      CURRENT_SOURCE.replace('initial body', 'source updated with alt case'),
    );
    expect(await fs.readFile(file, 'utf8')).toContain('source updated with alt case');
    expect(await listTempFiles(path.dirname(file))).toEqual([]);
  });

  it('saves twice through a Windows 8.3 short path data directory when available', async ctx => {
    if (process.platform !== 'win32') {
      ctx.skip();
      return;
    }
    const home = os.homedir();
    const parent = path.dirname(home);
    const stem = path.basename(home).toUpperCase().replace(/[^A-Z0-9]/g, '').slice(0, 6);
    let homeExpanded = '';
    try {
      homeExpanded = (await fs.realpath(home)).toLowerCase();
    } catch {
      ctx.skip();
      return;
    }
    let shortTemp: string | null = null;
    for (let index = 1; index <= 9; index += 1) {
      const candidate = path.join(parent, `${stem}~${index}`);
      try {
        if (!(await fs.stat(candidate)).isDirectory()) continue;
        if ((await fs.realpath(candidate)).toLowerCase() !== homeExpanded) continue;
        const temp = path.join(candidate, 'AppData', 'Local', 'Temp');
        if (!(await fs.stat(temp)).isDirectory()) continue;
        if (path.resolve(temp).toLowerCase() !== (await fs.realpath(temp)).toLowerCase()) {
          shortTemp = temp;
          break;
        }
      } catch {
        continue;
      }
    }
    if (!shortTemp) {
      ctx.skip();
      return;
    }
    const shortDataDir = await fs.mkdtemp(path.join(shortTemp, 'cindy-908-short-'));
    try {
      expect(shortDataDir).toContain('~');
      const first = await saveBotSkill(shortDataDir, 'bot-1', { ...SAMPLE, slug: 'short-path', body: 'short first', now: 1_700_000_000_000 });
      expect(first.record.body).toBe('short first');
      const second = await saveBotSkill(shortDataDir, 'bot-1', { ...SAMPLE, slug: 'short-path', body: 'short second', now: 1_800_000_000_000 });
      expect(second.record.body).toBe('short second');
      expect((await readBotSkill(shortDataDir, 'bot-1', 'short-path'))?.body).toBe('short second');
    } finally {
      await fs.rm(shortDataDir, { recursive: true, force: true }).catch(() => {});
    }
  });

  it('saves twice through a directory junction used as the data directory', async ctx => {
    const realData = path.join(userDataDir, 'junction-real-data');
    const junctionData = path.join(userDataDir, 'junction-link-data');
    await fs.mkdir(realData, { recursive: true });
    try {
      await fs.symlink(realData, junctionData, 'junction');
    } catch {
      ctx.skip();
      return;
    }
    try {
      const first = await saveBotSkill(junctionData, 'bot-1', { ...SAMPLE, slug: 'junction-skill', body: 'junction first', now: 1_700_000_000_000 });
      expect(first.record.body).toBe('junction first');
      const second = await saveBotSkill(junctionData, 'bot-1', { ...SAMPLE, slug: 'junction-skill', body: 'junction second', now: 1_800_000_000_000 });
      expect(second.record.body).toBe('junction second');
      expect((await readBotSkill(junctionData, 'bot-1', 'junction-skill'))?.body).toBe('junction second');
      expect(await fs.readFile(path.join(botSkillsDir(realData, 'bot-1'), 'junction-skill', 'SKILL.md'), 'utf8')).toContain('junction second');
    } finally {
      await fs.rm(junctionData, { recursive: true, force: true }).catch(() => {});
    }
  });

  it.runIf(process.platform === 'win32')('fails with FILE_BUSY and keeps SKILL.md intact when a real Windows handle blocks rename', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, slug: 'open-handle', body: 'original body', now: 1_700_000_000_000 });
    const filePath = first.record.filePath;
    const before = await fs.readFile(filePath);
    const handle = await fs.open(filePath, 'r');
    let caught: unknown;
    try {
      try {
        await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, slug: 'open-handle', body: 'replacement body', now: 1_800_000_000_000 });
      } catch (error) {
        caught = error;
      }
    } finally {
      await handle.close();
    }
    expect(caught).toBeInstanceOf(BotSkillStoreError);
    expect((caught as BotSkillStoreError).errorCode).toBe('FILE_BUSY');
    expect((caught as BotSkillStoreError).message).not.toContain(userDataDir);
    expect(await fs.readFile(filePath)).toEqual(before);
    expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
  });

  it('preserves relative, multi-hop, directory, and dangling symlinks and rejects cyclic symlinks with ELOOP', async ctx => {
    const probeTarget = path.join(userDataDir, 'probe-target');
    const probeLink = path.join(userDataDir, 'probe-link');
    await fs.writeFile(probeTarget, 'ok');
    try { await fs.symlink(probeTarget, probeLink, 'file'); }
    catch (error) { if ((error as NodeJS.ErrnoException).code === 'EPERM') { ctx.skip(); return; } throw error; }
    await fs.rm(probeLink, { force: true });
    await fs.rm(probeTarget, { force: true });

    const externalDir = path.join(userDataDir, 'external');
    await fs.mkdir(externalDir, { recursive: true });
    const realFile = path.join(externalDir, 'real-skill.md');
    await fs.writeFile(realFile, LEGACY_SOURCE, 'utf8');
    const hopLink = path.join(externalDir, 'hop.md');
    await fs.symlink('./real-skill.md', hopLink, 'file');
    const linkedSkillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'multi-link');
    await fs.mkdir(linkedSkillDir, { recursive: true });
    const skillLink = path.join(linkedSkillDir, 'SKILL.md');
    await fs.symlink(path.relative(linkedSkillDir, hopLink), skillLink, 'file');

    await readCompatibleBotSkillSource(skillLink, 'multi-link');
    expect((await fs.lstat(skillLink)).isSymbolicLink()).toBe(true);
    expect((await fs.lstat(hopLink)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(realFile, 'utf8')).toContain('displayName: "Legacy Skill"');

    const beforeSave = await fs.readFile(realFile);
    injectPartialWriteEnospc();
    await expect(saveBotSkill(userDataDir, 'bot-1', {
      slug: 'multi-link', name: 'Updated', description: 'D', body: 'new body',
    })).rejects.toMatchObject({ code: 'ENOSPC' });
    expect((await fs.lstat(skillLink)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(realFile)).toEqual(beforeSave);
    expect(await listTempFiles(externalDir)).toEqual([]);
    vi.restoreAllMocks();

    await saveBotSkill(userDataDir, 'bot-1', {
      slug: 'multi-link', name: 'Updated', description: 'D', body: 'saved through symlink',
    });
    expect((await fs.lstat(skillLink)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(realFile, 'utf8')).toContain('saved through symlink');

    const realDirSkill = path.join(externalDir, 'dir-skill-real');
    await fs.mkdir(realDirSkill, { recursive: true });
    const dirLink = path.join(botSkillsDir(userDataDir, 'bot-1'), 'dir-linked');
    await fs.symlink(realDirSkill, dirLink, 'dir');
    await saveBotSkillSource(userDataDir, 'bot-1', 'dir-linked', '---\nname: "dir-linked"\ndescription: "d"\n---\n\nvia dir link\n');
    expect((await fs.lstat(dirLink)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(realDirSkill, 'SKILL.md'), 'utf8')).toContain('via dir link');

    const danglingDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'dangling');
    await fs.mkdir(danglingDir, { recursive: true });
    const danglingLink = path.join(danglingDir, 'SKILL.md');
    await fs.symlink('./created-target.md', danglingLink, 'file');
    await saveBotSkillSource(userDataDir, 'bot-1', 'dangling', '---\nname: "dangling"\ndescription: "d"\n---\n\ncreated via dangling\n');
    expect((await fs.lstat(danglingLink)).isSymbolicLink()).toBe(true);
    expect(await fs.readFile(path.join(danglingDir, 'created-target.md'), 'utf8')).toContain('created via dangling');

    const loopDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'looped');
    await fs.mkdir(loopDir, { recursive: true });
    const loopA = path.join(loopDir, 'SKILL.md');
    const loopB = path.join(loopDir, 'loop-b.md');
    await fs.symlink('./loop-b.md', loopA, 'file');
    await fs.symlink('./SKILL.md', loopB, 'file');
    await expect(saveBotSkillSource(userDataDir, 'bot-1', 'looped', '---\nname: "looped"\n---\n\nbody\n'))
      .rejects.toMatchObject({ code: 'ELOOP' });
    expect((await fs.lstat(loopA)).isSymbolicLink()).toBe(true);
    expect(await listTempFiles(loopDir)).toEqual([]);
  });

  it.skipIf(process.platform === 'win32')('refuses read-only SKILL.md, preserves modes and ownership, and fails closed if chown fails or does not take effect', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
    const filePath = first.record.filePath;
    await fs.chmod(filePath, 0o600);
    await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'mode 600 preserved', now: 1_750_000_000_000 });
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o600);

    await fs.chmod(filePath, 0o664);
    await saveBotSkillSource(userDataDir, 'bot-1', 'weekly-report', '---\nname: "weekly-report"\ndescription: "d"\n---\n\nmode 664 preserved\n');
    expect((await fs.stat(filePath)).mode & 0o777).toBe(0o664);

    if (typeof process.getuid === 'function' && process.getuid() !== 0) {
      await fs.chmod(filePath, 0o444);
      const readonlyBefore = await fs.readFile(filePath);
      try {
        await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'must fail readonly' }))
          .rejects.toMatchObject({ code: 'EACCES' });
        await expect(saveBotSkillSource(userDataDir, 'bot-1', 'weekly-report', '---\nname: "weekly-report"\n---\n\nmust fail\n'))
          .rejects.toMatchObject({ code: 'EACCES' });
        expect(await fs.readFile(filePath)).toEqual(readonlyBefore);
        expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
      } finally {
        await fs.chmod(filePath, 0o644);
      }

      const legacyDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'ro-legacy');
      await fs.mkdir(legacyDir, { recursive: true });
      const roLegacy = path.join(legacyDir, 'SKILL.md');
      await fs.writeFile(roLegacy, LEGACY_SOURCE, 'utf8');
      await fs.chmod(roLegacy, 0o444);
      try {
        await expect(readCompatibleBotSkillSource(roLegacy, 'ro-legacy')).rejects.toMatchObject({ code: 'EACCES' });
        expect(await fs.readFile(roLegacy, 'utf8')).toBe(LEGACY_SOURCE);
        expect(await listTempFiles(legacyDir)).toEqual([]);
      } finally {
        await fs.chmod(roLegacy, 0o644);
      }
    }

    const primaryGid = typeof process.getgid === 'function' ? process.getgid() : -1;
    const altGid = typeof process.getgroups === 'function'
      ? process.getgroups().find(gid => gid !== primaryGid)
      : undefined;
    if (altGid !== undefined && typeof process.getuid === 'function') {
      await fs.chown(filePath, process.getuid(), altGid);
      await fs.chmod(filePath, 0o660);
      await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'kept alt gid', now: 1_800_000_000_000 });
      const afterGroup = await fs.stat(filePath);
      expect(afterGroup.gid).toBe(altGid);
      expect(afterGroup.mode & 0o777).toBe(0o660);
    }

    for (const chownMode of ['throw', 'noop'] as const) {
      const before = await fs.readFile(filePath);
      const realOpen = fs.open.bind(fs);
      let wroteTemp = false;
      let chmodTemp = false;
      vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
        const handle = await realOpen(target, flags, mode);
        const targetPath = String(target);
        const numericFlags = typeof flags === 'number' ? flags : 0;
        if (targetPath === filePath && (numericFlags & constants.O_EXCL) === 0 && (numericFlags & constants.O_WRONLY) !== 0) {
          const realStat = handle.stat.bind(handle);
          vi.spyOn(handle, 'stat').mockImplementation((async (opts?: { bigint?: boolean }) => {
            const stat = await realStat(opts as never) as unknown as Record<string, unknown>;
            return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
              gid: typeof stat.gid === 'bigint' ? stat.gid + 1n : (stat.gid as number) + 1,
            });
          }) as typeof handle.stat);
        }
        if (targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
          vi.spyOn(handle, 'chown').mockImplementation(async () => {
            if (chownMode === 'throw') throw Object.assign(new Error('operation not permitted'), { code: 'EPERM' });
          });
          vi.spyOn(handle, 'writeFile').mockImplementation(async () => { wroteTemp = true; });
          vi.spyOn(handle, 'chmod').mockImplementation(async () => { chmodTemp = true; });
        }
        return handle;
      });
      await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'must not write', now: 1_850_000_000_000 }))
        .rejects.toMatchObject({ code: 'EPERM' });
      expect(wroteTemp).toBe(false);
      expect(chmodTemp).toBe(false);
      expect(await fs.readFile(filePath)).toEqual(before);
      expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
      vi.restoreAllMocks();
    }
  });

  it('cleans newly created empty skill dir on first creation failure, preserves pre-existing dir, and refuses same-name placeholder clobbering', async () => {
    injectPartialWriteEnospc();
    await expect(saveBotSkill(userDataDir, 'bot-1', { name: 'brand-new', description: 'd', body: 'b' }))
      .rejects.toMatchObject({ code: 'ENOSPC' });
    await expect(saveBotSkillSource(userDataDir, 'bot-1', 'brand-new-src', '---\nname: "brand-new-src"\n---\n\nb\n'))
      .rejects.toMatchObject({ code: 'ENOSPC' });
    vi.restoreAllMocks();
    expect(await readBotSkill(userDataDir, 'bot-1', 'brand-new')).toBeNull();
    expect(await readBotSkill(userDataDir, 'bot-1', 'brand-new-src')).toBeNull();
    expect(await listBotSkills(userDataDir, 'bot-1')).toEqual([]);
    await expect(fs.lstat(path.join(botSkillsDir(userDataDir, 'bot-1'), 'brand-new'))).rejects.toMatchObject({ code: 'ENOENT' });
    await expect(fs.lstat(path.join(botSkillsDir(userDataDir, 'bot-1'), 'brand-new-src'))).rejects.toMatchObject({ code: 'ENOENT' });

    const preExistingDir = path.join(botSkillsDir(userDataDir, 'bot-1'), 'preexisting');
    await fs.mkdir(preExistingDir, { recursive: true });
    await fs.writeFile(path.join(preExistingDir, 'notes.txt'), 'keep me', 'utf8');
    injectPartialWriteEnospc();
    await expect(saveBotSkill(userDataDir, 'bot-1', { name: 'preexisting', description: 'd', body: 'b' }))
      .rejects.toMatchObject({ code: 'ENOSPC' });
    vi.restoreAllMocks();
    expect(await fs.readFile(path.join(preExistingDir, 'notes.txt'), 'utf8')).toBe('keep me');
    expect(await listTempFiles(preExistingDir)).toEqual([]);

    const realOpen = fs.open.bind(fs);
    let planted = false;
    const placeholderPath = path.join(botSkillsDir(userDataDir, 'bot-1'), 'raced-new', 'SKILL.md');
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      const targetPath = String(target);
      const numericFlags = typeof flags === 'number' ? flags : 0;
      if (!planted && targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
        planted = true;
        await fs.writeFile(placeholderPath, 'placeholder content', 'utf8');
      }
      return handle;
    });
    await expect(saveBotSkill(userDataDir, 'bot-1', { name: 'raced-new', description: 'd', body: 'incoming' }))
      .rejects.toMatchObject({ code: 'EEXIST' });
    vi.restoreAllMocks();
    expect(await fs.readFile(placeholderPath, 'utf8')).toBe('placeholder content');
    expect(await listTempFiles(path.dirname(placeholderPath))).toEqual([]);
  });

  it('keeps consecutive saves and save/disable interleaving consistent and rolls back toggle failures safely', async () => {
    const first = await saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, now: 1_700_000_000_000 });
    await Promise.all([
      saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'step A', now: 1_750_000_000_000 }),
      setBotSkillEnabled(userDataDir, 'bot-1', 'weekly-report', false),
      saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'step B', now: 1_800_000_000_000 }),
    ]);
    const finalRecord = await readBotSkill(userDataDir, 'bot-1', 'weekly-report');
    expect(finalRecord).toMatchObject({ slug: first.record.slug, enabled: false, body: 'step B' });

    const origSource = '---\nname: "toggle-roll"\ndescription: "d"\n---\n\noriginal enabled\n';
    await saveBotSkillSource(userDataDir, 'bot-2', 'toggle-roll', origSource);
    const enabledDir = path.join(botSkillsDir(userDataDir, 'bot-2'), 'toggle-roll');
    const disabledDir = path.join(botSkillRootDir(userDataDir, 'bot-2'), 'disabled-skills', 'toggle-roll');
    injectPartialWriteEnospc();
    await expect(saveBotSkillSource(userDataDir, 'bot-2', 'toggle-roll', '---\nname: "toggle-roll"\n---\n\nfailed\n', { enabled: false }))
      .rejects.toMatchObject({ code: 'ENOSPC' });
    vi.restoreAllMocks();
    expect(await fs.readFile(path.join(enabledDir, 'SKILL.md'), 'utf8')).toBe(origSource);
    await expect(fs.lstat(disabledDir)).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await listTempFiles(enabledDir)).toEqual([]);

    const root = botSkillRootDir(userDataDir, 'bot-2');
    let computeCount = 0;
    await cachedBotSkillRuntime(root, async () => {
      computeCount += 1;
      return { pluginRoot: root, skills: [] };
    });
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
      const handle = await realOpen(target, flags, mode);
      const targetPath = String(target);
      const numericFlags = typeof flags === 'number' ? flags : 0;
      if (targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
        await fs.mkdir(enabledDir, { recursive: true });
        await fs.writeFile(path.join(enabledDir, 'SKILL.md'), 'newcomer skill', 'utf8');
        vi.spyOn(handle, 'writeFile').mockRejectedValue(Object.assign(new Error('disk full'), { code: 'ENOSPC' }));
      }
      return handle;
    });
    await expect(saveBotSkillSource(userDataDir, 'bot-2', 'toggle-roll', '---\nname: "toggle-roll"\n---\n\nfailed\n', { enabled: false }))
      .rejects.toMatchObject({ code: 'ENOSPC' });
    vi.restoreAllMocks();
    expect(await fs.readFile(path.join(enabledDir, 'SKILL.md'), 'utf8')).toBe('newcomer skill');
    expect(await fs.readFile(path.join(disabledDir, 'SKILL.md'), 'utf8')).toBe(origSource);
    await cachedBotSkillRuntime(root, async () => {
      computeCount += 1;
      return { pluginRoot: root, skills: [] };
    });
    expect(computeCount).toBe(2);
  });

  it('refuses to publish when the temp file is swapped or its mode changes after handle close and preserves the newcomer', async () => {
    const { record } = await saveBotSkill(userDataDir, 'bot-1', SAMPLE);
    const filePath = record.filePath;
    const oldContent = await fs.readFile(filePath, 'utf8');
    let swappedTemp = '';
    const realOpen = fs.open.bind(fs);
    vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
      const handle = await realOpen(...args);
      const targetPath = String(args[0]);
      if (targetPath.endsWith('.tmp')) {
        swappedTemp = targetPath;
        const realClose = handle.close.bind(handle);
        handle.close = async () => {
          await realClose();
          await fs.rename(targetPath, `${targetPath}.moved`);
          await fs.writeFile(targetPath, 'OTHER', 'utf8');
        };
      }
      return handle;
    });
    await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'FRESH' }))
      .rejects.toMatchObject({ code: 'EEXIST' });
    vi.restoreAllMocks();
    expect(await fs.readFile(filePath, 'utf8')).toBe(oldContent);
    expect(await fs.readFile(swappedTemp, 'utf8')).toBe('OTHER');
    await fs.rm(swappedTemp, { force: true });
    await fs.rm(`${swappedTemp}.moved`, { force: true });

    if (process.platform !== 'win32') {
      vi.spyOn(fs, 'open').mockImplementation(async (...args) => {
        const handle = await realOpen(...args);
        const targetPath = String(args[0]);
        if (targetPath.endsWith('.tmp')) {
          const realClose = handle.close.bind(handle);
          handle.close = async () => {
            await realClose();
            await fs.chmod(targetPath, 0o666);
          };
        }
        return handle;
      });
      await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, body: 'WIDENED' }))
        .rejects.toMatchObject({ code: 'EEXIST' });
      vi.restoreAllMocks();
      expect(await fs.readFile(filePath, 'utf8')).toBe(oldContent);
      expect(await listTempFiles(path.dirname(filePath))).toEqual([]);
    }
  });

  it.each(['saveBotSkill', 'saveBotSkillSource'] as const)(
    'refuses to overwrite a placeholder created right after mkdir during new skill creation (%s)',
    async entry => {
      const slug = entry === 'saveBotSkill' ? 'weekly-report' : 'new-source-raced';
      const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), slug);
      const filePath = path.join(skillDir, 'SKILL.md');
      const realMkdir = fs.mkdir.bind(fs);
      let planted = false;
      vi.spyOn(fs, 'mkdir').mockImplementation(async (...args) => {
        const result = await realMkdir(...args);
        if (String(args[0]) === skillDir && !planted) {
          planted = true;
          await fs.writeFile(filePath, 'OTHER', 'utf8');
        }
        return result;
      });
      if (entry === 'saveBotSkill') {
        await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, expectedUpdatedAt: null }))
          .rejects.toMatchObject({ code: 'EEXIST' });
      } else {
        await expect(saveBotSkillSource(userDataDir, 'bot-1', slug, '---\nname: "new-source-raced"\n---\n\nbody\n'))
          .rejects.toMatchObject({ code: 'EEXIST' });
      }
      vi.restoreAllMocks();
      expect(planted).toBe(true);
      expect(await fs.readFile(filePath, 'utf8')).toBe('OTHER');
      expect(await listTempFiles(skillDir)).toEqual([]);
    },
  );

  it.skipIf(process.platform === 'win32')(
    'skips legacy migration without breaking reads when ownership or permissions cannot be preserved, then upgrades once conditions recover',
    async () => {
      for (const failureMode of ['chown-error', 'chown-noop', 'chmod-error', 'chmod-noop'] as const) {
        const slug = `legacy-${failureMode}`;
        const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), slug);
        await fs.mkdir(skillDir, { recursive: true });
        const filePath = path.join(skillDir, 'SKILL.md');
        await fs.writeFile(filePath, LEGACY_SOURCE, 'utf8');
        await fs.chmod(filePath, 0o644);
        const realFilePath = fsSync.realpathSync.native(filePath);
        const realOpen = fs.open.bind(fs);
        vi.spyOn(fs, 'open').mockImplementation(async (target, flags, mode) => {
          const handle = await realOpen(target, flags, mode);
          const targetPath = String(target);
          const numericFlags = typeof flags === 'number' ? flags : 0;
          if ((failureMode === 'chown-error' || failureMode === 'chown-noop')
              && targetPath === realFilePath
              && (numericFlags & constants.O_EXCL) === 0
              && (numericFlags & constants.O_WRONLY) !== 0) {
            const realStat = handle.stat.bind(handle);
            vi.spyOn(handle, 'stat').mockImplementation((async (opts?: { bigint?: boolean }) => {
              const stat = await realStat(opts as never) as unknown as Record<string, unknown>;
              return Object.assign(Object.create(Object.getPrototypeOf(stat)), stat, {
                gid: typeof stat.gid === 'bigint' ? stat.gid + 1n : (stat.gid as number) + 1,
              });
            }) as typeof handle.stat);
          }
          if (targetPath.endsWith('.tmp') && (numericFlags & constants.O_EXCL) !== 0) {
            if (failureMode === 'chown-error') {
              vi.spyOn(handle, 'chown').mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
            } else if (failureMode === 'chown-noop') {
              vi.spyOn(handle, 'chown').mockResolvedValue(undefined);
            } else if (failureMode === 'chmod-error') {
              vi.spyOn(handle, 'chmod').mockRejectedValue(Object.assign(new Error('operation not permitted'), { code: 'EPERM' }));
            } else if (failureMode === 'chmod-noop') {
              vi.spyOn(handle, 'chmod').mockResolvedValue(undefined);
            }
          }
          return handle;
        });

        const unreadable = new Set<string>();
        const record = await readBotSkill(userDataDir, 'bot-1', slug);
        const source = await readBotSkillSource(userDataDir, 'bot-1', slug);
        const listed = await listBotSkills(userDataDir, 'bot-1', true, true, undefined, unreadable);
        expect(record).toMatchObject({ slug, name: 'Legacy Skill', body: 'keep legacy body intact' });
        expect(source).toContain('displayName: "Legacy Skill"');
        expect(listed.some(item => item.slug === slug)).toBe(true);
        expect(unreadable.has(slug)).toBe(false);
        expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
        expect(await listTempFiles(skillDir)).toEqual([]);

        vi.restoreAllMocks();
        const recovered = await readBotSkill(userDataDir, 'bot-1', slug);
        expect(recovered).toMatchObject({ slug, name: 'Legacy Skill', body: 'keep legacy body intact' });
        expect(await fs.readFile(filePath, 'utf8')).toContain('displayName: "Legacy Skill"');
        expect(await listTempFiles(skillDir)).toEqual([]);
      }
    },
  );

  it.skipIf(process.platform !== 'darwin')(
    'keeps a real foreign-group legacy skill readable on macOS without upgrading until group ownership can be preserved',
    async ctx => {
      if (typeof process.getuid !== 'function' || process.getuid() === 0
          || typeof process.getgid !== 'function' || typeof process.getgroups !== 'function') {
        ctx.skip();
        return;
      }
      const foreignScratch = await fs.mkdtemp(path.join('/private/tmp', 'cindy-908-gid-'));
      try {
        const stagedPath = path.join(foreignScratch, 'SKILL.md');
        await fs.writeFile(stagedPath, LEGACY_SOURCE, 'utf8');
        await fs.chmod(stagedPath, 0o644);
        const stagedStat = await fs.stat(stagedPath);
        if (process.getgroups().includes(stagedStat.gid)) {
          ctx.skip();
          return;
        }
        const slug = 'real-foreign-gid-legacy';
        const skillDir = path.join(botSkillsDir(userDataDir, 'bot-1'), slug);
        await fs.mkdir(skillDir, { recursive: true });
        const filePath = path.join(skillDir, 'SKILL.md');
        await fs.rename(stagedPath, filePath);
        const movedStat = await fs.stat(filePath);
        expect(movedStat.gid).toBe(stagedStat.gid);

        const unreadable = new Set<string>();
        const record = await readBotSkill(userDataDir, 'bot-1', slug);
        const source = await readBotSkillSource(userDataDir, 'bot-1', slug);
        const listed = await listBotSkills(userDataDir, 'bot-1', true, true, undefined, unreadable);
        expect(record).toMatchObject({ slug, name: 'Legacy Skill', body: 'keep legacy body intact' });
        expect(source).toContain('displayName: "Legacy Skill"');
        expect(listed.some(item => item.slug === slug)).toBe(true);
        expect(unreadable.has(slug)).toBe(false);
        expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
        expect((await fs.stat(filePath)).gid).toBe(stagedStat.gid);
        expect(await listTempFiles(skillDir)).toEqual([]);

        await expect(saveBotSkill(userDataDir, 'bot-1', { ...SAMPLE, slug, body: 'must reject foreign gid' }))
          .rejects.toMatchObject({ code: 'EPERM' });
        expect(await fs.readFile(filePath, 'utf8')).toBe(LEGACY_SOURCE);
        expect(await listTempFiles(skillDir)).toEqual([]);

        await fs.chown(filePath, process.getuid(), process.getgid());
        const upgraded = await readBotSkill(userDataDir, 'bot-1', slug);
        expect(upgraded).toMatchObject({ slug, name: 'Legacy Skill', body: 'keep legacy body intact' });
        expect(await fs.readFile(filePath, 'utf8')).toContain('displayName: "Legacy Skill"');
        expect(await listTempFiles(skillDir)).toEqual([]);
      } finally {
        await fs.rm(foreignScratch, { recursive: true, force: true });
      }
    },
  );
});

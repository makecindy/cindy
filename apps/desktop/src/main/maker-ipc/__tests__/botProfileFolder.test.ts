/**
 * 伙伴的家 —— 摊开在磁盘上的档案。
 *
 * 这一组盯住三件事:**别覆盖用户改过的文件**、**别把半截文件留在盘上**、
 * **搬家不能弄丢技能**。前两条是数据安全,第三条是「一个伙伴一个家」这次改动
 * 唯一有丢东西风险的地方。
 */

import { promises as fs } from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  BOT_PROFILE_TEXT_MAX_BYTES,
  BotProfileFolderError,
  botProfileDir,
  ensureBotContentDirs,
  ensureBotWorkspaceDir,
  migrateLegacyBotProfileFolder,
  migrateBotProfileFolder,
  readBotProfileFolder,
  removeBotProfileFolder,
  writeBotProfileFolder,
} from '../botProfileFolder';

let root = '';

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'bot-profile-folder-'));
});

afterEach(async () => {
  await fs.rm(root, { recursive: true, force: true });
});

const SEED = {
  identitySource: '你是纸老虎，一个爱做菜的厨子。',
  userContextSource: 'Chris 住在上海。',
  config: { memory: true, mcpServers: ['companion_connections'] },
};

describe('伙伴的家', () => {
  it('读一个还不存在的家:全是空值,不抛', async () => {
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content).toEqual({
      identitySource: '',
      userContextSource: '',
      systemPromptOverride: '',
      config: {},
    });
  });

  it('写进去的东西按 Hermes 同一套路径落盘,读回来一致', async () => {
    await writeBotProfileFolder(root, 'bot-a', {
      identitySource: SEED.identitySource,
      userContextSource: SEED.userContextSource,
      systemPromptOverride: '整段覆盖',
      config: SEED.config,
    });
    const home = botProfileDir(root, 'bot-a');
    // 路径与 Hermes 对齐 —— 用户拿编辑器打开时看到的是同一套名字。
    expect(await fs.readFile(path.join(home, 'SOUL.md'), 'utf8')).toBe(SEED.identitySource);
    expect(await fs.readFile(path.join(home, 'memories', 'USER.md'), 'utf8')).toBe(
      SEED.userContextSource,
    );

    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe(SEED.identitySource);
    expect(content.userContextSource).toBe(SEED.userContextSource);
    expect(content.systemPromptOverride).toBe('整段覆盖');
    expect(content.config).toEqual(SEED.config);
  });

  it('只写传进来的那几项,没传的原样不动', async () => {
    await writeBotProfileFolder(root, 'bot-a', { identitySource: '一', config: { a: 1 } });
    await writeBotProfileFolder(root, 'bot-a', { identitySource: '二' });
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe('二');
    expect(content.config).toEqual({ a: 1 });
  });

  it('config.json 被手改坏了也不卡死伙伴,回落到空', async () => {
    await writeBotProfileFolder(root, 'bot-a', { identitySource: '在' });
    await fs.writeFile(path.join(botProfileDir(root, 'bot-a'), 'config.json'), '{ 坏掉的', 'utf8');
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.config).toEqual({});
    // 灵魂还在 —— 一个坏文件只影响它自己。
    expect(content.identitySource).toBe('在');
  });

  /*
    伙伴或用户自己往家里放的东西,这个模块不认也不碰 —— 它只读有代码消费的那
    几个槽。早前这里会把 `knowledge/` 的文件名列出来送进提示词,那是照着 Hermes
    的目录清单自己发明的机制(Hermes 从不这么做),而且只给名字不给路径,模型照着
    去读只会拿到一串打不开。现在改成告诉伙伴家在哪,它自己去翻。
  */
  it('家里的其它文件原样躺着,不被这个模块读走也不被它动', async () => {
    const home = botProfileDir(root, 'bot-a');
    await writeBotProfileFolder(root, 'bot-a', { identitySource: '在' });
    await fs.mkdir(path.join(home, 'knowledge'), { recursive: true });
    await fs.writeFile(path.join(home, 'knowledge', '报价口径.md'), '按人天', 'utf8');

    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe('在');
    expect(Object.keys(content).sort()).toEqual([
      'config',
      'identitySource',
      'systemPromptOverride',
      'userContextSource',
    ]);
    // 文件还在原地,内容一个字没动。
    expect(await fs.readFile(path.join(home, 'knowledge', '报价口径.md'), 'utf8')).toBe('按人天');
  });

  it('写完不留临时文件 —— 断电只会是旧的或新的,不会是半截', async () => {
    await writeBotProfileFolder(root, 'bot-a', { identitySource: SEED.identitySource });
    const entries = await fs.readdir(botProfileDir(root, 'bot-a'));
    expect(entries.some((name) => name.includes('.tmp-'))).toBe(false);
  });

  it('超过上限的正文写不进去:伙伴可以自己写,但不能把磁盘写满', async () => {
    await expect(
      writeBotProfileFolder(root, 'bot-a', {
        identitySource: 'x'.repeat(BOT_PROFILE_TEXT_MAX_BYTES + 1),
      }),
    ).rejects.toBeInstanceOf(BotProfileFolderError);
  });

  it('botId 不能带路径穿越', async () => {
    await expect(readBotProfileFolder(root, '../../etc')).resolves.toBeTruthy();
    // 净化之后仍落在 bots/ 下面,没跑出去。
    expect(botProfileDir(root, '../../etc').startsWith(path.join(root, 'bots'))).toBe(true);
  });

  it('deleting one canonical ID preserves the other companion identity, skills and workspace', async () => {
    for (const id of ['bot-a', 'bot-a-1']) {
      await writeBotProfileFolder(root, id, { identitySource: id });
      for (const dir of ['skills', 'workspace']) {
        await fs.mkdir(path.join(botProfileDir(root, id), dir), { recursive: true });
        await fs.writeFile(path.join(botProfileDir(root, id), dir, 'keep.md'), id);
      }
    }
    await removeBotProfileFolder(root, 'bot-a');
    expect((await readBotProfileFolder(root, 'bot-a-1')).identitySource).toBe('bot-a-1');
    for (const dir of ['skills', 'workspace']) {
      expect(await fs.readFile(path.join(botProfileDir(root, 'bot-a-1'), dir, 'keep.md'), 'utf8')).toBe('bot-a-1');
    }
  });

  it('删除伙伴时整个家一起走,不存在也不抛', async () => {
    await writeBotProfileFolder(root, 'bot-a', { identitySource: '在' });
    await removeBotProfileFolder(root, 'bot-a');
    expect((await readBotProfileFolder(root, 'bot-a')).identitySource).toBe('');
    await expect(removeBotProfileFolder(root, 'bot-a')).resolves.toBeUndefined();
  });

  // #10568: deleting Home must unlink its relocated workspace, never recursively
  // traverse the junction into the user-selected data-disk directory.
  it('preserves a relocated workspace target when its companion is deleted', async () => {
    const home = botProfileDir(root, 'bot-a');
    const target = path.join(root, 'data-disk');
    await fs.mkdir(home, { recursive: true });
    await fs.mkdir(target);
    await fs.writeFile(path.join(target, 'keep.txt'), 'user-work');
    await fs.symlink(target, path.join(home, 'workspace'), process.platform === 'win32' ? 'junction' : 'dir');
    await removeBotProfileFolder(root, 'bot-a');
    expect(await fs.readFile(path.join(target, 'keep.txt'), 'utf8')).toBe('user-work');
  });
});

describe('搬家', () => {
  it('copies a legacy shared Home into the owner namespace without deleting the source', async () => {
    const legacyRoot = path.join(root, 'legacy');
    const ownerRoot = path.join(root, 'owners', 'owner-a');
    await writeBotProfileFolder(legacyRoot, 'bot-a', {
      identitySource: '旧身份',
      userContextSource: '旧画像',
    });
    await fs.mkdir(path.join(botProfileDir(legacyRoot, 'bot-a'), 'skills', 'legacy-skill'), {
      recursive: true,
    });
    await fs.writeFile(
      path.join(botProfileDir(legacyRoot, 'bot-a'), 'skills', 'legacy-skill', 'SKILL.md'),
      'legacy',
      'utf8',
    );
    // Bot Memory can initialize first; that must not make Profile migration
    // mistake the partially-created Home for a completed migration.
    await fs.mkdir(path.join(botProfileDir(ownerRoot, 'bot-a'), 'memories'), { recursive: true });
    await fs.writeFile(
      path.join(botProfileDir(ownerRoot, 'bot-a'), 'memories', 'MEMORY.md'),
      'new authoritative index',
      'utf8',
    );

    expect(await migrateLegacyBotProfileFolder(ownerRoot, legacyRoot, 'bot-a')).toBe(true);
    expect((await readBotProfileFolder(ownerRoot, 'bot-a')).identitySource).toBe('旧身份');
    expect((await readBotProfileFolder(legacyRoot, 'bot-a')).identitySource).toBe('旧身份');
    expect(
      await fs.readFile(path.join(botProfileDir(ownerRoot, 'bot-a'), 'memories', 'MEMORY.md'), 'utf8'),
    ).toBe('new authoritative index');
    expect(await migrateLegacyBotProfileFolder(ownerRoot, legacyRoot, 'bot-a')).toBe(false);

    const contentDirs = await ensureBotContentDirs(ownerRoot, 'bot-a', legacyRoot);
    expect(contentDirs).toEqual([
      path.join(botProfileDir(ownerRoot, 'bot-a'), 'workspace'),
    ]);
  });

  it('binds a legacy Home to the first owner and removes that claimed source on delete', async () => {
    const legacyRoot = path.join(root, 'legacy');
    const ownerA = path.join(root, 'owners', 'owner-a');
    const ownerB = path.join(root, 'owners', 'owner-b');
    await writeBotProfileFolder(legacyRoot, 'bot-a', { identitySource: '只属于 A' });

    expect(await migrateLegacyBotProfileFolder(ownerA, legacyRoot, 'bot-a')).toBe(true);
    expect(await migrateLegacyBotProfileFolder(ownerB, legacyRoot, 'bot-a')).toBe(false);
    expect((await readBotProfileFolder(ownerB, 'bot-a')).identitySource).toBe('');

    await removeBotProfileFolder(ownerA, 'bot-a', legacyRoot);
    await expect(fs.access(botProfileDir(ownerA, 'bot-a'))).rejects.toBeTruthy();
    await expect(fs.access(botProfileDir(legacyRoot, 'bot-a'))).rejects.toBeTruthy();
  });

  it.runIf(process.platform !== 'win32')('does not follow symlinks while importing a legacy Home', async () => {
    const legacyRoot = path.join(root, 'legacy');
    const ownerRoot = path.join(root, 'owners', 'owner-a');
    const outside = path.join(root, 'outside-secret.txt');
    await writeBotProfileFolder(legacyRoot, 'bot-a', { identitySource: '旧身份' });
    await fs.writeFile(outside, 'must not be imported', 'utf8');
    const link = path.join(botProfileDir(legacyRoot, 'bot-a'), 'workspace', 'outside-link');
    await fs.mkdir(path.dirname(link), { recursive: true });
    await fs.symlink(outside, link);

    expect(await migrateLegacyBotProfileFolder(ownerRoot, legacyRoot, 'bot-a')).toBe(true);
    await expect(
      fs.access(path.join(botProfileDir(ownerRoot, 'bot-a'), 'workspace', 'outside-link')),
    ).rejects.toBeTruthy();
  });

  it('第一次迁移用数据库里的当前值播种', async () => {
    const result = await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(result.seeded).toBe(true);
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe(SEED.identitySource);
    expect(content.userContextSource).toBe(SEED.userContextSource);
    expect(content.config).toEqual(SEED.config);
  });

  // 2026-11-28：伙伴家里那份 config.json 一直指着早已不用的型号，按它报模型名就会错。
  // 模型路由在伙伴冻结快照与会话上，家不存、不读，老文件迁移时清理。
  it('模型路由不进家：播种时剥掉', async () => {
    await migrateBotProfileFolder(root, 'bot-a', { ...SEED, config: { ...SEED.config, harness: 'codex', providerId: 'openai',
      model: 'gpt-6.1-sol', effort: 'medium', modelChain: [{ model: 'gpt-6.1-sol' }], agentDeviceId: 'phone-device' } });
    const raw = JSON.parse(await fs.readFile(path.join(botProfileDir(root, 'bot-a'), 'config.json'), 'utf8'));
    expect(raw).toEqual(SEED.config);
  });

  it('旧文件还没清理时，读取也不把模型名交出去', async () => {
    await fs.mkdir(botProfileDir(root, 'bot-a'), { recursive: true });
    await fs.writeFile(path.join(botProfileDir(root, 'bot-a'), 'config.json'),
      JSON.stringify({ memory: true, harness: 'codex', model: 'gpt-6.1-sol', agentDeviceId: 'phone-device' }));
    expect((await readBotProfileFolder(root, 'bot-a')).config).toEqual({ memory: true });
  });

  it('已有的家带着上次播种的模型名：迁移时清掉，其它字段原样', async () => {
    await fs.mkdir(botProfileDir(root, 'bot-a'), { recursive: true });
    const file = path.join(botProfileDir(root, 'bot-a'), 'config.json');
    await fs.writeFile(file, JSON.stringify({ memory: false, mcpServers: ['x'], harness: 'codex', providerId: 'openai',
      model: 'gpt-6.1-sol', effort: 'medium', modelChain: [{ model: 'gpt-6.1-sol' }], agentDeviceId: 'phone-device' }));
    await fs.writeFile(path.join(botProfileDir(root, 'bot-a'), 'SOUL.md'), '已经建好的家');
    const result = await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(result.seeded).toBe(false);
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ memory: false, mcpServers: ['x'] });
  });

  it('手改坏的 config.json 原样留着，不因为清理而覆盖', async () => {
    await fs.mkdir(botProfileDir(root, 'bot-a'), { recursive: true });
    const file = path.join(botProfileDir(root, 'bot-a'), 'config.json');
    await fs.writeFile(file, '{ model: gpt-6.1-sol, ');
    await fs.writeFile(path.join(botProfileDir(root, 'bot-a'), 'SOUL.md'), '已经建好的家');
    await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(await fs.readFile(file, 'utf8')).toBe('{ model: gpt-6.1-sol, ');
  });

  // 清理是「读一整份、再写回」两步：中间用户保存了别的字段时，旧副本不能盖掉新内容。
  it('清理期间用户刚好保存了 config.json：跳过清理，不覆盖新内容', async () => {
    await fs.mkdir(botProfileDir(root, 'bot-a'), { recursive: true });
    const file = path.join(botProfileDir(root, 'bot-a'), 'config.json');
    await fs.writeFile(file, JSON.stringify({ memory: true, model: 'gpt-6.1-sol' }));
    await fs.writeFile(path.join(botProfileDir(root, 'bot-a'), 'SOUL.md'), '已经建好的家');
    const real = fs.readFile.bind(fs);
    const realWrite = fs.writeFile.bind(fs);
    let reads = 0;
    const simulatedSave = JSON.stringify({ memory: false, model: 'gpt-6.1-sol' });
    const spy = vi.spyOn(fs, 'readFile').mockImplementation(((target: Parameters<typeof fs.readFile>[0], options?: Parameters<typeof fs.readFile>[1]) => {
      if (String(target) === file) {
        reads += 1;
        // The user's save lands between the read and the rewrite.
        if (reads > 1) return realWrite(file, simulatedSave).then(() => simulatedSave);
      }
      return real(target as never, options as never);
    }) as typeof fs.readFile);
    try {
      await migrateBotProfileFolder(root, 'bot-a', SEED);
    } finally {
      spy.mockRestore();
    }
    expect(JSON.parse(await fs.readFile(file, 'utf8'))).toEqual({ memory: false, model: 'gpt-6.1-sol' });
  });

  it('已经有家了就整个跳过,绝不覆盖用户改过的灵魂', async () => {
    await writeBotProfileFolder(root, 'bot-a', { identitySource: '用户自己改过的' });
    const result = await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(result.seeded).toBe(false);
    expect((await readBotProfileFolder(root, 'bot-a')).identitySource).toBe('用户自己改过的');
  });

  it('缺 SOUL.md 时只补缺失的文件,留着的用户档案不被重置', async () => {
    await writeBotProfileFolder(root, 'bot-a', { userContextSource: '用户手改的档案' });
    const result = await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(result.seeded).toBe(true);
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe(SEED.identitySource);
    expect(content.userContextSource).toBe('用户手改的档案');
    expect(content.config).toEqual(SEED.config);
  });

  it('检查之后用户刚好保存了文件:补种原子地让路,不覆盖刚保存的内容', async () => {
    await writeBotProfileFolder(root, 'bot-a', {
      identitySource: '编辑器刚保存的灵魂',
      userContextSource: '编辑器刚保存的档案',
    });
    // The existence check still saw nothing: the save landed right after it.
    const access = vi.spyOn(fs, 'access').mockRejectedValueOnce(Object.assign(new Error('ENOENT'), { code: 'ENOENT' }));
    try {
      const result = await migrateBotProfileFolder(root, 'bot-a', SEED);
      expect(result.seeded).toBe(false);
    } finally {
      access.mockRestore();
    }
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe('编辑器刚保存的灵魂');
    expect(content.userContextSource).toBe('编辑器刚保存的档案');
    // No temp files are left in the user's folder.
    const home = botProfileDir(root, 'bot-a');
    expect((await fs.readdir(home)).filter((name) => name.includes('.tmp-'))).toEqual([]);
    expect((await fs.readdir(path.join(home, 'memories'))).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('不支持硬链接的文件系统确认不存在后 rename 补种:只补缺失的文件,不直接写目标,不留临时文件', async () => {
    await writeBotProfileFolder(root, 'bot-a', { userContextSource: '用户手改的档案' });
    const link = vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    const writeFile = vi.spyOn(fs, 'writeFile');
    try {
      expect((await migrateBotProfileFolder(root, 'bot-a', SEED)).seeded).toBe(true);
      // Content only ever reaches a target path complete, through a rename.
      for (const [target] of writeFile.mock.calls) {
        expect(String(target)).toMatch(/\.tmp-/);
      }
    } finally {
      link.mockRestore();
      writeFile.mockRestore();
    }
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe(SEED.identitySource);
    expect(content.userContextSource).toBe('用户手改的档案');
    expect(content.config).toEqual(SEED.config);
    const home = botProfileDir(root, 'bot-a');
    const leftovers = [...await fs.readdir(home), ...await fs.readdir(path.join(home, 'memories'))]
      .filter((name) => name.includes('.tmp-'));
    expect(leftovers).toEqual([]);
  });

  it('link 报权限、空间等其他错误时不走 rename 回退,原样抛出,不补种', async () => {
    const link = vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' }));
    const rename = vi.spyOn(fs, 'rename');
    const home = botProfileDir(root, 'bot-a');
    try {
      await expect(migrateBotProfileFolder(root, 'bot-a', SEED)).rejects.toMatchObject({ code: 'ENOSPC' });
      // No replacing rename onto a target path.
      expect(rename).not.toHaveBeenCalled();
    } finally {
      link.mockRestore();
      rename.mockRestore();
    }
    await expect(fs.access(path.join(home, 'SOUL.md'))).rejects.toBeTruthy();
    await expect(fs.access(path.join(home, 'memories', 'USER.md'))).rejects.toBeTruthy();
    expect((await fs.readdir(path.join(home, 'memories'))).filter((name) => name.includes('.tmp-'))).toEqual([]);
  });

  it('不支持硬链接且 rename 失败时不留半截目标,下一次补种照常补齐', async () => {
    const link = vi.spyOn(fs, 'link').mockRejectedValue(Object.assign(new Error('EPERM'), { code: 'EPERM' }));
    const realRename = fs.rename.bind(fs);
    const rename = vi.spyOn(fs, 'rename').mockImplementation(async (from, to) => {
      if (String(to).endsWith('SOUL.md')) throw Object.assign(new Error('EIO'), { code: 'EIO' });
      return realRename(from, to);
    });
    const home = botProfileDir(root, 'bot-a');
    try {
      await expect(migrateBotProfileFolder(root, 'bot-a', SEED)).rejects.toMatchObject({ code: 'EIO' });
    } finally {
      rename.mockRestore();
    }
    try {
      await expect(fs.access(path.join(home, 'SOUL.md'))).rejects.toBeTruthy();
      expect((await fs.readdir(home)).filter((name) => name.includes('.tmp-'))).toEqual([]);
      expect((await migrateBotProfileFolder(root, 'bot-a', SEED)).seeded).toBe(true);
    } finally {
      link.mockRestore();
    }
    expect((await readBotProfileFolder(root, 'bot-a')).identitySource).toBe(SEED.identitySource);
  });

  it('SOUL.md 之外的槽写失败时不落 SOUL.md,下一次仍会补齐,而不是把缺失的 USER.md 当成清空', async () => {
    const realWriteFile = fs.writeFile.bind(fs);
    const writeFile = vi.spyOn(fs, 'writeFile').mockImplementation(async (target, data, options) => {
      if (String(target).includes('USER.md.tmp-')) {
        await realWriteFile(target, String(data).slice(0, 2), options);
        throw Object.assign(new Error('ENOSPC'), { code: 'ENOSPC' });
      }
      return realWriteFile(target, data, options);
    });
    const home = botProfileDir(root, 'bot-a');
    try {
      await expect(migrateBotProfileFolder(root, 'bot-a', SEED)).rejects.toMatchObject({ code: 'ENOSPC' });
    } finally {
      writeFile.mockRestore();
    }
    // SOUL.md marks a seeded Home, so it must not exist while a sibling slot is missing.
    await expect(fs.access(path.join(home, 'SOUL.md'))).rejects.toBeTruthy();
    // The half-written temp file does not linger either.
    expect((await fs.readdir(path.join(home, 'memories'))).filter((name) => name.includes('.tmp-'))).toEqual([]);

    expect((await migrateBotProfileFolder(root, 'bot-a', SEED)).seeded).toBe(true);
    const content = await readBotProfileFolder(root, 'bot-a');
    expect(content.identitySource).toBe(SEED.identitySource);
    expect(content.userContextSource).toBe(SEED.userContextSource);
    expect(content.config).toEqual(SEED.config);
  });

  it('技能从旧目录整体搬进新家,内容与 slug 都不变', async () => {
    const legacy = path.join(root, 'bot-skills', 'bot-a');
    await fs.mkdir(path.join(legacy, 'skills', 'weekly-report'), { recursive: true });
    await fs.writeFile(
      path.join(legacy, 'skills', 'weekly-report', 'SKILL.md'),
      '# 周报怎么写',
      'utf8',
    );
    await fs.mkdir(path.join(legacy, '.claude-plugin'), { recursive: true });
    await fs.writeFile(
      path.join(legacy, '.claude-plugin', 'plugin.json'),
      '{"name":"bot-a"}',
      'utf8',
    );

    const result = await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(result.skillsMoved).toBe(true);

    const home = botProfileDir(root, 'bot-a');
    expect(
      await fs.readFile(path.join(home, 'skills', 'weekly-report', 'SKILL.md'), 'utf8'),
    ).toBe('# 周报怎么写');
    // plugin 清单跟着走,否则 Claude Code 挂不起这个本地 plugin。
    expect(await fs.readFile(path.join(home, '.claude-plugin', 'plugin.json'), 'utf8')).toBe(
      '{"name":"bot-a"}',
    );
    // 旧目录清干净,不留半份。
    await expect(fs.access(legacy)).rejects.toBeTruthy();
  });

  it('重复迁移不动已经搬好的技能', async () => {
    const legacy = path.join(root, 'bot-skills', 'bot-a');
    await fs.mkdir(path.join(legacy, 'skills', 's1'), { recursive: true });
    await fs.writeFile(path.join(legacy, 'skills', 's1', 'SKILL.md'), 'v1', 'utf8');
    await migrateBotProfileFolder(root, 'bot-a', SEED);

    // 搬完之后用户又改了技能正文;再迁一次不能把它冲掉。
    const home = botProfileDir(root, 'bot-a');
    await fs.writeFile(path.join(home, 'skills', 's1', 'SKILL.md'), 'v2', 'utf8');
    const again = await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(again.seeded).toBe(false);
    expect(again.skillsMoved).toBe(false);
    expect(await fs.readFile(path.join(home, 'skills', 's1', 'SKILL.md'), 'utf8')).toBe('v2');
  });

  it('没有旧技能目录时安静跳过 —— 新伙伴的常态', async () => {
    const result = await migrateBotProfileFolder(root, 'bot-a', SEED);
    expect(result).toEqual({ seeded: true, skillsMoved: false });
  });
});

describe('strict reads (cloud companions)', () => {
  // chmod cannot make a file unreadable on Windows.
  it.skipIf(process.platform === 'win32')('treats a missing file as empty but never an unreadable one', async () => {
    expect((await readBotProfileFolder(root, 'bot-a', { strict: true })).identitySource).toBe('');
    await writeBotProfileFolder(root, 'bot-a', { identitySource: SEED.identitySource });
    const soul = path.join(botProfileDir(root, 'bot-a'), 'SOUL.md');
    await fs.chmod(soul, 0o000);
    try {
      // The lenient reader still renders the settings page; the strict one refuses to report "empty".
      expect((await readBotProfileFolder(root, 'bot-a')).identitySource).toBe('');
      await expect(readBotProfileFolder(root, 'bot-a', { strict: true })).rejects.toMatchObject({ code: 'EACCES' });
    } finally {
      await fs.chmod(soul, 0o600);
    }
  });
});

describe('decoupled default buddy workspace root (#10568)', () => {
  it('provisions brand-new buddies under the configured custom root and guards against offline drives', async () => {
    const { BUDDY_WORKSPACE_SETTINGS_FILENAME } = await import('../../buddy-workspace-settings.js');
    const { workspaceMoveStatus } = await import('../../workspace-migration/service.js');

    // Existing buddy created before setting the custom root stays on the default path.
    const existingWs = await ensureBotWorkspaceDir(root, 'bot-existing');
    await fs.writeFile(path.join(existingWs, 'old.txt'), 'stays-put');

    const customRoot = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-buddy-ws-root-'));
    try {
      await fs.writeFile(
        path.join(root, BUDDY_WORKSPACE_SETTINGS_FILENAME),
        JSON.stringify({ directory: customRoot, previousDirectories: [customRoot] }),
      );

      // Existing buddy is unaffected.
      expect(await ensureBotWorkspaceDir(root, 'bot-existing')).toBe(existingWs);
      expect((await fs.lstat(existingWs)).isSymbolicLink()).toBe(false);

      // Brand-new buddy is provisioned directly on the custom root with a link at the logical path.
      const newWs = await ensureBotWorkspaceDir(root, 'bot-new');
      expect((await fs.lstat(newWs)).isSymbolicLink()).toBe(true);
      const physical = await fs.realpath(newWs);
      expect(path.dirname(physical)).toBe(await fs.realpath(customRoot));
      await fs.writeFile(path.join(newWs, 'draft.md'), 'stored-on-custom-root');
      expect(await fs.readFile(path.join(physical, 'draft.md'), 'utf8')).toBe('stored-on-custom-root');

      const status = await workspaceMoveStatus(root, 'bot-new');
      expect(status).toMatchObject({
        phase: 'completed',
        workspaceAvailable: true,
        backupRemaining: false,
      });

      // Removing the custom target must fail explicitly instead of silently recreating an empty folder.
      await fs.rm(physical, { recursive: true, force: true });
      await expect(ensureBotWorkspaceDir(root, 'bot-new')).rejects.toThrow(
        'MOVED_WORKSPACE_UNAVAILABLE',
      );
    } finally {
      await fs.rm(customRoot, { recursive: true, force: true });
    }
  });

  it('fails explicitly when creating a new buddy while the configured custom root is offline', async () => {
    const { BUDDY_WORKSPACE_SETTINGS_FILENAME } = await import('../../buddy-workspace-settings.js');
    const missingRoot = path.join(os.tmpdir(), `cindy-missing-root-${Date.now()}`);
    await fs.writeFile(
      path.join(root, BUDDY_WORKSPACE_SETTINGS_FILENAME),
      JSON.stringify({ directory: missingRoot, previousDirectories: [] }),
    );
    await expect(ensureBotWorkspaceDir(root, 'bot-offline')).rejects.toThrow(
      'BUDDY_WORKSPACE_ROOT_UNAVAILABLE',
    );
  });

  // #11999 review (zqchris, 2026-12-02T00:10Z P1-1), unit tier through writeBotProfileFolder:
  // a cancelled cloud restore or profile repair must re-check assertCurrent right before fs.rename,
  // clean up its temporary file on abort, and leave the replacement companion's files and directory untouched.
  it('aborts writeBotProfileFolder right before rename on rebind, cleans temp files, and preserves replacement content', async () => {
    const botId = 'bot-rebind';
    const dir = botProfileDir(root, botId);
    await writeBotProfileFolder(root, botId, {
      identitySource: 'replacement soul',
      systemPromptOverride: 'replacement prompt',
    });
    await fs.mkdir(path.join(dir, 'extra'), { recursive: true });
    await fs.writeFile(path.join(dir, 'extra', 'keep.txt'), 'keep', 'utf8');

    let valid = true;
    const assertCurrent = () => { if (!valid) throw new Error('COMPANION_CHANGED'); };
    const realWriteFile = fs.writeFile.bind(fs);
    const writeSpy = vi.spyOn(fs, 'writeFile').mockImplementation(async (...args) => {
      const result = await realWriteFile(...args);
      // Invalidate right after the temp file is written and before fs.rename runs.
      valid = false;
      return result;
    });
    try {
      await expect(writeBotProfileFolder(
        root,
        botId,
        { systemPromptOverride: 'stale prompt', identitySource: 'stale soul' },
        { assertCurrent },
      )).rejects.toThrow('COMPANION_CHANGED');
    } finally {
      writeSpy.mockRestore();
    }

    const after = await readBotProfileFolder(root, botId);
    expect(after.systemPromptOverride).toBe('replacement prompt');
    expect(after.identitySource).toBe('replacement soul');
    expect(await fs.readFile(path.join(dir, 'extra', 'keep.txt'), 'utf8')).toBe('keep');
    expect((await fs.readdir(dir)).filter(name => name.includes('.tmp-'))).toEqual([]);
  });
});

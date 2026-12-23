import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import {
  __clearSubagentDefinitionsCacheForTests,
  classifySubagentEntry,
  SubagentScanBudgetError,
  discoverSubagentDefinitions,
} from '../subagent-definitions.js';

let root: string;
const directoryLinkType = process.platform === 'win32' ? 'junction' : 'dir';

const symbolicLinkDirent = {
  isDirectory: () => false,
  isFile: () => false,
  isSymbolicLink: () => true,
};

async function writeAgent(dir: string, file: string, frontmatter: string, body = 'prompt body') {
  await fs.mkdir(dir, { recursive: true });
  const fm = /(^|\n)description:/.test(frontmatter)
    ? frontmatter
    : `${frontmatter}\ndescription: fixture agent`;
  await fs.writeFile(path.join(dir, file), `---\n${fm}\n---\n${body}\n`, 'utf8');
}

beforeEach(async () => {
  root = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-subagent-'));
});

async function discoverInFixture(
  options: Parameters<typeof discoverSubagentDefinitions>[0],
): ReturnType<typeof discoverSubagentDefinitions> {
  const found = await discoverSubagentDefinitions(options);
  const prefixes = new Set([root]);
  try {
    prefixes.add(await fs.realpath(root));
  } catch {
  }
  return found.filter((f) => [...prefixes].some((p) => f.filePath.startsWith(p + path.sep)));
}

afterEach(async () => {
  vi.restoreAllMocks();
  __clearSubagentDefinitionsCacheForTests();
  await fs.rm(root, { recursive: true, force: true });
});

describe('discoverSubagentDefinitions', () => {
  it('读出 frontmatter 声明的 model 与正文', async () => {
    const wd = path.join(root, 'repo');
    await writeAgent(
      path.join(wd, '.claude', 'agents'),
      'x-search.md',
      'name: x-search\ndescription: 搜 X\nmodel: xai/grok-4.5',
      '你负责搜 X。',
    );

    const found = await discoverInFixture({
      workingDir: wd,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({
      name: 'x-search',
      scope: 'project',
      declaredModel: 'xai/grok-4.5',
    });
  });

  it('model: inherit 与空值都归一成「未声明」(平台语义等同没写)', async () => {
    const dir = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(dir, 'a.md', 'name: a\nmodel: inherit');
    await writeAgent(dir, 'b.md', 'name: b\nmodel: "  "');
    await writeAgent(dir, 'c.md', 'name: c');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name).sort()).toEqual(['a', 'b', 'c']);
    expect(found.every((f) => f.declaredModel === undefined)).toBe(true);
  });

  it('递归子目录(平台允许用子目录归类,身份只认 name)', async () => {
    await writeAgent(
      path.join(root, 'repo', '.claude', 'agents', 'review', 'deep'),
      'sec.md',
      'name: security-review\nmodel: opus',
    );

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['security-review']);
  });

  it('项目作用域优先于用户作用域(同名取项目)', async () => {
    const home = path.join(root, 'home', '.claude');
    await writeAgent(path.join(home, 'agents'), 'dup.md', 'name: dup\nmodel: haiku');
    await writeAgent(
      path.join(root, 'repo', '.claude', 'agents'),
      'dup.md',
      'name: dup\nmodel: opus',
    );

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: home },
    });

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ scope: 'project', declaredModel: 'opus' });
  });

  it('向上逐级查找项目目录,近者优先', async () => {
    const outer = path.join(root, 'repo');
    const inner = path.join(outer, 'packages', 'app');
    await fs.mkdir(inner, { recursive: true });
    await writeAgent(path.join(outer, '.claude', 'agents'), 'n.md', 'name: n\nmodel: far');
    await writeAgent(path.join(inner, '.claude', 'agents'), 'n.md', 'name: n\nmodel: near');

    const found = await discoverInFixture({
      workingDir: inner,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found).toHaveLength(1);
    expect(found[0].declaredModel).toBe('near');
  });

  it('也扫用户作用域', async () => {
    const home = path.join(root, 'home', '.claude');
    await writeAgent(path.join(home, 'agents'), 'u.md', 'name: u\nmodel: sonnet');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo-without-agents'),
      env: { CLAUDE_CONFIG_DIR: home },
    });

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ name: 'u', scope: 'user', declaredModel: 'sonnet' });
  });

  it('缺 name / 缺 description 的不收,但纯空白 description 要收(与 cc 的谓词逐字一致)', async () => {
    const dir = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(dir, 'ok.md', 'name: ok\ndescription: 正常\nmodel: opus');
    await fs.mkdir(dir, { recursive: true });
    await fs.writeFile(
      path.join(dir, 'no-name.md'),
      '---\ndescription: 没写 name\nmodel: opus\n---\nbody\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'blank-desc.md'),
      '---\nname: blank-desc\ndescription: "  "\nmodel: opus\n---\nbody\n',
      'utf8',
    );
    await fs.writeFile(
      path.join(dir, 'desc-missing.md'),
      '---\nname: desc-missing\nmodel: opus\n---\nbody\n',
      'utf8',
    );
    await fs.writeFile(path.join(dir, 'plain.md'), '没有 frontmatter 的普通 md\n', 'utf8');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name).sort()).toEqual(['blank-desc', 'ok']);
  });

  it('用传入 env 的 CLAUDE_CONFIG_DIR 定位用户作用域,而不是 process.env', async () => {
    const isolated = path.join(root, 'userData', 'claude-home');
    await writeAgent(path.join(isolated, 'agents'), 'iso.md', 'name: iso\nmodel: xai/grok-4.5');
    const originalConfigDir = process.env.CLAUDE_CONFIG_DIR;
    process.env.CLAUDE_CONFIG_DIR = path.join(root, 'wrong-home');
    try {
      const found = await discoverInFixture({
        workingDir: path.join(root, 'repo-without-agents'),
        env: { CLAUDE_CONFIG_DIR: isolated },
      });
      expect(found.map((f) => f.name)).toEqual(['iso']);
    } finally {
      if (originalConfigDir === undefined) delete process.env.CLAUDE_CONFIG_DIR;
      else process.env.CLAUDE_CONFIG_DIR = originalConfigDir;
    }
  });

  it('递入 env 没有 CLAUDE_CONFIG_DIR 时,回落 host env 的同名值', async () => {
    const hostHome = path.join(root, 'host-home');
    await writeAgent(path.join(hostHome, 'agents'), 'h.md', 'name: from-host-env\nmodel: opus');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo-without-agents'),
      env: {},
      hostEnv: { CLAUDE_CONFIG_DIR: hostHome },
    });

    expect(found.map((f) => f.name)).toEqual(['from-host-env']);
  });

  it('递入 env 的 CLAUDE_CONFIG_DIR 压过 host env(dev 多实例重定向必须胜出)', async () => {
    const childHome = path.join(root, 'userData', 'claude-home');
    const hostHome = path.join(root, 'host-home');
    await writeAgent(path.join(childHome, 'agents'), 'c.md', 'name: from-child-env\nmodel: opus');
    await writeAgent(path.join(hostHome, 'agents'), 'h.md', 'name: from-host-env\nmodel: opus');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo-without-agents'),
      env: { CLAUDE_CONFIG_DIR: childHome },
      hostEnv: { CLAUDE_CONFIG_DIR: hostHome },
    });

    expect(found.map((f) => f.name)).toEqual(['from-child-env']);
  });

  it('跟随软链的 agent 定义文件', async () => {
    if (process.platform === 'win32') {
      const link = path.join(root, 'repo', '.claude', 'agents', 'reviewer.md');
      const visited: string[] = [];
      const kind = await classifySubagentEntry(symbolicLinkDirent, link, async (entryPath) => {
        visited.push(entryPath);
        return { isDirectory: () => false, isFile: () => true };
      });

      expect(visited).toEqual([link]);
      expect(kind).toBe('file');
      return;
    }

    const real = path.join(root, 'shared');
    await writeAgent(real, 'reviewer.md', 'name: reviewer\nmodel: xai/grok-4.5');
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await fs.mkdir(agents, { recursive: true });
    await fs.symlink(path.join(real, 'reviewer.md'), path.join(agents, 'reviewer.md'));

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['reviewer']);
    expect(found[0].declaredModel).toBe('xai/grok-4.5');
  });

  it('跟随软链目录', async () => {
    const real = path.join(root, 'shared-agents');
    await writeAgent(real, 'a.md', 'name: linked-dir-agent\nmodel: opus');
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await fs.mkdir(agents, { recursive: true });
    await fs.symlink(real, path.join(agents, 'shared'), directoryLinkType);

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['linked-dir-agent']);
  });

  it('悬空软链跳过,不影响同目录其它定义', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(agents, 'ok.md', 'name: ok\nmodel: opus');
    if (process.platform === 'win32') {
      const link = path.join(agents, 'dead.md');
      const kind = await classifySubagentEntry(symbolicLinkDirent, link, async () => {
        throw Object.assign(new Error('missing target'), { code: 'ENOENT' });
      });
      expect(kind).toBeUndefined();

      const found = await discoverInFixture({
        workingDir: path.join(root, 'repo'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
      });
      expect(found.map((f) => f.name)).toEqual(['ok']);
      return;
    }

    await fs.symlink(
      path.join(root, 'gone', 'nothing.md'),
      path.join(agents, 'dead.md'),
    );

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['ok']);
  });

  it('软链环不会无限递归(按 realpath 去重)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(agents, 'a.md', 'name: a\nmodel: opus');
    await fs.symlink(agents, path.join(agents, 'loop'), directoryLinkType);

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['a']);
  });

  it('文件数超预算 → 抛 SubagentScanBudgetError', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    const maxFiles = 5;
    await fs.mkdir(agents, { recursive: true });
    await Promise.all(
      Array.from({ length: maxFiles + 1 }, (_, i) =>
        fs.writeFile(
          path.join(agents, `a${i}.md`),
          `---\nname: a${i}\ndescription: d\n---\nbody\n`,
          'utf8',
        ),
      ),
    );

    await expect(
      discoverInFixture({
        workingDir: path.join(root, 'repo'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
        maxFiles,
      }),
    ).rejects.toBeInstanceOf(SubagentScanBudgetError);
  });

  it('耗时超预算 → 抛 SubagentScanBudgetError', async () => {
    await writeAgent(path.join(root, 'repo', '.claude', 'agents'), 'a.md', 'name: a');
    await expect(
      discoverInFixture({
        workingDir: path.join(root, 'repo'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
        now: () => Date.now() - 60_000,
      }),
    ).rejects.toBeInstanceOf(SubagentScanBudgetError);
  });

  it('外层 deadline 到点即拒绝(不指望被等的 fs 调用回来)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await Promise.all(
      Array.from({ length: 20 }, (_, i) =>
        writeAgent(path.join(agents, `d${i}`), `a${i}.md`, `name: a${i}`),
      ),
    );

    await expect(
      discoverInFixture({
        workingDir: path.join(root, 'repo'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
        deadlineMs: 0,
      }),
    ).rejects.toBeInstanceOf(SubagentScanBudgetError);
  });

  it('deadline 充裕时正常返回(定时器不会误伤正常路径)', async () => {
    await writeAgent(path.join(root, 'repo', '.claude', 'agents'), 'a.md', 'name: a\nmodel: opus');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
      deadlineMs: 5_000,
    });

    expect(found.map((f) => f.name)).toEqual(['a']);
  });

  it('workingDir 是软链时,按真实路径向上走查', async () => {
    const realRepo = path.join(root, 'real-repo');
    const workSub = path.join(realRepo, 'packages', 'app');
    await fs.mkdir(workSub, { recursive: true });
    await writeAgent(path.join(realRepo, '.claude', 'agents'), 'r.md', 'name: real-ancestor\nmodel: opus');
    const linkParent = path.join(root, 'elsewhere');
    await fs.mkdir(linkParent, { recursive: true });
    const link = path.join(linkParent, 'app-link');
    await fs.symlink(workSub, link, directoryLinkType);

    const found = await discoverInFixture({
      workingDir: link,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['real-ancestor']);
  });


  it('超大定义文件照样读出 frontmatter(只读开头前缀,不按大小跳过)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await fs.mkdir(agents, { recursive: true });
    await fs.writeFile(
      path.join(agents, 'huge.md'),
      `---\nname: huge\ndescription: 长 prompt\nmodel: xai/grok-4.5\n---\n${'x'.repeat(400 * 1024)}`,
      'utf8',
    );

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ name: 'huge', declaredModel: 'xai/grok-4.5' });
  });

  it('frontmatter 本身超出前缀 → 抛(结果不可信,不能当成「没人声明」)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await fs.mkdir(agents, { recursive: true });
    await fs.writeFile(
      path.join(agents, 'bloated.md'),
      `---\nname: bloated\ndescription: ${'d'.repeat(40 * 1024)}\nmodel: opus\n---\nbody\n`,
      'utf8',
    );

    await expect(
      discoverInFixture({
        workingDir: path.join(root, 'repo'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
      }),
    ).rejects.toBeInstanceOf(SubagentScanBudgetError);
  });

  it('扩展名大小写不敏感(reviewer.MD 也算定义)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await fs.mkdir(agents, { recursive: true });
    await fs.writeFile(
      path.join(agents, 'Reviewer.MD'),
      '---\nname: Reviewer\ndescription: 大写扩展名\nmodel: opus\n---\nbody\n',
      'utf8',
    );

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['Reviewer']);
    expect(found[0].declaredModel).toBe('opus');
  });

  it('单目录条目数超上限 → 抛(不物化、不排序)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    const maxDirEntries = 5;
    await fs.mkdir(agents, { recursive: true });
    await Promise.all(
      Array.from({ length: maxDirEntries + 1 }, (_, i) =>
        fs.writeFile(path.join(agents, `x${i}.txt`), 'not a definition', 'utf8'),
      ),
    );

    await expect(
      discoverInFixture({
        workingDir: path.join(root, 'repo'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
        maxDirEntries,
      }),
    ).rejects.toBeInstanceOf(SubagentScanBudgetError);
  });

  it('递归深度超上限 → 抛(不静默截断)', async () => {
    const maxDepth = 2;
    const deep = path.join(root, 'repo', '.claude', 'agents', ...Array(3).fill('d'));
    await writeAgent(deep, 'x.md', 'name: deep\nmodel: opus');

    await expect(
      discoverInFixture({
        workingDir: path.join(root, 'repo'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
        maxDepth,
      }),
    ).rejects.toBeInstanceOf(SubagentScanBudgetError);
  });

  it('隐藏条目与 .bak.N 备份都跳过(与既有 scanner 同一份有效定义集)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(agents, 'real.md', 'name: real');
    await writeAgent(agents, '.reviewer.md', 'name: hidden-backup\nmodel: opus');
    await writeAgent(agents, 'old.md.bak.1', 'name: bak-backup\nmodel: opus');
    await writeAgent(path.join(agents, '.archive'), 'z.md', 'name: in-hidden-dir\nmodel: opus');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found.map((f) => f.name)).toEqual(['real']);
    expect(found.every((f) => f.declaredModel === undefined)).toBe(true);
  });

  it('同作用域重名:声明了 model 的胜出,与枚举顺序无关', async () => {
    const dir = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(dir, 'a-plain.md', 'name: dup\ndescription: 没写 model');
    await writeAgent(dir, 'z-declared.md', 'name: dup\ndescription: 写了 model\nmodel: xai/grok-4.5');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found).toHaveLength(1);
    expect(found[0].declaredModel).toBe('xai/grok-4.5');
  });

  it('同作用域重名:反向文件名顺序下结论相同', async () => {
    const dir = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(dir, 'a-declared.md', 'name: dup\ndescription: 写了 model\nmodel: opus');
    await writeAgent(dir, 'z-plain.md', 'name: dup\ndescription: 没写 model');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found).toHaveLength(1);
    expect(found[0].declaredModel).toBe('opus');
  });

  it('跨作用域重名:项目照旧压过用户,即便用户那份声明了 model', async () => {
    const home = path.join(root, 'home', '.claude');
    await writeAgent(path.join(home, 'agents'), 'dup.md', 'name: dup\ndescription: 用户\nmodel: haiku');
    await writeAgent(
      path.join(root, 'repo', '.claude', 'agents'),
      'dup.md',
      'name: dup\ndescription: 项目',
    );

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: home },
    });

    expect(found).toHaveLength(1);
    expect(found[0]).toMatchObject({ scope: 'project', declaredModel: undefined });
  });

  it('超长 model 串在发现层就被截断到 256 字符', async () => {
    await writeAgent(
      path.join(root, 'repo', '.claude', 'agents'),
      'huge-model.md',
      `name: hm\ndescription: d\nmodel: ${'x'.repeat(5000)}`,
    );

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found[0].declaredModel).toHaveLength(256);
  });

  it('嵌套项目目录:近者照旧胜出,即便远者才声明了 model', async () => {
    const outer = path.join(root, 'repo');
    const inner = path.join(outer, 'packages', 'app');
    await fs.mkdir(inner, { recursive: true });
    await writeAgent(
      path.join(outer, '.claude', 'agents'),
      'n.md',
      'name: n\ndescription: 远者写了 model\nmodel: opus',
    );
    await writeAgent(path.join(inner, '.claude', 'agents'), 'n.md', 'name: n\ndescription: 近者没写');

    const found = await discoverInFixture({
      workingDir: inner,
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found).toHaveLength(1);
    expect(found[0].declaredModel).toBeUndefined();
    expect(found[0].filePath).toContain(path.join('packages', 'app'));
  });

  it('同一个扫描根内跨子目录重名:仍按「声明者胜」(该根内的枚举顺序不可知)', async () => {
    const agents = path.join(root, 'repo', '.claude', 'agents');
    await writeAgent(agents, 'x.md', 'name: dup\ndescription: 根下没写 model');
    await writeAgent(path.join(agents, 'review'), 'x.md', 'name: dup\ndescription: 子目录写了\nmodel: opus');

    const found = await discoverInFixture({
      workingDir: path.join(root, 'repo'),
      env: { CLAUDE_CONFIG_DIR: path.join(root, 'empty-home') },
    });

    expect(found).toHaveLength(1);
    expect(found[0].declaredModel).toBe('opus');
  });

  it('目录不存在 / workingDir 非绝对路径都安全返回空,不抛错', async () => {
    await expect(
      discoverInFixture({
        workingDir: path.join(root, 'nope'),
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'also-nope') },
      }),
    ).resolves.toEqual([]);

    await expect(
      discoverInFixture({
        workingDir: 'relative/path',
        env: { CLAUDE_CONFIG_DIR: path.join(root, 'also-nope') },
      }),
    ).resolves.toEqual([]);
  });

  describe('in-flight coalescing and short TTL cache', () => {
    it('coalesces concurrent cold starts across sessions with different unrelated env vars into a single disk scan', async () => {
      const repo = path.join(root, 'repo');
      const agentsDir = path.join(repo, '.claude', 'agents');
      const home = path.join(root, 'claude-home');
      await writeAgent(agentsDir, 'reviewer.md', 'name: reviewer\nmodel: opus');
      await writeAgent(path.join(home, 'agents'), 'helper.md', 'name: helper\nmodel: sonnet');

      const realAgentsDir = await fs.realpath(agentsDir);
      const opendirSpy = vi.spyOn(fs, 'opendir');

      const results = await Promise.all([
        discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home, SESSION_TAG: 's1' } }),
        discoverInFixture({ workingDir: `${repo}${path.sep}`, env: { CLAUDE_CONFIG_DIR: ` ${home} `, SESSION_TAG: 's2' } }),
        discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home, SESSION_TAG: 's3' } }),
        discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home, SESSION_TAG: 's4' } }),
        discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home, SESSION_TAG: 's5' } }),
      ]);

      for (const found of results) {
        expect(found.map((item) => item.name).sort()).toEqual(['helper', 'reviewer']);
      }
      const projectDirOpens = opendirSpy.mock.calls.filter(([dir]) => dir === realAgentsDir);
      expect(projectDirOpens).toHaveLength(1);
    });

    it('reuses cached definitions within TTL and refreshes after TTL expires', async () => {
      const repo = path.join(root, 'repo');
      const agentsDir = path.join(repo, '.claude', 'agents');
      const home = path.join(root, 'empty-home');
      await writeAgent(agentsDir, 'first.md', 'name: first\nmodel: opus');

      let clock = 1_000_000;
      vi.spyOn(Date, 'now').mockImplementation(() => clock);
      const opendirSpy = vi.spyOn(fs, 'opendir');

      const initial = await discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home } });
      expect(initial.map((item) => item.name)).toEqual(['first']);
      const scansAfterFirst = opendirSpy.mock.calls.length;

      await writeAgent(agentsDir, 'second.md', 'name: second\nmodel: sonnet');
      clock += 2_000;
      const cachedHit = await discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home } });
      expect(cachedHit.map((item) => item.name)).toEqual(['first']);
      expect(opendirSpy.mock.calls.length).toBe(scansAfterFirst);

      clock += 2_500;
      const refreshed = await discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home } });
      expect(refreshed.map((item) => item.name).sort()).toEqual(['first', 'second']);
      expect(opendirSpy.mock.calls.length).toBeGreaterThan(scansAfterFirst);
    });

    it('isolates cached entries across distinct CLAUDE_CONFIG_DIR profiles and workspaces', async () => {
      const repoA = path.join(root, 'repo-a');
      const repoB = path.join(root, 'repo-b');
      const homeA = path.join(root, 'home-a');
      const homeB = path.join(root, 'home-b');
      await writeAgent(path.join(repoA, '.claude', 'agents'), 'a.md', 'name: repo-a-agent');
      await writeAgent(path.join(repoB, '.claude', 'agents'), 'b.md', 'name: repo-b-agent');
      await writeAgent(path.join(homeA, 'agents'), 'ua.md', 'name: user-a');
      await writeAgent(path.join(homeB, 'agents'), 'ub.md', 'name: user-b');

      const [resAA, resAB, resBA] = await Promise.all([
        discoverInFixture({ workingDir: repoA, env: { CLAUDE_CONFIG_DIR: homeA } }),
        discoverInFixture({ workingDir: repoA, env: { CLAUDE_CONFIG_DIR: homeB } }),
        discoverInFixture({ workingDir: repoB, env: { CLAUDE_CONFIG_DIR: homeA } }),
      ]);

      expect(resAA.map((item) => item.name).sort()).toEqual(['repo-a-agent', 'user-a']);
      expect(resAB.map((item) => item.name).sort()).toEqual(['repo-a-agent', 'user-b']);
      expect(resBA.map((item) => item.name).sort()).toEqual(['repo-b-agent', 'user-a']);
    });

    it('never caches budget errors so recovery succeeds immediately after fixing the workspace', async () => {
      const repo = path.join(root, 'repo');
      const agentsDir = path.join(repo, '.claude', 'agents');
      const home = path.join(root, 'empty-home');
      await writeAgent(agentsDir, 'ok.md', 'name: ok\nmodel: opus');
      const badFile = path.join(agentsDir, 'bloated.md');
      await fs.writeFile(
        badFile,
        `---\nname: bloated\ndescription: ${'d'.repeat(40 * 1024)}\n---\nbody\n`,
        'utf8',
      );

      await expect(
        discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home } }),
      ).rejects.toBeInstanceOf(SubagentScanBudgetError);

      await fs.unlink(badFile);
      const recovered = await discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home } });
      expect(recovered.map((item) => item.name)).toEqual(['ok']);
    });

    it('returns defensively cloned results so caller mutations cannot poison cached entries', async () => {
      const repo = path.join(root, 'repo');
      const home = path.join(root, 'empty-home');
      await writeAgent(path.join(repo, '.claude', 'agents'), 'x.md', 'name: x\nmodel: opus');

      const first = await discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home } });
      first[0]!.declaredModel = 'mutated';
      first[0]!.frontmatter.model = 'mutated';
      first.push({
        name: 'injected',
        filePath: '/fake',
        scope: 'project',
        frontmatter: {},
      });

      const second = await discoverInFixture({ workingDir: repo, env: { CLAUDE_CONFIG_DIR: home } });
      expect(second).toHaveLength(1);
      expect(second[0]!.declaredModel).toBe('opus');
      expect(second[0]!.frontmatter.model).toBe('opus');
    });
  });
});

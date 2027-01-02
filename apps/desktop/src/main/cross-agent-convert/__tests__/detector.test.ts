import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { detect, isMissingOrEmptyTextFile, isNonEmptyTextFile } from '../detector.js';

let tmpDir: string;

beforeEach(async () => {
  tmpDir = await fs.mkdtemp(path.join(os.tmpdir(), 'xagent-detect-'));
});

afterEach(async () => {
  await fs.rm(tmpDir, { recursive: true, force: true });
});

describe('isMissingOrEmptyTextFile / isNonEmptyTextFile', () => {
  it('missing file → missing=true, nonEmpty=false', async () => {
    const p = path.join(tmpDir, 'gone.md');
    expect(await isMissingOrEmptyTextFile(p)).toBe(true);
    expect(await isNonEmptyTextFile(p)).toBe(false);
  });

  it('empty file → missing=true, nonEmpty=false', async () => {
    const p = path.join(tmpDir, 'empty.md');
    await fs.writeFile(p, '   \n  \t  \n');
    expect(await isMissingOrEmptyTextFile(p)).toBe(true);
    expect(await isNonEmptyTextFile(p)).toBe(false);
  });

  it('non-empty file → missing=false, nonEmpty=true', async () => {
    const p = path.join(tmpDir, 'real.md');
    await fs.writeFile(p, '# title');
    expect(await isMissingOrEmptyTextFile(p)).toBe(false);
    expect(await isNonEmptyTextFile(p)).toBe(true);
  });
});

describe('detect — agents-md kind', () => {
  it('claude-code session: AGENTS.md alone does not prompt or create CLAUDE.md', async () => {
    await fs.writeFile(path.join(tmpDir, 'AGENTS.md'), '# agents');
    const r = await detect({ workingDir: tmpDir, agentKind: 'claude-code' });
    expect(r.items).toEqual([]);
    await expect(fs.stat(path.join(tmpDir, 'CLAUDE.md'))).rejects.toMatchObject({ code: 'ENOENT' });
    expect(await fs.readFile(path.join(tmpDir, 'AGENTS.md'), 'utf8')).toBe('# agents');
  });

  it('codex session: CLAUDE.md non-empty + AGENTS.md missing → 1 item to-codex', async () => {
    await fs.writeFile(path.join(tmpDir, 'CLAUDE.md'), '# claude');
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items).toHaveLength(1);
    expect(r.items[0]).toMatchObject({ kind: 'agents-md', direction: 'to-codex' });
  });

  it.each(['', '  \n\t'])('does not offer to replace an existing AGENTS.md containing %j', async content => {
    const target = path.join(tmpDir, 'AGENTS.md');
    await fs.writeFile(path.join(tmpDir, 'CLAUDE.md'), '# Rules');
    await fs.writeFile(target, content);
    expect((await detect({ workingDir: tmpDir, agentKind: 'codex' })).items).toEqual([]);
    expect(await fs.readFile(target, 'utf8')).toBe(content);
  });

  it('does not offer to migrate over a dangling AGENTS.md link', async () => {
    const target = path.join(tmpDir, 'AGENTS.md');
    const dir = path.join(tmpDir, 'removed');
    await fs.writeFile(path.join(tmpDir, 'CLAUDE.md'), '# Rules');
    await fs.mkdir(dir);
    await fs.symlink(dir, target, process.platform === 'win32' ? 'junction' : 'dir');
    await fs.rmdir(dir);
    expect((await detect({ workingDir: tmpDir, agentKind: 'codex' })).items).toEqual([]);
    expect((await fs.lstat(target)).isSymbolicLink()).toBe(true);
  });

  it('双端齐全 → 0 items（不打扰）', async () => {
    await fs.writeFile(path.join(tmpDir, 'CLAUDE.md'), '# x');
    await fs.writeFile(path.join(tmpDir, 'AGENTS.md'), '# y');
    expect((await detect({ workingDir: tmpDir, agentKind: 'claude-code' })).items).toHaveLength(0);
    expect((await detect({ workingDir: tmpDir, agentKind: 'codex' })).items).toHaveLength(0);
  });

  it('双端皆无 → 0 items', async () => {
    expect((await detect({ workingDir: tmpDir, agentKind: 'claude-code' })).items).toHaveLength(0);
    expect((await detect({ workingDir: tmpDir, agentKind: 'codex' })).items).toHaveLength(0);
  });

  it('AGENTS.md 是空文件，对 claude session 来说 source 不算"有内容" → 0 items', async () => {
    await fs.writeFile(path.join(tmpDir, 'AGENTS.md'), '   \n');
    expect((await detect({ workingDir: tmpDir, agentKind: 'claude-code' })).items).toHaveLength(0);
  });

  it('empty CLAUDE.md + non-empty AGENTS.md does not prompt or overwrite either file', async () => {
    await fs.writeFile(path.join(tmpDir, 'CLAUDE.md'), '\n  ');
    await fs.writeFile(path.join(tmpDir, 'AGENTS.md'), '# real');
    const r = await detect({ workingDir: tmpDir, agentKind: 'claude-code' });
    expect(r.items).toEqual([]);
    expect(await fs.readFile(path.join(tmpDir, 'CLAUDE.md'), 'utf8')).toBe('\n  ');
    expect(await fs.readFile(path.join(tmpDir, 'AGENTS.md'), 'utf8')).toBe('# real');
  });

  it('empty workingDir → 0 items', async () => {
    expect((await detect({ workingDir: '', agentKind: 'claude-code' })).items).toHaveLength(0);
  });
});

describe('detect — shared skills', () => {
  it('does not offer conversion for a Claude project skill', async () => {
    const skillDir = path.join(tmpDir, '.claude', 'skills', 'a');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: a\ndescription: a\n---\n');

    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });

    expect(r.items).toEqual([]);
  });

  it('does not offer conversion for a shared Codex project skill', async () => {
    const skillDir = path.join(tmpDir, '.agents', 'skills', 'a');
    await fs.mkdir(skillDir, { recursive: true });
    await fs.writeFile(path.join(skillDir, 'SKILL.md'), '---\nname: a\ndescription: a\n---\n');

    const r = await detect({ workingDir: tmpDir, agentKind: 'claude-code' });

    expect(r.items).toEqual([]);
  });

  it('target skill is a directory symlink → no skills item', async () => {
    const claudeSkill = path.join(tmpDir, '.claude', 'skills', 'a');
    const agentsSkills = path.join(tmpDir, '.agents', 'skills');
    await fs.mkdir(claudeSkill, { recursive: true });
    await fs.mkdir(agentsSkills, { recursive: true });
    await fs.symlink(
      claudeSkill,
      path.join(agentsSkills, 'a'),
      process.platform === 'win32' ? 'junction' : 'dir',
    );

    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items).toEqual([]);
  });
});

describe('detect — agents', () => {
  it('to-codex: .claude/agents/foo.md → 1 sub item', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'agents'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.claude', 'agents', 'foo.md'), '---\nname: foo\n---\nbody');
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    const agents = r.items.find((i) => i.kind === 'agents');
    expect(agents).toBeDefined();
    expect(agents!.subItems).toHaveLength(1);
    expect(agents!.subItems![0].targetPath).toMatch(/\.codex[\\/]agents[\\/]foo\.toml$/);
  });

  it('to-codex: 普通 Markdown 不应被误报为可迁移 agent', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.claude', 'agents', 'codebase-explorer.md'),
      '# 代码库探索代理',
    );

    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });

    expect(r.items.find((i) => i.kind === 'agents')).toBeUndefined();
  });

  it('to-codex: 缺少 name 元数据的 Claude agent 不应被误报', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.claude', 'agents', 'without-name.md'),
      '---\ndescription: only description\n---\nbody',
    );

    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });

    expect(r.items.find((i) => i.kind === 'agents')).toBeUndefined();
  });

  it('to-codex: name 不是字符串的 Claude agent 不应被误报', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.claude', 'agents', 'numeric-name.md'),
      '---\nname: 1\n---\nbody',
    );

    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });

    expect(r.items.find((i) => i.kind === 'agents')).toBeUndefined();
  });

  it('to-codex: name 只有空白的 Claude agent 不应被误报', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.claude', 'agents', 'blank-name.md'),
      '---\nname: "   "\n---\nbody',
    );

    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });

    expect(r.items.find((i) => i.kind === 'agents')).toBeUndefined();
  });

  it('to-codex: frontmatter YAML 无法解析的 Claude agent 不应被误报', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'agents'), { recursive: true });
    await fs.writeFile(
      path.join(tmpDir, '.claude', 'agents', 'invalid-frontmatter.md'),
      '---\nname: [unterminated\n---\nbody',
    );

    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });

    expect(r.items.find((i) => i.kind === 'agents')).toBeUndefined();
  });
});

describe('detect — mcp', () => {
  it('to-codex: .mcp.json with mcpServers + no codex config.toml → 1 mcp item', async () => {
    await fs.writeFile(path.join(tmpDir, '.mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'a' } } }));
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items.find((i) => i.kind === 'mcp')).toBeDefined();
  });

  it('to-codex: target config.toml already has [mcp_servers] → 0 mcp item (detector level skip)', async () => {
    await fs.writeFile(path.join(tmpDir, '.mcp.json'), JSON.stringify({ mcpServers: { x: { command: 'a' } } }));
    await fs.mkdir(path.join(tmpDir, '.codex'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.codex', 'config.toml'), '[mcp_servers.existing]\ncommand = "y"\n');
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items.find((i) => i.kind === 'mcp')).toBeUndefined();
  });
});

describe('detect — hooks', () => {
  it('to-codex: an empty event and an unreferenced script do not prompt', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'hooks'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.claude', 'hooks', 'p.sh'), 'x');
    await fs.writeFile(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { PreToolUse: [] } }));
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items.find((i) => i.kind === 'hooks')).toBeUndefined();
  });

  it('双端齐全 → 0 hooks item', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude', 'hooks'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({ hooks: {} }));
    await fs.mkdir(path.join(tmpDir, '.codex', 'hooks'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.codex', 'hooks.json'), '{}');
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items.find((i) => i.kind === 'hooks')).toBeUndefined();
  });

  it('to-claude: source has only hooks.json (no hooks/ dir) and target has hooks config → no item', async () => {
    await fs.mkdir(path.join(tmpDir, '.codex'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [] } }));
    await fs.mkdir(path.join(tmpDir, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [] } }));
    const r = await detect({ workingDir: tmpDir, agentKind: 'claude-code' });
    expect(r.items.find((i) => i.kind === 'hooks')).toBeUndefined();
  });

  it('to-claude: source has only hooks.json and target lacks hooks → 1 item', async () => {
    await fs.mkdir(path.join(tmpDir, '.codex'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [] } }));
    const r = await detect({ workingDir: tmpDir, agentKind: 'claude-code' });
    expect(r.items.find((i) => i.kind === 'hooks')).toBeDefined();
  });

  it('to-claude: target has legacy nested settings.hooks.hooks → item so the repair can run', async () => {
    await fs.mkdir(path.join(tmpDir, '.codex'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [] } }));
    await fs.mkdir(path.join(tmpDir, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { hooks: { Stop: [] } } }));
    const r = await detect({ workingDir: tmpDir, agentKind: 'claude-code' });
    expect(r.items.find((i) => i.kind === 'hooks')).toBeDefined();
  });

  it('to-codex: target has legacy flat hooks.json → item so the wrapper upgrade can run', async () => {
    const stop = [{ hooks: [{ type: 'command', command: 'true' }] }];
    await fs.mkdir(path.join(tmpDir, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: stop } }));
    await fs.mkdir(path.join(tmpDir, '.codex'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.codex', 'hooks.json'), JSON.stringify({ Stop: stop }));
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items.find((i) => i.kind === 'hooks')).toBeDefined();
  });

  it('to-codex: target already has wrapped hooks.json → no item', async () => {
    await fs.mkdir(path.join(tmpDir, '.claude'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.claude', 'settings.json'), JSON.stringify({ hooks: { Stop: [] } }));
    await fs.mkdir(path.join(tmpDir, '.codex'), { recursive: true });
    await fs.writeFile(path.join(tmpDir, '.codex', 'hooks.json'), JSON.stringify({ hooks: { Stop: [] } }));
    const r = await detect({ workingDir: tmpDir, agentKind: 'codex' });
    expect(r.items.find((i) => i.kind === 'hooks')).toBeUndefined();
  });
});

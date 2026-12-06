/**
 * hook-script-generator 纯函数与编排测试:代码块提取、slug、路径解析、命令拼装、
 * 修改流复用路径、生成失败不落盘。
 *
 * @vitest-environment node
 */

import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, realpathSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Maker } from '@cindy/maker-core';

import { shellQuotePath } from '../hookCommandCore';

import {
  buildHookCommand,
  buildHookScriptPrompt,
  extractScriptFromResponse,
  generateHookScript,
  hookScriptSlug,
  installHookScript,
  parseGeneratedScriptPath,
  resolveHookScriptPath,
  remapMissingPluginSkillProjection,
  stabilizeHookCommand,
  stabilizeManagedSkillLinks,
  type PluginSkillProjectionRemapTarget,
} from '../hook-script-generator';

const fakeMaker = {} as Maker;
const utilitySuccess = (text: string) => ({
  ok: true as const,
  text,
  providerId: 'test-provider',
  model: 'test-model',
  transport: 'codex-responses' as const,
});

describe('extractScriptFromResponse', () => {
  it('提取 ```js fenced block', () => {
    const text = '```js\nprocess.exit(2)\n```';
    expect(extractScriptFromResponse(text)).toBe('process.exit(2)');
  });

  it('提取裸 ``` fenced block 并忽略前后解释文字', () => {
    const text = 'Here is the script:\n```\nimport fs from "node:fs";\nprocess.exit(0)\n```\nDone.';
    expect(extractScriptFromResponse(text)).toContain('import fs');
  });

  it('无 fence 但首行是代码形态 → 接受原文', () => {
    expect(extractScriptFromResponse('import x from "node:fs";\nprocess.exit(0)')).toContain('import x');
  });

  it('无 fence 且是散文 → null(不落半成品)', () => {
    expect(extractScriptFromResponse('I cannot write this script, sorry.')).toBeNull();
    expect(extractScriptFromResponse('')).toBeNull();
  });
});

const shellQuote = (p: string): string =>
  process.platform === 'win32' ? `"${p}"` : `'${p}'`;

describe('hookScriptSlug / parseGeneratedScriptPath / buildHookCommand', () => {
  it('slug:ASCII 名字连字化;中文回落 check', () => {
    expect(hookScriptSlug('Check New PRs')).toBe('check-new-prs');
    expect(hookScriptSlug('检查新PR', '有新 PR 才跑')).toBe('check');
    expect(hookScriptSlug(undefined, 'run when ci fails')).toBe('run-when-ci-fails');
  });

  it('parseGeneratedScriptPath 只认本生成器产出的命令形态', () => {
    expect(parseGeneratedScriptPath('node scripts/schedule-checks/x.mjs')).toBe(
      'scripts/schedule-checks/x.mjs',
    );
    expect(parseGeneratedScriptPath('node "C:\\a b\\x.mjs"')).toBe('C:\\a b\\x.mjs');
    // POSIX shellQuotePath 的单引号形态(修改流复用不因转义方式换代而失效)
    expect(parseGeneratedScriptPath("node '/a b/x.mjs'")).toBe('/a b/x.mjs');
    expect(parseGeneratedScriptPath("xdt-node '/Users/x/Library/hooks/check.mjs'")).toBe(
      '/Users/x/Library/hooks/check.mjs',
    );
    expect(parseGeneratedScriptPath('python check.py')).toBeNull();
    expect(parseGeneratedScriptPath('node x.mjs && echo hi')).toBeNull();
    expect(parseGeneratedScriptPath(undefined)).toBeNull();
  });

  it('buildHookCommand:项目内相对路径(正斜杠),项目外绝对路径加引号', () => {
    const wd = path.join(tmpdir(), 'proj');
    const inside = path.join(wd, 'scripts', 'schedule-checks', 'a.mjs');
    expect(buildHookCommand(inside, wd)).toBe('node scripts/schedule-checks/a.mjs');
    const outside = path.join(tmpdir(), 'elsewhere', 'a.mjs');
    expect(buildHookCommand(outside, wd)).toBe(`node ${shellQuote(outside)}`);
    expect(buildHookCommand(outside)).toBe(`node ${shellQuote(outside)}`);
  });

  it('buildHookCommand:相对路径含 shell 元字符(修改流复用的任意旧路径)加引号', () => {
    const wd = path.join(tmpdir(), 'proj');
    const weird = path.join(wd, 'scripts', 'check(weekday).mjs');
    expect(buildHookCommand(weird, wd)).toBe(`node ${shellQuote('scripts/check(weekday).mjs')}`);
    const spaced = path.join(wd, 'my scripts', 'check.mjs');
    expect(buildHookCommand(spaced, wd)).toBe(`node ${shellQuote('my scripts/check.mjs')}`);
  });

  it('stabilizeHookCommand 把支持的相对脚本命令固化为绝对路径', () => {
    const wd = path.join(tmpdir(), 'hook-stable');
    const script = path.join(wd, 'scripts', 'schedule-checks', 'check.mjs');
    expect(
      stabilizeHookCommand('node scripts/schedule-checks/check.mjs', wd, (p) => p === script),
    ).toBe(`node ${shellQuote(script)}`);
  });

  // 实测:Claude Code 看到的托管技能是每个进程临时生成的链接目录,Agent 把它写进 /pr 跟进的
  // 检查命令后,Cindy 一重启检查就永远 fail-closed。落库前换成技能的真实稳定位置。
  it('stabilizeHookCommand 把 Claude 临时技能链接换成技能的稳定 .active 路径', () => {
    const link = path.join(tmpdir(), 'cindy-claude-skills-AbC123', 'cindy', 'skills', 'pr');
    const versioned = path.join(tmpdir(), 'shared-system-skills', '.versions', 'v26-abc', 'pr');
    const active = path.join(tmpdir(), 'shared-system-skills', '.active', 'pr', 'scripts', 'gate.mjs');
    const realpath = (p: string) => {
      if (p === link) return versioned;
      throw new Error('ENOENT');
    };
    const command = `node "${path.join(link, 'scripts', 'gate.mjs')}" https://github.com/o/r/pull/1`;
    expect(stabilizeHookCommand(command, undefined, (p) => p === active, realpath)).toBe(
      `node ${shellQuote(active)} https://github.com/o/r/pull/1`,
    );
    // 链接已经不在(旧对话照抄失效路径):拒绝落库,而不是存一个永远失败的检查。
    const gone = `node "${path.join(tmpdir(), 'cindy-claude-skills-gone', 'cindy', 'skills', 'pr', 'scripts', 'gate.mjs')}" x`;
    expect(() => stabilizeHookCommand(gone, undefined, () => false, realpath)).toThrow(/temporary Skill link/);
  });

  // 插件技能的文件在带安装版本号的批准快照里,插件一更新,存下来的快照路径就还在跑旧版脚本。
  // 落库前换成插件技能的私有投影入口:名字跨版本不变,始终指向当前快照。
  it('stabilizeHookCommand 把插件技能的快照路径换成跨版本不变的投影入口', () => {
    const state = path.join(tmpdir(), 'owners', 'o1', 'ghost-install-state');
    const snapshot = path.join(state, 'skill-snapshots', 'cindy-github', 'rev-1', 'skills', 'pr');
    const projection = path.join(state, 'agent-skills', 'skills', 'cindy-github--pr');
    const other = path.join(state, 'agent-skills', 'skills', 'x-manager--x-ops');
    const claudeLink = path.join(tmpdir(), 'cindy-claude-skills-Q1', 'cindy-plugin-cindy-github', 'skills', 'pr');
    const realpath = (p: string) => {
      if (p === claudeLink || p === projection) return snapshot;
      if (p === other) return path.join(state, 'skill-snapshots', 'x-manager', 'rev-9', 'skills', 'x-ops');
      throw new Error('ENOENT');
    };
    const readdir = (dir: string) => {
      if (dir === path.join(state, 'agent-skills', 'skills')) return ['x-manager--x-ops', 'cindy-github--pr'];
      throw new Error('ENOENT');
    };
    const gate = path.join(projection, 'scripts', 'gate.mjs');
    // Claude 看到的是临时链接目录。
    expect(
      stabilizeManagedSkillLinks(`node "${path.join(claudeLink, 'scripts', 'gate.mjs')}" x`, realpath, () => false, readdir),
    ).toBe(`node ${shellQuote(gate)} x`);
    // Codex / Pi 按技能说明先 realpath,拿到的就是快照路径。
    expect(
      stabilizeManagedSkillLinks(`node "${path.join(snapshot, 'scripts', 'gate.mjs')}" x`, realpath, () => false, readdir),
    ).toBe(`node ${shellQuote(gate)} x`);
    // 没有投影入口指向它(插件已停用等):保留原路径,不猜测。
    const stale = path.join(state, 'skill-snapshots', 'cindy-github', 'rev-0', 'skills', 'pr', 'scripts', 'gate.mjs');
    expect(stabilizeManagedSkillLinks(`node "${stale}" x`, realpath, () => false, readdir)).toBe(`node "${stale}" x`);

    // 不带空格的 shell 运算符不并入路径。
    const bare = path.join(snapshot, 'scripts', 'gate.mjs');
    for (const operator of ['&&exit 0', ';exit 0', '|cat', '>/dev/null']) {
      expect(stabilizeManagedSkillLinks(`node ${bare}${operator}`, realpath, () => false, readdir)).toBe(`node ${shellQuote(gate)}${operator}`);
    }
  });

  // 测试价值
  // - 生产入口与可观察结果：remapMissingPluginSkillProjection / stabilizeHookCommand 仅在源路径显式携带逻辑身份且当前实例注册表确认同一 owner + 逻辑身份时，将跨实例缺失的插件技能路径重映射到当前已安装脚本。
  // - Bug／规则依据：docs/dev-rules/development-workflow.md（严禁跨 owner 映射）、docs/dev-rules/plugin-security-and-authoring.md §1.1（旧企业插件原位确认 namespace 保留裸物理键，逻辑身份仍须隔离）与线上真实事故（CindyGlobal-dev2-personal/.../_root__cindy-github--pr 在 CindyGlobal 上持续 MODULE_NOT_FOUND）。
  // - 现有覆盖缺口：既有测试仅覆盖同实例内 skill-snapshots -> agent-skills 稳定化，未覆盖跨 userData 实例重映射、注册表核验真实 namespace、裸源路径归属不明不重映射以及跨 owner / 跨 namespace / 缺失插件的 fail-closed 边界。
  // - 最小失败输入：指向另一实例缺失的 _root__ / _ns__ / 裸 id 路径，以及当前实例仅装有原位确认企业插件（裸物理键）或注册表无法确认的场景。
  // - tier：unit（纯函数依赖注入，含 path.win32 跨平台路径校验）。
  it('remapMissingPluginSkillProjection 仅在源与目标的 owner 和注册表逻辑身份均确认一致时重映射，并拒绝跨 owner、跨 namespace 与归属不明的裸源路径', () => {
    const owner = 'abae59844621cadf5062';
    const currentRoot = path.join(tmpdir(), 'CindyGlobal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills');
    const targetScript = path.join(currentRoot, 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    const orgBareScript = path.join(currentRoot, 'helper--check', 'scripts', 'check.mjs');
    const rootCoexistScript = path.join(currentRoot, '_root__helper--check', 'scripts', 'check.mjs');
    const foreignInstance = path.join(
      tmpdir(),
      'CindyGlobal-dev2-personal',
      'owners',
      owner,
      'ghost-install-state',
      'agent-skills',
      'skills',
      '_root__cindy-github--pr',
      'scripts',
      'pr-node.cjs',
    );
    const target: PluginSkillProjectionRemapTarget = {
      skillsRoot: currentRoot,
      resolveStoragePart: ({ namespace, ghostId }) => {
        if (ghostId === 'cindy-github' && namespace === null) return 'cindy-github';
        if (ghostId === 'helper' && namespace === 'acme') return 'helper';
        return null;
      },
    };
    const exists = (p: string) => p === targetScript || p === orgBareScript || p === rootCoexistScript;

    // 1) Explicit _root__ source remaps to registry-confirmed root instance (even when bare on disk).
    expect(
      stabilizeHookCommand(`node "${foreignInstance}" pr-heartbeat-gate.mjs https://github.com/o/r/pull/84`, undefined, exists, undefined, target),
    ).toBe(`node ${shellQuote(targetScript)} pr-heartbeat-gate.mjs https://github.com/o/r/pull/84`);

    // 2) Existing path is never modified (including bare legacy paths that still exist).
    const existingCmd = `node "${foreignInstance}" arg`;
    expect(remapMissingPluginSkillProjection(existingCmd, target, (p) => p === foreignInstance)).toBe(existingCmd);
    const existingBare = path.join(tmpdir(), 'CindyGlobal-dev2-personal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills', 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    expect(remapMissingPluginSkillProjection(`node "${existingBare}" arg`, target, (p) => p === existingBare)).toBe(`node "${existingBare}" arg`);

    // 3) Different owner is NEVER remapped (owner boundary invariant).
    const otherOwnerScript = path.join(
      tmpdir(),
      'CindyGlobal-dev2-personal',
      'owners',
      'other-owner-key',
      'ghost-install-state',
      'agent-skills',
      'skills',
      '_root__cindy-github--pr',
      'scripts',
      'pr-node.cjs',
    );
    expect(remapMissingPluginSkillProjection(`node "${otherOwnerScript}" x`, target, exists)).toBe(`node "${otherOwnerScript}" x`);

    // 4) Different plugin namespace is NEVER remapped to root plugin.
    const orgNsScript = path.join(
      tmpdir(),
      'CindyGlobal-dev2-personal',
      'owners',
      owner,
      'ghost-install-state',
      'agent-skills',
      'skills',
      '_ns__xd__cindy-github--pr',
      'scripts',
      'pr-node.cjs',
    );
    expect(remapMissingPluginSkillProjection(`node "${orgNsScript}" x`, target, exists)).toBe(`node "${orgNsScript}" x`);

    // 5) In-place confirmed enterprise plugin keeping bare key `helper` NEVER receives a root `_root__helper` hook,
    //    while an explicit `_ns__acme__helper` hook DOES remap to it.
    const foreignRootHelper = path.join(tmpdir(), 'CindyGlobal-dev2-personal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills', '_root__helper--check', 'scripts', 'check.mjs');
    const foreignAcmeHelper = path.join(tmpdir(), 'CindyGlobal-dev2-personal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills', '_ns__acme__helper--check', 'scripts', 'check.mjs');
    expect(remapMissingPluginSkillProjection(`node "${foreignRootHelper}" x`, target, exists)).toBe(`node "${foreignRootHelper}" x`);
    expect(remapMissingPluginSkillProjection(`node "${foreignAcmeHelper}" x`, target, exists)).toBe(`node ${shellQuote(orgBareScript)} x`);

    // 6) When in-place enterprise `helper` (acme) and newly installed root `_root__helper` (null) coexist,
    //    each explicit source remaps only to its matching logical instance.
    const coexistTarget: PluginSkillProjectionRemapTarget = {
      skillsRoot: currentRoot,
      resolveStoragePart: ({ namespace, ghostId }) => {
        if (ghostId === 'helper' && namespace === null) return '_root__helper';
        if (ghostId === 'helper' && namespace === 'acme') return 'helper';
        return null;
      },
    };
    expect(remapMissingPluginSkillProjection(`node "${foreignRootHelper}" x`, coexistTarget, exists)).toBe(`node ${shellQuote(rootCoexistScript)} x`);
    expect(remapMissingPluginSkillProjection(`node "${foreignAcmeHelper}" x`, coexistTarget, exists)).toBe(`node ${shellQuote(orgBareScript)} x`);

    // 7) Missing bare `<id>--<skill>` source path cannot prove whether the source instance was root or
    //    an in-place enterprise plugin, so it fails closed without even querying the target registry.
    let bareLookups = 0;
    const strictTarget: PluginSkillProjectionRemapTarget = {
      skillsRoot: currentRoot,
      resolveStoragePart: () => { bareLookups += 1; return 'cindy-github'; },
    };
    expect(remapMissingPluginSkillProjection(`node "${existingBare}" x`, strictTarget, exists)).toBe(`node "${existingBare}" x`);
    expect(bareLookups).toBe(0);

    // 8) Missing/disabled plugin on current instance or invalid storagePart fails closed.
    expect(remapMissingPluginSkillProjection(`node "${foreignInstance}" x`, target, () => false)).toBe(`node "${foreignInstance}" x`);
    expect(
      remapMissingPluginSkillProjection(
        `node "${foreignInstance}" x`,
        { skillsRoot: currentRoot, resolveStoragePart: () => '../escape' },
        exists,
      ),
    ).toBe(`node "${foreignInstance}" x`);

    // 9) Windows-style path segments resolve via injected path.win32.
    const winRoot = path.win32.join('C:\\Users\\alice\\AppData\\Roaming\\CindyGlobal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills');
    const winTarget = path.win32.join(winRoot, 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    const winForeign = path.win32.join('C:\\Users\\alice\\AppData\\Roaming\\CindyGlobal-dev2', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills', '_root__cindy-github--pr', 'scripts', 'pr-node.cjs');
    expect(
      remapMissingPluginSkillProjection(
        `node "${winForeign}" gate.mjs`,
        { skillsRoot: winRoot, resolveStoragePart: ({ namespace, ghostId }) => (ghostId === 'cindy-github' && namespace === null ? 'cindy-github' : null) },
        (p) => p === winTarget,
        path.win32,
      ),
    ).toBe(`node ${shellQuote(winTarget)} gate.mjs`);
  });

  it('remaps a missing hook whose generated command quotes apostrophes in the instance and script paths', () => {
    const projection = ['owners', 'owner', 'ghost-install-state', 'agent-skills', 'skills'];
    const root = path.join(tmpdir(), "Cindy's current instance", ...projection);
    const before = path.join(tmpdir(), "Cindy's previous instance", ...projection, '_root__cindy-github--pr', "reviewer's check.mjs");
    const after = path.join(root, 'cindy-github--pr', "reviewer's check.mjs");
    const command = `node ${shellQuotePath(before)}&&echo done`;
    const target: PluginSkillProjectionRemapTarget = {
      skillsRoot: root,
      resolveStoragePart: ({ namespace, ghostId }) => (ghostId === 'cindy-github' && namespace === null ? 'cindy-github' : null),
    };

    expect(stabilizeHookCommand(command, undefined, (filePath) => filePath === after, undefined, target))
      .toBe(`node ${shellQuotePath(after)}&&echo done`);
    expect(remapMissingPluginSkillProjection(command, target, (filePath) => filePath === before || filePath === after))
      .toBe(command);
  });

  it('stabilizeHookCommand 在文件不存在或缺少原 cwd 时明确报错', () => {
    expect(() => stabilizeHookCommand('node scripts/check.mjs', undefined)).toThrow(
      /original working directory/,
    );
    expect(() => stabilizeHookCommand('node scripts/check.mjs', tmpdir(), () => false)).toThrow(
      /not found/,
    );
  });

  it('stabilizeHookCommand 保留任意 cwd 命令与绝对脚本命令', () => {
    const absolute = path.join(tmpdir(), 'check.mjs');
    expect(stabilizeHookCommand('pnpm check', tmpdir())).toBe('pnpm check');
    expect(stabilizeHookCommand(`node ${shellQuote(absolute)}`, tmpdir())).toBe(
      `node ${shellQuote(absolute)}`,
    );
  });

  it('resolveHookScriptPath:复用修改流路径;新建避让同名文件', () => {
    const taken = new Set([path.join('/fb', 'check.mjs')]);
    const reuse = resolveHookScriptPath({
      fallbackDir: '/fb',
      slug: 'check',
      reusePath: '/old/check.mjs',
      exists: (p) => taken.has(p),
    });
    expect(reuse.filePath).toBe('/old/check.mjs');
    const fresh = resolveHookScriptPath({
      fallbackDir: '/fb',
      slug: 'check',
      reusePath: null,
      exists: (p) => taken.has(p),
    });
    expect(fresh.filePath).toBe(path.join('/fb', 'check-2.mjs'));
  });
});

describe('buildHookScriptPrompt', () => {
  it('包含协议要点、平台、用户需求;修改流附现有脚本', () => {
    const prompt = buildHookScriptPrompt({
      description: '有新 PR 才跑',
      platform: 'win32',
      scheduleName: 'PR 巡检',
      workingDir: 'C:/repo',
      currentScript: 'process.exit(0)',
    });
    expect(prompt).toContain('Exit code 0');
    expect(prompt).toContain('CINDY_PRECHECK_OK as a standalone stdout line before exit 0 or 2');
    expect(prompt).toContain('Never emit it for rate-limit/backoff skips or incomplete/degraded checks');
    expect(prompt).toContain('Windows');
    expect(prompt).toContain('有新 PR 才跑');
    expect(prompt).toContain('C:/repo');
    expect(prompt).toContain('process.exit(0)');
    expect(prompt).toContain('MODIFIED');
  });
});

describe('generateHookScript(编排)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'xdmaker-hookgen-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('生成 → 落盘 workingDir/scripts/schedule-checks → 相对路径命令', async () => {
    const result = await generateHookScript(
      {
        maker: fakeMaker,
        fallbackDir: path.join(dir, 'fb'),
        requestText: async () => utilitySuccess('```js\nprocess.exit(2)\n```'),
      },
      { description: 'run when ci fails', scheduleName: 'CI Watch', workingDir: dir },
    );
    expect(result.command).toBe(`node ${shellQuote(result.filePath)}`);
    expect(existsSync(result.filePath)).toBe(true);
    expect(readFileSync(result.filePath, 'utf8')).toBe('process.exit(2)\n');
  });

  it('把任务 provider / agent / model 透传给 utility 请求', async () => {
    let seen: Record<string, unknown> | undefined;
    await generateHookScript(
      {
        maker: fakeMaker,
        fallbackDir: path.join(dir, 'fb'),
        requestText: async (_maker, _prompt, opts) => {
          seen = opts;
          return utilitySuccess('```js\nprocess.exit(0)\n```');
        },
      },
      {
        description: 'use custom provider',
        providerId: 'tapsvc',
        agentKind: 'codex',
        model: 'custom-mini',
      },
    );
    expect(seen).toMatchObject({ providerId: 'tapsvc', agentKind: 'codex', model: 'custom-mini' });
  });

  it('无 workingDir → 落 fallbackDir + 绝对路径命令', async () => {
    const fb = path.join(dir, 'fb');
    const result = await generateHookScript(
      {
        maker: fakeMaker,
        fallbackDir: fb,
        requestText: async () => utilitySuccess('```\nprocess.exit(0)\n```'),
      },
      { description: 'check something' },
    );
    expect(result.filePath.startsWith(fb)).toBe(true);
    expect(result.command).toBe(`node ${shellQuote(result.filePath)}`);
  });

  it('修改流:命令指向已生成脚本 → 覆写同一路径,现有内容进 prompt', async () => {
    const scriptDir = path.join(dir, 'scripts', 'schedule-checks');
    mkdirSync(scriptDir, { recursive: true });
    const old = path.join(scriptDir, 'ci-watch.mjs');
    writeFileSync(old, 'process.exit(0)\n', 'utf8');
    let seenPrompt = '';
    const result = await generateHookScript(
      {
        maker: fakeMaker,
        fallbackDir: path.join(dir, 'fb'),
        requestText: async (_m, prompt) => {
          seenPrompt = prompt;
          return utilitySuccess('```js\nprocess.exit(2)\n```');
        },
      },
      {
        description: '改成只在工作日跑',
        scheduleName: 'CI Watch',
        workingDir: dir,
        currentCommand: 'node scripts/schedule-checks/ci-watch.mjs',
      },
    );
    expect(result.filePath).toBe(old);
    expect(readFileSync(old, 'utf8')).toBe('process.exit(2)\n');
    expect(seenPrompt).toContain('MODIFIED');
    expect(result.command).toBe(`node ${shellQuote(result.filePath)}`);
  });

  it('模型响应无代码块 → throw 且不落盘', async () => {
    const fb = path.join(dir, 'fb');
    await expect(
      generateHookScript(
        {
          maker: fakeMaker,
          fallbackDir: fb,
          requestText: async () => utilitySuccess('sorry, cannot do that'),
        },
        { description: 'x y z' },
      ),
    ).rejects.toThrow(/code block/);
    expect(existsSync(fb)).toBe(false);
  });

  it('utility model 全不可用 → 抛出共享错误码与结构化诊断', async () => {
    await expect(
      generateHookScript(
        {
          maker: fakeMaker,
          fallbackDir: path.join(dir, 'fb'),
          requestText: async () => ({
            ok: false,
            reason: 'no_candidate',
            attempts: [{
              providerId: 'codex-gpt-5.4-mini',
              model: 'gpt-5.4-mini',
              transport: 'codex-responses',
              status: 'skipped',
              reason: 'not_authenticated',
            }],
          }),
        },
        { description: 'x y z' },
      ),
    ).rejects.toThrow(/\[UTILITY_MODEL_NO_CANDIDATE\].*not_authenticated/);
  });
});

describe('installHookScript(统一安装通道:script/description 双模式 + 自测)', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'xdmaker-hookinstall-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it.each(['script', 'description'] as const)('keeps the installed %s wrapper runnable after a plugin update', async (mode) => {
    const state = path.join(realpathSync(dir), "user's data", 'ghost-install-state');
    const skill = (revision: string) => path.join(state, 'skill-snapshots', 'plugin', revision, 'skills', 'check');
    const projection = path.join(state, 'agent-skills', 'skills', 'plugin--check');
    mkdirSync(path.dirname(projection), { recursive: true });
    for (const revision of ['old', 'new']) {
      mkdirSync(skill(revision), { recursive: true });
      writeFileSync(path.join(skill(revision), 'decision'), revision === 'old' ? '0' : '2');
    }
    symlinkSync(skill('old'), projection, 'junction');
    const alias = path.join(dir, 'data-alias');
    symlinkSync(path.dirname(state), alias, 'junction');
    const literal = JSON.stringify(path.join(alias, path.relative(path.dirname(state), skill('old')), 'decision'));
    const script = [
      "import { readFileSync } from 'node:fs';",
      `// Original input: ${literal}`,
      `process.exit(Number(readFileSync(${literal}, 'utf8')));`,
    ].join('\n');
    const result = await installHookScript({
      maker: null, fallbackDir: dir, hasSystemNode: async () => true,
      requestText: async () => utilitySuccess(script),
    }, mode === 'script' ? { script } : { description: 'use the plugin decision' });
    expect(result.test.exitCode).toBe(0);
    expect(result.content).toContain(`// Original input: ${literal}`);
    expect(readFileSync(result.filePath, 'utf8')).toBe(result.content + '\n');

    unlinkSync(projection);
    symlinkSync(skill('new'), projection, 'junction');
    rmSync(skill('old'), { recursive: true });
    const { executePreRunHook } = await import('../pre-run-hook');
    const next = await executePreRunHook({
      command: result.command, cwd: dir,
      stdinPayload: { event: 'schedule-pre-run', scheduleId: 'test', scheduleName: 'check', runId: 'second', firedAt: Date.now() },
    });
    expect(next.decision).toBe('skip');
    expect(next.exitCode).toBe(2);
  });

  it('keeps concurrent installs with the same name on separate scripts', async () => {
    const deps = { maker: null, fallbackDir: dir, hasSystemNode: async () => true };
    const missingSnapshot = JSON.stringify(path.join(dir, 'ghost-install-state', 'skill-snapshots', 'old'));
    const skipScript = `const snapshot = ${missingSnapshot};\nprocess.exit(snapshot ? 2 : 1);`;
    const [skip, run] = await Promise.all([
      installHookScript(deps, { scheduleName: 'Same name', script: skipScript }),
      installHookScript(deps, { scheduleName: 'Same name', script: 'process.exit(0);' }),
    ]);

    expect(skip.command).not.toBe(run.command);
    expect(skip.test.decision).toBe('skip');
    expect(run.test.decision).toBe('run');
    expect(readFileSync(skip.filePath, 'utf8')).toBe(skipScript + '\n');
    expect(readFileSync(run.filePath, 'utf8')).toBe('process.exit(0);\n');
  });

  it('script 模式:agent 提供内容 → 落盘规范路径 + 自测返回 skip(exit 2)', async () => {
    const result = await installHookScript(
      { maker: null, fallbackDir: path.join(dir, 'fb') },
      {
        script: 'process.exit(2)',
        description: undefined,
        scheduleName: 'PR Watch',
        workingDir: dir,
      },
    );
    expect(result.command).toBe(`node ${shellQuote(result.filePath)}`);
    expect(readFileSync(result.filePath, 'utf8')).toBe('process.exit(2)\n');
    expect(result.test.decision).toBe('skip');
    expect(result.test.exitCode).toBe(2);
  });

  it('description 模式:走生成器(stub)+ 自测返回 run(exit 0)', async () => {
    const result = await installHookScript(
      {
        maker: null,
        fallbackDir: path.join(dir, 'fb'),
        requestText: async () => utilitySuccess('```js\nprocess.exit(0)\n```'),
      },
      { description: 'always run' },
    );
    expect(result.test.decision).toBe('run');
    expect(result.test.exitCode).toBe(0);
  });

  it('script 与 description 都缺 → throw', async () => {
    await expect(
      installHookScript(
        { maker: null, fallbackDir: path.join(dir, 'fb') },
        { description: '   ', script: '  ' },
      ),
    ).rejects.toThrow(/required/);
  });

  it('script 模式修改流:currentCommand 指向已生成脚本 → 覆写同一路径', async () => {
    const scriptDir = path.join(dir, 'scripts', 'schedule-checks');
    mkdirSync(scriptDir, { recursive: true });
    const old = path.join(scriptDir, 'pr-watch.mjs');
    writeFileSync(old, 'process.exit(0)\n', 'utf8');
    const result = await installHookScript(
      { maker: null, fallbackDir: path.join(dir, 'fb') },
      {
        script: 'process.exit(2)',
        scheduleName: 'PR Watch',
        workingDir: dir,
        currentCommand: 'node scripts/schedule-checks/pr-watch.mjs',
      },
    );
    expect(result.filePath).toBe(old);
    expect(readFileSync(old, 'utf8')).toBe('process.exit(2)\n');
  });

  it('description 模式且 maker 未就绪(无 stub)→ 明确报错', async () => {
    await expect(
      installHookScript(
        { maker: null, fallbackDir: path.join(dir, 'fb') },
        { description: 'check things' },
      ),
    ).rejects.toThrow(/maker not ready/);
  });
});

describe('运行时探测:缺少 Node 时保留原脚本', () => {
  let dir: string;
  beforeEach(() => {
    dir = mkdtempSync(path.join(tmpdir(), 'xdmaker-hookruntime-'));
  });
  afterEach(() => {
    rmSync(dir, { recursive: true, force: true });
  });

  it('rejects generation before requesting a model or writing a script when Node is missing', async () => {
    const requestText = vi.fn();
    const fallbackDir = path.join(dir, 'fb');
    await expect(installHookScript(
      { maker: null, fallbackDir, requestText, hasSystemNode: async () => false },
      { description: 'always run' },
    )).rejects.toThrow('Node.js is required');
    expect(requestText).not.toHaveBeenCalled();
    expect(existsSync(fallbackDir)).toBe(false);
  });

  it('script 模式:hasSystemNode=true → 维持 node 前缀', async () => {
    const result = await installHookScript(
      {
        maker: null,
        fallbackDir: path.join(dir, 'fb'),
        hasSystemNode: async () => true,
      },
      { script: 'process.exit(0)', workingDir: dir, scheduleName: 'Plain' },
    );
    expect(result.command).toBe(`node ${shellQuote(result.filePath)}`);
  });

  it('preserves the original legacy script when Node is missing', async () => {
    const scriptDir = path.join(dir, 'scripts', 'schedule-checks');
    mkdirSync(scriptDir, { recursive: true });
    const old = path.join(scriptDir, 'x-y.mjs');
    writeFileSync(old, 'process.exit(0)\n', 'utf8');
    await expect(installHookScript(
      {
        maker: null,
        fallbackDir: path.join(dir, 'fb'),
        hasSystemNode: async () => false,
      },
      {
        script: 'process.exit(2)',
        scheduleName: 'X Y',
        workingDir: dir,
        currentCommand: 'xdt-node scripts/schedule-checks/x-y.mjs',
      },
    )).rejects.toThrow('Node.js is required');
    expect(readFileSync(old, 'utf8')).toBe('process.exit(0)\n');
  });
});

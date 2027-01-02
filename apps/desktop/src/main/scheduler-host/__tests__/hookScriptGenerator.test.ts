/**
 * hook-script-generator 纯函数与编排测试:代码块提取、slug、路径解析、命令拼装、
 * 修改流复用路径、生成失败不落盘。
 *
 * @vitest-environment node
 */

import { mkdtempSync, rmSync, existsSync, readFileSync, writeFileSync, mkdirSync, symlinkSync, readdirSync, realpathSync, unlinkSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import type { Maker } from '@cindy/maker-core';

import { SchedulerToolRegistry } from '../../../../../../packages/lizi-mcps/src/cindy_schedulerToolRegistry';
import { registerScheduleSetPreRunHookTool } from '../../../../../../packages/lizi-mcps/src/scheduler/setPreRunHook';
import { isCwdIndependentPrGateCommand, rebindPreRunHookScript, shellQuotePath } from '../hookCommandCore';
import { pinHookDirectory } from '../hookScriptFiles';
import { configurePreRunPosixLauncher, configurePreRunWindowsJobAddon } from '../pre-run-hook';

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

configurePreRunWindowsJobAddon(path.resolve('native/windows-process-job/dist', process.arch, 'cindy-windows-process-job.node'));
configurePreRunPosixLauncher(path.resolve('native/posix-scope-launcher/dist', `${process.platform}-${process.arch}`, 'cindy-posix-scope-launcher'));

const fakeMaker = {} as Maker;
const utilitySuccess = (text: string) => ({
  ok: true as const,
  text,
  providerId: 'test-provider',
  model: 'test-model',
  transport: 'codex-responses' as const,
});

describe('schedule script binding', () => {
  it.runIf(process.platform !== 'win32').each([
    ["./job.sh '100%'", true, './job.sh', true, true],
    ['./job.sh "100%"', true, './job.sh', true, true],
    ['./job.sh 100%', true, './job.sh', false, true],
    ["./job.sh '100%' > ./out", true, './job.sh', false, true],
    ['./job.sh "$value%"', true, './job.sh', false, true],
    ["./job.sh '100%' && ./other", true, './job.sh', false, true],
    ["'./job%.sh' arg", true, './job%.sh', false, true],
    ["./job.sh '100%'", false, './job.sh', false, false],
    ["node --no-warnings ./job.cjs '100%'", true, './job.cjs', false, false],
  ] as const)('limits literal percent acceptance in %s', (command, scriptMode, operand, canRewrite, executable) => {
    const rebind = vi.fn((file: string) => file);
    expect(rebindPreRunHookScript(command, rebind, scriptMode)).toBe(command);
    expect(rebind).toHaveBeenCalledExactlyOnceWith(operand, canRewrite, executable);
  });

  it('selects the script operand after supported Node options and leaves arguments untouched', () => {
    const operand = './job fixture.cjs';
    const destination = './adopted fixture.cjs';
    const suffix = `  ${shellQuotePath(operand)} "two words"`;
    const command = `node --no-warnings -- ${shellQuotePath(operand)}${suffix}`;
    const rebind = vi.fn(() => destination);
    expect(rebindPreRunHookScript(command, rebind)).toBe(`node --no-warnings -- ${shellQuotePath(destination)}${suffix}`);
    expect(rebind).toHaveBeenCalledExactlyOnceWith(operand, true, false);

    const preload = `node --require ${shellQuotePath(operand)} ordinary.cjs`;
    const retain = vi.fn((file: string) => file);
    expect(rebindPreRunHookScript(preload, retain)).toBe(preload);
    expect(retain.mock.calls).toEqual([[operand, false, false], ['ordinary.cjs', true, false]]);
    retain.mockClear();
    const optionWithValue = `node --conditions development ${shellQuotePath(operand)}`;
    expect(rebindPreRunHookScript(optionWithValue, retain)).toBe(optionWithValue);
    expect(retain).toHaveBeenCalledExactlyOnceWith(operand, true, false);
  });

  it.each(['-r', '--require', '--require='])('keeps the %s value and only rebinds the main script', (flag) => {
    const preload = './shared module.cjs';
    const main = './job fixture.cjs';
    const argumentsText = `  ${shellQuotePath(main)} "two words"`;
    const option = flag.endsWith('=') ? shellQuotePath(flag + preload) : flag + ' ' + shellQuotePath(preload);
    const prefix = `node --no-warnings ${option} -- `;
    const rebind = vi.fn((file: string) => file === main ? './account.cjs' : file);
    expect(rebindPreRunHookScript(prefix + shellQuotePath(main) + argumentsText, rebind))
      .toBe(prefix + shellQuotePath('./account.cjs') + argumentsText);
    expect(rebind.mock.calls).toEqual([[preload, false, false], [main, true, false]]);
  });

  it('still checks explicit guest paths after an external operand of an unknown option', () => {
    const external = './external.cjs';
    const main = './guest.cjs';
    const command = `node --future-option ${shellQuotePath(external)} ${shellQuotePath(main)}`;
    const rebind = vi.fn((file: string) => {
      if (file === main) throw new Error('Unavailable workspace content');
      return file;
    });
    expect(() => rebindPreRunHookScript(command, rebind)).toThrow('Unavailable workspace content');
    expect(rebind.mock.calls).toEqual([[external, false, false], [main, false, false]]);
  });

  it.each(['--conditions ./condition.json', '--conditions=development', '-C development'])(
    'keeps the condition value and all arguments beyond the main script for %s', (option) => {
      const main = './job fixture.cjs';
      const destination = './account.cjs';
      const suffix = ' ' + shellQuotePath('./guest data.json');
      const prefix = 'node ' + option + ' ';
      const rebind = vi.fn(() => destination);
      expect(rebindPreRunHookScript(prefix + shellQuotePath(main) + suffix, rebind))
        .toBe(prefix + shellQuotePath(destination) + suffix);
      expect(rebind).toHaveBeenCalledExactlyOnceWith(main, true, false);
    },
  );

  it.runIf(process.platform !== 'win32')('checks only the relative executable operand in script mode', () => {
    const rebind = vi.fn((file: string) => file);
    const bare = 'job "./arg"';
    const direct = './job "original arg"';
    const interpreter = 'bash ../check.sh "original arg"';
    expect(rebindPreRunHookScript(bare, rebind, true)).toBe(bare);
    expect(rebindPreRunHookScript(direct, rebind)).toBe(direct);
    expect(rebind).not.toHaveBeenCalled();

    expect(rebindPreRunHookScript(interpreter, rebind)).toBe(interpreter);
    expect(rebind).toHaveBeenLastCalledWith('../check.sh', true, false);
    expect(rebindPreRunHookScript(direct, rebind, true)).toBe(direct);
    expect(rebind).toHaveBeenLastCalledWith('./job', true, true);

    const withSuffix = './job.sh "original arg"';
    expect(rebindPreRunHookScript(withSuffix, rebind)).toBe(withSuffix);
    expect(rebind).toHaveBeenLastCalledWith('./job.sh', false, false);
    expect(rebindPreRunHookScript(withSuffix, rebind, true)).toBe(withSuffix);
    expect(rebind).toHaveBeenLastCalledWith('./job.sh', true, true);

    const glob = './job*.sh "original arg"';
    expect(rebindPreRunHookScript(glob, rebind, true)).toBe(glob);
    expect(rebind).toHaveBeenLastCalledWith('./job*.sh', false, true);

    const compound = './job && ./check';
    expect(rebindPreRunHookScript(compound, rebind, true)).toBe(compound);
    expect(rebind).toHaveBeenLastCalledWith('./job', false, true);
    expect(rebind).toHaveBeenCalledTimes(6);
  });

  it.runIf(process.platform !== 'win32').each([
    ['./job,local "space arg"', './job,local', true],
    ['./任务-📁.sh "space arg"', './任务-📁.sh', true],
    ["'./job*.sh' argument", './job*.sh', true],
    ['./job*.sh argument', './job*.sh', false],
    ['./job?.sh argument', './job?.sh', false],
    ['./job[1].sh argument', './job[1].sh', false],
    ['./job{1,2}.sh argument', './job{1,2}.sh', false],
    ['~/job.sh argument', '~/job.sh', false],
    ['#./job.sh argument', '#./job.sh', false],
    ['JOB=./job.sh argument', 'JOB=./job.sh', false],
    ['./job,local "$HOME"', './job,local', false],
  ] as const)('preserves only literal direct executable operands in %s', (command, operand, literal) => {
    const rebind = vi.fn((file: string) => file);
    expect(rebindPreRunHookScript(command, rebind, true)).toBe(command);
    expect(rebind).toHaveBeenCalledExactlyOnceWith(operand, literal, true);
  });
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

  it('按任务目录固化直接执行的 POSIX 模块路径，保留 shell 的执行方式', () => {
    const wd = path.join(tmpdir(), "user's project");
    for (const [command, filename] of [
      ['./check.mjs', 'check.mjs'],
      ["'./my checks/检查.mjs'", 'my checks/检查.mjs'],
      ['"./my checks/检查.mjs"', 'my checks/检查.mjs'],
    ]) {
      const file = path.join(wd, filename);
      expect(stabilizeHookCommand(command, wd, candidate => candidate === file))
        .toBe(process.platform === 'win32' ? command : shellQuotePath(file));
    }
  });

  it('保留依赖 shell、工作目录或尚未落盘的直接命令', () => {
    const wd = tmpdir();
    for (const command of [
      'check.mjs', './check.mjs --verbose', './*.mjs', './check.mjs||./other.mjs',
      '"./$CHECK.mjs"', './check.mjs\u00a0', 'pnpm check', shellQuotePath(path.join(wd, 'check.mjs')),
    ]) {
      expect(stabilizeHookCommand(command, wd, () => true)).toBe(command);
    }
    expect(stabilizeHookCommand('./check.mjs', undefined, () => true)).toBe('./check.mjs');
    expect(stabilizeHookCommand('./check.mjs', wd, () => false)).toBe('./check.mjs');
  });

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
    const gone = `node "${path.join(tmpdir(), 'cindy-claude-skills-gone', 'cindy', 'skills', 'pr', 'scripts', 'gate.mjs')}" x`;
    expect(() => stabilizeHookCommand(gone, undefined, () => false, realpath)).toThrow(/temporary Skill link/);
  });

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
    expect(
      stabilizeManagedSkillLinks(`node "${path.join(claudeLink, 'scripts', 'gate.mjs')}" x`, realpath, () => false, readdir),
    ).toBe(`node ${shellQuote(gate)} x`);
    expect(
      stabilizeManagedSkillLinks(`node "${path.join(snapshot, 'scripts', 'gate.mjs')}" x`, realpath, () => false, readdir),
    ).toBe(`node ${shellQuote(gate)} x`);
    const stale = path.join(state, 'skill-snapshots', 'cindy-github', 'rev-0', 'skills', 'pr', 'scripts', 'gate.mjs');
    expect(stabilizeManagedSkillLinks(`node "${stale}" x`, realpath, () => false, readdir)).toBe(`node "${stale}" x`);

    const bare = path.join(snapshot, 'scripts', 'gate.mjs');
    for (const operator of ['&&exit 0', ';exit 0', '|cat', '>/dev/null']) {
      expect(stabilizeManagedSkillLinks(`node ${bare}${operator}`, realpath, () => false, readdir)).toBe(`node ${shellQuote(gate)}${operator}`);
    }
  });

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

    expect(
      stabilizeHookCommand(`node "${foreignInstance}" pr-heartbeat-gate.mjs https://github.com/o/r/pull/84`, undefined, exists, undefined, target),
    ).toBe(`node ${shellQuote(targetScript)} pr-heartbeat-gate.mjs https://github.com/o/r/pull/84`);

    const existingCmd = `node "${foreignInstance}" arg`;
    expect(remapMissingPluginSkillProjection(existingCmd, target, (p) => p === foreignInstance)).toBe(existingCmd);
    const existingBare = path.join(tmpdir(), 'CindyGlobal-dev2-personal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills', 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    expect(remapMissingPluginSkillProjection(`node "${existingBare}" arg`, target, (p) => p === existingBare)).toBe(`node "${existingBare}" arg`);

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

    const foreignRootHelper = path.join(tmpdir(), 'CindyGlobal-dev2-personal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills', '_root__helper--check', 'scripts', 'check.mjs');
    const foreignAcmeHelper = path.join(tmpdir(), 'CindyGlobal-dev2-personal', 'owners', owner, 'ghost-install-state', 'agent-skills', 'skills', '_ns__acme__helper--check', 'scripts', 'check.mjs');
    expect(remapMissingPluginSkillProjection(`node "${foreignRootHelper}" x`, target, exists)).toBe(`node "${foreignRootHelper}" x`);
    expect(remapMissingPluginSkillProjection(`node "${foreignAcmeHelper}" x`, target, exists)).toBe(`node ${shellQuote(orgBareScript)} x`);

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

    let bareLookups = 0;
    const strictTarget: PluginSkillProjectionRemapTarget = {
      skillsRoot: currentRoot,
      resolveStoragePart: () => { bareLookups += 1; return 'cindy-github'; },
    };
    expect(remapMissingPluginSkillProjection(`node "${existingBare}" x`, strictTarget, exists)).toBe(`node "${existingBare}" x`);
    expect(bareLookups).toBe(0);

    expect(remapMissingPluginSkillProjection(`node "${foreignInstance}" x`, target, () => false)).toBe(`node "${foreignInstance}" x`);
    expect(
      remapMissingPluginSkillProjection(
        `node "${foreignInstance}" x`,
        { skillsRoot: currentRoot, resolveStoragePart: () => '../escape' },
        exists,
      ),
    ).toBe(`node "${foreignInstance}" x`);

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

  it('installHookScript honors explicit timeoutMs during self-test', async () => {
    const result = await installHookScript(
      { maker: null, fallbackDir: path.join(dir, 'fb'), hasSystemNode: async () => true },
      {
        script: 'setTimeout(() => process.exit(0), 2000);',
        scheduleName: 'Slow Hook',
        workingDir: dir,
        timeoutMs: 120,
      },
    );
    expect(result.test.timedOut).toBe(true);
    expect(result.test.decision).toBe('block');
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

  it('script 模式:hasSystemNode=true → 维持 node 前缀并透传 workingDir', async () => {
    const hasSystemNode = vi.fn(async () => true);
    const result = await installHookScript(
      {
        maker: null,
        fallbackDir: path.join(dir, 'fb'),
        hasSystemNode,
      },
      { script: 'process.exit(0)', workingDir: dir, scheduleName: 'Plain' },
    );
    expect(hasSystemNode).toHaveBeenCalledWith({ forceProbe: true, cwd: dir });
    expect(result.command).toBe(`node ${shellQuote(result.filePath)}`);
  });

  it('description 模式透传 workingDir 给运行时探测并保留末尾空白', async () => {
    const spacedDir = process.platform === 'win32' ? dir : path.join(dir, 'spaced ');
    if (spacedDir !== dir) mkdirSync(spacedDir, { recursive: true });
    const hasSystemNode = vi.fn(async () => true);
    const result = await generateHookScript(
      {
        maker: fakeMaker,
        fallbackDir: path.join(dir, 'fb'),
        hasSystemNode,
        requestText: async () => utilitySuccess('```js\nprocess.exit(0)\n```'),
      },
      { description: 'always run', workingDir: spacedDir, scheduleName: 'Plain' },
    );
    expect(hasSystemNode).toHaveBeenCalledWith({ forceProbe: true, cwd: spacedDir });
    expect(result.filePath).toBe(path.join(spacedDir, 'scripts', 'schedule-checks', 'plain.mjs'));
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

describe('isCwdIndependentPrGateCommand', () => {
  it('accepts absolute pr-node.cjs / pr-heartbeat-gate.mjs invocations with safe args and env', () => {
    const wrapper = path.join(tmpdir(), 'skills', 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    const direct = path.join(tmpdir(), 'skills', 'cindy-github--pr', 'scripts', 'pr-heartbeat-gate.mjs');
    const stateDir = path.join(tmpdir(), 'pr-state');
    expect(isCwdIndependentPrGateCommand(
      `node ${shellQuote(wrapper)} pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
    )).toBe(true);
    expect(isCwdIndependentPrGateCommand(
      `xdt-node ${shellQuote(direct)} --repo makecindy/cindy 17287 --rule final --json --triggered --no-pacing --state-dir ${shellQuote(stateDir)} --max-snapshot-failures 3`,
      { CINDY_PR_STATE_DIR: stateDir },
    )).toBe(true);
  });

  it('rejects relative scripts, shell composition/expansion, cwd-dependent flags, and unsafe env overrides', () => {
    const wrapper = path.join(tmpdir(), 'skills', 'cindy-github--pr', 'scripts', 'pr-node.cjs');
    const direct = path.join(tmpdir(), 'skills', 'cindy-github--pr', 'scripts', 'pr-heartbeat-gate.mjs');
    const valid = `node ${shellQuote(wrapper)} pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`;
    expect(isCwdIndependentPrGateCommand('node scripts/pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287', {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`node ${shellQuote(wrapper)} other-script.mjs https://github.com/makecindy/cindy/pull/17287`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`${valid} && echo hi`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`${valid}; echo hi`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`node "${wrapper}" pr-heartbeat-gate.mjs "https://github.com/makecindy/cindy/pull/$(cat id)"`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`node "${wrapper}" pr-heartbeat-gate.mjs "https://github.com/makecindy/cindy/pull/\`cat id\`"`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`${valid} --snapshot ./snap.json`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`${valid} --rule-file ./rule.json`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`${valid} --state-dir ./pr-state`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(`node ${shellQuote(direct)} 17287`, {})).toBe(false);
    expect(isCwdIndependentPrGateCommand(valid, { PR_SNAPSHOT_SCRIPT: './custom-snapshot.mjs' })).toBe(false);
    expect(isCwdIndependentPrGateCommand(valid, { CINDY_PR_STATE_DIR: './relative-state' })).toBe(false);
    expect(isCwdIndependentPrGateCommand(valid, { NODE_OPTIONS: '--require ./preload.cjs' })).toBe(false);
    expect(isCwdIndependentPrGateCommand(valid, { NODE_OPTIONS: '--max-old-space-size=8192' })).toBe(false);

    expect(isCwdIndependentPrGateCommand(
      `node 'C:\\skills\\pr-node.cjs' pr-heartbeat-gate.mjs 'https://github.com/makecindy/cindy/pull/17287&whoami'`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node 'C:\\skills\\pr-node.cjs' pr-heartbeat-gate.mjs 'https://github.com/makecindy/cindy/pull/17287>out.txt'`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(true);
    expect(isCwdIndependentPrGateCommand(
      `node "C:\\skills\\pr-node.cjs\\" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      { node_options: '--require ./preload.cjs' },
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "/skills/pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "C:skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287 --state-dir "\\pr-state"`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      { CINDY_PR_STATE_DIR: '\\pr-state' },
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "\\\\server\\share\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(true);
    expect(isCwdIndependentPrGateCommand(
      `node "\\\\?\\C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "%CD%\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287 --state-dir "%CD%\\pr-state"`,
      {},
      'win32',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node "C:\\skills\\pr-node.cjs" pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      {},
      'darwin',
    )).toBe(false);
    expect(isCwdIndependentPrGateCommand(
      `node '/skills/pr-node.cjs' pr-heartbeat-gate.mjs https://github.com/makecindy/cindy/pull/17287`,
      { CINDY_PR_STATE_DIR: 'C:\\pr-state' },
      'darwin',
    )).toBe(false);
  });
});

describe('hook installation ownership and admission', () => {
  let root: string;
  beforeEach(() => { root = mkdtempSync(path.join(tmpdir(), 'hook-ownership-')); });
  afterEach(() => rmSync(root, { recursive: true, force: true }));

  it.runIf(process.platform === 'darwin')('rejects a linked ancestor instead of reporting a missing or occupied hook file', async () => {
    const directory = path.join(root, 'physical', 'project');
    mkdirSync(directory, { recursive: true });
    const alias = path.join(root, 'alias');
    symlinkSync(path.dirname(directory), alias, 'dir');
    const pinned = pinHookDirectory(path.join(alias, 'project'));
    try {
      await expect(pinned.access('check.mjs', 'create', 'fixture')).rejects.toThrow('Unsafe or unavailable hook script');
      await expect(pinned.access('check.mjs', 'read')).rejects.toThrow('Unsafe or unavailable hook script');
      await expect(pinned.access('check.mjs', 'replace', 'fixture')).rejects.toThrow('Unsafe or unavailable hook script');
      expect(existsSync(path.join(directory, 'check.mjs'))).toBe(false);
    } finally {
      pinned.close();
    }
  });

  it.runIf(process.platform === 'darwin')('distinguishes missing reads and actual name collisions on a pinned directory', async () => {
    const pinned = pinHookDirectory(root);
    try {
      expect(await pinned.access('check.mjs', 'read')).toBeNull();
      expect(await pinned.access('check.mjs', 'create', 'original')).toBe('');
      expect(await pinned.access('check.mjs', 'create', 'duplicate')).toBeNull();
      expect(await pinned.access('check.mjs', 'read')).toBe('original');
    } finally {
      pinned.close();
    }
  });

  it.runIf(process.platform === 'win32')('uses Windows path casing for pinned hook reads, replacements and creates', { timeout: 30_000 }, async () => {
    const directory = path.join(root, 'Project');
    mkdirSync(directory);
    const script = path.join(directory, 'Check.mjs');
    writeFileSync(script, 'process.exit(2)\n');
    const pinned = pinHookDirectory(path.join(root, 'project'));
    try {
      expect(await pinned.access('check.mjs', 'read')).toBe('process.exit(2)\n');
      expect(await pinned.access('check.mjs', 'create', 'process.exit(1)\n')).toBeNull();
      expect(readFileSync(script, 'utf8')).toBe('process.exit(2)\n');
      await pinned.access('check.mjs', 'replace', 'process.exit(0)\n');
      expect(readFileSync(script, 'utf8')).toBe('process.exit(0)\n');
      expect(await pinned.access('new.mjs', 'create', 'process.exit(0)\n')).toBe('');
      expect(readFileSync(path.join(directory, 'new.mjs'), 'utf8')).toBe('process.exit(0)\n');
    } finally {
      pinned.close();
    }
  });

  it.each(['old project', 'fallback'])('installs a complete script without touching the previous %s script', async previousLocation => {
    const fallbackDir = path.join(root, 'fallback');
    const previousDir = previousLocation === 'fallback' ? fallbackDir : path.join(root, 'old', 'scripts', 'schedule-checks');
    const workingDir = path.join(root, 'new');
    mkdirSync(previousDir, { recursive: true });
    mkdirSync(workingDir);
    const previous = path.join(previousDir, 'check.mjs');
    writeFileSync(previous, 'process.exit(2)\n');
    const requestText = vi.fn(async () => utilitySuccess('process.exit(0)'));
    const deps = { maker: fakeMaker, fallbackDir, hasSystemNode: async () => true, requestText };
    const currentCommand = buildHookCommand(previous);

    const result = await installHookScript(deps, { workingDir, currentCommand, script: 'process.exit(0)' });

    expect(result.filePath).toBe(path.join(workingDir, 'scripts', 'schedule-checks', 'check.mjs'));
    expect(result.command).toBe(buildHookCommand(result.filePath));
    expect(result.test.status).toBe('passed');
    expect(readFileSync(result.filePath, 'utf8')).toBe('process.exit(0)\n');
    expect(readFileSync(previous, 'utf8')).toBe('process.exit(2)\n');
    expect(requestText).not.toHaveBeenCalled();
  });

  it.each(['complete script', 'model edit'])('keeps a subproject script when a %s moves the schedule to the parent project', async mode => {
    const workingDir = path.join(root, 'project');
    const previousDir = path.join(workingDir, 'subproject', 'scripts', 'schedule-checks');
    mkdirSync(previousDir, { recursive: true });
    const previous = path.join(previousDir, 'check.mjs');
    writeFileSync(previous, 'process.exit(2)\n');
    const requestText = vi.fn(async () => utilitySuccess('```js\nprocess.exit(0)\n```'));
    const deps = { maker: fakeMaker, fallbackDir: path.join(root, 'fallback'), hasSystemNode: async () => true, requestText };
    const currentCommand = buildHookCommand(previous);

    let result;
    if (mode === 'complete script') {
      const installed = await installHookScript(deps, { workingDir, currentCommand, script: 'process.exit(0)' });
      expect(installed.test.status).toBe('passed');
      result = installed;
    } else {
      result = await generateHookScript(deps, { workingDir, currentCommand, description: 'Edit previous script' });
    }

    expect(path.dirname(result.filePath)).toBe(path.join(workingDir, 'scripts', 'schedule-checks'));
    expect(result.command).toBe(buildHookCommand(result.filePath));
    expect(readFileSync(result.filePath, 'utf8')).toBe('process.exit(0)\n');
    expect(readFileSync(previous, 'utf8')).toBe('process.exit(2)\n');
    expect(requestText).toHaveBeenCalledTimes(mode === 'model edit' ? 1 : 0);
  });

  it.each(['old project', 'fallback'])('regenerates a model-edited script inside the current project when the previous %s script is outside it', async previousLocation => {
    const fallbackDir = path.join(root, 'fallback');
    const previousDir = previousLocation === 'fallback' ? fallbackDir : path.join(root, 'old', 'scripts', 'schedule-checks');
    const workingDir = path.join(root, 'new');
    mkdirSync(previousDir, { recursive: true });
    mkdirSync(workingDir);
    const previous = path.join(previousDir, 'check.mjs');
    writeFileSync(previous, 'process.exit(2)\n');
    const requestText = vi.fn(async () => utilitySuccess('```js\nprocess.exit(0)\n```'));
    const deps = { maker: fakeMaker, fallbackDir, hasSystemNode: async () => true, requestText };

    const result = await generateHookScript(deps, {
      workingDir,
      currentCommand: buildHookCommand(previous),
      description: 'Edit previous script',
    });

    expect(path.dirname(result.filePath)).toBe(path.join(workingDir, 'scripts', 'schedule-checks'));
    expect(result.command).toBe(buildHookCommand(result.filePath));
    expect(readFileSync(result.filePath, 'utf8')).toBe('process.exit(0)\n');
    expect(readFileSync(previous, 'utf8')).toBe('process.exit(2)\n');
    expect(requestText).toHaveBeenCalledTimes(1);
  });

  describe('updating the script a schedule already runs', () => {
    const setup = (previousDir: string) => {
      const workingDir = path.join(root, 'session');
      mkdirSync(workingDir, { recursive: true });
      mkdirSync(previousDir, { recursive: true });
      const previous = path.join(previousDir, 'check.mjs');
      writeFileSync(previous, 'process.exit(2)\n');
      const requestText = vi.fn(async () => utilitySuccess('```js\nprocess.exit(0)\n```'));
      return {
        workingDir, previous, requestText,
        deps: { maker: fakeMaker, fallbackDir: path.join(root, 'fallback'), hasSystemNode: async () => true, requestText },
        input: { workingDir, currentCommand: buildHookCommand(previous), keepCurrentLocation: true },
      };
    };

    it.each([
      ['another project', 'script', ['other', 'scripts', 'schedule-checks']],
      ['another project', 'description', ['other', 'scripts', 'schedule-checks']],
      ['a nested checkout', 'script', ['session', 'nested', 'scripts', 'schedule-checks']],
      ['an unmanaged folder', 'script', ['tools']],
    ] as const)('stops before writing when it lives in %s (%s)', async (_place, mode, location) => {
      const f = setup(path.join(root, ...location));
      const before = readdirSync(f.workingDir);

      await expect(installHookScript(f.deps, {
        ...f.input, ...(mode === 'script' ? { script: 'process.exit(0)' } : { description: 'Edit the check' }),
      })).rejects.toThrow('[INVALID_PARAMS] This schedule already runs ' + f.previous);

      expect(readdirSync(f.workingDir)).toEqual(before);
      expect(readFileSync(f.previous, 'utf8')).toBe('process.exit(2)\n');
      expect(f.requestText).not.toHaveBeenCalled();
    });

    it('leaves the session project and the schedule alone until the tool call names a directory', async () => {
      const f = setup(path.join(root, 'other', 'scripts', 'schedule-checks'));
      const owner = path.join(root, 'other');
      const schedule = { id: 'fixture', name: 'check', targetSessionId: 'bound', preRunHook: { command: f.input.currentCommand } };
      const update = vi.fn(async (_id: string, patch: object) => Object.assign(schedule, patch));
      const registry = new SchedulerToolRegistry();
      registerScheduleSetPreRunHookTool(registry, {
        getScheduler: () => ({ get: async () => schedule, update }) as never,
        hookScript: { resolveSessionWorkDir: async () => f.workingDir, install: input => installHookScript(f.deps, input) },
      });
      const call = async (args: object) => {
        const result = await registry.call('schedule_set_pre_run_hook', { scheduleId: 'fixture', script: 'process.exit(0)', ...args });
        return JSON.parse((result.content[0] as { text: string }).text);
      };

      const stopped = await call({});
      expect(stopped).toMatchObject({ ok: false, code: 'INVALID_PARAMS' });
      expect(stopped.message).toContain('workingDir "' + owner + '"');
      expect(update).not.toHaveBeenCalled();

      expect(await call({ workingDir: owner })).toMatchObject({ ok: true, data: { attached: true, filePath: f.previous } });
      expect(schedule.preRunHook.command).toBe(f.input.currentCommand);
      expect(readFileSync(f.previous, 'utf8')).toBe('process.exit(0)\n');
      expect(readdirSync(f.workingDir)).toEqual([]);
    });

    it.each(['script', 'description'] as const)('keeps a %s update in the app data directory and tests it from the project', async mode => {
      const f = setup(path.join(root, 'fallback'));
      const source = "process.exit(process.cwd().endsWith('session') ? 0 : 2)";
      f.requestText.mockResolvedValue(utilitySuccess('```js\n' + source + '\n```'));

      const result = await installHookScript(f.deps, { ...f.input, ...(mode === 'script' ? { script: source } : { description: 'Edit the check' }) });

      expect(result.command).toBe(f.input.currentCommand);
      expect(readFileSync(f.previous, 'utf8')).toBe(source + '\n');
      expect(result.test.exitCode).toBe(0);
      expect(readdirSync(f.workingDir)).toEqual([]);
    });

    it.each([
      ['another project', ['other', 'scripts', 'schedule-checks']],
      ['the app data directory', ['fallback']],
    ] as const)('recreates a script deleted from %s in the project', async (_place, location) => {
      const f = setup(path.join(root, ...location));
      unlinkSync(f.previous);

      const result = await installHookScript(f.deps, { ...f.input, scheduleName: 'check', script: 'process.exit(0)' });

      expect(result.filePath).toBe(path.join(f.workingDir, 'scripts', 'schedule-checks', 'check.mjs'));
      expect(result.test.exitCode).toBe(0);
    });
  });

  it('still edits a script in place inside the project hooks directory', async () => {
    const workingDir = path.join(root, 'project');
    const hooksDir = path.join(workingDir, 'scripts', 'schedule-checks');
    mkdirSync(hooksDir, { recursive: true });
    const previous = path.join(hooksDir, 'check.mjs');
    writeFileSync(previous, 'process.exit(2)\n');
    const deps = { maker: fakeMaker, fallbackDir: path.join(root, 'fallback'), hasSystemNode: async () => true };

    const result = await installHookScript(deps, { workingDir, currentCommand: buildHookCommand(previous), script: 'process.exit(0)' });

    expect(result.filePath).toBe(previous);
    expect(readFileSync(previous, 'utf8')).toBe('process.exit(0)\n');
    expect(result.test.status).toBe('passed');
  });

  it.runIf(process.platform === 'win32')('edits the existing hook when its Windows directory differs only by case', { timeout: 30_000 }, async () => {
    const workingDir = path.join(root, 'Project');
    const hooksDir = path.join(workingDir, 'scripts', 'schedule-checks');
    mkdirSync(hooksDir, { recursive: true });
    const previous = path.join(root, 'project', 'Scripts', 'schedule-checks', 'check.mjs');
    writeFileSync(path.join(hooksDir, 'check.mjs'), 'process.exit(2)\n');

    const result = await installHookScript({ maker: fakeMaker, fallbackDir: root, hasSystemNode: async () => true }, {
      workingDir, currentCommand: buildHookCommand(previous), scheduleName: 'check', script: 'process.exit(0)',
    });

    expect(result.command).toBe(buildHookCommand(previous));
    expect(readFileSync(path.join(hooksDir, 'check.mjs'), 'utf8')).toBe('process.exit(0)\n');
    expect(existsSync(path.join(hooksDir, 'check-2.mjs'))).toBe(false);
    expect(result.test.status).toBe('passed');
  });

  it('checks the lease after model completion before creating any directories', async () => {
    let current = true;
    await expect(generateHookScript({
      maker: fakeMaker, fallbackDir: root, hasSystemNode: async () => true,
      requestText: async () => { current = false; return utilitySuccess('```js\nprocess.exit(0)\n```'); },
      assertCurrent: () => { if (!current) throw Error('lease revoked'); },
    }, { workingDir: root, description: 'test fixture' })).rejects.toThrow('lease revoked');
    expect(existsSync(path.join(root, 'scripts'))).toBe(false);
  });

  it.each(['file', 'directory'])('requires a physical %s for a previous script', async kind => {
    const dir = path.join(root, 'physical');
    mkdirSync(dir);
    const original = path.join(dir, 'original.mjs');
    writeFileSync(original, 'original');
    const alias = path.join(root, kind === 'file' ? 'alias.mjs' : 'alias');
    symlinkSync(kind === 'file' ? original : dir, alias, kind === 'file' ? 'file' : 'junction');
    const requestText = vi.fn(async () => utilitySuccess('```js\nprocess.exit(0)\n```'));
    await expect(generateHookScript({ maker: fakeMaker, fallbackDir: root, hasSystemNode: async () => true, requestText }, {
      description: 'fixture', currentCommand: buildHookCommand(kind === 'file' ? alias : path.join(alias, 'original.mjs')),
    })).rejects.toThrow();
    expect(requestText).not.toHaveBeenCalled();
    expect(readFileSync(original, 'utf8')).toBe('original');
  });

  it('rechecks admission at the spawn boundary after the cwd probe', async () => {
    const { executePreRunHook } = await import('../pre-run-hook');
    const marker = path.join(root, 'started');
    const file = path.join(root, 'fixture.cjs');
    writeFileSync(file, 'require("node:fs").writeFileSync(' + JSON.stringify(marker) + ', "yes")');
    let current = true;
    const run = executePreRunHook({ command: 'cindy-node-script "' + file + '"', cwd: root,
      assertCurrent: () => { if (!current) throw Error('lease revoked'); },
      stdinPayload: { event: 'schedule-pre-run', scheduleId: 's', scheduleName: 'test', runId: 'r', firedAt: 0 } });
    current = false;
    await expect(run).rejects.toThrow('lease revoked');
    expect(existsSync(marker)).toBe(false);
  });
});

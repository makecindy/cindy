import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';

import type { AgentEvent, InteractionDecision, InteractionRequest } from '@cindy/maker-core';
import type { Link, Root } from 'mdast';
import remarkParse from 'remark-parse';
import { unified } from 'unified';
import { visit } from 'unist-util-visit';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mapClaudeHostedEvent } from '../../controller/eventMap';
import { RemoteEventProjection } from '../../controller/eventProjection';
import { mapExecServerParams } from '../../controller/execServerRelay';
import { createRemoteAgentHandle } from '../../controller/proxyHandle';
import type { RemoteAgentRunClient } from '../../controller/runClient';
import { RemoteExecutor } from '../executor';
import { ExecutorGate } from '../gate';
import { resolveExecutorShell } from '../shell';
import { ExecutorWorkspace } from '../workspace';

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-path-fidelity-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

const VIRTUAL_ROOT = '/Users/agent/Library/Application Support/Cindy/remote-agent/workspaces/0123456789abcdef/run/fs';
const SHADOW = VIRTUAL_ROOT + '/workspace/p/p';
const PARENT = VIRTUAL_ROOT + '/workspace/p';

function setup(workingDir = path.join(root, 'fp2', 'flash-party-retro')) {
  fs.mkdirSync(workingDir, { recursive: true });
  const parent = path.dirname(workingDir);
  const workspace = new ExecutorWorkspace({ workingDir, aliases: [{ from: SHADOW, to: workingDir }, { from: PARENT, to: parent }] });
  workspace.setVirtualRoot(VIRTUAL_ROOT);
  const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, 'full'), rgPath: 'unused' });
  return { parent, workingDir, workspace, executor };
}

const agentStyle = (local: string) => local.replace(/\\/g, '/');

function markdownLinks(markdown: string): string[] {
  const urls: string[] = [];
  visit(unified().use(remarkParse).parse(markdown) as Root, 'link', (node: Link) => { urls.push(node.url); });
  return urls;
}

function readBack(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((item) => item.text ?? '').join('').split('\n').map((line) => line.replace(/^\s*\d+\t/, '')).join('\n');
}

describe('remote provider file paths', () => {
  it('keeps tilde reads on the preferred local spelling behind a symlinked home alias', async () => {
    const home = path.join(root, 'actual-home');
    const homeLink = path.join(root, 'home-link');
    const workingDir = path.join(home, 'project');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.symlinkSync(home, homeLink, process.platform === 'win32' ? 'junction' : 'dir');
    const note = path.join(workingDir, 'note.txt');
    fs.writeFileSync(note, 'before');
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(homeLink);
    const { workspace, executor } = setup(workingDir);
    const shortHome = `${VIRTUAL_ROOT}/home`;
    workspace.addAliases([{ from: shortHome, to: home }, { from: shortHome, to: homeLink }]);
    try {
      const read = await executor.callTool('Read', { file_path: '~/project/note.txt' });
      expect(read.isError).toBeFalsy();
      const edit = await executor.callTool('Edit', {
        file_path: `${shortHome}/project/note.txt`,
        old_string: 'before',
        new_string: 'after',
      });
      expect(edit.isError).toBeFalsy();
      expect(fs.readFileSync(note, 'utf8')).toBe('after');
    } finally {
      homeSpy.mockRestore();
      await executor.close();
    }
  });

  it('normalizes literal absolute home aliases before tracking reads', async () => {
    const home = path.join(root, 'actual-home');
    const homeLink = path.join(root, 'home-link');
    const workingDir = path.join(home, 'project');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.symlinkSync(home, homeLink, process.platform === 'win32' ? 'junction' : 'dir');
    const shared = path.join(home, 'shared.txt');
    fs.writeFileSync(shared, 'before');
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(homeLink);
    const { workspace, executor } = setup(workingDir);
    const shortHome = `${VIRTUAL_ROOT}/home`;
    workspace.addAliases([{ from: shortHome, to: home }, { from: shortHome, to: homeLink }]);
    try {
      const read = await executor.callTool('Read', { file_path: path.join(homeLink, 'shared.txt') });
      expect(read.isError).toBeFalsy();
      const edit = await executor.callTool('Edit', {
        file_path: `${shortHome}/shared.txt`,
        old_string: 'before',
        new_string: 'after',
      });
      expect(edit.isError).toBeFalsy();
      expect(fs.readFileSync(shared, 'utf8')).toBe('after');
    } finally {
      homeSpy.mockRestore();
      await executor.close();
    }
  });

  it('tracks virtual reads by the same physical identity used by a symlinked workspace path', async () => {
    const home = path.join(root, 'actual-home');
    const workingDir = path.join(home, 'project');
    const workingDirLink = path.join(root, 'project-link');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.symlinkSync(workingDir, workingDirLink, process.platform === 'win32' ? 'junction' : 'dir');
    const note = path.join(workingDir, 'note.txt');
    fs.writeFileSync(note, 'before');
    const { workspace, executor } = setup(workingDirLink);
    const shortHome = `${VIRTUAL_ROOT}/home`;
    workspace.addAliases([{ from: shortHome, to: home }]);
    try {
      const read = await executor.callTool('Read', { file_path: `${shortHome}/project/note.txt` });
      expect(read.isError).toBeFalsy();
      const edit = await executor.callTool('Edit', {
        file_path: path.join(workingDirLink, 'note.txt'),
        old_string: 'before',
        new_string: 'after',
      });
      expect(edit.isError).toBeFalsy();
      expect(fs.readFileSync(note, 'utf8')).toBe('after');
    } finally {
      await executor.close();
    }
  });

  it('preserves a final home symlink entry when mapping exec-server remove paths', async () => {
    const home = path.join(root, 'actual-home');
    const homeLink = path.join(root, 'home-link');
    const workingDir = path.join(home, 'project');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.symlinkSync(home, homeLink, process.platform === 'win32' ? 'junction' : 'dir');
    const { workspace, executor } = setup(workingDir);
    const shortHome = `${VIRTUAL_ROOT}/home`;
    workspace.addAliases([{ from: shortHome, to: home }, { from: shortHome, to: homeLink }]);
    try {
      const removePath = pathToFileURL(homeLink).href;
      expect(workspace.toAgentPath(homeLink)).toBe(shortHome);
      expect(workspace.resolve(homeLink)).toBe(homeLink);
      expect(mapExecServerParams({ path: removePath }, workspace, 'fs/remove')).toEqual({ path: removePath });
      expect(fs.lstatSync(homeLink).isSymbolicLink()).toBe(true);
    } finally {
      await executor.close();
    }
  });

  it('matches exact Windows virtual entry aliases without controller case sensitivity', () => {
    const home = path.join(root, 'windows-home-target');
    const homeLink = path.join(root, 'windows-home-link');
    fs.mkdirSync(home, { recursive: true });
    fs.symlinkSync(home, homeLink, process.platform === 'win32' ? 'junction' : 'dir');
    const mirrorRoot = 'C:\\Agent\\mirror\\fs';
    const entryRoot = `${mirrorRoot}\\additional\\home-entry`;
    const workspace = new ExecutorWorkspace({
      workingDir: home,
      aliases: [{ from: entryRoot, to: homeLink, exact: true }],
    });
    workspace.setVirtualRoot(mirrorRoot);

    const differentlyCased = 'c:/agent/MIRROR/fs/additional/home-entry';
    for (const suffix of ['', '/', '\\', '//', '\\/']) {
      expect(workspace.resolve(differentlyCased + suffix)).toBe(homeLink);
    }
    expect(mapExecServerParams({ path: 'file:///c:/agent/MIRROR/fs/additional/home-entry' }, workspace, 'fs/remove'))
      .toEqual({ path: pathToFileURL(homeLink).href });
  });

  it('does not retarget project paths through personal skill overlays', async () => {
    const home = path.join(root, 'home');
    const workingDir = path.join(home, 'project');
    const personalSkill = path.join(home, '.claude', 'skills', 'foo');
    fs.mkdirSync(workingDir, { recursive: true });
    fs.mkdirSync(personalSkill, { recursive: true });
    const homeSpy = vi.spyOn(os, 'homedir').mockReturnValue(home);
    const { workspace, executor } = setup(workingDir);
    workspace.addAliases([
      { from: `${VIRTUAL_ROOT}/home`, to: home },
      { from: `${SHADOW}/.claude/skills/foo`, to: personalSkill },
    ]);
    try {
      const projectTarget = path.join(workingDir, '.claude', 'skills', 'foo', 'new.txt');
      expect(workspace.resolve('~/project/.claude/skills/foo/new.txt')).toBe(projectTarget);
      const write = await executor.callTool('Write', {
        file_path: '~/project/.claude/skills/foo/new.txt',
        content: 'project skill file',
      });
      expect(write.isError).toBeFalsy();
      expect(fs.readFileSync(projectTarget, 'utf8')).toBe('project skill file');
      expect(fs.existsSync(path.join(personalSkill, 'new.txt'))).toBe(false);
    } finally {
      homeSpy.mockRestore();
      await executor.close();
    }
  });

  it('rejects encoded virtual paths before an absolute alias round trip', async () => {
    const home = path.join(root, 'alice');
    const workingDir = path.join(home, 'project');
    const mirrorRoot = path.join(home, 'Library', 'Application Support', 'CindyGlobal', 'remote-agent', 'workspaces', 'task', 'fs');
    fs.mkdirSync(workingDir, { recursive: true });
    const workspace = new ExecutorWorkspace({ workingDir, aliases: [{ from: path.join(mirrorRoot, 'home'), to: home }] });
    workspace.setVirtualRoot(mirrorRoot);
    const executor = new RemoteExecutor({ workspace, gate: new ExecutorGate(workspace, 'full'), rgPath: 'unused' });
    const encodedPath = path.join(
      home,
      'Library',
      'Application%20Support',
      'CindyGlobal',
      'remote-agent',
      'workspaces',
      'task',
      'fs',
      'workspace',
      'p',
      'p',
      'new.txt',
    );
    try {
      expect(() => workspace.resolve(encodedPath)).toThrow(/URL-encode/);
      const write = await executor.callTool('Write', { file_path: encodedPath, content: 'must not write' });
      expect(write.isError).toBe(true);
      expect(fs.existsSync(encodedPath)).toBe(false);
    } finally {
      await executor.close();
    }
  });

  it.skipIf(process.platform === 'win32')('rejects unmapped Windows absolute paths without writing into the project', async () => {
    const { workingDir, executor } = setup();
    const mappedWorkspace = new ExecutorWorkspace({
      workingDir,
      aliases: [{ from: 'C:/Agent/workspace', to: workingDir }],
    });
    const mappedExecutor = new RemoteExecutor({ workspace: mappedWorkspace, gate: new ExecutorGate(mappedWorkspace, 'full'), rgPath: 'unused' });
    try {
      for (const filePath of ['C:\\Agent\\Temp\\claude\\scratchpad\\marker.txt', 'C:/Agent/Temp/claude/scratchpad/marker.txt', '\\\\server\\share\\scratchpad\\marker.txt']) {
        const result = await executor.callTool('Write', { file_path: filePath, content: 'must not write' });
        expect(result.isError).toBe(true);
      }
      expect(fs.existsSync(path.join(workingDir, 'C:', 'Agent', 'Temp', 'claude', 'scratchpad', 'marker.txt'))).toBe(false);
      expect((await executor.callTool('Write', { file_path: 'normal.txt', content: 'normal' })).isError).toBeFalsy();
      expect(fs.readFileSync(path.join(workingDir, 'normal.txt'), 'utf8')).toBe('normal');
      const posixDoubleSlash = '//' + workingDir.slice(1) + '/double-slash.txt';
      expect((await executor.callTool('Write', { file_path: posixDoubleSlash, content: 'posix' })).isError).toBeFalsy();
      expect(fs.readFileSync(path.join(workingDir, 'double-slash.txt'), 'utf8')).toBe('posix');
      expect((await mappedExecutor.callTool('Write', { file_path: 'C:/Agent/workspace/mapped.txt', content: 'mapped' })).isError).toBeFalsy();
      expect(fs.readFileSync(path.join(workingDir, 'mapped.txt'), 'utf8')).toBe('mapped');
    } finally {
      await mappedExecutor.close();
      await executor.close();
    }
  });

  it('rejects URL-encoded virtual workspace paths and unmapped virtual-root paths without writing', async () => {
    const { workingDir, workspace, executor } = setup();
    const encodedShadow = SHADOW.replace('Application Support', 'Application%20Support');
    const previousRoot = '/Users/agent/Library/Application Support/Cindy/remote-agent/workspaces/0123456789abcdef/prev/fs';
    workspace.setVirtualRoot(VIRTUAL_ROOT, [previousRoot]);
    try {
      const encodedWrite = await executor.callTool('Write', {
        file_path: `${encodedShadow}/readme.txt`,
        content: 'must not write',
      });
      expect(encodedWrite.isError).toBe(true);
      expect(readBack(encodedWrite)).toContain('URL-encode');
      expect(fs.existsSync(path.join(workingDir, 'readme.txt'))).toBe(false);

      const unmappedVirtual = await executor.callTool('Write', {
        file_path: `${VIRTUAL_ROOT}/workspace/Users/yaobo/readme.txt`,
        content: 'must not write',
      });
      expect(unmappedVirtual.isError).toBe(true);

      const unmappedPrevious = await executor.callTool('Write', {
        file_path: `${previousRoot}/workspace/Users/yaobo/readme.txt`,
        content: 'must not write',
      });
      expect(unmappedPrevious.isError).toBe(true);

      const literalPercentFile = await executor.callTool('Write', {
        file_path: `${SHADOW}/notes%20v1.txt`,
        content: 'literal percent ok',
      });
      expect(literalPercentFile.isError).toBeFalsy();
      expect(fs.readFileSync(path.join(workingDir, 'notes%20v1.txt'), 'utf8')).toBe('literal percent ok');

      const backslashShadow = SHADOW.replace(/\//g, '\\');
      const backslashPrevious = previousRoot.replace(/\//g, '\\');
      const mixedLeadingBackslash = '\\' + SHADOW.slice(1).replace('/workspace/', '\\workspace/');

      for (const escapePath of [
        `${SHADOW}/../../Users/yaobo/readme.txt`,
        `${SHADOW}/..\\..\\Users/yaobo/readme.txt`,
        `${SHADOW}\\..\\..\\Users/yaobo/readme.txt`,
        `${backslashShadow}\\..\\..\\Users\\yaobo\\readme.txt`,
        `${backslashShadow}\\..\\..\\..\\..\\..\\..\\..\\..\\..\\..\\..\\..\\Users\\yaobo\\readme.txt`,
        `${mixedLeadingBackslash}\\..\\..\\Users/yaobo/readme.txt`,
        `${VIRTUAL_ROOT}/workspace%5Cp%5Cp/readme.txt`,
        `${PARENT}%5C..%5CUsers/yaobo/readme.txt`,
        `${SHADOW}/../../../../../../../../../../../../Users/yaobo/readme.txt`,
        `${previousRoot}/workspace/p/p/../../Users/yaobo/readme.txt`,
        `${previousRoot}/workspace/p/p\\..\\..\\Users/yaobo/readme.txt`,
        `${backslashPrevious}\\workspace\\p\\p\\..\\..\\Users\\yaobo\\readme.txt`,
      ]) {
        const escaped = await executor.callTool('Write', {
          file_path: escapePath,
          content: 'must not write',
        });
        expect(escaped.isError, escapePath).toBe(true);
      }
      expect(() => workspace.resolve(`${backslashShadow}\\..\\..\\Users\\yaobo\\readme.txt`)).toThrow();

      const mappedSibling = await executor.callTool('Write', {
        file_path: `${SHADOW}/../mapped-sibling/ok.txt`,
        content: 'sibling ok',
      });
      expect(mappedSibling.isError).toBeFalsy();
      expect(fs.readFileSync(path.join(path.dirname(workingDir), 'mapped-sibling', 'ok.txt'), 'utf8')).toBe('sibling ok');
    } finally {
      await executor.close();
    }
  });

  it('does not disguise non-explicit filesystem root paths via toAgentPath', () => {
    const { workingDir, workspace } = setup();
    const fsRoot = path.parse(workingDir).root;
    workspace.addAliases([{ from: `${VIRTUAL_ROOT}/workspace`, to: fsRoot }]);
    const outsideTarget = path.join(fsRoot, 'Users', 'yaobo', 'readme.txt');
    expect(workspace.toAgentPath(outsideTarget)).toBe(outsideTarget);
  });

  it.skipIf(process.platform !== 'win32')('rejects unmapped POSIX absolute paths in virtual workspace mode on Windows', async () => {
    const { workingDir, executor } = setup();
    try {
      for (const filePath of [
        '/Users/yaobo/Library/Application%20Support/Cindy/readme.txt',
        '/Users/yaobo/stray.txt',
        '/tmp/host-only.txt',
      ]) {
        const result = await executor.callTool('Write', { file_path: filePath, content: 'must not write' });
        expect(result.isError).toBe(true);
      }
      expect((await executor.callTool('Write', { file_path: 'normal.txt', content: 'normal' })).isError).toBeFalsy();
      expect(fs.readFileSync(path.join(workingDir, 'normal.txt'), 'utf8')).toBe('normal');
    } finally {
      await executor.close();
    }
  });

  it.each(['flash-party-retro.git', 'flash-party-retro-v1'])('keeps the sibling folder %s apart from the workspace everywhere', async (sibling) => {
    const { parent, workspace, executor } = setup();
    const real = path.join(parent, sibling, 'fp-devlog', 'v20', '验收报告.html');
    fs.mkdirSync(path.dirname(real), { recursive: true });
    try {
      const seen = workspace.mapTextForAgent('report: ' + real).slice('report: '.length);
      expect(seen).toBe(PARENT + '/' + sibling + '/fp-devlog/v20/验收报告.html');
      expect(workspace.resolve(seen)).toBe(real);
      await executor.callTool('Write', { file_path: seen, content: 'v20' });
      expect(fs.readFileSync(real, 'utf8')).toBe('v20');
      expect(fs.readdirSync(parent).sort()).toEqual(['flash-party-retro', sibling].sort());
      const [link] = markdownLinks(workspace.mapTextFromAgent('请你验收：[报告](<' + seen + '>)'));
      expect(fs.readFileSync(link, 'utf8')).toBe('v20');
      expect(workspace.mapCommand('cat "' + seen + '"')).toBe('cat "' + agentStyle(real) + '"');
      const legacy = SHADOW + sibling.slice('flash-party-retro'.length) + '/a.txt';
      const literal = path.join(parent, 'p' + sibling.slice('flash-party-retro'.length), 'a.txt');
      expect(workspace.resolve(legacy)).toBe(literal);
      expect(workspace.mapTextFromAgent(legacy)).toBe(agentStyle(literal));
    } finally {
      await executor.close();
    }
  });

  it('checks the disk before treating a space or bracket after the workspace as the end of the path', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    try {
      for (const name of ['flash-party-retro copy', 'flash-party-retro (1)']) {
        const real = path.join(parent, name, 'a.txt');
        fs.mkdirSync(path.dirname(real), { recursive: true });
        fs.writeFileSync(real, name);
        const seen = workspace.mapTextForAgent(real);
        expect(seen.startsWith(PARENT + '/flash-party-retro')).toBe(true);
        expect(workspace.resolve(seen)).toBe(real);
      }
      expect(workspace.mapTextForAgent(workingDir + ' is ready, ' + workingDir + '. Done')).toBe(SHADOW + ' is ready, ' + SHADOW + '. Done');
      const local = agentStyle(workingDir);
      expect(workspace.mapTextFromAgent('在 ' + SHADOW + '。见 `' + SHADOW + '/src/a.ts:12`, ' + SHADOW + '.'))
        .toBe('在 ' + local + '。见 `' + local + '/src/a.ts:12`, ' + local + '.');
    } finally {
      await executor.close();
    }
  });

  it('keeps shell expansions immediately after a mapped directory prefix', async () => {
    const { workingDir, workspace, executor } = setup();
    try {
      const local = agentStyle(workingDir);
      for (const suffix of ['*', '?', '[ab]', '{a,b}', '$suffix', '${suffix}', '$' + '(printf x)', String.fromCharCode(96) + 'printf x' + String.fromCharCode(96)]) {
        expect(workspace.mapCommand('ls ' + SHADOW + suffix)).toBe('ls ' + local + suffix);
      }
      for (const suffix of ['$suffix', '${suffix}']) {
        expect(workspace.mapCommand('ls "' + SHADOW + suffix + '"')).toBe('ls "' + local + suffix + '"');
      }
      for (const suffix of ['%SUFFIX%', '!SUFFIX!']) {
        expect(workspace.mapCommand('dir "' + SHADOW + suffix + '"', 'cmd')).toBe('dir "' + local + suffix + '"');
      }
      for (const quote of ['', '"']) {
        for (const variable of ['PATH', 'Path', 'CLASSPATH', 'INCLUDE', 'LIB']) {
          expect(workspace.mapCommand('set ' + quote + variable + '=' + SHADOW + ';%PATH%' + quote, 'cmd'))
            .toBe('set ' + quote + variable + '=' + local + ';%PATH%' + quote);
        }
      }
      expect(workspace.mapCommand('type "' + SHADOW + ';literal"', 'cmd'))
        .toBe('type "' + agentStyle(workspace.resolve(SHADOW + ';literal')) + '"');
      expect(workspace.mapCommand('PATH=' + SHADOW + ':$PATH command')).toBe('PATH=' + local + ':$PATH command');
      for (const variable of ['NODE_PATH', 'PYTHONPATH', 'LD_LIBRARY_PATH', 'XDG_DATA_DIRS', 'PERL5LIB']) {
        for (const quote of ['', '"', "'"]) {
          expect(workspace.mapCommand(variable + '=' + quote + SHADOW + ':$' + variable + quote + ' command'))
            .toBe(variable + '=' + quote + local + ':$' + variable + quote + ' command');
        }
      }
      for (const variable of ['PATH', 'NODE_PATH']) {
        for (const quote of ['', '"', "'"]) {
          expect(workspace.mapCommand(variable + '+=' + quote + ':' + SHADOW + ':$' + variable + quote + ' command'))
            .toBe(variable + '+=' + quote + ':' + local + ':$' + variable + quote + ' command');
        }
      }
      expect(workspace.mapCommand('FILE+="' + SHADOW + ':literal" command'))
        .toBe('FILE+="' + agentStyle(workspace.resolve(SHADOW + ':literal')) + '" command');
      expect(workspace.mapCommand('FILE="' + SHADOW + ':literal" command'))
        .toBe('FILE="' + agentStyle(workspace.resolve(SHADOW + ':literal')) + '" command');
      expect(workspace.mapCommand('set "FILE=' + SHADOW + ';literal"', 'cmd'))
        .toBe('set "FILE=' + agentStyle(workspace.resolve(SHADOW + ';literal')) + '"');
      const windowsWorkspace = new ExecutorWorkspace({ workingDir, aliases: [{ from: 'C:/agent/workspace', to: workingDir }] });
      for (const virtual of ['C:/agent/workspace', 'C:\\agent\\workspace']) {
        expect(windowsWorkspace.mapCommand('set "CLASSPATH=' + virtual + ';%CLASSPATH%"', 'cmd'))
          .toBe('set "CLASSPATH=' + local + ';%CLASSPATH%"');
      }
      expect(workspace.mapCommand('cat ' + SHADOW + ':literal'))
        .toBe('cat ' + agentStyle(workspace.resolve(SHADOW + ':literal')));
      for (const quote of ['"', "'"]) {
        expect(workspace.mapCommand('PATH=' + quote + SHADOW + ':$PATH' + quote + ' command'))
          .toBe('PATH=' + quote + local + ':$PATH' + quote + ' command');
        expect(workspace.mapCommand('cat ' + quote + SHADOW + ':literal' + quote))
          .toBe('cat ' + quote + agentStyle(workspace.resolve(SHADOW + ':literal')) + quote);
        expect(workspace.mapCommand('echo ' + quote + 'PATH=' + SHADOW + ':literal' + quote))
          .toBe('echo ' + quote + 'PATH=' + agentStyle(workspace.resolve(SHADOW + ':literal')) + quote);
      }
      for (const suffix of ['$suffix', '*', '?', '[ab]']) {
        const virtual = SHADOW + suffix;
        expect(workspace.mapCommand("ls '" + virtual + "'")).toBe("ls '" + agentStyle(workspace.resolve(virtual)) + "'");
      }
      for (const suffix of ['*', '?', '[ab]']) {
        const virtual = SHADOW + suffix;
        expect(workspace.mapCommand('ls "' + virtual + '"')).toBe('ls "' + agentStyle(workspace.resolve(virtual)) + '"');
      }
    } finally {
      await executor.close();
    }
  });

  it('keeps dynamic suffixes in file contents and recognizes existing literal sibling names', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    try {
      const script = ['*', '?', '$suffix', '${suffix}', '%SUFFIX%'].map((suffix) => 'echo ' + SHADOW + suffix).join('\n');
      const expected = ['*', '?', '$suffix', '${suffix}', '%SUFFIX%'].map((suffix) => 'echo ' + agentStyle(workingDir) + suffix).join('\n');
      await executor.callTool('Write', { file_path: SHADOW + '/script.sh', content: script });
      expect(fs.readFileSync(path.join(workingDir, 'script.sh'), 'utf8')).toBe(expected);
      expect(workspace.mapTextForAgent(expected)).toBe(script);
      expect(workspace.mapContentFromAgent(script, expected)).toBe(expected);
      for (const suffix of ['$suffix', '%SUFFIX%']) {
        const literal = path.join(parent, 'p' + suffix);
        fs.mkdirSync(literal);
        expect(workspace.mapContentFromAgent('literal: ' + SHADOW + suffix))
          .toBe('literal: ' + agentStyle(literal));
        const realSibling = workingDir + suffix;
        fs.mkdirSync(realSibling);
        expect(workspace.mapTextForAgent('literal: ' + realSibling))
          .toBe('literal: ' + PARENT + '/flash-party-retro' + suffix);
      }
    } finally {
      await executor.close();
    }
  });

  it.each(['$suffix', '%SUFFIX%'])('preserves an unchanged dynamic path ending in %s when another line is edited', async (suffix) => {
    const { parent, workingDir, workspace, executor } = setup();
    fs.mkdirSync(path.join(parent, 'p' + suffix));
    try {
      const file = path.join(workingDir, 'dynamic.txt');
      for (const tail of ['', '/child/file.txt', '\\child\\file.txt']) {
        const original = 'first=' + workingDir + suffix + tail + '\nunchanged=1';
        fs.writeFileSync(file, original);
        const seen = readBack(await executor.callTool('Read', { file_path: SHADOW + '/dynamic.txt' }));
        expect(seen).toBe('first=' + SHADOW + suffix + tail + '\nunchanged=1');
        const edited = seen.replace('unchanged=1', 'unchanged=2');
        expect(workspace.mapContentFromAgent(edited, original)).toBe(original.replace('unchanged=1', 'unchanged=2'));
        await executor.callTool('Write', { file_path: SHADOW + '/dynamic.txt', content: edited });
        expect(fs.readFileSync(file, 'utf8')).toBe(original.replace('unchanged=1', 'unchanged=2'));
      }
    } finally {
      await executor.close();
    }
  });

  it.each([' copy', ' (1)', '.git', '-v1'])('maps quoted sibling suffix %s to the same location as file tools', async (suffix) => {
    const { parent, workspace, executor } = setup();
    try {
      const virtual = SHADOW + suffix;
      const expected = path.join(parent, 'p' + suffix);
      expect(workspace.resolve(virtual)).toBe(expected);
      for (const quote of ['"', "'"]) {
        expect(workspace.mapCommand('mkdir -p ' + quote + virtual + quote))
          .toBe('mkdir -p ' + quote + agentStyle(expected) + quote);
      }
      await executor.callTool('Write', { file_path: virtual + '/a.txt', content: 'same folder' });
      expect(fs.readFileSync(path.join(expected, 'a.txt'), 'utf8')).toBe('same folder');
      const seen = virtual + '/a.txt';
      const local = agentStyle(path.join(expected, 'a.txt'));
      expect(workspace.mapTextFromAgent('report: ' + seen)).toBe('report: ' + local);
      expect(workspace.mapContentFromAgent('report: ' + seen)).toBe('report: ' + local);
    } finally {
      await executor.close();
    }
  });

  it('maps virtual paths inside nested-quote and embedded subshell commands without breaking sibling names', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    const localParent = agentStyle(parent);
    const localCopy = agentStyle(path.join(parent, 'p copy'));
    try {
      expect(workspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "${PARENT}"'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "${localParent}"'`);
      expect(workspace.mapCommand(`powershell -Command "Remove-Item -Recurse -Force '${PARENT}'"`))
        .toBe(`powershell -Command "Remove-Item -Recurse -Force '${localParent}'"`);
      expect(workspace.mapCommand(`powershell -NoProfile -Command "Remove-Item -Recurse -Force '${PARENT}'"`, 'cmd'))
        .toBe(`powershell -NoProfile -Command "Remove-Item -Recurse -Force '${localParent}'"`);
      expect(workspace.mapCommand(`bash -c "rm -rf '${PARENT}'"`))
        .toBe(`bash -c "rm -rf '${localParent}'"`);
      expect(workspace.mapCommand(`bash -c "rm -rf \\"${PARENT}\\""`))
        .toBe(`bash -c "rm -rf \\"${localParent}\\""`);
      expect(workspace.mapCommand(`cmd //c "rd /s /q ${PARENT}"`))
        .toBe(`cmd //c "rd /s /q ${localParent}"`);
      expect(workspace.mapCommand(`powershell -NoProfile -Command 'cd ${PARENT}; Remove-Item -Recurse -Force *'`))
        .toBe(`powershell -NoProfile -Command 'cd ${localParent}; Remove-Item -Recurse -Force *'`);
      expect(workspace.mapCommand(`bash -c "rm -rf ${PARENT} && echo done"`))
        .toBe(`bash -c "rm -rf ${localParent} && echo done"`);
      expect(workspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "${SHADOW} copy"'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "${localCopy}"'`);
      expect(workspace.mapCommand(`python3 -c 'import os; print(r"${SHADOW} copy")'`))
        .toBe(`python3 -c 'import os; print(r"${localCopy}")'`);
      expect(workspace.mapCommand(`python3 -c "import os; print(r'${SHADOW} copy')"`))
        .toBe(`python3 -c "import os; print(r'${localCopy}')"`);
      expect(workspace.mapCommand(`python3 -c 'import os; print("${SHADOW}/file.txt")'`))
        .toBe(`python3 -c 'import os; print("${agentStyle(workingDir)}/file.txt")'`);
      expect(workspace.mapCommand(`python3 -c 'import os; print("see ${SHADOW} copy")'`))
        .toBe(`python3 -c 'import os; print("see ${localCopy}")'`);
      expect(workspace.mapCommand(`echo "see ${SHADOW} copy"`))
        .toBe(`echo "see ${localCopy}"`);
      expect(workspace.mapCommand(`bash -c 'echo "see ${SHADOW} copy"'`))
        .toBe(`bash -c 'echo "see ${localCopy}"'`);
      expect(workspace.mapCommand(`bash -c 'python3 -c "print(\\"${SHADOW} copy\\")"'`))
        .toBe(`bash -c 'python3 -c "print(\\"${localCopy}\\")"'`);
      expect(workspace.mapCommand(`bash -c 'python3 -c "print(\\"${PARENT}\\")"'`))
        .toBe(`bash -c 'python3 -c "print(\\"${localParent}\\")"'`);
      expect(workspace.mapCommand(`bash -c "python3 -c 'print(\\"${SHADOW} copy\\")'"`))
        .toBe(`bash -c "python3 -c 'print(\\"${localCopy}\\")'"`);
      expect(workspace.mapCommand(`bash -c "bash -c \\"cat '${SHADOW} copy/marker.txt'\\""`))
        .toBe(`bash -c "bash -c \\"cat '${localCopy}/marker.txt'\\""`);
      expect(workspace.mapCommand(`bash -c "bash -c \\"printf %s \\\\\\"${SHADOW} copy\\\\\\"\\""`))
        .toBe(`bash -c "bash -c \\"printf %s \\\\\\"${localCopy}\\\\\\"\\""`);
      const localBackup = agentStyle(path.join(parent, 'p'));
      expect(workspace.mapCommand(`bash -c 'printf "%s\\n" "${SHADOW}"-backup'`))
        .toBe(`bash -c 'printf "%s\\n" "${localBackup}"-backup'`);
      expect(workspace.mapCommand(`bash -c "printf '%s\\n' '${SHADOW}'-backup"`))
        .toBe(`bash -c "printf '%s\\n' '${localBackup}'-backup"`);
      expect(workspace.mapCommand(`bash -c 'printf "%s\\n" "${SHADOW}"\\-backup'`))
        .toBe(`bash -c 'printf "%s\\n" "${localBackup}"\\-backup'`);
      expect(workspace.mapCommand(`bash -c 'printf %s ${SHADOW}"-backup"'`))
        .toBe(`bash -c 'printf %s ${localBackup}"-backup"'`);
      expect(workspace.mapCommand(`bash -c 'printf %s ${SHADOW}" copy"'`))
        .toBe(`bash -c 'printf %s ${localBackup}" copy"'`);
      expect(workspace.mapCommand(`bash -c 'printf %s ${SHADOW}\\/sub'`))
        .toBe(`bash -c 'printf %s ${agentStyle(workingDir)}\\/sub'`);
      expect(workspace.mapCommand(`bash -c 'printf "%s\\n" "${SHADOW}"" copy"'`))
        .toBe(`bash -c 'printf "%s\\n" "${localBackup}"" copy"'`);
      expect(workspace.mapCommand(`bash -c "cat \\"${SHADOW}\\"\\"/sub/marker.txt\\""`))
        .toBe(`bash -c "cat \\"${agentStyle(workingDir)}\\"\\"/sub/marker.txt\\""`);
      expect(workspace.mapCommand(`bash -c "suffix=/sub; printf %s \\"${SHADOW}\\"\\$suffix"`))
        .toBe(`bash -c "suffix=/sub; printf %s \\"${agentStyle(workingDir)}\\"\\$suffix"`);
      expect(workspace.mapCommand(`bash -c 'suffix=/sub; printf %s "${SHADOW}"$suffix'`))
        .toBe(`bash -c 'suffix=/sub; printf %s "${agentStyle(workingDir)}"$suffix'`);
      expect(workspace.mapCommand(`bash -c "suffix=/sub; printf %s '${SHADOW}'\\$suffix"`))
        .toBe(`bash -c "suffix=/sub; printf %s '${agentStyle(workingDir)}'\\$suffix"`);
      expect(workspace.mapCommand(`bash -c 'cat "${SHADOW}""/sub/marker.txt"'`))
        .toBe(`bash -c 'cat "${agentStyle(workingDir)}""/sub/marker.txt"'`);
      expect(workspace.mapCommand(`bash -c 'cat "${SHADOW}"'"/sub/marker.txt"`))
        .toBe(`bash -c 'cat "${agentStyle(workingDir)}"'"/sub/marker.txt"`);
      expect(workspace.mapCommand(`bash -c 'cat "${SHADOW}"'"-backup/marker.txt"`))
        .toBe(`bash -c 'cat "${localBackup}"'"-backup/marker.txt"`);
      expect(workspace.mapCommand(`bash -c "cat '${SHADOW}'"-backup/marker.txt`))
        .toBe(`bash -c "cat '${localBackup}'"-backup/marker.txt`);
      expect(workspace.mapCommand(`bash -c "cat \\"\\$(python3 -c 'print(\\"${SHADOW} copy/marker.txt\\")')\\""`))
        .toBe(`bash -c "cat \\"\\$(python3 -c 'print(\\"${localCopy}/marker.txt\\")')\\""`);
      expect(workspace.mapCommand(`bash -c 'printf %s "\${x:-"${SHADOW} copy"}"'`))
        .toBe(`bash -c 'printf %s "\${x:-"${localCopy}"}"'`);
      expect(workspace.mapCommand(`bash -c 'unset dest; cat "\${dest:-${SHADOW}" copy"}/marker.txt"'`))
        .toBe(`bash -c 'unset dest; cat "\${dest:-${localBackup}" copy"}/marker.txt"'`);
      expect(workspace.mapCommand(`q="'"; bash -c "printf %s $q'${SHADOW}' copy$q"`))
        .toBe(`q="'"; bash -c "printf %s $q'${localBackup}' copy$q"`);
      expect(workspace.mapCommand(`powershell -Command "echo %Q%'${SHADOW}' copy%Q%"`, 'cmd'))
        .toBe(`powershell -Command "echo %Q%'${localBackup}' copy%Q%"`);
      expect(workspace.mapCommand(`bash -c 'echo "a\\\\" "${SHADOW} copy"'`))
        .toBe(`bash -c 'echo "a\\\\" "${localCopy}"'`);
      expect(workspace.mapCommand(`bash -c 'printf "%s\\n" "${SHADOW}"/sub'`))
        .toBe(`bash -c 'printf "%s\\n" "${agentStyle(workingDir)}"/sub'`);
      expect(workspace.mapCommand(`suffix=/sub; printf %s "${SHADOW}"$suffix`))
        .toBe(`suffix=/sub; printf %s "${agentStyle(workingDir)}"$suffix`);
      expect(workspace.mapCommand(`suffix=/sub; printf %s ${SHADOW}"$suffix"`))
        .toBe(`suffix=/sub; printf %s ${agentStyle(workingDir)}"$suffix"`);
      expect(workspace.mapCommand(`bash -c "printf %s ${SHADOW}'\\$suffix'"`))
        .toBe(`bash -c "printf %s ${localBackup}'\\$suffix'"`);
      expect(workspace.mapCommand(`printf %s "${SHADOW}"\\\n/sub`))
        .toBe(`printf %s "${agentStyle(workingDir)}"\\\n/sub`);
      expect(workspace.mapCommand(`printf %s ${SHADOW}"\\\n/sub"`))
        .toBe(`printf %s ${agentStyle(workingDir)}"\\\n/sub"`);
      expect(workspace.mapCommand(`bash -c 'printf %s '\\''${SHADOW}'\\'''`))
        .toBe(`bash -c 'printf %s '\\''${agentStyle(workingDir)}'\\'''`);
      expect(workspace.mapCommand(`bash -c "echo $HOME '${SHADOW}/sub'"`))
        .toBe(`bash -c "echo $HOME '${agentStyle(workingDir)}/sub'"`);
      expect(workspace.mapCommand(`powershell -NoProfile -Command 'Write-Output "prefix \`"${SHADOW} copy\`""; Remove-Item "${PARENT}"'`))
        .toBe(`powershell -NoProfile -Command 'Write-Output "prefix \`"${localCopy}\`""; Remove-Item "${localParent}"'`);

      const metacharTarget = '/tmp/$(printf INJECTED)';
      const metacharWorkspace = new ExecutorWorkspace({
        workingDir,
        aliases: [{ from: '/agent/project', to: metacharTarget }],
      });
      expect(metacharWorkspace.mapCommand(`bash -c 'printf "%s\\n" "/agent/project"'`))
        .toBe(`bash -c 'printf "%s\\n" "/agent/project"'`);
      expect(metacharWorkspace.mapCommand(`bash -c "printf '%s\\n' '/agent/project'"`))
        .toBe(`bash -c "printf '%s\\n' '/agent/project'"`);
      expect(metacharWorkspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item "/agent/project"'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item "/agent/project"'`);

      const semicolonWorkspace = new ExecutorWorkspace({
        workingDir,
        aliases: [{ from: '/agent/project', to: '/tmp/dir; printf INJECTED' }],
      });
      expect(semicolonWorkspace.mapCommand(`printf '%s\\n' "$(printf %s 'a"; bash -c "printf %s /agent/project/sub" ')"`))
        .toBe(`printf '%s\\n' "$(printf %s 'a"; bash -c "printf %s /tmp/dir; printf INJECTED/sub" ')"`);
      expect(semicolonWorkspace.mapCommand(`bash -c "rm -rf /agent/project && echo done"`))
        .toBe(`bash -c "rm -rf /agent/project && echo done"`);

      const apostropheWorkspace = new ExecutorWorkspace({
        workingDir,
        aliases: [{ from: '/agent/project', to: "/tmp/O'Neil" }],
      });
      expect(apostropheWorkspace.mapCommand(`bash -c "printf '%s\\n' '/agent/project'"`))
        .toBe(`bash -c "printf '%s\\n' '/agent/project'"`);
      expect(apostropheWorkspace.mapCommand(`powershell -Command "Remove-Item '/agent/project'"`))
        .toBe(`powershell -Command "Remove-Item '/agent/project'"`);
      expect(apostropheWorkspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item "/agent/project"'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item "/agent/project"'`);

      const spacedLocal = agentStyle(path.join(root, 'John Doe', 'parent'));
      const spacedWorkspace = new ExecutorWorkspace({
        workingDir,
        aliases: [{ from: '/agent/project', to: spacedLocal }],
      });
      expect(spacedWorkspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "/agent/project"'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "${spacedLocal}"'`);
      expect(spacedWorkspace.mapCommand(`bash -c "rm -rf '/agent/project'"`))
        .toBe(`bash -c "rm -rf '${spacedLocal}'"`);
      expect(spacedWorkspace.mapCommand(`cmd //c "rd /s /q \\"/agent/project\\""`))
        .toBe(`cmd //c "rd /s /q \\"${spacedLocal}\\""`);
      expect(spacedWorkspace.mapCommand(`cmd //c "rd /s /q /agent/project && echo done"`))
        .toBe(`cmd //c "rd /s /q /agent/project && echo done"`);
      expect(spacedWorkspace.mapCommand(`bash -c 'cat <<EOF\n/agent/project/config.json\nEOF'`))
        .toBe(`bash -c 'cat <<EOF\n${spacedLocal}/config.json\nEOF'`);
      expect(workspace.mapCommand(`bash -c 'cat <<EOF\n${SHADOW} copy/config.json\nEOF'`))
        .toBe(`bash -c 'cat <<EOF\n${localCopy}/config.json\nEOF'`);
      expect(workspace.mapCommand(`bash -c "cat <<EOF\n${SHADOW} copy/config.json\nEOF"`))
        .toBe(`bash -c "cat <<EOF\n${localCopy}/config.json\nEOF"`);
      expect(metacharWorkspace.mapCommand(`n=$((1 << 2))\nprintf '%s\\n' /agent/project`))
        .toBe(`n=$((1 << 2))\nprintf '%s\\n' '${metacharTarget}'`);
      expect(metacharWorkspace.mapCommand(`cat <<<'data'\nprintf '%s\\n' /agent/project`))
        .toBe(`cat <<<'data'\nprintf '%s\\n' '${metacharTarget}'`);
      expect(spacedWorkspace.mapCommand(`python3 -c 'import sys; print(sys.argv[-1])' bash -c '/agent/project'`))
        .toBe(`python3 -c 'import sys; print(sys.argv[-1])' bash -c '${spacedLocal}'`);

      const unicodeLocal = agentStyle(path.join(root, '用户目录', '项目'));
      const unicodeWorkspace = new ExecutorWorkspace({
        workingDir,
        aliases: [{ from: '/agent/project', to: unicodeLocal }],
      });
      expect(unicodeWorkspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "/agent/project"'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "${unicodeLocal}"'`);
      expect(unicodeWorkspace.mapCommand(`powershell -NoProfile -Command 'cd /agent/project; Remove-Item -Recurse -Force *'`))
        .toBe(`powershell -NoProfile -Command 'cd ${unicodeLocal}; Remove-Item -Recurse -Force *'`);

      const manyQuoted = 'echo ' + "'abcdefghij' ".repeat(4000) + SHADOW;
      const startedAt = performance.now();
      expect(workspace.mapCommand(manyQuoted))
        .toBe('echo ' + "'abcdefghij' ".repeat(4000) + agentStyle(workingDir));
      const repeatedOptionPayload = 'bash ' + '-o '.repeat(40) + "-?c 'x'";
      expect(workspace.mapCommand(repeatedOptionPayload)).toBe(repeatedOptionPayload);
      expect(performance.now() - startedAt).toBeLessThan(250);

      const windowsWorkspace = new ExecutorWorkspace({
        workingDir,
        aliases: [
          { from: 'C:/Agent/workspace', to: workingDir },
          { from: 'C:/Agent', to: parent },
        ],
      });
      const localWork = agentStyle(workingDir);
      expect(windowsWorkspace.mapCommand('cd "C:\\Agent\\workspace\\"', 'cmd'))
        .toBe(`cd "${localWork}/"`);
      expect(windowsWorkspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "C:\\Agent\\workspace\\sub dir" ; echo "a\\b"'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item -Recurse -Force "${localWork}/sub dir" ; echo "a\\b"'`);
      expect(windowsWorkspace.mapCommand(`powershell -NoProfile -Command 'Remove-Item C:\\Agent\\workspace\\sub -Recurse; echo a\\b'`))
        .toBe(`powershell -NoProfile -Command 'Remove-Item ${localWork}/sub -Recurse; echo a\\b'`);
      expect(windowsWorkspace.mapCommand(`name=report; bash -c "printf '%s\\n' 'C:/Agent/workspace/$name'"`))
        .toBe(`name=report; bash -c "printf '%s\\n' '${localWork}/$name'"`);
    } finally {
      await executor.close();
    }
  });

  it('distinguishes a closing Bash backtick from a substitution appended to a quoted path', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    const localRoot = agentStyle(workingDir);
    const localPrefix = agentStyle(path.join(parent, 'p'));
    try {
      expect(workspace.mapCommand(`item=\`probe "${SHADOW}"\``, 'bash'))
        .toBe(`item=\`probe "${localRoot}"\``);
      expect(workspace.mapCommand(`item=\`probe '${SHADOW}'\`; collect "${SHADOW}"\`tailpart\``))
        .toBe(`item=\`probe '${localRoot}'\`; collect "${localPrefix}"\`tailpart\``);
      expect(workspace.mapCommand(`collect \\\` "${SHADOW}"\`tailpart\``))
        .toBe(`collect \\\` "${localPrefix}"\`tailpart\``);
      expect(workspace.mapCommand(`collect '\`' "${SHADOW}"\`tailpart\``))
        .toBe(`collect '\`' "${localPrefix}"\`tailpart\``);
    } finally {
      await executor.close();
    }
  });

  it('maps a nested Bash backtick that closes after a quoted virtual path to the workspace root', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    const localRoot = agentStyle(workingDir);
    const localSibling = agentStyle(path.join(parent, 'p'));
    try {
      expect(workspace.mapCommand(`bash -c 'basename \`echo "${SHADOW}"\`'`))
        .toBe(`bash -c 'basename \`echo "${localRoot}"\`'`);
      expect(workspace.mapCommand(`echo "\`basename '${SHADOW}'\`"`))
        .toBe(`echo "\`basename '${localRoot}'\`"`);
      expect(workspace.mapCommand(`bash -c 'collect "${SHADOW}"\`tailpart\`'`))
        .toBe(`bash -c 'collect "${localSibling}"\`tailpart\`'`);
      expect(workspace.mapCommand(`echo "\`basename '${SHADOW}'\`tailpart"`))
        .toBe(`echo "\`basename '${localSibling}'\`tailpart"`);
    } finally {
      await executor.close();
    }
  });

  it('maps a quoted virtual path followed by a variable suffix to the sibling the file tools resolve', async () => {
    const { parent, workspace, executor } = setup();
    const localSibling = agentStyle(path.join(parent, 'p'));
    const localWorkspace = agentStyle(path.join(parent, 'flash-party-retro'));
    try {
      expect(workspace.mapCommand(`suffix=-backup; printf '%s\\n' "${SHADOW}"$suffix`))
        .toBe(`suffix=-backup; printf '%s\\n' "${localSibling}"$suffix`);
      expect(workspace.mapCommand(`bash -c 'suffix=-backup; printf "%s\\n" "${SHADOW}"$suffix'`))
        .toBe(`bash -c 'suffix=-backup; printf "%s\\n" "${localSibling}"$suffix'`);
      expect(workspace.mapCommand(`printf '%s\\n' "${SHADOW}"-backup`))
        .toBe(`printf '%s\\n' "${localSibling}"-backup`);
      expect(workspace.mapCommand(`printf '%s\\n' "${SHADOW}"`))
        .toBe(`printf '%s\\n' "${localWorkspace}"`);
      expect(workspace.mapCommand(`PATH="${SHADOW}":$PATH tool`))
        .toBe(`PATH="${localWorkspace}":$PATH tool`);
      expect(workspace.mapCommand(`PYTHONPATH="${SHADOW}":/usr/lib python3`))
        .toBe(`PYTHONPATH="${localWorkspace}":/usr/lib python3`);
      expect(workspace.mapCommand(`printf '%s\\n' \${dest:-"${SHADOW}"}/marker.txt`))
        .toBe(`printf '%s\\n' \${dest:-"${localWorkspace}"}/marker.txt`);
      expect(workspace.mapCommand(`printf '%s\\n' \${a:-\${b:-"${SHADOW}"}}/marker.txt`))
        .toBe(`printf '%s\\n' \${a:-\${b:-"${localWorkspace}"}}/marker.txt`);
      expect(workspace.mapCommand(`printf '%s\\n' \${a:-\${b:-"${SHADOW}"}}-backup`))
        .toBe(`printf '%s\\n' \${a:-\${b:-"${localSibling}"}}-backup`);
      expect(workspace.mapCommand(`bash -c 'printf "%s\\n" \${a:-\${b:-"${SHADOW}"}}/marker.txt'`))
        .toBe(`bash -c 'printf "%s\\n" \${a:-\${b:-"${localWorkspace}"}}/marker.txt'`);
      expect(workspace.mapCommand(`bash -c 'printf "%s\\n" \${dest:-"${SHADOW}"}/marker.txt'`))
        .toBe(`bash -c 'printf "%s\\n" \${dest:-"${localWorkspace}"}/marker.txt'`);
      expect(workspace.mapCommand(`PATH=\${dest:-"${SHADOW}"}:$PATH tool`))
        .toBe(`PATH=\${dest:-"${localWorkspace}"}:$PATH tool`);
      expect(workspace.mapCommand(`PYTHONPATH=\${dest:-"${SHADOW}"}:/usr/lib python3`))
        .toBe(`PYTHONPATH=\${dest:-"${localWorkspace}"}:/usr/lib python3`);
      expect(workspace.mapCommand(`PATH=\${a:-\${b:-"${SHADOW}"}}:$PATH tool`))
        .toBe(`PATH=\${a:-\${b:-"${localWorkspace}"}}:$PATH tool`);
      expect(workspace.mapCommand(`bash -c 'PATH=\${dest:-"${SHADOW}"}:$PATH tool'`))
        .toBe(`bash -c 'PATH=\${dest:-"${localWorkspace}"}:$PATH tool'`);
      expect(workspace.mapCommand(`bash -c 'PATH=\${a:-\${b:-"${SHADOW}"}}:$PATH tool'`))
        .toBe(`bash -c 'PATH=\${a:-\${b:-"${localWorkspace}"}}:$PATH tool'`);
      expect(workspace.mapCommand(`bash -c "PATH=\\"\${dest:-'${SHADOW}'}\\":$PATH tool"`))
        .toBe(`bash -c "PATH=\\"\${dest:-'${localWorkspace}'}\\":$PATH tool"`);
      expect(workspace.mapCommand(`echo \${dest:-"${SHADOW}"}:foo`))
        .toBe(`echo \${dest:-"${localSibling}"}:foo`);
      expect(workspace.resolve(SHADOW + '-backup')).toBe(path.join(parent, 'p-backup'));
    } finally {
      await executor.close();
    }
  });

  it('stops backward parameter-expansion search at offset zero without hanging', async () => {
    const { parent, workspace, executor } = setup();
    const localSibling = agentStyle(path.join(parent, 'p'));
    const localWorkspace = agentStyle(path.join(parent, 'flash-party-retro'));
    try {
      expect(workspace.mapCommand(`\${cmd} "${SHADOW}"}`))
        .toBe(`\${cmd} "${localSibling}"}`);
      expect(workspace.mapCommand(`\${cmd} '${SHADOW}'}`))
        .toBe(`\${cmd} '${localSibling}'}`);
      expect(workspace.mapCommand(`\${a} \${b} "${SHADOW}"}`))
        .toBe(`\${a} \${b} "${localSibling}"}`);
      expect(workspace.mapCommand(`\${SHELL:-bash} -c 'printf "%s\\n" "${SHADOW}"}'`))
        .toBe(`\${SHELL:-bash} -c 'printf "%s\\n" "${localSibling}"}'`);
      expect(workspace.mapCommand(`\${dest:-"${SHADOW}"}/marker.txt`))
        .toBe(`\${dest:-"${localWorkspace}"}/marker.txt`);
      expect(workspace.mapCommand(`\${a:-\${b:-"${SHADOW}"}}/marker.txt`))
        .toBe(`\${a:-\${b:-"${localWorkspace}"}}/marker.txt`);
      expect(workspace.mapCommand(`\${a:-\${b:-"${SHADOW}"}}}`))
        .toBe(`\${a:-\${b:-"${localSibling}"}}}`);
      expect(workspace.mapCommand(`\${cmd} "${SHADOW}"}`, 'cmd'))
        .toBe(`\${cmd} "${localSibling}"}`);
    } finally {
      await executor.close();
    }
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash')('runs a quoted virtual path with a variable suffix against the sibling path', async () => {
    const { workspace, executor } = setup();
    try {
      const result = await executor.handle('exec.run', { command: `suffix=-backup; printf '%s\\n' "${SHADOW}"$suffix` }) as { output: string };
      expect(Buffer.from(result.output, 'base64').toString('utf8')).toBe(PARENT + '/p-backup\n');
    } finally {
      await executor.close();
    }
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash')('keeps a hash inside a double-quoted Bash payload string from hiding the next virtual path', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    fs.mkdirSync(path.join(parent, 'p'), { recursive: true });
    fs.writeFileSync(path.join(workingDir, 'marker.txt'), 'PROJECT');
    fs.writeFileSync(path.join(parent, 'p', 'marker.txt'), 'SIBLING');
    try {
      const command = `bash -c "echo \\"a # b\\" >/dev/null; cat '${SHADOW}'/marker.txt"`;
      expect(workspace.mapCommand(command)).toBe(command.replace(SHADOW, agentStyle(workingDir)));
      const result = await executor.handle('exec.run', { command }) as { output: string };
      expect(Buffer.from(result.output, 'base64').toString('utf8')).toBe('PROJECT');
    } finally {
      await executor.close();
    }
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash')('ignores assignments and unset inside a double-quoted Bash payload string', async () => {
    const { parent, workingDir, workspace, executor } = setup(path.join(root, 'project'));
    for (const dir of ['project', 'project/sub', 'project-backup', 'p', 'p/sub', 'p-backup']) {
      fs.mkdirSync(path.join(parent, dir), { recursive: true });
      fs.writeFileSync(path.join(parent, dir, 'file'), dir);
    }
    const localWorkspace = agentStyle(workingDir);
    const localSibling = agentStyle(path.join(parent, 'p'));
    const cases: Array<[string, string, string]> = [
      [
        `export suffix=/sub; bash -c "echo \\"a # b; suffix=-backup; c\\"\ncat '${SHADOW}'$suffix/file"`,
        localWorkspace,
        'a # b; suffix=-backup; c\nproject/sub',
      ],
      [
        `export suffix=-backup; bash -c "echo \\"a # b; unset suffix; c\\"\ncat '${SHADOW}'$suffix/file"`,
        localSibling,
        'a # b; unset suffix; c\np-backup',
      ],
      [
        `export suffix=/sub; bash -c "echo \\"a # b; suffix=-backup; c\\" >/dev/null; cat '${SHADOW}'$suffix/file"`,
        localWorkspace,
        'project/sub',
      ],
    ];
    try {
      for (const [command, target, output] of cases) {
        expect.soft(workspace.mapCommand(command)).toBe(command.replace(SHADOW, target));
        const result = await executor.handle('exec.run', { command }) as { output: string };
        expect(Buffer.from(result.output, 'base64').toString('utf8')).toBe(output);
      }
    } finally {
      await executor.close();
    }
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash')('keeps a single quote inside a double-quoted Bash payload string from leaking into quote state', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    fs.mkdirSync(path.join(parent, 'p'), { recursive: true });
    fs.writeFileSync(path.join(workingDir, 'marker.txt'), 'PROJECT');
    fs.writeFileSync(path.join(parent, 'p', 'marker.txt'), 'SIBLING');
    try {
      const command = `bash -c "echo \\"don't # worry\\" >/dev/null; cat '${SHADOW}'/marker.txt"`;
      expect(workspace.mapCommand(command)).toBe(command.replace(SHADOW, agentStyle(workingDir)));
      const result = await executor.handle('exec.run', { command }) as { output: string };
      expect(Buffer.from(result.output, 'base64').toString('utf8')).toBe('PROJECT');
    } finally {
      await executor.close();
    }
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash')('runs variable suffixes with path or empty values against the workspace like resolve does', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    fs.mkdirSync(path.join(parent, 'p', 'sub'), { recursive: true });
    fs.writeFileSync(path.join(parent, 'p', 'root-token.txt'), 'SIBLING_TOKEN');
    fs.writeFileSync(path.join(parent, 'p', 'sub', 'marker.txt'), 'SIBLING_SUB');
    fs.mkdirSync(path.join(workingDir, 'sub'), { recursive: true });
    fs.writeFileSync(path.join(workingDir, 'root-token.txt'), 'ROOT_TOKEN_OK');
    fs.writeFileSync(path.join(workingDir, 'sub', 'marker.txt'), 'PROJECT_SUB_OK');
    try {
      expect(workspace.mapCommand(`suffix=/sub; printf '%s\\n' "${SHADOW}"$suffix/marker.txt`))
        .toBe(`suffix=/sub; printf '%s\\n' "${agentStyle(workingDir)}"$suffix/marker.txt`);
      expect(workspace.mapCommand(`suffix=; printf '%s\\n' "${SHADOW}"$suffix/root-token.txt`))
        .toBe(`suffix=; printf '%s\\n' "${agentStyle(workingDir)}"$suffix/root-token.txt`);
      const sub = await executor.handle('exec.run', { command: `suffix=/sub; cat "${SHADOW}"$suffix/marker.txt` }) as { output: string };
      expect(Buffer.from(sub.output, 'base64').toString('utf8')).toBe('PROJECT_SUB_OK');
      const empty = await executor.handle('exec.run', { command: `suffix=; cat "${SHADOW}"$suffix/root-token.txt` }) as { output: string };
      expect(Buffer.from(empty.output, 'base64').toString('utf8')).toBe('ROOT_TOKEN_OK');
      const backup = await executor.handle('exec.run', { command: `suffix=-backup; cat "${SHADOW}"$suffix/root-token.txt 2>/dev/null; printf '%s\\n' "${SHADOW}"$suffix` }) as { output: string };
      expect(Buffer.from(backup.output, 'base64').toString('utf8')).toBe(PARENT + '/p-backup\n');
      const nestedSub = await executor.handle('exec.run', { command: `bash -c 'suffix=/sub; printf "%s\\n" "${SHADOW}"$suffix/marker.txt'` }) as { output: string };
      expect(Buffer.from(nestedSub.output, 'base64').toString('utf8')).toBe(SHADOW + '/sub/marker.txt\n');
    } finally {
      await executor.close();
    }
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash').each([
    ['short-circuited AND', 'suffix=-backup; false && suffix=/sub; cat "@"$suffix/file', 'p-backup'],
    ['short-circuited OR', 'suffix=-backup; true || suffix=/sub; cat "@"$suffix/file', 'p-backup'],
    ['executed AND', 'suffix=-backup; true && suffix=/sub; cat "@"$suffix/file', 'project/sub'],
    ['executed OR', 'suffix=-backup; false || suffix=/sub; cat "@"$suffix/file', 'project/sub'],
    ['empty expansion with a name suffix', 'suffix=; cat "@"${suffix}-backup/file', 'p-backup'],
    ['subshell assignment', 'suffix=-backup; (suffix=/sub; :); cat "@"$suffix/file', 'p-backup'],
    ['quoted parentheses', 'suffix=-backup; echo "(" >/dev/null; suffix=/sub; cat "@"$suffix/file', 'project/sub'],
    ['command substitution', 'suffix=-backup; ignored=$(suffix=/sub; :); cat "@"$suffix/file', 'p-backup'],
    ['nested shell short-circuit', `bash -c 'suffix=-backup; false && suffix=/sub; cat "@"$suffix/file'`, 'p-backup'],
    ['nested shell subshell', `bash -c 'suffix=-backup; (suffix=/sub; :); cat "@"$suffix/file'`, 'p-backup'],
    ['assignment in the active subshell', 'suffix=-backup; (suffix=/sub; cat "@"$suffix/file)', 'project/sub'],
    ['conditional command with unknown status', 'suffix=-backup; test -n "" && suffix=/sub; cat "@"$suffix/file', 'p-backup'],
    ['export', 'suffix=/sub; export suffix=-backup; cat "@"$suffix/file', 'p-backup'],
    ['nested command environment', `bash -c 'suffix=-backup; echo "suffix=/sub" >/dev/null; env suffix=/sub cat "@"$suffix/file'`, 'p-backup'],
    ['nested empty expansion', `bash -c 'suffix=; cat "@"\${suffix}-backup/file'`, 'p-backup'],
    ['path suffix', 'suffix=/sub; cat "@"$suffix/file', 'project/sub'],
    ['empty expansion with a separator', 'suffix=; cat "@"${suffix}/file', 'project'],
    ['AND after an unrelated assignment', 'suffix=-backup; x=1 && suffix=/sub; cat "@"$suffix/file', 'project/sub'],
    ['OR after an unrelated assignment', 'suffix=-backup; x=1 || suffix=/sub; cat "@"$suffix/file', 'p-backup'],
    ['empty expansion before a quoted separator', 'suffix=; cat "@"${suffix}"/file"', 'project'],
    ['empty expansion before a quoted name suffix', 'suffix=; cat "@"${suffix}"-backup/file"', 'p-backup'],
    ['nested empty expansion before a quoted separator', `bash -c 'suffix=; cat "@"\${suffix}"/file"'`, 'project'],
    ['continued AND assignment', 'suffix=-backup; true && \\\n suffix=/sub; cat "@"$suffix/file', 'project/sub'],
    ['continued name suffix', 'suffix=; cat "@"${suffix}\\\n-backup/file', 'p-backup'],
    ['continued second expansion', 'suffix=; tail=-backup; cat "@"${suffix}\\\n${tail}/file', 'p-backup'],
    ['nested continued assignment', `bash -c 'suffix=-backup; true && \\\n suffix=/sub; cat "@"$suffix/file'`, 'project/sub'],
    ['nested continued suffix', `bash -c 'suffix=; cat "@"\${suffix}\\\n-backup/file'`, 'p-backup'],
    ['quoted continuation with a directory', 'gap=; part=/sub; cat "@"$gap"$part"/file', 'project/sub'],
    ['quoted continuation with an empty value', 'gap=; part=; cat "@"$gap"${part}"/file', 'project'],
    ['quoted continuation with a name', 'gap=; part=-backup; cat "@"$gap"$part"/file', 'p-backup'],
    ['nested quoted continuation', `bash -c 'gap=; part=/sub; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['inherited directory', `export part=/sub; bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['unexported name', `part=-backup; bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project'],
    ['child override', `export part=/sub; bash -c 'gap=; part=-backup; cat "@"$gap"$part"/file'`, 'p-backup'],
    ['explicit empty override', `export part=-backup; bash -c 'gap=; part=; cat "@"$gap"$part"/file'`, 'project'],
    ['export followed by reassignment', `export part=-backup; part=/sub; bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['short-circuited export', `part=-backup; false && export part=-backup; bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project'],
    ['command prefix', `part=/sub bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['prefix overriding export', `export part=-backup; part=/sub bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['empty prefix overriding export', `export part=-backup; part= bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project'],
    ['child unset', `export part=-backup; bash -c 'gap=; unset part; cat "@"$gap"$part"/file'`, 'project'],
    ['unset first name', `export part=-backup; bash -c 'gap=; unset part extra; cat "@"$gap"$part"/file'`, 'project'],
    ['unset middle name', `export part=-backup; bash -c 'gap=; unset -v one pa"rt" two; cat "@"$gap"$part"/file'`, 'project'],
    ['unset last name', `export part=-backup; bash -c 'gap=; unset extra part; cat "@"$gap"$part"/file'`, 'project'],
    ['unset quoted name', `export part=-backup; bash -c 'gap=; unset "part"; cat "@"$gap"$part"/file'`, 'project'],
    ['unset single quoted name', `part=-backup; gap=; unset -v 'part'; cat "@"$gap"$part"/file`, 'project'],
    ['unset unrelated names', `export part=-backup; bash -c 'gap=; unset extra "partner"; cat "@"$gap"$part"/file'`, 'p-backup'],
    ['skipped multi-name unset', `export part=-backup; bash -c 'gap=; true || unset extra part; cat "@"$gap"$part"/file'`, 'p-backup'],
    ['nested escaped space before a literal hash', `bash -c 'part=-backup; : a\\ #b; part=/sub # ignored\ncat "@"$part/file'`, 'project/sub'],
    ['commented child unset', `export part=-backup; bash -c 'gap=; # ignored; unset extra part\ncat "@"$gap"$part"/file'`, 'p-backup'],
    ['commented assignment', 'part=-backup; # "; part=/sub\ncat "@"$part/file', 'p-backup'],
    ['comment after unset', 'part=-backup; unset extra part # ignored; part=-backup\ncat "@"$part/file', 'project'],
    ['comment after AND', 'part=-backup; false && # ignored; true\npart=/sub; cat "@"$part/file', 'p-backup'],
    ['assignment after a comment', 'part=-backup; # ignored\\\npart=/sub; cat "@"$part/file', 'project/sub'],
    ['literal hashes before a trailing comment', 'part=-backup; : a#b "#" \\#; part=/sub # ignored\ncat "@"$part/file', 'project/sub'],
    ['probe nested comment', 'part=-backup; bash -c ": # \\"; part=/sub; :"\ncat "@"$part/file', 'p-backup'],
    ['nested escaped comment closed normally after short-circuit', 'part=-backup; bash -c ": # \\"; part=/sub; :"\nfalse && part=/sub; cat "@"$part/file', 'p-backup'],
    ['nested escaped comment closed after an escaped backslash', 'part=-backup; bash -c ": # \\"; part=/sub; \\\\"\nfalse && part=/sub; cat "@"$part/file', 'p-backup'],
    ['nested comment ended by a real newline', 'part=-backup; bash -c ": # \\"; part=/sub\n:"\ncat "@"$part/file', 'p-backup'],
    ['nested comment escape with short-circuit and unset', 'export part=-backup; bash -c ": # \\"; unset part; :"; true || unset part; cat "@"$part/file', 'p-backup'],
    ['child reassignment after multi-name unset', `export part=-backup; bash -c 'gap=; unset extra part; part=/sub; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['parent after multi-name unset', `export part=-backup; bash -c 'unset extra part'; gap=; cat "@"$gap"$part"/file`, 'p-backup'],
    ['reassignment after unset', `export part=-backup; bash -c 'gap=; unset part; part=/sub; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['parent after temporary override and child unset', `export part=-backup; part=/sub bash -c 'unset part'; bash -c 'gap=; cat "@"$gap"$part"/file'`, 'p-backup'],
    ['skipped child unset', `export part=-backup; bash -c 'gap=; false && unset part; cat "@"$gap"$part"/file'`, 'p-backup'],
    ['skipped child reassignment', `part=/sub bash -c 'gap=; true || part=-backup; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['skipped temporary override', `export part=/sub; false && part=-backup bash -c ':'; bash -c 'gap=; cat "@"$gap"$part"/file'`, 'project/sub'],
    ['true test -n AND', 'part=-backup; test -n x && part=/sub; cat "@"$part/file', 'project/sub'],
    ['false test -n OR', 'part=-backup; test -n "" || part=/sub; cat "@"$part/file', 'project/sub'],
    ['true test -z AND', 'part=-backup; test -z "" && part=/sub; cat "@"$part/file', 'project/sub'],
    ['false test -z AND', 'part=-backup; test -z x && part=/sub; cat "@"$part/file', 'p-backup'],
    ['true single-arg test AND', 'part=-backup; test x && part=/sub; cat "@"$part/file', 'project/sub'],
    ['false empty single-arg test AND', 'part=-backup; test "" && part=/sub; cat "@"$part/file', 'p-backup'],
    ['false zero-arg test AND', 'part=-backup; test && part=/sub; cat "@"$part/file', 'p-backup'],
    ['true bracket test AND', 'part=-backup; [ -n x ] && part=/sub; cat "@"$part/file', 'project/sub'],
    ['false bracket test AND', 'part=-backup; [ -n "" ] && part=/sub; cat "@"$part/file', 'p-backup'],
    ['true double-bracket test AND', 'part=-backup; [[ -n x ]] && part=/sub; cat "@"$part/file', 'project/sub'],
    ['negated false AND', 'part=-backup; ! false && part=/sub; cat "@"$part/file', 'project/sub'],
    ['negated test AND', 'part=-backup; ! test -n "" && part=/sub; cat "@"$part/file', 'project/sub'],
    ['inner negated test AND', 'part=-backup; test ! -n "" && part=/sub; cat "@"$part/file', 'project/sub'],
    ['true string equality test AND', 'part=-backup; test a = a && part=/sub; cat "@"$part/file', 'project/sub'],
    ['true integer test AND', 'part=-backup; test 2 -gt 1 && part=/sub; cat "@"$part/file', 'project/sub'],
    ['nested true test -n AND', `bash -c 'part=-backup; test -n x && part=/sub; cat "@"$part/file'`, 'project/sub'],
    ['dynamic variable test with unknown status', 'unset cindy_missing; part=-backup; test -n "$cindy_missing" && part=/sub; cat "@"$part/file', 'p-backup'],
    ['unknown conditional both slash-prefixed (true)', 'part=/sub; test -d / && part=/other; cat "@"$part/file', 'project/other'],
    ['unknown conditional both slash-prefixed (false)', 'part=/sub; test -f /dev/null/absent && part=/other; cat "@"$part/file', 'project/sub'],
    ['uncertain export of slash-prefixed var (true)', `unset part; part=/sub; test -d / && export part; bash -c 'cat "@"$part/file'`, 'project/sub'],
    ['uncertain export of slash-prefixed var (false)', `unset part; part=/sub; test -f /dev/null/absent && export part; bash -c 'cat "@"$part/file'`, 'project'],
    ['consecutive expansions', 'suffix=; tail=-backup; cat "@"${suffix}${tail}/file', 'p-backup'],
  ])('maps and reads the Bash path after %s', async (_case, script, destination) => {
    const { parent, workingDir, workspace, executor } = setup(path.join(root, 'project'));
    try {
      for (const dir of ['project', 'project/sub', 'project/other', 'project-backup', 'p', 'p/sub', 'p/other', 'p-backup']) {
        fs.mkdirSync(path.join(parent, dir), { recursive: true });
        fs.writeFileSync(path.join(parent, dir, 'file'), dir);
      }
      const localRoot = destination === 'p-backup' ? path.join(parent, 'p') : workingDir;
      const command = script.replace('@', SHADOW);
      const mapped = workspace.mapCommand(command);
      const result = await executor.handle('exec.run', { command }) as { output: string };
      expect.soft(mapped).toBe(script.replace('@', agentStyle(localRoot)));
      expect(Buffer.from(result.output, 'base64').toString('utf8')).toBe(destination);
    } finally {
      await executor.close();
    }
  });

  it('maps conditional static test assignments and leaves dynamic or ambiguous conditions unchanged', async () => {
    const { parent, workingDir, workspace, executor } = setup(path.join(root, 'project'));
    const localWorkspace = agentStyle(workingDir);
    const localSibling = agentStyle(path.join(parent, 'p'));
    try {
      expect(workspace.mapCommand(`part=-backup; test -n x && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test -n x && part=/sub; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; test -n "" && part=/wrong || part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test -n "" && part=/wrong || part=/sub; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; test ! = ! && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test ! = ! && part=/sub; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; test -n "a b" && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test -n "a b" && part=/sub; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; [[ "a" == "a" ]] && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; [[ "a" == "a" ]] && part=/sub; cat "${localWorkspace}"$part/file`);
      for (const condition of [
        'test 9223372036854775808 -gt 0', '[ 9223372036854775808 -gt 0 ]',
        '[[ 9223372036854775808 -gt 0 ]]', 'test -9223372036854775809 -lt 0',
        '[ -9223372036854775809 -lt 0 ]', '[[ -9223372036854775809 -lt 0 ]]',
      ]) expect(workspace.mapCommand(`part=/sub; ${condition} && part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; ${condition} && part=-backup; cat "${localWorkspace}"$part/file`);
      for (const condition of ['test 9223372036854775807 -gt 0', 'test -9223372036854775808 -lt 0'])
        expect(workspace.mapCommand(`part=/sub; ${condition} && part=-backup; cat "${SHADOW}"$part/file`))
          .toBe(`part=/sub; ${condition} && part=-backup; cat "${localSibling}"$part/file`);
      for (const condition of ['test 9223372036854775808 -lt 0', '[ -9223372036854775809 -lt 0 ]'])
        expect(workspace.mapCommand(`part=-backup; ${condition} || part=/sub; cat "${SHADOW}"$part/file`))
          .toBe(`part=-backup; ${condition} || part=/sub; cat "${localWorkspace}"$part/file`);
      for (const condition of ['[[ 9223372036854775808 -ne 0 ]]', '[[ -9223372036854775809 -ne 0 ]]'])
        expect(workspace.mapCommand(`part=/sub; ${condition} && part=-backup; cat "${SHADOW}"$part/file`))
          .toBe(`part=/sub; ${condition} && part=-backup; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; [[ 9223372036854775808 -eq -9223372036854775808 ]] && part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; [[ 9223372036854775808 -eq -9223372036854775808 ]] && part=-backup; cat "${localSibling}"$part/file`);
      for (const condition of ['test ! 9223372036854775808 -gt 0', '[ ! 9223372036854775808 -gt 0 ]'])
        expect(workspace.mapCommand(`part=/sub; ${condition} && part=-backup; cat "${SHADOW}"$part/file`))
          .toBe(`part=/sub; ${condition} && part=-backup; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; ! test 9223372036854775808 -gt 0 && part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; ! test 9223372036854775808 -gt 0 && part=-backup; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test 9223372036854775808 -o 0 || part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test 9223372036854775808 -o 0 || part=-backup; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; [[ "a" == a* ]] && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; [[ "a" == a* ]] && part=/sub; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; test 010 -eq 8 && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test 010 -eq 8 && part=/sub; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; test -n x >/dev/null && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test -n x >/dev/null && part=/sub; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; test -n "$dyn" && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test -n "$dyn" && part=/sub; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; test -f /tmp/x && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; test -f /tmp/x && part=/sub; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x && part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x && part=-backup; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x || part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x || part=-backup; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x && export part; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x && export part; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x && export part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x && export part=/sub; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x && part=/other; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x && part=/other; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x && export part; bash -c 'cat "${SHADOW}"$part/file'`))
        .toBe(`part=/sub; test -f /tmp/x && export part; bash -c 'cat "${localWorkspace}"$part/file'`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x && export part; bash -c 'cat "${SHADOW}"$part-backup'`))
        .toBe(`part=/sub; test -f /tmp/x && export part; bash -c 'cat "${localSibling}"$part-backup'`);
      expect(workspace.mapCommand(`unset part; part=/sub; test -f /tmp/x && export part; bash -c 'cat "${SHADOW}"$part/file'`))
        .toBe(`unset part; part=/sub; test -f /tmp/x && export part; bash -c 'cat "${localWorkspace}"$part/file'`);
      expect(workspace.mapCommand(`unset part; part=/sub; test -f /tmp/x && export part; bash -c 'cat "${SHADOW}"$part-backup'`))
        .toBe(`unset part; part=/sub; test -f /tmp/x && export part; bash -c 'cat "${localSibling}"$part-backup'`);
      expect(workspace.mapCommand(`export part=/sub; bash -c 'part=-backup; test -f /tmp/x && part=/other; cat "${SHADOW}"$part/file'`))
        .toBe(`export part=/sub; bash -c 'part=-backup; test -f /tmp/x && part=/other; cat "${localSibling}"$part/file'`);
      expect(workspace.mapCommand(`export part=''; test -f /tmp/x && unset part; cat "${SHADOW}"$part/file`))
        .toBe(`export part=''; test -f /tmp/x && unset part; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`export part=/sub; bash -c 'test -f /tmp/x && part=/sub; cat "${SHADOW}"$part/file'`))
        .toBe(`export part=/sub; bash -c 'test -f /tmp/x && part=/sub; cat "${localWorkspace}"$part/file'`);
      expect(workspace.mapCommand(`part=/sub bash -c 'test -f /tmp/x && part=/sub; cat "${SHADOW}"$part/file'`))
        .toBe(`part=/sub bash -c 'test -f /tmp/x && part=/sub; cat "${localWorkspace}"$part/file'`);
      expect(workspace.mapCommand(`part='' bash -c 'test -f /tmp/x && unset part; cat "${SHADOW}"$part/file'`))
        .toBe(`part='' bash -c 'test -f /tmp/x && unset part; cat "${localWorkspace}"$part/file'`);
      expect(workspace.mapCommand(`export part=/sub; bash -c 'test -f /tmp/x && part=-backup; cat "${SHADOW}"$part/file'`))
        .toBe(`export part=/sub; bash -c 'test -f /tmp/x && part=-backup; cat "${localSibling}"$part/file'`);
      expect(workspace.mapCommand(`part=-backup bash -c 'test -f /tmp/x && part=/sub; cat "${SHADOW}"$part/file'`))
        .toBe(`part=-backup bash -c 'test -f /tmp/x && part=/sub; cat "${localSibling}"$part/file'`);
      expect(workspace.mapCommand(`unset part; part=/sub; test -f /dev/null/absent && part=-backup; bash -c 'cat "${SHADOW}"$part/file'`))
        .toBe(`unset part; part=/sub; test -f /dev/null/absent && part=-backup; bash -c 'cat "${localWorkspace}"$part/file'`);
      expect(workspace.mapCommand(`part=-backup; bash -c "test -f /tmp/x && part=''; cat '${SHADOW}'$part/file"`))
        .toBe(`part=-backup; bash -c "test -f /tmp/x && part=''; cat '${localSibling}'$part/file"`);
      expect(workspace.mapCommand(`unset part; part=-backup; bash -c "test -f /tmp/x && part=''; cat '${SHADOW}'\\$part/file"`))
        .toBe(`unset part; part=-backup; bash -c "test -f /tmp/x && part=''; cat '${localWorkspace}'\\$part/file"`);
      expect(workspace.mapCommand(`test -f /tmp/x && unset part; bash -c 'cat "${SHADOW}"$part/file'`))
        .toBe(`test -f /tmp/x && unset part; bash -c 'cat "${localSibling}"$part/file'`);
      expect(workspace.mapCommand(`test -f /tmp/x && part=/sub; bash -c 'cat "${SHADOW}"$part/file'`))
        .toBe(`test -f /tmp/x && part=/sub; bash -c 'cat "${localSibling}"$part/file'`);
      expect(workspace.mapCommand(`part=-backup; false && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; false && part=/sub; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`part=-backup; bash -c ": # \\"; part=/sub; :"\nfalse && part=/sub; cat "${SHADOW}"$part/file`))
        .toBe(`part=-backup; bash -c ": # \\"; part=/sub; :"\nfalse && part=/sub; cat "${localSibling}"$part/file`);
      expect(workspace.mapCommand(`unset part; part=-backup; test -d / && export part=/sub; bash -c 'cat "${SHADOW}"$part/file'`))
        .toBe(`unset part; part=-backup; test -d / && export part=/sub; bash -c 'cat "${localWorkspace}"$part/file'`);
      expect(workspace.mapCommand(`unset part; part=-backup; test -d / && export part; bash -c 'cat "${SHADOW}"$part/file'`))
        .toBe(`unset part; part=-backup; test -d / && export part; bash -c 'cat "${localSibling}"$part/file'`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x || part=/other || part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x || part=/other || part=-backup; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x && false && part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x && false && part=-backup; cat "${localWorkspace}"$part/file`);
      expect(workspace.mapCommand(`part=/sub; test -f /tmp/x || part="$(false)" || part=-backup; cat "${SHADOW}"$part/file`))
        .toBe(`part=/sub; test -f /tmp/x || part="$(false)" || part=-backup; cat "${localSibling}"$part/file`);
      if (resolveExecutorShell().dialect === 'bash') {
        fs.mkdirSync(path.join(workingDir, 'sub'), { recursive: true });
        fs.mkdirSync(path.join(workingDir, 'other'), { recursive: true });
        fs.writeFileSync(path.join(workingDir, 'file'), 'root-file\n');
        fs.writeFileSync(path.join(workingDir, 'sub', 'file'), 'sub-file\n');
        fs.writeFileSync(path.join(workingDir, 'other', 'file'), 'other-file\n');
        const exportTrue = await executor.handle('exec.run', {
          command: `unset part; part=-backup; test -d / && export part=/sub; bash -c 'cat "${SHADOW}"$part/file'`,
        }) as { output: string };
        expect(Buffer.from(exportTrue.output, 'base64').toString('utf8')).toBe('sub-file\n');
        const exportFalse = await executor.handle('exec.run', {
          command: `unset part; part=-backup; test -d /dev/null/absent && export part=/sub; bash -c 'cat "${SHADOW}"$part/file'`,
        }) as { output: string };
        expect(Buffer.from(exportFalse.output, 'base64').toString('utf8')).toBe('root-file\n');
        const orExists = await executor.handle('exec.run', {
          command: `part=/sub; test -f "${SHADOW}/file" || part=/other || part=-backup; cat "${SHADOW}"$part/file`,
        }) as { output: string };
        expect(Buffer.from(orExists.output, 'base64').toString('utf8')).toBe('sub-file\n');
        const orMissing = await executor.handle('exec.run', {
          command: `part=/sub; test -f "${SHADOW}/missing" || part=/other || part=-backup; cat "${SHADOW}"$part/file`,
        }) as { output: string };
        expect(Buffer.from(orMissing.output, 'base64').toString('utf8')).toBe('other-file\n');
      }
    } finally {
      await executor.close();
    }
  });

  it('reads the last standalone assignment before a variable suffix', async () => {
    const { parent, workingDir, workspace, executor } = setup();
    const localWorkspace = agentStyle(workingDir);
    const localSibling = agentStyle(path.join(parent, 'p'));
    try {
      expect(workspace.mapCommand(`suffix=/sub; suffix=-backup; printf '%s\\n' "${SHADOW}"$suffix`))
        .toBe(`suffix=/sub; suffix=-backup; printf '%s\\n' "${localSibling}"$suffix`);
      expect(workspace.mapCommand(`suffix=-backup; suffix=/sub; printf '%s\\n' "${SHADOW}"$suffix`))
        .toBe(`suffix=-backup; suffix=/sub; printf '%s\\n' "${localWorkspace}"$suffix`);
      expect(workspace.mapCommand(`bash -c 'suffix=/sub; suffix=-backup; printf "%s\\n" "${SHADOW}"$suffix'`))
        .toBe(`bash -c 'suffix=/sub; suffix=-backup; printf "%s\\n" "${localSibling}"$suffix'`);
      expect(workspace.mapCommand(`bash -c 'suffix=-backup; suffix=/sub; printf "%s\\n" "${SHADOW}"$suffix'`))
        .toBe(`bash -c 'suffix=-backup; suffix=/sub; printf "%s\\n" "${localWorkspace}"$suffix'`);
      expect(workspace.mapCommand(`export suffix=/sub; suffix=-backup; printf '%s\\n' "${SHADOW}"$suffix`))
        .toBe(`export suffix=/sub; suffix=-backup; printf '%s\\n' "${localSibling}"$suffix`);
      expect(workspace.mapCommand(`export suffix=-backup; suffix=/sub; printf '%s\\n' "${SHADOW}"$suffix`))
        .toBe(`export suffix=-backup; suffix=/sub; printf '%s\\n' "${localWorkspace}"$suffix`);
      expect(workspace.mapCommand(`suffix=/sub cat "${SHADOW}"$suffix`))
        .toBe(`suffix=/sub cat "${localSibling}"$suffix`);
      expect(workspace.mapCommand(`echo "suffix=/sub"; printf '%s\\n' "${SHADOW}"$suffix`))
        .toBe(`echo "suffix=/sub"; printf '%s\\n' "${localSibling}"$suffix`);
      expect(workspace.mapCommand(`bash -c 'echo "suffix=/sub"; printf "%s\\n" "${SHADOW}"$suffix'`))
        .toBe(`bash -c 'echo "suffix=/sub"; printf "%s\\n" "${localSibling}"$suffix'`);
      const reassigned = await executor.handle('exec.run', { command: `suffix=/sub; suffix=-backup; printf '%s\\n' "${SHADOW}"$suffix` }) as { output: string };
      expect(Buffer.from(reassigned.output, 'base64').toString('utf8')).toBe(PARENT + '/p-backup\n');
      const reversed = await executor.handle('exec.run', { command: `suffix=-backup; suffix=/sub; printf '%s\\n' "${SHADOW}"$suffix` }) as { output: string };
      expect(Buffer.from(reversed.output, 'base64').toString('utf8')).toBe(SHADOW + '/sub\n');
    } finally {
      await executor.close();
    }
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash')('runs nested default parameter expansions against the full workspace path', async () => {
    const { workspace, executor } = setup();
    try {
      const nested = await executor.handle('exec.run', { command: `unset a b; printf '%s\\n' \${a:-\${b:-"${SHADOW}"}}/marker.txt` }) as { output: string };
      expect(Buffer.from(nested.output, 'base64').toString('utf8')).toBe(SHADOW + '/marker.txt\n');
      const single = await executor.handle('exec.run', { command: `unset dest; printf '%s\\n' \${dest:-"${SHADOW}"}/marker.txt` }) as { output: string };
      expect(Buffer.from(single.output, 'base64').toString('utf8')).toBe(SHADOW + '/marker.txt\n');
      const nestedInShell = await executor.handle('exec.run', { command: `bash -c 'unset a b; printf "%s\\n" \${a:-\${b:-"${SHADOW}"}}/marker.txt'` }) as { output: string };
      expect(Buffer.from(nestedInShell.output, 'base64').toString('utf8')).toBe(SHADOW + '/marker.txt\n');
      const pathList = await executor.handle('exec.run', { command: `unset dest; printf '%s\\n' \${dest:-"${SHADOW}"}:$PATH` }) as { output: string };
      expect(Buffer.from(pathList.output, 'base64').toString('utf8').startsWith(`${SHADOW}:`)).toBe(true);
      const nestedPathList = await executor.handle('exec.run', { command: `bash -c 'unset a b; printf "%s\\n" \${a:-\${b:-"${SHADOW}"}}:end'` }) as { output: string };
      expect(Buffer.from(nestedPathList.output, 'base64').toString('utf8')).toBe(`${SHADOW}:end\n`);
    } finally {
      await executor.close();
    }
  });

  // symlink-platform-skip: Windows filesystems are case-insensitive, so they cannot represent this POSIX alias distinction.
  it.skipIf(process.platform === 'win32')('keeps case-distinct canonical aliases on case-sensitive hosts', ({ skip }) => {
    const actual = path.join(root, 'actual', 'project');
    const link = path.join(root, 'actual', 'PROJECT');
    fs.mkdirSync(actual, { recursive: true });
    if (fs.existsSync(link)) return skip();
    fs.symlinkSync(actual, link, 'dir');
    const workspace = new ExecutorWorkspace({ workingDir: link, aliases: [{ from: SHADOW, to: link }] });
    workspace.setVirtualRoot(VIRTUAL_ROOT);
    expect(workspace.mapTextForAgent(path.join(actual, 'src', 'main.ts')))
      .toBe(SHADOW + '/src/main.ts');
  });

  it('writes an unchanged file back byte for byte through every write path', async () => {
    const { workingDir, workspace, executor } = setup();
    const forward = workingDir.replace(/\\/g, '/');
    const spellings = [
      workingDir + path.sep + 'src' + path.sep + 'a.ts',
      ...(process.platform === 'win32' ? [
        forward + '/build/out.js',
        '/' + forward[0].toLowerCase() + forward.slice(2) + '/scripts/run.sh',
        workingDir.toUpperCase() + '\\LOUD.TXT',
        '/tmp/' + path.relative(os.tmpdir(), workingDir).replace(/\\/g, '/') + '/cache',
      ] : []),
    ];
    const lines = [
      '# paths',
      ...spellings.map((item, index) => 'const p' + index + ' = ' + JSON.stringify(item) + ';'),
      'raw: ' + spellings.join(' '),
    ];
    const original = lines.join('\n');
    const crlf = lines.join('\r\n');
    const json = JSON.stringify({ root: workingDir, nested: { file: spellings.at(-1) } }, null, 2);
    const target = path.join(workingDir, 'paths.ts');
    const config = path.join(workingDir, 'config.json');
    fs.writeFileSync(target, original);
    try {
      const seen = readBack(await executor.callTool('Read', { file_path: SHADOW + '/paths.ts' }));
      expect(seen).not.toContain(path.join('fp2', 'flash-party-retro'));
      expect(seen).toContain(SHADOW + '/src/a.ts');
      await executor.callTool('Write', { file_path: SHADOW + '/paths.ts', content: seen });
      expect(fs.readFileSync(target, 'utf8')).toBe(original);
      fs.writeFileSync(target, crlf);
      fs.writeFileSync(config, json);
      for (const file of ['paths.ts', 'config.json']) {
        const read = await executor.handle('fs.read', { path: SHADOW + '/' + file }) as { data: string };
        expect(Buffer.from(read.data, 'base64').toString('utf8')).not.toContain(path.join('fp2', 'flash-party-retro'));
        await executor.handle('fs.write', { path: SHADOW + '/' + file, data: read.data });
      }
      expect(fs.readFileSync(target, 'utf8')).toBe(crlf);
      expect(fs.readFileSync(config, 'utf8')).toBe(json);
      const virtual = workspace.mapTextForAgent(crlf);
      const params = mapExecServerParams({ path: SHADOW + '/paths.ts', dataBase64: Buffer.from(virtual).toString('base64') }, workspace, 'fs/writeFile') as { dataBase64: string };
      expect(Buffer.from(params.dataBase64, 'base64').toString('utf8')).toBe(crlf);
    } finally {
      await executor.close();
    }
  });

  it('writes new paths with the separators the Agent used so source strings keep their meaning', async () => {
    const { workingDir, executor } = setup();
    try {
      await executor.callTool('Write', { file_path: SHADOW + '/build.js', content: 'const out = "' + SHADOW + '/build/out.js";\n' });
      expect(fs.readFileSync(path.join(workingDir, 'build.js'), 'utf8')).toBe('const out = "' + agentStyle(workingDir) + '/build/out.js";\n');
      await executor.handle('fs.write', { path: SHADOW + '/new.json', data: Buffer.from(JSON.stringify({ out: SHADOW + '/dist' })).toString('base64') });
      expect(JSON.parse(fs.readFileSync(path.join(workingDir, 'new.json'), 'utf8'))).toEqual({ out: agentStyle(workingDir) + '/dist' });
    } finally {
      await executor.close();
    }
  });

  it('edits text around a path that the file spells differently from the Agent', async () => {
    const actual = path.join(root, 'actual', 'flash-party-retro');
    fs.mkdirSync(actual, { recursive: true });
    const link = path.join(root, 'link');
    fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
    const { workspace, executor } = setup(link);
    const file = path.join(actual, 'notes.md');
    const content = [
      'output: ' + path.join(actual, 'out', 'a.txt'),
      'again: ' + path.join(actual, 'out', 'a.txt'),
      ...(process.platform === 'win32' ? ['slash: ' + actual.replace(/\\/g, '/') + '/out/b.txt'] : []),
      '',
    ].join('\n');
    fs.writeFileSync(file, content);
    try {
      const seen = readBack(await executor.callTool('Read', { file_path: SHADOW + '/notes.md' }));
      expect(seen).toContain('output: ' + SHADOW + '/out/a.txt');
      const result = await executor.callTool('Edit', {
        file_path: SHADOW + '/notes.md',
        old_string: 'again: ' + SHADOW + '/out/a.txt',
        new_string: 'again: ' + SHADOW + '/out/a.txt (checked)',
      });
      expect(result.isError).toBeFalsy();
      expect(fs.readFileSync(file, 'utf8')).toBe(content.replace(
        'again: ' + path.join(actual, 'out', 'a.txt'),
        'again: ' + path.join(actual, 'out', 'a.txt') + ' (checked)',
      ));
      if (process.platform === 'win32') {
        const slash = await executor.callTool('Edit', { file_path: SHADOW + '/notes.md', old_string: SHADOW + '/out/b.txt', new_string: SHADOW + '/out/c.txt' });
        expect(slash.isError).toBeFalsy();
        expect(fs.readFileSync(file, 'utf8')).toContain('slash: ' + agentStyle(link) + '/out/c.txt');
      }
    } finally {
      await executor.close();
    }
  });

  it('keeps the matching spelling when the same path is written two ways in one file', async () => {
    const actual = path.join(root, 'actual', 'flash-party-retro');
    fs.mkdirSync(actual, { recursive: true });
    const link = path.join(root, 'link');
    fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
    const { executor } = setup(link);
    const file = path.join(actual, 'twice.md');
    const content = 'a: ' + path.join(link, 'x.txt') + '\nb: ' + path.join(actual, 'x.txt') + '\n';
    fs.writeFileSync(file, content);
    try {
      await executor.callTool('Read', { file_path: SHADOW + '/twice.md' });
      const result = await executor.callTool('Edit', {
        file_path: SHADOW + '/twice.md', old_string: 'b: ' + SHADOW + '/x.txt', new_string: 'b: ' + SHADOW + '/x.txt (ok)',
      });
      expect(result.isError).toBeFalsy();
      expect(fs.readFileSync(file, 'utf8')).toBe('a: ' + path.join(link, 'x.txt') + '\nb: ' + path.join(actual, 'x.txt') + ' (ok)\n');
    } finally {
      await executor.close();
    }
  });

  it.each(['text', 'json'])('counts and replaces every virtual match with different original spellings in %s', async (format) => {
    const actual = path.join(root, 'actual', 'project');
    const link = path.join(root, 'linked-project');
    fs.mkdirSync(actual, { recursive: true });
    fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
    const { executor } = setup(link);
    const native = path.join(link, 'x.txt');
    const forward = agentStyle(path.join(actual, 'x.txt'));
    const untouched = 'c: ' + path.join(actual, 'keep.txt') + '\r\n';
    const original = format === 'json' ? JSON.stringify({ a: native, b: forward, keep: path.join(actual, 'keep.txt') })
      : 'a: ' + native + '\r\nb: ' + forward + '\r\n' + untouched;
    const file = path.join(actual, 'all.md');
    fs.writeFileSync(file, original);
    try {
      await executor.callTool('Read', { file_path: SHADOW + '/all.md' });
      const edit = { file_path: SHADOW + '/all.md', old_string: SHADOW + '/x.txt', new_string: SHADOW + '/y.txt' };
      const ambiguous = await executor.callTool('Edit', edit);
      expect(ambiguous.isError).toBe(true);
      expect(ambiguous.content).toEqual(expect.arrayContaining([expect.objectContaining({ text: expect.stringContaining('Found 2 matches') })]));
      expect(fs.readFileSync(file, 'utf8')).toBe(original);
      const all = await executor.callTool('Edit', { ...edit, replace_all: true });
      expect(all.isError).toBeFalsy();
      const expected = format === 'json' ? JSON.stringify({ a: agentStyle(link) + '/y.txt', b: agentStyle(link) + '/y.txt', keep: path.join(actual, 'keep.txt') })
        : 'a: ' + agentStyle(link) + '/y.txt\r\nb: ' + agentStyle(link) + '/y.txt\r\n' + untouched;
      expect(fs.readFileSync(file, 'utf8')).toBe(expected);
    } finally {
      await executor.close();
    }
  });

  it('keeps each unchanged spelling when earlier occurrences are deleted, inserted or moved', async () => {
    const actual = path.join(root, 'actual', 'project');
    const link = path.join(root, 'linked-project');
    fs.mkdirSync(actual, { recursive: true });
    fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
    const { workspace, executor } = setup(link);
    const native = path.join(link, 'build', 'out.js');
    const forward = agentStyle(path.join(actual, 'build', 'out.js'));
    const virtual = SHADOW + '/build/out.js';
    try {
      const original = '// a: ' + native + '\nconst out = "' + forward + '";\n';
      expect(workspace.mapContentFromAgent('const out = "' + virtual + '";\n', original))
        .toBe('const out = "' + forward + '";\n');
      expect(workspace.mapContentFromAgent('new: ' + virtual + '\n' + workspace.mapTextForAgent(original), original))
        .toBe('new: ' + agentStyle(link) + '/build/out.js\n' + original);
      const prose = 'a: ' + native + '; b: ' + forward + '\n';
      expect(workspace.mapContentFromAgent('b: ' + virtual + '\n', prose)).toBe('b: ' + forward + '\n');
      const json = JSON.stringify({ a: native, b: forward });
      expect(workspace.mapContentFromAgent(JSON.stringify({ b: virtual }), json)).toBe(JSON.stringify({ b: forward }));
      const jsonProse = JSON.stringify({ text: 'before ' + native + ' tail' });
      expect(workspace.mapContentFromAgent(workspace.mapTextForAgent(jsonProse).replace('before', 'after'), jsonProse))
        .toBe(JSON.stringify({ text: 'after ' + native + ' tail' }));
      const moved = 'const out = "' + virtual + '";\n// a: ' + virtual + '\n';
      expect(workspace.mapContentFromAgent(moved, original)).toBe('const out = "' + forward + '";\n// a: ' + native + '\n');
    } finally {
      await executor.close();
    }
  });

  it('preserves untouched line endings during Edit with projected paths', async () => {
    const { executor, workingDir } = setup();
    const file = path.join(workingDir, 'mixed.md');
    const local = path.join(workingDir, 'out.txt');
    const virtual = SHADOW + '/out.txt';
    fs.writeFileSync(file, 'first\n' + local + '\r\nold\nend');
    try {
      await executor.callTool('Read', { file_path: SHADOW + '/mixed.md' });
      const result = await executor.callTool('Edit', {
        file_path: SHADOW + '/mixed.md', old_string: virtual + '\nold', new_string: virtual + '\nnew',
      });
      expect(result.isError).toBeFalsy();
      expect(fs.readFileSync(file)).toEqual(Buffer.from('first\n' + local + '\r\nnew\nend'));
    } finally {
      await executor.close();
    }
  });

  it('edits a multiline fragment with repeated virtual paths using that fragment’s original spellings', async () => {
    const actual = path.join(root, 'actual', 'project');
    const link = path.join(root, 'linked-project');
    fs.mkdirSync(actual, { recursive: true });
    fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
    const { executor } = setup(link);
    const native = path.join(link, 'build', 'out.js');
    const forward = agentStyle(path.join(actual, 'build', 'out.js'));
    const virtual = SHADOW + '/build/out.js';
    const file = path.join(actual, 'repeated.md');
    fs.writeFileSync(file, 'a: ' + native + '\nb: ' + forward + '\nc: ' + native + '\n');
    try {
      await executor.callTool('Read', { file_path: SHADOW + '/repeated.md' });
      const result = await executor.callTool('Edit', {
        file_path: SHADOW + '/repeated.md', old_string: 'b: ' + virtual + '\nc: ' + virtual,
        new_string: 'b: ' + virtual + '\nc: ' + virtual + ' (ok)',
      });
      expect(result.isError).toBeFalsy();
      expect(fs.readFileSync(file, 'utf8')).toBe('a: ' + native + '\nb: ' + forward + '\nc: ' + native + ' (ok)\n');
    } finally {
      await executor.close();
    }
  });

  it('restores notebook paths from the edited cell rather than an earlier cell', async () => {
    const actual = path.join(root, 'actual', 'project');
    const link = path.join(root, 'linked-project');
    fs.mkdirSync(actual, { recursive: true });
    fs.symlinkSync(actual, link, process.platform === 'win32' ? 'junction' : 'dir');
    const { executor } = setup(link);
    const native = path.join(link, 'build', 'out.js');
    const forward = agentStyle(path.join(actual, 'build', 'out.js'));
    const file = path.join(actual, 'paths.ipynb');
    const a = 'a = "' + native + '"';
    const b = 'b = "' + forward + '"';
    fs.writeFileSync(file, JSON.stringify({ nbformat: 4, nbformat_minor: 5, cells: [
      { id: 'a', cell_type: 'code', source: [a], metadata: {}, outputs: [] },
      { id: 'b', cell_type: 'code', source: [b], metadata: {}, outputs: [] },
    ] }));
    try {
      await executor.callTool('Read', { file_path: SHADOW + '/paths.ipynb' });
      const result = await executor.callTool('NotebookEdit', {
        notebook_path: SHADOW + '/paths.ipynb', cell_id: 'b', new_source: 'b = "' + SHADOW + '/build/out.js" # checked',
      });
      expect(result.isError).toBeFalsy();
      expect(JSON.parse(fs.readFileSync(file, 'utf8')).cells.map((cell: { source: unknown }) => cell.source))
        .toEqual([[a], b + ' # checked']);
    } finally {
      await executor.close();
    }
  });

  it('keeps Markdown links in replies intact for folders that start with punctuation', () => {
    const { workingDir, workspace } = setup();
    const target = path.join(workingDir, '.github', 'workflows', 'ci.yml');
    fs.mkdirSync(path.dirname(target), { recursive: true });
    fs.writeFileSync(target, 'ci');
    const projection = new RemoteEventProjection(workspace);
    const reply = '改好了：[ci](' + SHADOW + '/.github/workflows/ci.yml)，也可以看 [同一个](<' + SHADOW + '/.github/workflows/ci.yml>)';
    const [event] = projection.project({ type: 'text', source: 'claude-code', data: { text: reply, isFinal: true } } as AgentEvent);
    const links = markdownLinks((event.data as { text: string }).text);
    expect(links).toHaveLength(2);
    for (const url of links) expect(fs.readFileSync(url, 'utf8')).toBe('ci');
  });

  it.each(['allow', 'deny'] as const)('shows plan file links locally and returns %s feedback in Agent paths', async (behavior) => {
    const { workingDir, workspace, executor } = setup();
    const controller = createRemoteAgentHandle({
      client: {} as RemoteAgentRunClient,
      started: { id: 'sdk-1', agentKind: 'claude-code', model: 'm', shadowDir: SHADOW, virtualWorkspace: true, methods: [], state: {} },
      workspace, mapEvent: mapClaudeHostedEvent, recordApproval: () => {}, newId: () => 'request-id', dispose: async () => {},
    });
    let shown: InteractionRequest | undefined;
    const local = agentStyle(workingDir);
    controller.handle.setInteractionResolver(async (request) => {
      shown = request;
      return { kind: 'plan_review', behavior,
        ...(behavior === 'allow' ? { editedPlan: (request as { plan: string }).plan + '\n2. 再看 ' + local + '/docs/b.md' } : {}),
        reason: '重新看 ' + local + '/docs/b.md',
      };
    });
    try {
      const reply = await controller.onRequest({ type: 'interaction', request: {
        kind: 'plan_review', requestId: 'plan', plan: '1. 修改 [ci](' + SHADOW + '/.github/ci.yml)', planFilePath: SHADOW + '/plan.md',
      } });
      expect(shown).toMatchObject({ plan: '1. 修改 [ci](' + local + '/.github/ci.yml)', planFilePath: path.join(workingDir, 'plan.md') });
      expect(markdownLinks((shown as { plan: string }).plan)).toEqual([local + '/.github/ci.yml']);
      expect((reply as { result: InteractionDecision }).result).toMatchObject({
        kind: 'plan_review', behavior, reason: '重新看 ' + SHADOW + '/docs/b.md',
        ...(behavior === 'allow' ? { editedPlan: '1. 修改 [ci](' + SHADOW + '/.github/ci.yml)\n2. 再看 ' + SHADOW + '/docs/b.md' } : {}),
      });
    } finally {
      controller.onClosed('closed');
      await executor.close();
    }
  });
});

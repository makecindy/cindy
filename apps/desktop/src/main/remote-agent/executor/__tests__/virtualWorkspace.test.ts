import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import { createComputerMcpServer, registerGetCurrentSessionIdTool, XdtHelperToolRegistry } from '@cindy/mcps';
import { Client } from '@modelcontextprotocol/sdk/client/index.js';
import { InMemoryTransport } from '@modelcontextprotocol/sdk/inMemory.js';
import type { AgentEvent } from '@cindy/maker-core';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';
import { z } from 'zod';

import { RemoteEventProjection } from '../../controller/eventProjection';
import { mapExecServerParams, mapExecServerResult, execServerActions } from '../../controller/execServerRelay';
import { RemoteExecutor } from '../executor';
import { ExecutorGate } from '../gate';
import { resolveExecutorShell, runOnce } from '../shell';
import { ExecutorWorkspace, projectPathText } from '../workspace';
import { createReverseHttpRouter } from '../../controller/router';

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-virtual-workspace-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function written(local: string, virtual: string): string { return virtual.startsWith('C:') ? local : local.replace(/\\/g, '/'); }

interface MappedSandboxRequest {
  cwd?: string;
  sandbox: {
    cwd?: string;
    userHomeDir?: string;
    windowsSandboxLevel?: unknown;
    permissions: {
      file_system: { entries: unknown[] };
    };
  };
}

function setup(virtual: string) {
  const project = path.join(root, 'real project');
  fs.mkdirSync(project);
  const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: virtual, to: project }] });
  workspace.setVirtualRoot(virtual);
  const gate = new ExecutorGate(workspace, 'normal');
  const executor = new RemoteExecutor({ workspace, gate, rgPath: 'unused' });
  return { project, workspace, executor, gate };
}

describe('virtual workspace', () => {
  it.each([
    { real: 'C:\\Users\\local\\real project', virtual: '/home/agent/workspace', realPath: path.win32, agentPath: path.posix },
    { real: '/Users/local/real project', virtual: 'C:\\Agent\\workspace', realPath: path.posix, agentPath: path.win32 },
  ])('round-trips serialized JSON paths from $real to $virtual without changing its format', ({ real, virtual, realPath, agentPath }) => {
    const document = (directory: string, native: typeof path.win32) => [
      '{',
      '  "working_dir": ' + JSON.stringify(directory) + ',',
      '  "file": ' + JSON.stringify(native.join(directory, 'src', 'a.ts')) + ',',
      '  "spaced_file": ' + JSON.stringify(native.join(directory, '目录 空格', 'skill', 'probe.cjs')) + ',',
      '  "encoded": ' + JSON.stringify(JSON.stringify({ cwd: directory })) + ',',
      '  "untouched": "\\u4e2d\\u6587",',
      '  "number": 1.00e0',
      '}',
      '',
    ].join('\n');
    const original = document(real, realPath);
    const projected = projectPathText(original, [{ from: real, to: virtual }]);
    expect(projected).toBe(document(virtual, agentPath));
    expect(JSON.parse(JSON.parse(projected).encoded).cwd).toBe(virtual);
    expect(projectPathText(projected, [{ from: virtual, to: real }])).toBe(original);
    const log = 'Starting script\r\n' + JSON.stringify({ cwd: real }) + '\r\n' + JSON.stringify({ cwd: real }) + '\r\n';
    const projectedLog = 'Starting script\r\n' + JSON.stringify({ cwd: virtual }) + '\r\n' + JSON.stringify({ cwd: virtual }) + '\r\n';
    expect(projectPathText(log, [{ from: real, to: virtual }])).toBe(projectedLog);
    expect(projectPathText(projectedLog, [{ from: virtual, to: real }])).toBe(log);
    const nativeScript = realPath.join(real, '目录 空格', 'skill', 'probe.cjs');
    const virtualScript = agentPath.join(virtual, '目录 空格', 'skill', 'probe.cjs');
    expect(projectPathText(nativeScript, [{ from: real, to: virtual }], 'path')).toBe(virtualScript);
    expect(projectPathText(nativeScript + '\r\n', [{ from: real, to: virtual }], 'path')).toBe(virtualScript + '\r\n');
    expect(projectPathText(JSON.stringify(nativeScript), [{ from: real, to: virtual }], 'path')).toBe(JSON.stringify(virtualScript));
    expect(projectPathText(JSON.stringify([nativeScript]), [{ from: real, to: virtual }], 'path')).toBe(JSON.stringify([virtualScript]));
    expect(projectPathText(real + realPath.sep, [{ from: real, to: virtual }])).toBe(virtual + agentPath.sep);
    expect(projectPathText(JSON.stringify({ message: 'Cannot load', path: nativeScript }), [{ from: real, to: virtual }]))
      .toBe(JSON.stringify({ message: 'Cannot load', path: virtualScript }));
  });

  it.each(['/Users/agent/workspace', '/home/agent/workspace', 'C:\\Agent\\workspace'])('round-trips paths from %s and keeps authorization on real paths', async (virtual) => {
    const { project, workspace, executor, gate } = setup(virtual);
    const api = virtual.startsWith('C:') ? path.win32 : path.posix;
    const target = api.join(virtual, 'made.txt');
    const written = await executor.callTool('Write', { file_path: target, content: 'literal ' + project });
    expect(JSON.stringify(written)).toContain(target.replace(/\\/g, '\\\\'));
    expect(fs.readFileSync(path.join(project, 'made.txt'), 'utf8')).toBe('literal ' + project);
    expect(workspace.resolve(target)).toBe(path.join(project, 'made.txt'));
    const read = await executor.callTool('Read', { file_path: target });
    expect(read.content).toEqual([{ type: 'text', text: '1	literal ' + virtual }]);
    const edited = await executor.callTool('Edit', { file_path: target, old_string: project, new_string: 'updated' });
    expect(JSON.stringify(edited)).not.toContain(project.replace(/\\/g, '\\\\'));
    expect(fs.readFileSync(path.join(project, 'made.txt'), 'utf8')).toBe('literal updated');
    const outside = path.join(root, 'outside');
    const mapped = workspace.virtualizeDirs([outside])[0];
    expect(workspace.resolve(mapped)).toBe(outside);
    expect(gate.authorize({ kind: 'write', path: workspace.resolve(mapped) }).ok).toBe(false);
    await executor.close();
  });

  it('projects command paths with boundaries, Windows separators and Git Bash pwd', async () => {
    expect(projectPathText('cat C:\\virtual\\project\\src\\x.ts; C:\\virtual\\project2', [{ from: 'C:\\virtual\\project', to: '/real/project' }]))
      .toBe('cat /real/project/src/x.ts; C:\\virtual\\project2');
    expect(projectPathText('pwd /real/project/src /real/project2', [{ from: '/real/project', to: '/virtual/project' }]))
      .toBe('pwd /virtual/project/src /real/project2');
    expect(projectPathText(';`/real/project`? /real/project&x', [{ from: '/real/project', to: '/virtual/project' }]))
      .toBe(';`/virtual/project`? /virtual/project&x');
    const { workspace, project, executor } = setup('/Users/agent/workspace');
    expect(workspace.mapCommand('cd "/Users/agent/workspace"')).toContain(project.replace(/\\/g, '/'));
    expect(projectPathText('cat "/real/project/src/a.ts" && echo "/other/file"', [{ from: '/real/project', to: 'C:\\Agent\\workspace' }]))
      .toBe('cat "C:\\Agent\\workspace\\src\\a.ts" && echo "/other/file"');
    expect(workspace.mapTextForAgent(project)).toBe('/Users/agent/workspace');
    if (process.platform === 'win32') {
      const bashPath = '/' + project[0].toLowerCase() + project.slice(2).replace(/\\/g, '/');
      expect(workspace.mapTextForAgent(bashPath)).toBe('/Users/agent/workspace');
    }
    const result = await executor.handle('exec.run', { command: 'pwd', cwd: '/Users/agent/workspace' }) as { output: string };
    expect(Buffer.from(result.output, 'base64').toString()).toContain('/Users/agent/workspace');
    const binary = Buffer.from([0xff, 0x00, 0x80, 0x41]);
    expect(workspace.mapOutputForAgent(binary)).toEqual(binary);
    await executor.close();
  });

  it('projects Windows text paths across spaced directory names without swallowing prose', () => {
    const aliases = [
      { from: 'C:\\Users\\runneradmin', to: '/runs/task/fs/home' },
      { from: '/c/Users/runneradmin', to: '/runs/task/fs/home' },
      { from: '\\\\server\\share', to: '/runs/task/fs/share' },
    ];
    expect(projectPathText(
      'Read C:\\Users\\runneradmin\\Library\\Application Support\\Cindy\\skills\\pr\\SKILL.md next',
      aliases,
    )).toBe('Read /runs/task/fs/home/Library/Application Support/Cindy/skills/pr/SKILL.md next');
    expect(projectPathText(
      'Copy C:\\Users\\runneradmin\\note.txt to /c/Users/runneradmin/other.txt',
      aliases,
    )).toBe('Copy /runs/task/fs/home/note.txt to /runs/task/fs/home/other.txt');
    expect(projectPathText(
      'Copy C:\\Users\\runneradmin\\note.txt to \\\\server\\share\\other.txt',
      aliases,
    )).toBe('Copy /runs/task/fs/home/note.txt to /runs/task/fs/share/other.txt');
  });

  it('keeps relative Markdown links outside a Windows path projection', () => {
    expect(projectPathText(
      'See C:\\agent\\project\\note.txt and [usage](docs/usage.md)',
      [{ from: 'C:\\agent\\project', to: 'D:\\work\\project' }],
      'text',
      undefined,
      { separators: 'source' },
    )).toBe('See D:\\work\\project\\note.txt and [usage](docs/usage.md)');
  });

  it('keeps closing quotes outside mapped command paths', async () => {
    const { workspace, project, executor } = setup('/Users/agent/workspace');
    const real = project.replace(/\\/g, '/');
    expect(workspace.mapCommand("node '/Users/agent/workspace/x.mjs'")).toBe(`node '${real}/x.mjs'`);
    expect(workspace.mapCommand("node '/Users/agent/workspace/x.mjs' --flag")).toBe(`node '${real}/x.mjs' --flag`);
    expect(workspace.mapCommand('node "/Users/agent/workspace/x.mjs" https://x/pull/1'))
      .toBe(`node "${real}/x.mjs" https://x/pull/1`);
    expect(workspace.mapCommand("echo '/Users/agent/workspace'")).toBe(`echo '${real}'`);
    await executor.close();
  });

  it('maps the complete quoted Windows script path after a directory containing spaces', async () => {
    const virtual = 'C:\\Agent\\workspace';
    const { workspace, project, executor } = setup(virtual);
    const script = path.win32.join(virtual, '目录 空格', 'skill', 'probe.cjs');
    const mapped = project.replace(/\\/g, '/') + '/目录 空格/skill/probe.cjs';
    expect(workspace.mapCommand('node "' + script + '" && echo "/other/file"'))
      .toBe('node "' + mapped + '" && echo "/other/file"');
    await executor.close();
  });

  it('maps bash-escaped Windows virtual paths in commands and Agent text', async () => {
    const virtual = 'C:\\Agent\\workspace';
    const { workspace, project, executor } = setup(virtual);
    const real = project.replace(/\\/g, '/');
    const escaped = virtual.replace(/\\/g, '\\\\');
    expect(workspace.mapCommand('ls "' + escaped + '\\\\目录 空格\\\\a.txt"'))
      .toBe('ls "' + real + '/目录 空格/a.txt"');
    expect(workspace.mapCommand('cd ' + escaped + '\\\\src && ls')).toBe("cd '" + real + "'/src && ls");
    expect(workspace.mapCommand("cat '" + escaped + "\\\\src'")).toBe("cat '" + real + "/src'");
    expect(workspace.mapCommand('printf "%s" "' + escaped + '\\\\dir\\\\"'))
      .toBe('printf "%s" "' + real + '/dir\\\\"');
    const local = process.platform === 'win32'
      ? project.replace(/\\/g, '\\\\') + '\\\\src\\\\a.txt'
      : project + '/src/a.txt';
    expect(workspace.mapTextFromAgent('见 "' + escaped + '\\\\src\\\\a.txt"')).toBe('见 "' + local + '"');
    await executor.close();
  });

  it('does not treat the leading backslashes of a network share path as an escaped separator', () => {
    const aliases = [{ from: '//server/share/project', to: 'C:\\Agent\\workspace' }];
    expect(projectPathText('cat \\\\server\\share\\project\\file', aliases)).toBe('cat C:\\Agent\\workspace\\file');
    expect(projectPathText('cat \\\\server\\share\\project\\file', aliases, 'text', undefined, { escapedSeparators: true }))
      .toBe('cat C:\\Agent\\workspace\\file');
  });

  it.skipIf(process.platform === 'win32')('keeps Windows paths in local output intact when the task computer uses POSIX paths', () => {
    const mirror = 'C:\\Users\\XD\\AppData\\Roaming\\Cindy\\remote-agent\\workspaces\\c\\s\\fs';
    const shadow = mirror + '\\workspace\\p\\p';
    const workspace = new ExecutorWorkspace({
      workingDir: '/Users/xw/heartopia',
      aliases: [
        { from: shadow, to: '/Users/xw/heartopia' },
        { from: mirror + '\\workspace\\p', to: '/Users/xw' },
        { from: mirror + '\\workspace', to: '/Users' },
      ],
    });
    workspace.setVirtualRoot(mirror);
    const error = 'ls: C:\\Users\\XD\\AppData\\Roaming\\Cindy\\x: No such file or directory';
    expect(workspace.mapTextForAgent(error)).toBe(error);
    expect(workspace.mapTextForAgent('cat C:/Users/XD/notes.txt')).toBe('cat C:/Users/XD/notes.txt');
    expect(workspace.mapTextForAgent('ls /Users/xw/heartopia/src')).toBe('ls ' + shadow + '\\src');
  });

  it.each([
    '$file', '$' + '{file}', '$(printf "%s" "$file")', String.fromCharCode(96) + 'printf "%s" "$file"' + String.fromCharCode(96), '\\$file', '\\"quoted\\"', '*.txt',
  ])('preserves Bash syntax in a quoted POSIX path suffix: %s', (expression) => {
    const { project, workspace } = setup('/Users/agent/workspace');
    const real = project.replace(/\\/g, '/');
    const suffix = '/目录 空格/' + expression;
    expect(workspace.mapCommand('cat "/Users/agent/workspace' + suffix + '"'))
      .toBe('cat "' + real + suffix + '"');
  });

  it('preserves unquoted Bash expansions and quoted cmd variables after the mapped prefix', () => {
    const { project, workspace } = setup('/Users/agent/workspace');
    const real = project.replace(/\\/g, '/');
    expect(workspace.mapCommand('cat /Users/agent/workspace/$file/*.txt'))
      .toBe("cat '" + real + "'/$file/*.txt");
    expect(workspace.mapCommand('cat "/Users/agent/workspace/目录 空格/%file%"', 'cmd'))
      .toBe('cat "' + real + '/目录 空格/%file%"');
  });

  it('maps the Windows literal path before a Bash expansion without rewriting substitution contents', () => {
    const virtual = 'C:\\Agent\\workspace';
    const { project, workspace } = setup(virtual);
    const expression = '$(printf "\\\\n%s" "$file")';
    const command = 'cat "' + path.win32.join(virtual, '目录 空格') + '/' + expression + '"';
    expect(workspace.mapCommand(command))
      .toBe('cat "' + project.replace(/\\/g, '/') + '/目录 空格/' + expression + '"');
  });

  it.each(['\\"; printf UNEXPECTED; #', '\\\\\\"; printf UNEXPECTED; #', '\\$file', '\\' + String.fromCharCode(96) + 'literal'])('preserves shell escapes after a spaced Windows path: %s', (suffix) => {
    const virtual = 'C:\\Agent\\workspace';
    const { project, workspace } = setup(virtual);
    const command = 'printf \'%s\\n\' "' + virtual + '\\dir space\\safe' + suffix + '"';
    expect(workspace.mapCommand(command))
      .toBe('printf \'%s\\n\' "' + project.replace(/\\/g, '/') + '/dir space/safe' + suffix + '"');
  });

  it.skipIf(resolveExecutorShell().dialect !== 'bash')('keeps escaped command-looking text in one Bash argument after mapping', async () => {
    const virtual = 'C:\\Agent\\workspace';
    const { project, workspace } = setup(virtual);
    const command = 'printf \'<%s>\\n\' "' + virtual + '\\dir space\\safe\\"; printf UNEXPECTED; #"';
    const result = await runOnce(command + '\n' + workspace.mapCommand(command), { cwd: project });
    expect(result.exitCode).toBe(0);
    expect(result.output.toString('utf8'))
      .toBe('<' + virtual + '\\dir space\\safe"; printf UNEXPECTED; #>\n'
        + '<' + project.replace(/\\/g, '/') + '/dir space/safe"; printf UNEXPECTED; #>\n');
  });

  it.each([
    { from: '/real/project', to: 'C:\\Agent\\workspace', source: path.posix, target: path.win32 },
    { from: 'C:\\Agent\\workspace', to: '/real/project', source: path.win32, target: path.posix },
  ])('maps each path token from $from without changing surrounding text', ({ from, to, source, target }) => {
    const aliases = [{ from, to }];
    const first = source.join(from, 'README.md');
    const second = source.join(from, 'src', 'b.ts');
    const mappedFirst = target.join(to, 'README.md');
    const mappedSecond = target.join(to, 'src', 'b.ts');
    expect(projectPathText(first + ' ' + second, aliases)).toBe(mappedFirst + ' ' + mappedSecond);
    expect(projectPathText(first + ' links to /api/v1 and C:\\other\\file.txt', aliases))
      .toBe(mappedFirst + ' links to /api/v1 and C:\\other\\file.txt');
    const document = JSON.stringify({ text: first + ' links to /api/v1', path: source.join(from, '目录 空格', 'a.ts') });
    expect(projectPathText(document, aliases)).toBe(JSON.stringify({ text: mappedFirst + ' links to /api/v1', path: target.join(to, '目录 空格', 'a.ts') }));
  });

  it.each(['/home/agent/workspace', 'C:\\Agent\\workspace'])('maps text file bytes token by token on input and output at %s', (virtual) => {
    const { project, workspace } = setup(virtual);
    const native = virtual.startsWith('C:') ? path.win32 : path.posix;
    const input = Buffer.from(native.join(virtual, 'a.ts') + ' ' + native.join(virtual, 'src', 'b.ts') + ' links to /api/v1');
    const real = Buffer.from(written(path.join(project, 'a.ts'), virtual) + ' ' + written(path.join(project, 'src', 'b.ts'), virtual) + ' links to /api/v1');
    expect(workspace.mapInputFromAgent(input)).toEqual(real);
    expect(workspace.mapOutputForAgent(real)).toEqual(input);
    const quoted = 'The docs say "' + native.join(virtual, 'README.md') + ' links to /api/v1"';
    expect(workspace.mapInputFromAgent(Buffer.from(quoted)))
      .toEqual(Buffer.from('The docs say "' + written(path.join(project, 'README.md'), virtual) + ' links to /api/v1"'));
  });

  it.each([
    { from: '/home/agent/workspace', to: 'C:\\real\\project', source: path.posix, target: path.win32 },
    { from: 'C:\\Agent\\workspace', to: '/real/project', source: path.win32, target: path.posix },
  ])('keeps prose in JSON scalars and untyped arrays from $from', ({ from, to, source, target }) => {
    const document = (directory: string, native: typeof path.win32) => {
      const first = native.join(directory, 'README.md');
      return [first + ' links to /api/v1', first + ' relative/input.txt', first + ' ' + native.join(directory, 'src', 'a.ts')];
    };
    const original = document(from, source);
    const expected = document(to, target);
    const aliases = [{ from, to }];
    for (let index = 0; index < original.length; index += 1) {
      expect(projectPathText(JSON.stringify(original[index]), aliases)).toBe(JSON.stringify(expected[index]));
    }
    expect(projectPathText(JSON.stringify([original, { text: original[0] }, JSON.stringify(original)]), aliases))
      .toBe(JSON.stringify([expected, { text: expected[0] }, JSON.stringify(expected)]));
  });

  it.each(['/home/agent/workspace', 'C:\\Agent\\workspace'])('writes and reads JSON prose without changing non-path bytes at %s', async (virtual) => {
    const { project, executor } = setup(virtual);
    const native = virtual.startsWith('C:') ? path.win32 : path.posix;
    const prose = native.join(virtual, 'README.md') + ' links to /api/v1 and relative/input.txt';
    const localProse = written(path.join(project, 'README.md'), virtual) + ' links to /api/v1 and relative/input.txt';
    const documents = (value: string) => [
      JSON.stringify(value),
      '[\r\n  ' + JSON.stringify(value) + ', [' + JSON.stringify(value) + '], 1.00e0, "\\u4e2d"\r\n]\r\n',
      JSON.stringify(JSON.stringify([value])),
    ];
    const input = documents(prose);
    const expected = documents(localProse);
    try {
      for (let index = 0; index < input.length; index += 1) {
        const file = native.join(virtual, 'prose-' + index + '.json');
        await executor.handle('fs.write', { path: file, data: Buffer.from(input[index]).toString('base64') });
        expect(fs.readFileSync(path.join(project, 'prose-' + index + '.json'), 'utf8')).toBe(expected[index]);
        const read = await executor.handle('fs.read', { path: file }) as { data: string };
        expect(Buffer.from(read.data, 'base64').toString('utf8')).toBe(input[index]);
      }
    } finally {
      await executor.close();
    }
  });

  it('escapes regex metacharacters and backslash path separators without matching other prefixes', () => {
    const from = 'C:\\Agent\\project[1].(data)$';
    const text = path.win32.join(from, 'src', 'a.ts') + ' C:\\Agent\\project1xdata\\src\\b.ts';
    expect(projectPathText(text, [{ from, to: '/real/project' }]))
      .toBe('/real/project/src/a.ts C:\\Agent\\project1xdata\\src\\b.ts');
    expect(projectPathText('"/REAL/project/a.ts"', [{ from: '/real/project', to: '/virtual/project' }], 'path'))
      .toBe('"/REAL/project/a.ts"');
  });

  it.each([
    { from: '/home/agent/workspace', to: 'C:\\real\\project', source: path.posix, target: path.win32 },
    { from: 'C:\\Agent\\workspace', to: '/real/project', source: path.win32, target: path.posix },
  ])('projects JSON scalar paths and inherited path arrays from $from', ({ from, to, source, target }) => {
    const originalPath = source.join(from, '目录 空格', 'a.txt');
    const mappedPath = target.join(to, '目录 空格', 'a.txt');
    const aliases = [{ from, to }];
    const isCompletePath = (mapped: string) => mapped === mappedPath;
    expect(projectPathText(JSON.stringify(originalPath), aliases, 'text', isCompletePath)).toBe(JSON.stringify(mappedPath));
    expect(projectPathText(JSON.stringify([originalPath, [originalPath]]), aliases, 'text', isCompletePath)).toBe(JSON.stringify([mappedPath, [mappedPath]]));
    const prose = source.join(from, 'README.md') + ' links to /api/v1';
    const mappedProse = target.join(to, 'README.md') + ' links to /api/v1';
    const original = { paths: [originalPath, [originalPath]], nested: { file_paths: [originalPath] }, text: prose, messages: [prose] };
    const mapped = { paths: [mappedPath, [mappedPath]], nested: { file_paths: [mappedPath] }, text: mappedProse, messages: [mappedProse] };
    expect(projectPathText(JSON.stringify(original), aliases)).toBe(JSON.stringify(mapped));
  });

  it.each(['/home/agent/workspace', 'C:\\Agent\\workspace'])('round-trips confirmed JSON paths and keeps future paths in explicit fields at %s', (virtual) => {
    const { project, workspace } = setup(virtual);
    const native = virtual.startsWith('C:') ? path.win32 : path.posix;
    const local = path.join(project, '目录 空格', 'a.txt');
    fs.mkdirSync(path.dirname(local));
    fs.writeFileSync(local, 'existing file');
    const remote = native.join(virtual, '目录 空格', 'a.txt');
    const localFuture = path.join(project, '尚未 创建', 'future.txt');
    const remoteFuture = native.join(virtual, '尚未 创建', 'future.txt');
    const values = (file: string, directory: string, future: string) => [
      file, [file, [directory]], { paths: [future, [future]], nested: { file_paths: [future] } },
    ];
    const input = values(remote, native.dirname(remote), remoteFuture);
    const expected = values(written(local, virtual), written(path.dirname(local), virtual), written(localFuture, virtual));
    expect(fs.existsSync(localFuture)).toBe(false);
    for (let index = 0; index < input.length; index += 1) {
      const remoteBytes = Buffer.from(JSON.stringify(input[index]));
      const localBytes = Buffer.from(JSON.stringify(expected[index]));
      expect(workspace.mapInputFromAgent(remoteBytes)).toEqual(localBytes);
      expect(workspace.mapOutputForAgent(localBytes)).toEqual(remoteBytes);
    }
  });

  it.each([
    { from: '/home/agent/workspace', to: 'C:\\real\\project', source: path.posix, target: path.win32 },
    { from: 'C:\\Agent\\workspace', to: '/real/project', source: path.win32, target: path.posix },
  ])('preserves quoted prose and maps every embedded path token from $from', ({ from, to, source, target }) => {
    const first = source.join(from, 'README.md');
    const second = source.join(from, 'src', 'a.ts');
    const original = 'The docs say "' + first + ' links to /api/v1 and ' + second + '"';
    const mapped = 'The docs say "' + target.join(to, 'README.md') + ' links to /api/v1 and ' + target.join(to, 'src', 'a.ts') + '"';
    expect(projectPathText(original, [{ from, to }])).toBe(mapped);
    expect(projectPathText(JSON.stringify([original]), [{ from, to }])).toBe(JSON.stringify([mapped]));
  });

  it.each(['/home/agent/workspace', 'C:\\Agent\\workspace'])('treats script fields as source unless they are existing complete paths at %s', (virtual) => {
    const { project, workspace } = setup(virtual);
    const native = virtual.startsWith('C:') ? path.win32 : path.posix;
    const existing = path.join(project, '目录 空格', 'run.js');
    fs.mkdirSync(path.dirname(existing), { recursive: true });
    fs.writeFileSync(existing, 'console.log(1);');
    const existingVirtual = native.join(virtual, '目录 空格', 'run.js');
    const source = JSON.stringify({ script: native.join(virtual, 'run.js') + ' --url /api/v1' });
    const sourceExpected = JSON.stringify({ script: written(path.join(project, 'run.js'), virtual) + ' --url /api/v1' });
    expect(workspace.mapInputFromAgent(Buffer.from(source))).toEqual(Buffer.from(sourceExpected));
    const pathValue = JSON.stringify({ script: existingVirtual });
    const pathExpected = JSON.stringify({ script: written(existing, virtual) });
    expect(workspace.mapInputFromAgent(Buffer.from(pathValue))).toEqual(Buffer.from(pathExpected));
    expect(workspace.mapOutputForAgent(Buffer.from(pathExpected))).toEqual(Buffer.from(pathValue));
  });

  it.each(['/home/agent/bin', 'C:\\Agent\\bin'])('maps executable aliases without shell quoting from %s', (virtual) => {
    const programs = path.join(root, "Program Files 100% O'Brien");
    const workspace = new ExecutorWorkspace({ workingDir: root, aliases: [{ from: virtual, to: programs }] });
    const native = virtual.startsWith('C:') ? path.win32 : path.posix;
    const params = mapExecServerParams({
      argv: [native.join(virtual, 'tool.exe'), '--version'],
      cwd: pathToFileURL(root).href,
    }, workspace, 'process/start');
    expect(params).toEqual({
      argv: [path.join(programs, 'tool.exe'), '--version'],
      cwd: pathToFileURL(root).href,
    });
  });

  it('preserves native executable paths, PATH names, relative names and literal quote characters', () => {
    const workspace = new ExecutorWorkspace({
      workingDir: root,
      aliases: [{ from: '/agent/bin', to: path.join(root, 'Program Files') }],
    });
    for (const executable of ['pwsh', path.join(root, 'Program Files', 'pwsh.exe'), './tool', '"/agent/bin/pwsh.exe"']) {
      expect(mapExecServerParams({ argv: [executable] }, workspace, 'process/start')).toEqual({ argv: [executable] });
    }
  });

  it('maps Codex request paths and commands before permission checks and projects text file bytes', async () => {
    const { workspace, project, executor } = setup('/Users/agent/workspace');
    const params = mapExecServerParams({ path: 'file:///Users/agent/workspace/a.txt', dataBase64: Buffer.from(project).toString('base64') }, workspace);
    expect(params).toEqual({ path: pathToFileURL(path.join(project, 'a.txt')).href, dataBase64: Buffer.from(project).toString('base64') });
    expect(execServerActions('fs/writeFile', params, project)).toEqual([{ kind: 'write', path: path.join(project, 'a.txt') }]);
    const result = await mapExecServerResult({ result: { cwd: pathToFileURL(project).href } }, workspace);
    expect(JSON.stringify(result)).toContain('file:///Users/agent/workspace');
    const output = await mapExecServerResult({ method: 'process/output', params: { chunk: Buffer.from(project).toString('base64') } }, workspace) as any;
    expect(Buffer.from(output.params.chunk, 'base64').toString()).toBe('/Users/agent/workspace');
    const fileData = { result: { dataBase64: Buffer.from(project).toString('base64') } };
    expect(Buffer.from((await mapExecServerResult(fileData, workspace) as any).result.dataBase64, 'base64').toString()).toBe(project);
    await executor.close();
  });

  it('shares asynchronous canonical paths across one reply and refreshes them for the next reply', async () => {
    vi.stubEnv('PATH', '');
    const project = path.join(root, 'project');
    fs.mkdirSync(project);
    const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: '/agent/workspace', to: project }] });
    workspace.setVirtualRoot('/agent');
    const native = vi.spyOn(fs.realpathSync, 'native');
    const realpath = vi.spyOn(fs.promises, 'realpath');
    try {
      const first = await mapExecServerResult({ result: { path: project } }, workspace);
      expect(first).toEqual({ result: { path: '/agent/workspace' } });
      expect(native).not.toHaveBeenCalled();
      const reads = realpath.mock.calls.length;
      expect(reads).toBeGreaterThan(0);
      realpath.mockClear();
      const fields = { a: project, b: project, nested: [project, project] };
      expect(await mapExecServerResult({ result: fields }, workspace)).toEqual({
        result: { a: '/agent/workspace', b: '/agent/workspace', nested: ['/agent/workspace', '/agent/workspace'] },
      });
      expect(realpath).toHaveBeenCalledTimes(reads);
      expect(native).not.toHaveBeenCalled();
    } finally {
      native.mockRestore();
      realpath.mockRestore();
      vi.unstubAllEnvs();
    }
  });

  it('refreshes a retargeted directory link and resolves newly announced environment directories asynchronously', async ({ skip }) => {
    vi.stubEnv('PATH', '');
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const link = path.join(root, 'link');
    fs.mkdirSync(first);
    fs.mkdirSync(second);
    try {
      try { fs.symlinkSync(first, link, process.platform === 'win32' ? 'junction' : 'dir'); }
      catch { return skip(); }
      const workspace = new ExecutorWorkspace({ workingDir: root, aliases: [{ from: '/agent/workspace', to: link }] });
      workspace.setVirtualRoot('/agent');
      expect(await mapExecServerResult({ result: first }, workspace)).toEqual({ result: '/agent/workspace' });
      fs.unlinkSync(link);
      fs.symlinkSync(second, link, process.platform === 'win32' ? 'junction' : 'dir');
      const native = vi.spyOn(fs.realpathSync, 'native');
      try {
        expect(await mapExecServerResult({ result: { text: second, path: pathToFileURL(second).href } }, workspace))
          .toEqual({ result: { text: '/agent/workspace', path: 'file:///agent/workspace' } });
        const temp = path.join(root, 'announced temp');
        fs.mkdirSync(temp);
        const value = await mapExecServerResult({ result: { environmentInfo: { tempDir: pathToFileURL(temp).href } } }, workspace) as {
          result: { environmentInfo: { tempDir: string } };
        };
        expect(value.result.environmentInfo.tempDir).toMatch(/^file:\/\/\/agent\/additional\/runtime-/);
        expect(native).not.toHaveBeenCalled();
      } finally {
        native.mockRestore();
      }
    } finally {
      vi.unstubAllEnvs();
    }
  });

  it.skipIf(process.platform === 'win32')('maps Codex sandbox permissions from a Windows agent and drops paths that only exist on the agent computer', () => {
    const project = path.join(root, 'real project');
    const temp = path.join(root, 'temp');
    fs.mkdirSync(project);
    fs.mkdirSync(temp);
    const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [
      { from: 'C:\\Agent\\mirror\\workspace', to: project },
      { from: 'C:\\Agent\\mirror\\tmp', to: temp },
    ] });
    workspace.setVirtualRoot('C:\\Agent\\mirror');
    const local = (target: string) => pathToFileURL(target).href;
    const sandbox = {
      permissions: { type: 'managed', network: 'restricted', file_system: { type: 'restricted', entries: [
        { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
        { path: { type: 'path', path: 'file:///C:/Agent/mirror/workspace' }, access: 'write' },
        { path: { type: 'path', path: 'file:///c:/agent/mirror/workspace/.git' }, access: 'read' },
        { path: { type: 'glob_pattern', pattern: 'C:\\Agent\\mirror\\workspace\\**\\*.env' }, access: 'deny' },
        { path: { type: 'glob_pattern', pattern: '**/*.pem' }, access: 'deny' },
        { path: { type: 'path', path: 'file:///C:/Agent/codex-home/memories' }, access: 'write' },
        { path: { type: 'glob_pattern', pattern: 'C:\\Agent\\codex-home\\**' }, access: 'write' },
        { path: { type: 'path', path: 'file:///C:/Agent/secrets' }, access: 'deny' },
        { path: { type: 'path', path: 'file://server/share/secret' }, access: 'deny' },
        { path: { type: 'glob_pattern', pattern: '\\\\server\\share\\**' }, access: 'deny' },
      ] } },
      cwd: 'file:///C:/Agent/mirror/workspace',
      policyContext: { cwd: 'file:///C:/Agent/mirror/workspace', workspaceRoots: ['file:///C:/Agent/mirror/workspace', 'file:///C:/Agent/other'] },
      userHomeDir: 'file:///C:/Agent/home',
      temporaryDirectories: ['file:///C:/Agent/mirror/tmp', 'file:///C:/Agent/AppTemp'],
      windowsSandboxLevel: 'disabled',
    };
    const params = mapExecServerParams({ argv: ['/bin/zsh', '-lc', 'true'], cwd: 'file:///C:/Agent/mirror/workspace', sandbox }, workspace, 'process/start') as MappedSandboxRequest;
    expect(params.cwd).toBe(local(project));
    expect(params.sandbox).toEqual({
      permissions: { type: 'managed', network: 'restricted', file_system: { type: 'restricted', entries: [
        { path: { type: 'special', value: { kind: 'root' } }, access: 'read' },
        { path: { type: 'path', path: local(project) }, access: 'write' },
        { path: { type: 'path', path: local(path.join(project, '.git')) }, access: 'read' },
        { path: { type: 'glob_pattern', pattern: project + '/**/*.env' }, access: 'deny' },
        { path: { type: 'glob_pattern', pattern: '**/*.pem' }, access: 'deny' },
        { path: { type: 'glob_pattern', pattern: '\\\\server\\share\\**' }, access: 'deny' },
      ] } },
      cwd: local(project),
      policyContext: { cwd: local(project), workspaceRoots: [local(project)] },
      userHomeDir: local(os.homedir()),
      temporaryDirectories: [local(temp)],
      windowsSandboxLevel: 'disabled',
    });
    const read = mapExecServerParams({ path: 'file:///C:/Agent/mirror/workspace/a.txt', sandbox }, workspace, 'fs/readFile') as MappedSandboxRequest;
    expect(read.sandbox).toEqual(params.sandbox);
  });

  it('keeps glob characters in the local directory name literal when mapping absolute sandbox globs', () => {
    const project = path.join(root, 'project[1]{a}');
    fs.mkdirSync(project);
    const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: 'C:\\Agent\\mirror\\workspace', to: project }] });
    workspace.setVirtualRoot('C:\\Agent\\mirror');
    const literal = path.join(root, 'project[[]1[]][{]a[}]');
    expect(workspace.localGlobFromAgent('C:\\Agent\\mirror\\workspace\\**\\*.env')).toBe(literal + '/**/*.env');
    expect(workspace.localGlobFromAgent('C:\\Agent\\mirror\\workspace')).toBe(literal);
    expect(workspace.localGlobFromAgent('C:\\Agent\\other\\**')).toBeNull();
    const posix = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: '/home/agent/workspace', to: project }] });
    expect(posix.localGlobFromAgent('/home/agent/workspace/\\*.lock')).toBe(literal + '/\\*.lock');
  });

  it.skipIf(process.platform === 'win32')('escapes a backslash in a POSIX local directory name when mapping absolute sandbox globs', () => {
    const project = path.join(root, 'project\\name');
    fs.mkdirSync(project);
    const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: 'C:\\Agent\\mirror\\workspace', to: project }] });
    expect(workspace.localGlobFromAgent('C:\\Agent\\mirror\\workspace\\**\\*.env')).toBe(root + '/project\\\\name/**/*.env');
  });

  it('maps Codex sandbox permissions from a POSIX agent and keeps deny rules that are valid on this computer', async () => {
    const { workspace, project, executor } = setup('/home/agent/workspace');
    const sandbox = {
      permissions: { type: 'managed', network: 'restricted', file_system: { type: 'restricted', entries: [
        { path: { type: 'path', path: 'file:///home/agent/workspace' }, access: 'write' },
        { path: { type: 'path', path: 'file:///home/agent/.codex/memories' }, access: 'write' },
        { path: { type: 'path', path: 'file:///home/agent/.ssh' }, access: 'deny' },
        { path: { type: 'path', path: 'file:///C:/secret' }, access: 'deny' },
        { path: { type: 'glob_pattern', pattern: '\\*.pem' }, access: 'deny' },
        { path: { type: 'glob_pattern', pattern: 'a:*.pem' }, access: 'deny' },
        { path: { type: 'glob_pattern', pattern: 'a:*.cache' }, access: 'write' },
        { path: { type: 'glob_pattern', pattern: '/home/agent/.codex/**' }, access: 'write' },
        { path: { type: 'glob_pattern', pattern: '/home/agent/.aws/**' }, access: 'deny' },
      ] } },
      cwd: 'file:///home/agent/workspace',
      userHomeDir: 'file:///home/agent',
      windowsSandboxLevel: 'disabled',
    };
    const params = mapExecServerParams({ path: 'file:///home/agent/workspace/a.txt', sandbox }, workspace, 'fs/readFile') as MappedSandboxRequest;
    expect(params.sandbox.permissions.file_system.entries).toEqual([
      { path: { type: 'path', path: pathToFileURL(project).href }, access: 'write' },
      ...(process.platform === 'win32' ? [] : [
        { path: { type: 'path', path: 'file:///home/agent/.ssh' }, access: 'deny' },
        { path: { type: 'path', path: 'file:///C:/secret' }, access: 'deny' },
      ]),
      { path: { type: 'glob_pattern', pattern: '\\*.pem' }, access: 'deny' },
      { path: { type: 'glob_pattern', pattern: 'a:*.pem' }, access: 'deny' },
      { path: { type: 'glob_pattern', pattern: 'a:*.cache' }, access: 'write' },
      { path: { type: 'glob_pattern', pattern: '/home/agent/.aws/**' }, access: 'deny' },
    ]);
    expect(params.sandbox.cwd).toBe(pathToFileURL(project).href);
    expect(params.sandbox.userHomeDir).toBe(pathToFileURL(os.homedir()).href);
    expect(params.sandbox.windowsSandboxLevel).toBe(process.platform === 'win32' ? 'restricted-token' : 'disabled');
    const explicit = mapExecServerParams({ sandbox: { ...sandbox, windowsSandboxLevel: 'mxc' } }, workspace) as MappedSandboxRequest;
    expect(explicit.sandbox.windowsSandboxLevel).toBe('mxc');
    const unrestricted = mapExecServerParams({ sandbox: { ...sandbox, permissions: { type: 'unrestricted' } } }, workspace) as { sandbox: { windowsSandboxLevel?: unknown } };
    expect(unrestricted).toMatchObject({ sandbox: { permissions: { type: 'unrestricted' } } });
    expect(unrestricted.sandbox.windowsSandboxLevel).toBe('disabled');
    const plain = new ExecutorWorkspace({ workingDir: project });
    expect((mapExecServerParams({ sandbox }, plain) as MappedSandboxRequest).sandbox).toBe(sandbox);
    await executor.close();
  });

  it('projects Cindy MCP paths and JSON/SSE results while preserving opaque content arguments', async () => {
    const { workspace, project, executor } = setup('/Users/agent/workspace');
    let received: any;
    for (const sse of [false, true]) {
      const router = createReverseHttpRouter({
        executor,
        mcpTarget: () => ({ url: 'http://unused', headers: {} }),
        fetch: async (_url, options) => {
          received = JSON.parse(Buffer.from(options!.body as Uint8Array).toString());
          const result = { result: { content: [{ type: 'text', text: 'File: ' + path.join(project, 'a.txt') }], file: pathToFileURL(path.join(project, 'a.txt')).href } };
          return new Response(sse ? 'data: ' + JSON.stringify(result) + '\n\n' : JSON.stringify(result), {
            headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' },
          });
        },
      });
      const reply = await router({ method: 'POST', path: '/mcp/cindy_helper', headers: [], body: Buffer.from(JSON.stringify({
        method: 'tools/call', params: { name: 'file_tool', arguments: {
          path: '/Users/agent/workspace/a.txt', content: '/Users/agent/workspace', encoding: 'opaque',
        } },
      })).toString('base64') });
      expect(received.params.arguments.path).toBe(path.join(project, 'a.txt'));
      expect(received.params.arguments.content).toBe('/Users/agent/workspace');
      expect(reply.type).toBe('http');
      if (reply.type === 'http') {
        const body = Buffer.from(reply.body!, 'base64').toString();
        expect(body).toContain('/Users/agent/workspace/a.txt');
        expect(body).toContain('file:///Users/agent/workspace/a.txt');
        expect(body).not.toContain(project.replace(/\\/g, '\\\\'));
      }
    }
    await executor.close();
  });

  it.each([false, true])('changes only paths in the text of forwarded MCP requests and results (SSE=%s)', async (sse) => {
    const virtual = '/Users/agent/workspace';
    const { project, executor } = setup(virtual);
    const real = path.join(project, 'a.txt');
    const request = (file: string) => `{ "id": 9007199254740993, "method": "tools/call", "params": { "name": "edit", "arguments": { "path": ${JSON.stringify(file)}, "record_id": 9007199254740993, "ratio": 1.0 } } }`;
    const result = (file: string) => `{ "id": 9007199254740993, "result": { "path": ${JSON.stringify(file)}, "path": ${JSON.stringify(file)}, "__proto__": { "path": ${JSON.stringify(file)} }, "size": 1e400, "zero": -0, "ratio": 0.12345678901234567890 } }`;
    const reply = (file: string) => (sse ? `event: message\ndata: ${result(file)}\n\n` : result(file));
    let received = '';
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        received = Buffer.from(options!.body as Uint8Array).toString();
        return new Response(reply(real), { headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' } });
      },
    });
    try {
      const response = await router({
        method: 'POST', path: '/mcp/files', headers: [], body: Buffer.from(request(`${virtual}/a.txt`)).toString('base64'),
      });
      expect(received).toBe(request(real));
      expect(response.type === 'http' && Buffer.from(response.body!, 'base64').toString()).toBe(reply(`${virtual}/a.txt`));
    } finally {
      await executor.close();
    }
  });

  it('forwards exactly the read-only request that was checked', async () => {
    const workspace = new ExecutorWorkspace({ workingDir: root });
    const executor = new RemoteExecutor({
      workspace, gate: new ExecutorGate(workspace, 'readonly'), rgPath: 'unused', imProjectQuery: { requested: false },
    });
    const received: string[] = [];
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        received.push(Buffer.from(options!.body as Uint8Array).toString());
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      },
    });
    const send = (body: string) => router({ method: 'POST', path: '/mcp/cindy', headers: [], body: Buffer.from(body).toString('base64') });
    const call = (members: string) => `{ "id": 9007199254740993, "method": "tools/call", "params": { "name": "ghost_call", "arguments": {${members} "ghost_id": "cindy-github", "tool": "call_tool", "args": { "name": "get_pull_request", "args": { "owner": "o", "repo": "r", "pull_number": 1.0 } } } } }`;
    try {
      expect(await send(call(''))).toMatchObject({ status: 200 });
      expect(received).toEqual([call('"namespace":null,')]);
      expect(await send(call(' "tool": "other",'))).toMatchObject({ status: 403 });
      expect(received).toHaveLength(1);
    } finally {
      await executor.close();
    }
  });

  it('filters forwarded MCP tools/call to the project-query whitelist in hard read-only mode', async () => {
    const project = path.join(root, 'real project');
    fs.mkdirSync(project);
    const workspace = new ExecutorWorkspace({ workingDir: project });
    const executor = new RemoteExecutor({
      workspace, gate: new ExecutorGate(workspace, 'readonly'), rgPath: 'unused',
      imProjectQuery: { requested: false },
    });
    const received: Array<Record<string, any>> = [];
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        received.push(JSON.parse(Buffer.from(options!.body as Uint8Array).toString()));
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { ok: true } }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    const rpc = (method: string, params: Record<string, unknown>) => router({
      method: 'POST', path: '/mcp/cindy', headers: [],
      body: Buffer.from(JSON.stringify({ jsonrpc: '2.0', id: 1, method, params })).toString('base64'),
    });
    try {
      const allowed = await rpc('tools/call', {
        name: 'ghost_call',
        arguments: {
          ghost_id: 'cindy-github', tool: 'call_tool',
          args: { name: 'get_pull_request', args: { owner: 'o', repo: 'r', pull_number: 1 } },
        },
      });
      expect(allowed).toMatchObject({ type: 'http', status: 200 });
      expect(received.at(-1)?.params.arguments.namespace).toBeNull();

      const listed = await rpc('tools/list', {});
      expect(listed).toMatchObject({ type: 'http', status: 200 });

      const forwarded = received.length;
      const denied = await rpc('tools/call', {
        name: 'ghost_call',
        arguments: {
          ghost_id: 'cindy-github', namespace: null, tool: 'call_tool',
          args: { name: 'create_pull_request', args: { owner: 'o', repo: 'r', title: 'x' } },
        },
      });
      expect(denied).toMatchObject({ type: 'http', status: 403 });
      expect(received).toHaveLength(forwarded);

      const deniedServer = await router({
        method: 'POST', path: '/mcp/cindy_helper', headers: [],
        body: Buffer.from(JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call',
          params: { name: 'file_tool', arguments: { path: 'x' } },
        })).toString('base64'),
      });
      expect(deniedServer).toMatchObject({ type: 'http', status: 403 });
      expect(received).toHaveLength(forwarded);
    } finally {
      await executor.close();
    }
  });

  it.each([
    { virtual: '/home/agent/workspace', sse: false, serialized: false },
    { virtual: 'C:\\Agent\\workspace', sse: true, serialized: true },
  ])('stores plugin text with real paths through nested args at $virtual', async ({ virtual, sse, serialized }) => {
    const { workspace, project, executor, gate } = setup(virtual);
    const api = virtual.startsWith('C:') ? path.win32 : path.posix;
    const file = path.join(project, 'report.txt');
    const virtualFile = api.join(virtual, 'report.txt');
    const localFile = written(file, virtual);
    const url = 'https://example.test/view?reference=(' + virtual.replace(/\\/g, '/') + '/report.txt)';
    const unchanged = '中文 /api/v1 relative/input.txt ' + url;
    const source = 'const file = ' + JSON.stringify(virtualFile) + '; const api = "/api/v1";';
    const localSource = 'const file = ' + JSON.stringify(localFile) + '; const api = "/api/v1";';
    const nested = (target: string) => '{ "content": ' + JSON.stringify(JSON.stringify({ text: 'See ' + target })) + ', "n": 1.00 }';
    const payload = {
      message: 'Edit ' + virtualFile,
      commit_message: 'Update ' + virtualFile,
      body: 'At ' + virtualFile + ' ' + unchanged,
      description: 'At ' + virtualFile,
      text: ['See ' + virtualFile],
      opaque: virtualFile,
      token: virtualFile,
      file_update: {
        content: 'aGVsbG8=', encoding: 'base64', commit_message: 'Update ' + virtualFile, message: 'See ' + virtualFile,
      },
      actions: [
        { file_path: virtualFile, content: source, encoding: 'text' },
        { content: nested(virtualFile) },
        { content: Buffer.from(virtualFile).toString('base64'), encoding: 'base64' },
        { content: virtualFile, encoding: 'opaque' },
        { content: '\0' + virtualFile },
        { content: JSON.stringify({ text: '\0' + virtualFile }) },
        { content: JSON.stringify({ content: JSON.stringify([{ content: virtualFile, encoding: 'opaque' }]) }) },
        { content: 'Payload:\n' + JSON.stringify({ text: '\0' + virtualFile }) },
        { content: JSON.stringify({ text: 'See ' + virtualFile, nested: { content: virtualFile, encoding: 'base64' } }) },
      ],
    };
    let received: typeof payload | undefined;
    const stored = path.join(project, 'tool-request.json');
    const router = createReverseHttpRouter({
      executor, mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        const request = JSON.parse(Buffer.from(options!.body as Uint8Array).toString('utf8'));
        const wrapper = request.params.arguments.args;
        received = typeof wrapper.args === 'string' ? JSON.parse(wrapper.args) : wrapper.args;
        fs.writeFileSync(stored, JSON.stringify(received));
        const result = { result: { content: [{ type: 'text', text: JSON.stringify({ message: received!.message }) }] } };
        return new Response(sse ? 'data: ' + JSON.stringify(result) + '\n\n' : JSON.stringify(result), {
          headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' },
        });
      },
    });
    try {
      const reply = await router({ method: 'POST', path: '/mcp/cindy', headers: [], body: Buffer.from(JSON.stringify({
        method: 'tools/call', params: { name: 'ghost_call', arguments: {
          ghost_id: 'test-plugin', tool: 'call_tool', args: { name: 'create_commit', args: serialized ? JSON.stringify(payload) : payload },
        } },
      })).toString('base64') });
      const expected = {
        ...payload, message: 'Edit ' + localFile, commit_message: 'Update ' + localFile,
        body: 'At ' + localFile + ' ' + unchanged,
        description: 'At ' + localFile, text: ['See ' + localFile],
        file_update: { ...payload.file_update, commit_message: 'Update ' + localFile, message: 'See ' + localFile },
        actions: [
          { file_path: file, content: localSource, encoding: 'text' },
          { content: nested(localFile) },
          ...payload.actions.slice(2),
        ],
      };
      expect(received).toEqual(expected);
      expect(fs.readFileSync(stored)).toEqual(Buffer.from(JSON.stringify(expected)));
      if (reply.type !== 'http') throw new Error('expected MCP HTTP reply');
      const body = Buffer.from(reply.body!, 'base64').toString('utf8');
      const result = JSON.parse(sse ? body.split('\n')[0].slice(6) : body);
      expect(JSON.parse(result.result.content[0].text)).toEqual({ message: payload.message });
      const outside = workspace.virtualizeDirs([path.join(root, 'outside')])[0];
      expect(gate.authorize({ kind: 'write', path: workspace.resolve(outside) }).ok).toBe(false);
    } finally {
      await executor.close();
    }
  });

  it.each([
    { virtual: '/home/agent/workspace', sse: false },
    { virtual: '/home/agent/workspace', sse: true },
    { virtual: 'C:\\Agent\\workspace', sse: false },
    { virtual: 'C:\\Agent\\workspace', sse: true },
  ])('preserves structured MCP path fields and nested arrays at $virtual (SSE=$sse)', async ({ virtual, sse }) => {
    const { project, executor } = setup(virtual);
    const agentPath = virtual.startsWith('C:') ? path.win32 : path.posix;
    const realFile = path.join(project, '目录 空格', 'deep', 'report.txt');
    const virtualFile = agentPath.join(virtual, '目录 空格', 'deep', 'report.txt');
    const prose = path.join(project, 'README.md') + ' links to /api/v1 and relative/input.txt';
    const virtualProse = agentPath.join(virtual, 'README.md') + ' links to /api/v1 and relative/input.txt';
    const structuredContent = {
      path: realFile,
      paths: [realFile, [realFile], { path: realFile, text: prose }],
      nested: { file_path: realFile, filePath: realFile, working_dir: path.dirname(realFile) },
      text: prose,
      enabled: true, count: 1, optional: null,
    };
    const response = { jsonrpc: '2.0', id: 1, result: {
      structuredContent, content: [{ type: 'text', text: JSON.stringify({ path: realFile }) }, { type: 'text', text: prose }],
    } };
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async () => new Response(sse ? 'data: ' + JSON.stringify(response) + '\n\n' : JSON.stringify(response), {
        headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' },
      }),
    });
    try {
      const reply = await router({ method: 'POST', path: '/mcp/cindy_helper', headers: [], body: Buffer.from(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'path_probe', arguments: {} },
      })).toString('base64') });
      if (reply.type !== 'http') throw new Error('expected MCP HTTP reply');
      const body = Buffer.from(reply.body!, 'base64').toString();
      expect(JSON.parse(sse ? body.split('\n')[0].slice(6) : body)).toEqual({
        jsonrpc: '2.0', id: 1, result: {
          structuredContent: {
            ...structuredContent,
            path: virtualFile,
            paths: [virtualFile, [virtualFile], { path: virtualFile, text: virtualProse }],
            nested: { file_path: virtualFile, filePath: virtualFile, working_dir: agentPath.dirname(virtualFile) },
            text: virtualProse,
          },
          content: [{ type: 'text', text: JSON.stringify({ path: virtualFile }) }, { type: 'text', text: virtualProse }],
        },
      });
    } finally {
      await executor.close();
    }
  });

  it.each([
    { virtual: '/Users/agent/workspace', sse: false },
    { virtual: '/Users/agent/workspace', sse: true },
    { virtual: '/home/agent/workspace', sse: false },
    { virtual: '/home/agent/workspace', sse: true },
    { virtual: 'C:\\Agent\\workspace', sse: false },
    { virtual: 'C:\\Agent\\workspace', sse: true },
  ])('returns a usable current directory to the Agent at $virtual (SSE=$sse)', async ({ virtual, sse }) => {
    const { workspace, project, executor, gate } = setup(virtual);
    const context = { sessionId: 'local-task', agentKind: 'codex' as const, workingDir: project };
    const registry = new XdtHelperToolRegistry();
    registerGetCurrentSessionIdTool(registry, { getSessionContext: () => context });
    let receivedDirectory: string | undefined;
    registry.register({
      name: 'workspace_probe', category: 'cindy', description: 'Read the current directory on the task computer.',
      inputShape: { working_dir: z.string() },
      handler: async ({ working_dir }) => {
        receivedDirectory = working_dir;
        expect(gate.authorize({ kind: 'read', path: working_dir }).ok).toBe(true);
        return { content: [{ type: 'text', text: JSON.stringify({
          ok: fs.statSync(working_dir).isDirectory(), working_dir,
        }) }] };
      },
    });
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        const request = JSON.parse(Buffer.from(options!.body as Uint8Array).toString());
        const rawArgs = request.params.arguments.args;
        const args = typeof rawArgs === 'string' ? JSON.parse(rawArgs) : rawArgs;
        const result = await registry.call(request.params.arguments.name, args);
        const message = JSON.stringify({ jsonrpc: '2.0', id: request.id, result });
        return new Response(sse ? 'data: ' + message + '\n\n' : message, {
          headers: { 'content-type': sse ? 'text/event-stream' : 'application/json' },
        });
      },
    });
    const call = async (name: string, args: Record<string, unknown> | string) => {
      const reply = await router({ method: 'POST', path: '/mcp/cindy_helper', headers: [], body: Buffer.from(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call_tool', arguments: { name, args } },
      })).toString('base64') });
      if (reply.type !== 'http') throw new Error('expected MCP HTTP reply');
      const body = Buffer.from(reply.body!, 'base64').toString();
      const message = JSON.parse(sse ? body.split('\n')[0].slice(6) : body);
      expect(message.result.isError).not.toBe(true);
      return JSON.parse(message.result.content[0].text);
    };
    try {
      const current = await call('get_current_session_id', {});
      expect(current).toEqual({ ok: true, session_id: 'local-task', agent_kind: 'codex', working_dir: virtual });
      expect(await call('workspace_probe', { working_dir: current.working_dir })).toEqual({ ok: true, working_dir: virtual });
      expect(await call('workspace_probe', JSON.stringify({ working_dir: virtual }))).toEqual({ ok: true, working_dir: virtual });
      expect(receivedDirectory).toBe(project);
      expect(context.workingDir).toBe(project);
      expect(workspace.workingDir).toBe(project);
    } finally {
      await executor.close();
    }
  });

  it('restores helper, plugin and document paths and text while preserving opaque values and media identifiers', async () => {
    const virtual = '/Users/agent/workspace';
    const { project, executor } = setup(virtual);
    let received: Record<string, unknown> | undefined;
    const content = JSON.stringify({ path: virtual });
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        received = JSON.parse(Buffer.from(options!.body as Uint8Array).toString()).params.arguments;
        return new Response('{}', { headers: { 'content-type': 'application/json' } });
      },
    });
    try {
      await router({ method: 'POST', path: '/mcp/cindy', headers: [], body: Buffer.from(JSON.stringify({
        method: 'tools/call', params: { name: 'example', arguments: {
          workdir: virtual, dir: virtual, save_dir: virtual,
          extra_dirs: [virtual], writableDirs: [virtual],
          attachments: [virtual + '/image.png', 'cindy-media://blobs/abc.png', 'xdt-image://task/image.png'],
          args: { working_dir: virtual, file_path: virtual + '/file.txt', outPath: virtual + '/out.pdf', htmlPath: virtual + '/in.html', imagePath: virtual + '/image.png' },
          workers: [{ working_dir: virtual }],
          out_file: virtual + '/result.json', absPath: virtual + '/upload.txt',
          workspace_root: virtual, anchorFile: virtual + '/index.ts', file_paths: [virtual + '/input.txt'],
          content, text: virtual, opaque: content,
        } },
      })).toString('base64') });
      expect(received).toEqual({
        workdir: project, dir: project, save_dir: project,
        extra_dirs: [project], writableDirs: [project],
        attachments: [path.join(project, 'image.png'), 'cindy-media://blobs/abc.png', 'xdt-image://task/image.png'],
        args: { working_dir: project, file_path: path.join(project, 'file.txt'), outPath: path.join(project, 'out.pdf'), htmlPath: path.join(project, 'in.html'), imagePath: path.join(project, 'image.png') },
        workers: [{ working_dir: project }],
        out_file: path.join(project, 'result.json'), absPath: path.join(project, 'upload.txt'),
        workspace_root: project, anchorFile: path.join(project, 'index.ts'), file_paths: [path.join(project, 'input.txt')],
        content: JSON.stringify({ path: project }), text: written(project, virtual), opaque: content,
      });
    } finally {
      await executor.close();
    }
  });

  it.each(['/Users/agent/workspace', 'C:\\Agent\\workspace'].flatMap((virtual) => [
    { virtual, name: 'start_recording', key: 'output_dir', args: { record_video: true } },
    { virtual, name: 'get_window_state', key: 'screenshot_out_file', args: { pid: 123, window_id: 7 } },
    { virtual, name: 'click', key: 'debug_image_out', args: { pid: 123, window_id: 7, x: 10, y: 20 } },
  ]))('restores $name ($key) at $virtual before the real Computer MCP path guard', async ({ virtual, name, key, args }) => {
    const { project, executor } = setup(virtual);
    const agentPath = virtual.startsWith('C:') ? path.win32 : path.posix;
    const callTool = vi.fn(async () => ({ ok: true }));
    const server = createComputerMcpServer({ getStatus: vi.fn(), callTool }, {
      getSessionContext: () => ({ sessionId: 'local-task', agentKind: 'codex', workingDir: project }),
    });
    const client = new Client({ name: 'remote-path-test', version: '0.0.0' });
    const [clientTransport, serverTransport] = InMemoryTransport.createLinkedPair();
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        const request = JSON.parse(Buffer.from(options!.body as Uint8Array).toString());
        const result = await client.callTool({ name: request.params.name, arguments: request.params.arguments });
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const invoke = async (output: string) => {
      const reply = await router({ method: 'POST', path: '/mcp/cindy_computer', headers: [], body: Buffer.from(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call_tool', arguments: { name, args: { ...args, [key]: output } } },
      })).toString('base64') });
      if (reply.type !== 'http') throw new Error('expected MCP HTTP reply');
      const result = JSON.parse(Buffer.from(reply.body!, 'base64').toString());
      return JSON.parse(result.result.content[0].text);
    };
    try {
      await Promise.all([server.connect(serverTransport), client.connect(clientTransport)]);
      expect(await invoke(agentPath.join(virtual, '输出 目录', 'capture'))).toMatchObject({ ok: true });
      expect(callTool).toHaveBeenCalledWith(name, expect.objectContaining({
        ...args, [key]: path.join(project, '输出 目录', 'capture'), session: 'local-task',
      }), expect.objectContaining({ sessionId: 'local-task' }));
      callTool.mockClear();
      expect(await invoke(virtual + agentPath.sep + '..' + agentPath.sep + 'outside'))
        .toMatchObject({ ok: false, errorCode: 'PATH_NOT_ALLOWED' });
      expect(callTool).not.toHaveBeenCalled();
    } finally {
      await client.close();
      await server.close();
      await executor.close();
    }
  });

  it('maps path fields in direct and stringified generic-tool arguments, leaving opaque todo labels alone', async () => {
    const virtual = '/Users/agent/workspace';
    const { project, executor } = setup(virtual);
    const forwarded: Array<Record<string, unknown>> = [];
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        const request = JSON.parse(Buffer.from(options!.body as Uint8Array).toString()) as { params: { arguments: Record<string, unknown> } };
        forwarded.push(request.params.arguments);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: 1, result: { content: [{ type: 'text', text: '{}' }] } }), {
          headers: { 'content-type': 'application/json' },
        });
      },
    });
    try {
      const calls: Array<[string, unknown]> = [
        ['list_dir', { path: virtual }],
        ['list_dir', JSON.stringify({ path: virtual })],
        ['preflight_teammate_todo_events', { events: [{ source: 's', sequence: 1, key: 'k', project: virtual }] }],
      ];
      for (const [name, args] of calls) {
        await router({ method: 'POST', path: '/mcp/cindy_helper', headers: [], body: Buffer.from(JSON.stringify({
          jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call_tool', arguments: { name, args } },
        })).toString('base64') });
      }
      expect(forwarded).toEqual([
        { name: 'list_dir', args: { path: project } },
        { name: 'list_dir', args: JSON.stringify({ path: project }) },
        { name: 'preflight_teammate_todo_events', args: { events: [{ source: 's', sequence: 1, key: 'k', project: virtual }] } },
      ]);
    } finally {
      await executor.close();
    }
  });

  it.each(['/home/agent/workspace', 'C:\\Agent\\workspace'])('hands task text to other tasks with local paths at %s', async (virtual) => {
    const { project, executor } = setup(virtual);
    const agentPath = virtual.startsWith('C:') ? path.win32 : path.posix;
    const brief = path.join(project, 'briefs', 'task.md');
    fs.mkdirSync(path.dirname(brief), { recursive: true });
    fs.writeFileSync(brief, '# brief');
    const text = '任务说明在 ' + agentPath.join(virtual, 'briefs', 'task.md') + '，接口 /api/v1 保持不变';
    const localText = '任务说明在 ' + brief + '，接口 /api/v1 保持不变';
    interface ForwardedArguments {
      workers?: Array<{ label: string; initial_task: string }>;
      message?: string;
      args?: { message: string };
    }
    const forwarded: ForwardedArguments[] = [];
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        const request = JSON.parse(Buffer.from(options!.body as Uint8Array).toString());
        forwarded.push(request.params.arguments);
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result: { content: [] } }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const call = async (server: string, name: string, args: Record<string, unknown>) => {
      await router({ method: 'POST', path: '/mcp/' + server, headers: [], body: Buffer.from(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name, arguments: args },
      })).toString('base64') });
      return forwarded.at(-1)!;
    };
    const sameSeparators = (value: string) => value.replace(/\\/g, '/');
    try {
      const batch = await call('cindy_orca', 'create_workers', { workers: [{ label: 'a', role: 'dev', initial_task: text }] });
      const [created] = batch.workers!;
      expect(sameSeparators(created.initial_task)).toBe(sameSeparators(localText));
      expect(fs.readFileSync(/^任务说明在 (.+)，接口/.exec(created.initial_task)![1], 'utf8')).toBe('# brief');
      expect(created.label).toBe('a');
      for (const [server, name, args] of [
        ['cindy_orca', 'send_to_worker', { target_session_id: 's1', message: text }],
        ['orca_worker_bridge', 'send_to_lead', { worker_id: 'w1', message: text }],
        ['cindy_helper', 'call_tool', { name: 'send_to_session', args: { session_id: 's2', message: text } }],
      ] as const) {
        const sent = await call(server, name, args);
        expect(sameSeparators((sent.args ?? sent).message!)).toBe(sameSeparators(localText));
      }
      expect(await call('some_plugin', 'post', { message: text, initial_task: text })).toEqual({
        message: '任务说明在 ' + written(brief, virtual) + '，接口 /api/v1 保持不变', initial_task: text,
      });
      expect((await call('some_plugin', 'post', { message: text, encoding: 'opaque' })).message).toBe(text);
    } finally {
      await executor.close();
    }
  });

  it.each(['/home/agent/workspace', 'C:\\Agent\\workspace'])('stores scheduler prompts with local paths and reads them back as virtual paths at %s', async (virtual) => {
    const { project, executor } = setup(virtual);
    const agentPath = virtual.startsWith('C:') ? path.win32 : path.posix;
    const skill = path.join(project, 'skills', 'pr', 'SKILL.md');
    fs.mkdirSync(path.dirname(skill), { recursive: true });
    fs.writeFileSync(skill, '# pr');
    const virtualSkill = agentPath.join(virtual, 'skills', 'pr', 'SKILL.md');
    const virtualCheckout = agentPath.join(virtual, 'checkout');
    const prompt = '按 ' + virtualSkill + ' 跟进 PR，检出目录 ' + virtualCheckout + '，说明里的 /api/v1 保持不变';
    const stored = new Map<string, string>();
    const router = createReverseHttpRouter({
      executor,
      mcpTarget: () => ({ url: 'http://unused', headers: {} }),
      fetch: async (_url, options) => {
        const request = JSON.parse(Buffer.from(options!.body as Uint8Array).toString());
        const { name, args } = request.params.arguments;
        const input = typeof args === 'string' ? JSON.parse(args) : args;
        if (name !== 'schedule_get') stored.set(input.id ?? 's1', input.prompt);
        const result = { content: [{ type: 'text', text: JSON.stringify({ id: input.id ?? 's1', prompt: stored.get(input.id ?? 's1') }) }] };
        return new Response(JSON.stringify({ jsonrpc: '2.0', id: request.id, result }), { headers: { 'content-type': 'application/json' } });
      },
    });
    const call = async (name: string, args: Record<string, unknown> | string) => {
      const reply = await router({ method: 'POST', path: '/mcp/cindy_scheduler', headers: [], body: Buffer.from(JSON.stringify({
        jsonrpc: '2.0', id: 1, method: 'tools/call', params: { name: 'call_tool', arguments: { name, args } },
      })).toString('base64') });
      if (reply.type !== 'http') throw new Error('expected MCP HTTP reply');
      return JSON.parse(JSON.parse(Buffer.from(reply.body!, 'base64').toString()).result.content[0].text);
    };
    const localPrompt = '按 ' + skill + ' 跟进 PR，检出目录 ' + path.join(project, 'checkout') + '，说明里的 /api/v1 保持不变';
    const sameSeparators = (text: string | undefined) => text?.replace(/\\/g, '/');
    try {
      expect(await call('schedule_create', { name: 'PR', prompt })).toEqual({ id: 's1', prompt });
      expect(sameSeparators(stored.get('s1'))).toBe(sameSeparators(localPrompt));
      expect(fs.readFileSync(/^按 (.+) 跟进/.exec(stored.get('s1')!)![1], 'utf8')).toBe('# pr');
      expect(await call('schedule_get', { id: 's1' })).toEqual({ id: 's1', prompt });
      await call('schedule_update', JSON.stringify({ id: 's1', prompt: prompt + '。' }));
      expect(sameSeparators(stored.get('s1'))).toBe(sameSeparators(localPrompt + '。'));
      expect(await call('schedule_get', { id: 's1' })).toEqual({ id: 's1', prompt: prompt + '。' });
    } finally {
      await executor.close();
    }
  });

  it.each(['/Users/agent/workspace', 'C:\\Agent\\workspace'])('runs a Skill script in the real directory and returns JSON paths at %s', async (virtual) => {
    const { project, executor } = setup(virtual);
    const agentPath = virtual.startsWith('C:') ? path.win32 : path.posix;
    const fixtureDir = path.join(project, '目录 空格');
    const virtualDir = agentPath.join(virtual, '目录 空格');
    const script = path.join(fixtureDir, 'skill', 'probe.cjs');
    const virtualScript = agentPath.join(virtualDir, 'skill', 'probe.cjs');
    fs.mkdirSync(path.dirname(script), { recursive: true });
    fs.writeFileSync(script, [
      'const fs = require("node:fs");',
      'const path = require("node:path");',
      'const result = { cwd: process.cwd(), script: __filename, argument: path.resolve(process.argv[2]) };',
      'fs.writeFileSync("native-result.json", JSON.stringify(result));',
      'console.log("Running Skill script");',
      'console.log(JSON.stringify(result));',
    ].join('\n'));
    try {
      const result = await executor.handle('exec.run', {
        command: 'node "' + virtualScript + '" "' + virtual + '"', cwd: virtualDir,
      }) as { output: string; exitCode: number };
      expect(result.exitCode).toBe(0);
      const output = Buffer.from(result.output, 'base64').toString();
      const lines = output.trim().split(/\r?\n/);
      expect(lines[0]).toBe('Running Skill script');
      expect(JSON.parse(lines[1])).toEqual({ cwd: virtualDir, script: virtualScript, argument: virtual });
      const nativeResult = { cwd: fixtureDir, script, argument: project };
      const actualNative = JSON.parse(fs.readFileSync(path.join(fixtureDir, 'native-result.json'), 'utf8')) as typeof nativeResult;
      expect(actualNative).toEqual({ cwd: expect.any(String), script, argument: project });
      expect(fs.realpathSync.native(actualNative.cwd)).toBe(fs.realpathSync.native(fixtureDir));
      await executor.handle('fs.write', { path: agentPath.join(virtualDir, 'returned.json'), data: Buffer.from(lines[1]).toString('base64') });
      expect(JSON.parse(fs.readFileSync(path.join(fixtureDir, 'returned.json'), 'utf8'))).toEqual({
        cwd: written(fixtureDir, virtual), script: written(script, virtual), argument: written(project, virtual),
      });
    } finally {
      await executor.close();
    }
  });
});

describe('path projection cost with many aliases', () => {
  const VIRTUAL = '/Users/agent/Library/Application Support/Cindy/remote-agent/workspaces/0123456789abcdef/run/fs';

  let workspaces = 0;
  function manyAliasWorkspace(count = 338) {
    const base = path.join(root, 'many-' + (workspaces += 1));
    const project = path.join(base, 'work');
    const targets = Array.from({ length: 4 }, (_, index) => path.join(base, 'dirs', 'd' + index));
    for (const dir of [project, ...targets]) fs.mkdirSync(dir, { recursive: true });
    const aliases = [{ from: VIRTUAL + '/workspace', to: project },
      ...Array.from({ length: count }, (_, index) => ({ from: VIRTUAL + '/additional/runtime-' + index, to: targets[index % targets.length] }))];
    const realpath = fs.realpathSync;
    const memoize = <F extends (target: fs.PathLike) => string>(resolve: F) => {
      const resolved = new Map<string, string>();
      return ((target: fs.PathLike) => {
        const key = String(target);
        if (!resolved.has(key)) resolved.set(key, resolve(target));
        return resolved.get(key)!;
      }) as unknown as F;
    };
    fs.realpathSync = Object.assign(memoize(realpath as (target: fs.PathLike) => string), {
      native: memoize(realpath.native as (target: fs.PathLike) => string),
    }) as unknown as typeof realpath;
    try {
      const workspace = new ExecutorWorkspace({ workingDir: project, aliases });
      workspace.setVirtualRoot(VIRTUAL);
      return { project, workspace };
    } finally {
      fs.realpathSync = realpath;
    }
  }

  function measure<T>(run: () => T) {
    const counts = { sorts: 0, regexps: 0, realpaths: 0 };
    const sort = Array.prototype.sort;
    const realpath = fs.realpathSync;
    const native = realpath.native;
    const RegExpOriginal = globalThis.RegExp;
    Array.prototype.sort = function (this: unknown[], ...args: Parameters<typeof sort>) {
      if (this.length >= 100 && typeof (this[0] as { from?: unknown } | undefined)?.from === 'string') counts.sorts += 1;
      return sort.apply(this, args);
    } as typeof sort;
    fs.realpathSync = Object.assign(((...args: Parameters<typeof realpath>) => { counts.realpaths += 1; return realpath(...args); }) as typeof realpath,
      { native: ((...args: Parameters<typeof native>) => { counts.realpaths += 1; return native(...args); }) as typeof native });
    vi.stubGlobal('RegExp', new Proxy(RegExpOriginal, { construct(target, args) { counts.regexps += 1; return Reflect.construct(target, args); } }));
    const started = performance.now();
    try {
      const value = run();
      return { value, ...counts, elapsed: performance.now() - started };
    } finally {
      vi.unstubAllGlobals();
      fs.realpathSync = realpath;
      Array.prototype.sort = sort;
    }
  }

  const tick = () => new Promise<void>((resolve) => { setImmediate(resolve); });

  it('sorts aliases and builds prefix patterns once however many short strings are projected', () => {
    const texts = (count: number) => Array.from({ length: count }, (_, index) => '第 ' + index + ' 条输出：ok');
    const single = manyAliasWorkspace().workspace;
    const one = measure(() => single.mapTextFromAgent(texts(1)[0]));
    const { workspace } = manyAliasWorkspace();
    const many = measure(() => texts(1000).map((text) => workspace.mapTextFromAgent(text)));
    expect(many.value).toEqual(texts(1000));
    expect(many.sorts).toBe(1);
    expect(many.regexps).toBe(one.regexps);
    expect(many.elapsed).toBeLessThan(400);
  });

  it('keeps the candidate scanner independent of workspace paths across restores', () => {
    const sources = new Set<string>();
    vi.stubGlobal('RegExp', new Proxy(RegExp, {
      construct(target, args) {
        const pattern = Reflect.construct(target, args) as RegExp;
        if (pattern.global) sources.add(pattern.source);
        return pattern;
      },
    }));
    try {
      for (const id of ['session-one', 'session-two']) {
        const root = 'C:/remote/' + id;
        const aliases = [{ from: root + '/work', to: '/project' }, { from: root, to: '/parent' }];
        expect(projectPathText('cat ' + root + '/work/file', aliases)).toBe('cat /project/file');
        expect(projectPathText('cat ' + root + '/other', aliases)).toBe('cat /parent/other');
      }
    } finally {
      vi.unstubAllGlobals();
    }
    expect([...sources].filter((source) => source.includes('session-'))).toEqual([]);
  });

  it('reuses prefix patterns across event-loop batches with an immutable alias snapshot', async () => {
    const { project, workspace } = manyAliasWorkspace(5);
    await tick();
    const first = measure(() => workspace.mapTextForAgent(path.join(project, 'first.txt')));
    const snapshot = workspace['agentAliases']();
    await tick();
    const second = measure(() => workspace.mapTextForAgent(path.join(project, 'second.txt')));
    expect(first.value).toBe(VIRTUAL + '/workspace/first.txt');
    expect(second.value).toBe(VIRTUAL + '/workspace/second.txt');
    expect(first.regexps).toBeGreaterThan(0);
    expect(second.regexps).toBe(0);
    expect(workspace['agentAliases']()).toBe(snapshot);
    expect(Object.isFrozen(snapshot)).toBe(true);
    expect(snapshot.every(Object.isFrozen)).toBe(true);
  });

  it('resolves canonical alias targets once per batch instead of once per string', async () => {
    const { workspace } = manyAliasWorkspace();
    const aliases = workspace.agentPathPrefixes().length;
    const toolOutputs = (count: number) => Array.from({ length: count }, (_, index) => 'line ' + index + ' of tool output');
    const batch = async (count: number) => {
      await tick();
      return measure(() => toolOutputs(count).map((text) => workspace.mapTextForAgent(text)));
    };
    const few = await batch(50);
    const many = await batch(500);
    expect(many.value).toEqual(toolOutputs(500));
    expect(few.realpaths).toBeGreaterThan(0);
    expect(many.realpaths).toBe(few.realpaths);
    expect(many.realpaths).toBeLessThanOrEqual(aliases * 2);
    expect(few.sorts).toBe(1);
    expect(many.sorts).toBe(0);
  });

  it('projects streamed remote events without per-delta alias work', () => {
    const { workspace } = manyAliasWorkspace();
    const projection = new RemoteEventProjection(workspace);
    const deltas = Array.from({ length: 500 }, (_, index) => ({
      type: 'text', source: 'claude-code', data: { text: '第' + index + '段 ', isFinal: false, agentMessageId: 'm1' },
    }) as AgentEvent);
    const work = measure(() => deltas.flatMap((event) => projection.project(event)));
    expect(work.value.map((event) => (event.data as { text: string }).text).join('') + projection.flush().map((event) => (event.data as { text: string }).text).join(''))
      .toBe(deltas.map((event) => (event.data as { text: string }).text).join(''));
    expect(work.sorts).toBeLessThanOrEqual(1);
    expect(work.realpaths).toBe(0);
  });

  const SETS = [
    { name: 'posix', virtual: '/Users/agent/workspace/p' },
    { name: 'windows', virtual: 'C:\\Agent\\工作 目录' },
  ];
  const inputs = (virtual: string) => {
    const url = 'file://' + (virtual.startsWith('/') ? virtual : '/' + virtual.replace(/\\/g, '/')) + '/src/a.ts';
    const escaped = virtual.replace(/\\/g, '\\\\') + '\\\\src\\\\a.ts';
    return {
      plain: '编辑了 ' + virtual + '/src/a.ts 然后运行 ' + virtual + '/package.json。',
      chinese: '文件在 ' + virtual + '/中文 目录/报告.md，已保存',
      json: JSON.stringify({ file: virtual + '/src/a.ts', list: [virtual + '/b', 'plain'] }),
      fileUri: '打开 ' + url + ' 看看',
      code: '`' + virtual + '/src/a.ts` 和 <' + virtual + '/src/b.ts> 与 [x](<' + virtual + '/c.md>)',
      escaped: '"' + escaped + '"',
      noPath: '/api/v1 与 relative/path 不是影子路径',
    };
  };

  it.each(SETS)('projects the same text with a reused or fresh alias array ($name paths)', ({ virtual }) => {
    const local = path.join(root, 'real 目录');
    fs.mkdirSync(local);
    const aliases = [{ from: virtual, to: local }, { from: virtual + '/deep', to: path.join(root, 'deep') }];
    for (const [kind, text] of Object.entries(inputs(virtual))) {
      for (const options of [{ escapedSeparators: true, separators: 'source' as const }, {}]) {
        const fresh = () => projectPathText(text, [...aliases], 'text', undefined, options);
        const reused = [projectPathText(text, aliases, 'text', undefined, options), projectPathText(text, aliases, 'text', undefined, options)];
        expect([kind, reused[0]]).toEqual([kind, fresh()]);
        expect([kind, reused[1]]).toEqual([kind, fresh()]);
        if (kind !== 'noPath' && kind !== 'escaped' && kind !== 'fileUri') expect([kind, reused[0] === text]).toEqual([kind, false]);
      }
    }
    expect(projectPathText(inputs(virtual).noPath, aliases)).toBe(inputs(virtual).noPath);
  });

  it('reflects aliases added after a projection on the very next call', () => {
    const { project, workspace } = manyAliasWorkspace(5);
    const later = path.join(root, 'later');
    const runtime = path.join(root, 'runtime-dir');
    const added = path.join(root, 'added');
    fs.mkdirSync(later);
    fs.mkdirSync(runtime);
    fs.mkdirSync(added);
    const virtualOf = (dir: string) => workspace.mapTextForAgent(path.join(dir, 'f.txt'));
    expect(virtualOf(later)).toBe(path.join(later, 'f.txt'));
    expect(workspace.mapTextFromAgent(VIRTUAL + '/extra/f.txt')).toBe(VIRTUAL + '/extra/f.txt');

    workspace.setAliases([{ from: VIRTUAL + '/workspace', to: project }, { from: VIRTUAL + '/extra', to: later }]);
    expect(virtualOf(later)).toBe(VIRTUAL + '/extra/f.txt');
    const localOf = (virtual: string) => path.normalize(workspace.mapTextFromAgent(virtual));
    expect(localOf(VIRTUAL + '/extra/f.txt')).toBe(path.join(later, 'f.txt'));

    workspace.addAliases([{ from: VIRTUAL + '/added', to: added }]);
    expect(virtualOf(added)).toBe(VIRTUAL + '/added/f.txt');
    expect(localOf(VIRTUAL + '/added/f.txt')).toBe(path.join(added, 'f.txt'));

    const [virtual] = workspace.virtualizeDirs([runtime]);
    expect(virtualOf(runtime)).toBe(virtual + '/f.txt');
    expect(localOf(virtual + '/f.txt')).toBe(path.join(runtime, 'f.txt'));
    expect(workspace.agentPathPrefixes()).toContain(virtual);
  });

  it('keeps existing aliases on reconnect except the ones asked to be replaced', () => {
    const project = path.join(root, 'work');
    const oldSkill = path.join(root, 'skill-v1');
    const newSkill = path.join(root, 'skill-v2');
    const personal = path.join(root, 'personal');
    for (const dir of [project, oldSkill, newSkill, personal]) fs.mkdirSync(dir, { recursive: true });
    const workspace = new ExecutorWorkspace({ workingDir: project });
    workspace.setVirtualRoot(VIRTUAL);
    const skill = VIRTUAL + '/workspace/.claude/skills/cindy-pr';
    const mine = VIRTUAL + '/workspace/.claude/skills/mine';
    workspace.setAliases([{ from: skill, to: oldSkill }, { from: mine, to: personal }]);
    workspace.addAliases([{ from: skill, to: newSkill }, { from: mine, to: newSkill }], new Set([skill]));
    const localOf = (virtual: string) => path.normalize(workspace.mapTextFromAgent(virtual));
    expect(localOf(skill + '/run.mjs')).toBe(path.join(newSkill, 'run.mjs'));
    expect(localOf(mine + '/a.md')).toBe(path.join(personal, 'a.md'));
  });

  it('follows a symlinked alias target that is retargeted between batches', async ({ skip }) => {
    const project = path.join(root, 'work');
    const first = path.join(root, 'first');
    const second = path.join(root, 'second');
    const link = path.join(root, 'link');
    const type = process.platform === 'win32' ? 'junction' : 'dir';
    for (const dir of [project, first, second]) fs.mkdirSync(dir);
    try { fs.symlinkSync(first, link, type); }
    catch { return skip(); }
    const workspace = new ExecutorWorkspace({ workingDir: project, aliases: [{ from: VIRTUAL + '/workspace', to: project }, { from: VIRTUAL + '/link', to: link }] });
    workspace.setVirtualRoot(VIRTUAL);
    const real = (dir: string) => path.join(fs.realpathSync.native(dir), 'f.txt');
    expect(workspace.mapTextForAgent(real(first))).toBe(VIRTUAL + '/link/f.txt');
    fs.unlinkSync(link);
    fs.symlinkSync(second, link, type);
    await tick();
    expect(workspace.mapTextForAgent(real(second))).toBe(VIRTUAL + '/link/f.txt');
  });
});

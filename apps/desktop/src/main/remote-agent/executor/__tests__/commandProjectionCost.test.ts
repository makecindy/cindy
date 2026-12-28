import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { mapExecServerParams } from '../../controller/execServerRelay';
import { ExecutorWorkspace } from '../workspace';

let root: string;
beforeEach(() => { root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-command-projection-'))); });
afterEach(() => { fs.rmSync(root, { recursive: true, force: true }); });

function syntheticWorkspace(prefix: string, count = 338): ExecutorWorkspace {
  return new ExecutorWorkspace({
    workingDir: root,
    aliases: [
      { from: prefix + '/workspace', to: root },
      ...Array.from({ length: count }, (_, index) => ({ from: prefix + '/additional/runtime-' + index, to: root })),
    ],
  });
}

describe('remote command projection cost', () => {
  it.each(['/agent/remote/workspaces/run/fs', 'C:\\Agent\\run\\fs', '\\\\server\\share\\run\\fs'])('does not build alias matchers for unrelated commands with %s aliases', (prefix) => {
    const workspace = syntheticWorkspace(prefix);
    const request = { argv: ['node', '--version', './src/check.mjs', 'https://example.invalid/api/v1'], command: 'git status --short' };
    const sorts = vi.spyOn(Array.prototype, 'sort');
    const originalRegExp = globalThis.RegExp;
    const construct = vi.fn((target: RegExpConstructor, args: unknown[]) => Reflect.construct(target, args));
    vi.stubGlobal('RegExp', new Proxy(originalRegExp, { construct }));
    let results: unknown[];
    let aliasSorts: number;
    try {
      results = Array.from({ length: 32 }, () => mapExecServerParams(request, workspace, 'process/start'));
      aliasSorts = sorts.mock.instances.filter((instance) => Array.isArray(instance) && instance.length >= 338 && typeof instance[0]?.from === 'string').length;
    } finally {
      sorts.mockRestore();
      vi.unstubAllGlobals();
    }
    expect(results).toEqual(Array.from({ length: 32 }, () => request));
    expect({ regexps: construct.mock.calls.length, sorts: aliasSorts }).toEqual({ regexps: 0, sorts: 0 });
  });

  it.each([
    { from: '/agent/[project]/', input: '/agent/[project]' },
    { from: '\\agent\\project\\', input: '/agent/project' },
    { from: 'relative/project', input: 'relative/project' },
    { from: 'C:\\Agent\\Project', input: 'c:/AGENT/PROJECT' },
    { from: 'C:\\Agent\\Project', input: 'c:\\\\agent\\\\PROJECT' },
    { from: '\\\\server\\share\\Project', input: '//SERVER\\share/PROJECT' },
    { from: 'C:\\Agent\\\u03bf\u03c2', input: 'c:/agent/\u039f\u03a3' },
  ])('preserves mapping and sibling boundaries from $from to $input', ({ from, input }) => {
    const workspace = new ExecutorWorkspace({ workingDir: root, aliases: [{ from, to: root }] });
    const local = root.replace(/\\/g, '/');
    for (const dialect of ['bash', 'cmd'] as const) {
      expect(workspace.mapCommand('echo "' + input + '/file.txt"', dialect)).toBe('echo "' + local + '/file.txt"');
      expect(workspace.mapCommand('echo "' + input + '-backup"', dialect)).toBe('echo "' + input + '-backup"');
    }
  });

  it('checks newly registered aliases after an earlier miss', () => {
    const workspace = syntheticWorkspace('/agent/run/fs', 2);
    const command = 'echo "/agent/new/file.txt"';
    expect(workspace.mapCommand(command)).toBe(command);
    workspace.addAliases([{ from: '/agent/new', to: root }]);
    expect(workspace.mapCommand(command)).toBe('echo "' + root.replace(/\\/g, '/') + '/file.txt"');
    workspace.setAliases([]);
    expect(workspace.mapCommand(command)).toBe(command);
  });
});

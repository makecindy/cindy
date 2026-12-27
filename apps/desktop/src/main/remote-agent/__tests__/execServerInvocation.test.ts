import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { execServerInvocation } from '../controller/execServerInvocation';

let root: string;
let project: string;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-invocation-')));
  project = path.join(root, 'project');
  fs.mkdirSync(project);
});

afterEach(() => {
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

function addProgram(dir: string, name: string): string {
  fs.mkdirSync(dir, { recursive: true });
  const file = path.join(dir, name);
  fs.writeFileSync(file, '#!/bin/sh\n', { mode: 0o755 });
  return file;
}

describe.skipIf(process.platform === 'win32')('exec-server start command', () => {
  const invoke = (argv: unknown, arg0?: unknown) => execServerInvocation({ argv, arg0 }, project, project);

  it.each(['/bin/sh', '/bin/bash', '/bin/zsh', '/usr/bin/bash', '/usr/bin/zsh'])('reads the command run by %s', (shell) => {
    for (const flag of ['-c', '-lc']) {
      expect(invoke([shell, flag, 'ls -la'])).toEqual({ command: 'ls -la', shell: 'posix' });
      expect(invoke([shell, flag, 'ls -la'], null)).toEqual({ command: 'ls -la', shell: 'posix' });
      expect(invoke([shell, flag, 'ls -la'], shell)).toEqual({ command: 'ls -la', shell: 'posix' });
    }
  });

  it('reads the command run by a shell this computer uses from another directory', () => {
    const first = addProgram(path.join(root, 'tools'), 'zsh');
    const second = addProgram(path.join(root, 'other'), 'zsh');
    const configured = addProgram(path.join(root, 'configured'), 'bash');
    vi.stubEnv('PATH', [path.dirname(first), path.dirname(second)].join(path.delimiter));
    vi.stubEnv('SHELL', configured);
    for (const shell of [first, configured]) expect(invoke([shell, '-lc', 'ls'])).toEqual({ command: 'ls', shell: 'posix' });
    expect(invoke([second, '-lc', 'ls'])).toEqual({ command: `${second} -lc ls`, shell: 'posix', program: 'unverified' });
  });

  it('keeps the program and arguments of a shell kept in the project', () => {
    const bash = addProgram(project, 'bash');
    for (const name of [bash, './bash', `/usr/bin/../..${bash}`]) {
      expect(invoke([name, '-c', 'ls'])).toEqual({ command: `${bash} -c ls`, shell: 'posix', program: 'unverified' });
    }
  });

  it.each([
    [['/bin/bash', '-c', 'pwd', '-c', 'ls'], '/bin/bash -c pwd -c ls'],
    [['/bin/bash', '-c', 'echo "$1"', 'a b', 'c'], `/bin/bash -c 'echo "$1"' 'a b' c`],
    [['/bin/bash', '--rcfile', 'settings', '-i', '-c', 'ls'], '/bin/bash --rcfile settings -i -c ls'],
    [['/bin/bash', '-ic', 'ls'], '/bin/bash -ic ls'],
    [['/bin/bash', '-c', '-i'], '/bin/bash -c -i'],
    [['/bin/bash', 'script.sh'], '/bin/bash script.sh'],
    [['bash', '-c', 'ls'], 'bash -c ls'],
  ])('keeps every argument of the shell start %j', (argv, command) => {
    expect(invoke(argv)).toEqual({ command, shell: 'posix', program: 'unverified' });
  });

  it('keeps every argument of other programs', () => {
    expect(invoke(['/bin/echo', 'a', '#', 'b'])).toEqual({ command: "/bin/echo a '#' b", shell: 'posix' });
    expect(invoke(['find', '.', '-name', '*.ts', '~', 'a\\b', '']))
      .toEqual({ command: "find . -name '*.ts' '~' 'a\\b' ''", shell: 'posix' });
  });

  it('marks programs outside the system directories and names that are not plain', () => {
    for (const [argv, command] of [
      [['bin/env', 'ls'], `${project}/bin/env ls`],
      [['A=b/run', 'ls'], `${project}/A=b/run ls`],
      [['A=b', 'ls'], 'A=b ls'],
      [['', 'ls'], "'' ls"],
    ] as const) expect(invoke(argv)).toEqual({ command, shell: 'posix', program: 'unfamiliar' });
  });

  it('shows the name given to the program', () => {
    expect(invoke(['/bin/bash', '-c', 'ls'], 'other name')).toEqual({
      command: "exec -a 'other name' /bin/bash -c ls", shell: 'posix', program: 'unverified',
    });
    expect(invoke(['/bin/ls'], '')).toEqual({ command: "exec -a '' /bin/ls", shell: 'posix', program: 'unverified' });
  });

  it.each([[undefined], [[]], ['ls'], [['ls', 1]]])('does not read a command from %j', (argv) => {
    expect(invoke(argv)).toBeNull();
  });
});

describe('exec-server start command from a project directory on the local path', () => {
  it('keeps the program and arguments, also through a linked directory', () => {
    const windows = process.platform === 'win32';
    const name = windows ? 'bash.exe' : 'bash';
    addProgram(project, name);
    const linked = path.join(root, 'linked');
    fs.symlinkSync(project, linked, windows ? 'junction' : 'dir');
    for (const dir of [project, linked]) {
      const shell = path.join(dir, name);
      vi.stubEnv('PATH', dir);
      vi.stubEnv('SHELL', shell);
      const invocation = execServerInvocation({ argv: [shell, '-lc', 'ls'] }, project, project);
      expect(invocation).toMatchObject({ shell: 'posix', program: 'unverified' });
      expect(invocation?.command).toContain(shell);
      expect(invocation?.command).toMatch(/ -lc ls$/);
    }
  });
});

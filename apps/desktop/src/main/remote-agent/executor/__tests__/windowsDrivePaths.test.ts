import path from 'node:path';
import { expect, it } from 'vitest';

import { ExecutorWorkspace } from '../workspace';

it.runIf(process.platform === 'win32')('rejects unmapped Git Bash drive paths before file tools can target a nested drive directory', () => {
  const workingDir = process.cwd();
  const workspace = new ExecutorWorkspace({ workingDir });
  for (const input of ['/d', '/D/', '/d/project/file.txt', '@/c/目录/文件', '/d/../other']) {
    expect(() => workspace.resolve(input)).toThrow(/Git Bash/);
  }

  expect(workspace.resolve('D:/project/file.txt')).toBe('D:\\project\\file.txt');
  expect(workspace.resolve('./d/file.txt')).toBe(path.join(workingDir, 'd', 'file.txt'));
  expect(workspace.resolve('/data/file.txt')).toBe(path.resolve(workingDir, '/data/file.txt'));
  expect(workspace.resolve('\\d\\file.txt')).toBe(path.resolve(workingDir, '\\d\\file.txt'));

  workspace.setAliases([{ from: '/d/project', to: workingDir }]);
  expect(workspace.resolve('/d/project/file.txt')).toBe(path.join(workingDir, 'file.txt'));
});

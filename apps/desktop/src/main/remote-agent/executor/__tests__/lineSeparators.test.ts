import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { expect, it, onTestFinished } from 'vitest';

import { RemoteExecutor } from '../executor';
import { ExecutorGate } from '../gate';
import { ExecutorWorkspace } from '../workspace';

const RG = path.resolve(__dirname, '../../../../../../ripgrep-bin', `${process.platform}-${process.arch}`, process.platform === 'win32' ? 'rg.exe' : 'rg');

function setup(): { project: string; executor: RemoteExecutor } {
  const root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-lines-')));
  onTestFinished(() => fs.rmSync(root, { recursive: true, force: true }));
  const project = path.join(root, 'project');
  fs.mkdirSync(project);
  const workspace = new ExecutorWorkspace({ workingDir: project });
  const executor = new RemoteExecutor({
    workspace,
    gate: new ExecutorGate(workspace, 'normal'),
    rgPath: RG,
    tempDir: path.join(root, 'tmp'),
  });
  return { project, executor };
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((item) => item.text ?? '').join('');
}

it('reads and searches lines containing Unicode separators without splitting them', async () => {
  const { project, executor } = setup();
  const lines = ['first', 'needle a\u2028b\u2029c', 'x\ry', 'needle last'];
  fs.writeFileSync(path.join(project, 'a.txt'), `${lines[0]}\r\n${lines.slice(1).join('\n')}`);

  expect(await executor.handle('pi.grep', { params: { pattern: 'needle', path: 'a.txt' } }))
    .toMatchObject({ text: `a.txt:2: ${lines[1]}\na.txt:4: ${lines[3]}` });
  expect(text(await executor.callTool('Read', { file_path: 'a.txt' })))
    .toBe(lines.map((line, index) => `${index + 1}\t${line}`).join('\n'));
  expect(text(await executor.callTool('Read', { file_path: 'a.txt', offset: 4, limit: 1 })))
    .toBe(`4\t${lines[3]}`);
});

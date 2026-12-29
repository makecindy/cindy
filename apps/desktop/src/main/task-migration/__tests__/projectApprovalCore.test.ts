import path from 'node:path';
import { expect, it } from 'vitest';
import { projectApproval } from '../projectApprovalCore.js';

const t = (key: string) => ({
  'setupMigration.projects.approveTitle': 'Send copies ({{total}})?',
  'setupMigration.projects.approve': 'Receiving computer: {{device}}',
  'setupMigration.projects.approveWorkspace': 'Workspace',
})[key] ?? key;

it('counts projects only and puts each extra workspace below its own project', () => {
  const d = path.resolve('qa', 'samples');
  expect(projectApproval('Mac mini', [
    { source: path.join(d, 'Ordinary'), worktrees: [] },
    { source: path.join(d, 'Git'), worktrees: [path.join(d, 'Git', '.cindy-worktrees', 'topic')] },
  ], t)).toEqual({
    title: 'Send copies (2)?',
    message: 'Receiving computer: Mac mini',
    detail: '1. Ordinary\n2. Git\n    ↳ Workspace  topic',
  });
});

it('distinguishes duplicate names, identifies external roots and keeps the device name on a single line', () => {
  const first = path.resolve('one', 'app');
  const second = path.resolve('two', 'App');
  const outside = path.resolve('other', 'worktree');
  const result = projectApproval('Test $&\n2. fake\u202e', [
    { source: first, worktrees: [outside] }, { source: second, worktrees: [] },
  ], t);
  expect(result.message).toBe('Receiving computer: Test $&�2. fake�');
  expect(result.detail.split('\n')).toEqual(['1. ' + first, '    ↳ Workspace  ' + outside, '2. ' + second]);
});

import path from 'node:path';
import type { ProjectSelection } from './projectBatchCore.js';

const display = (value: string) =>
  value.replace(/[\u0000-\u001f\u007f-\u009f\u2028\u2029\u202a-\u202e\u2066-\u2069]/g, '�');
const key = (name: string) => display(path.basename(name)).normalize('NFC').toLowerCase();

export function projectApproval(
  peer: string,
  projects: ProjectSelection[],
  t: (key: string) => string,
) {
  const names = projects.flatMap(({ source, worktrees }) => [source, ...worktrees]).map(key);
  const identify = (dir: string) =>
    display(names.indexOf(key(dir)) === names.lastIndexOf(key(dir)) ? path.basename(dir) : dir);
  const lines = projects.flatMap(({ source, worktrees }, i) => [
    (i + 1) + '. ' + identify(source),
    ...worktrees.map((tree) => {
      const relative = path.relative(source, tree);
      const external = path.isAbsolute(relative) || relative === '..' || relative.startsWith('..' + path.sep);
      return '    ↳ ' + t('setupMigration.projects.approveWorkspace') + '  ' +
        (external ? display(tree) : identify(tree));
    }),
  ]);
  return {
    title: t('setupMigration.projects.approveTitle').replace('{{total}}', String(projects.length)),
    message: t('setupMigration.projects.approve').replace('{{device}}', () => display(peer)),
    detail: lines.join('\n'),
  };
}

import { describe, expect, it } from 'vitest';

import {
  changeProjectFolders,
  groupProjectFolderRows,
  projectFolderByProjectKey,
  readProjectFolders,
} from '../sidebarProjectFolders';

describe('sidebar project folders', () => {
  it('moves a project between folders and disbands a folder without removing other projects', () => {
    const first = changeProjectFolders([], { kind: 'create', id: 'first', name: 'Product', projectKey: 'frontend' });
    const both = changeProjectFolders(first, { kind: 'create', id: 'second', name: 'Tools', projectKey: 'toolkit' });
    const moved = changeProjectFolders(both, { kind: 'move', id: 'first', projectKey: 'toolkit' });
    expect(moved.map((folder) => folder.projectKeys)).toEqual([['frontend', 'toolkit'], []]);

    const deleted = changeProjectFolders(moved, { kind: 'remove', id: 'first' });
    const rows = groupProjectFolderRows(['frontend', 'toolkit'], (key) => projectFolderByProjectKey(deleted).get(key));
    expect(rows).toEqual([{ kind: 'item', item: 'frontend' }, { kind: 'item', item: 'toolkit' }]);
    expect(changeProjectFolders(deleted, { kind: 'move', id: 'missing', projectKey: 'frontend' })).toBe(deleted);
  });

  it('groups visible projects at the first member and keeps nonmembers in their original relative order', () => {
    const folders = readProjectFolders(JSON.stringify([
      { id: 'work', name: ' Work ', collapsed: true, projectKeys: ['ui', 'api', 'filtered'] },
      { id: 'other', name: 'Other', projectKeys: ['api'] },
      null,
    ]));
    const assignments = projectFolderByProjectKey(folders);
    expect(assignments.get('api')?.id).toBe('work');
    const rows = groupProjectFolderRows(['inbox', 'ui', 'standalone', 'api', 'chats'], (item) => assignments.get(item));
    expect(rows).toEqual([
      { kind: 'item', item: 'inbox' },
      { kind: 'folder', folder: { id: 'work', name: 'Work', collapsed: true, projectKeys: ['ui', 'api', 'filtered'] }, items: ['ui', 'api'] },
      { kind: 'item', item: 'standalone' },
      { kind: 'item', item: 'chats' },
    ]);
  });
});

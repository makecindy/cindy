import { describe, expect, it } from 'vitest';

import {
  buildPermissionReviewPresentation,
  describePermissionAction,
  formatPermissionPreview,
  permissionAlertOperation,
  permissionPreviewText,
  permissionPreviewTextWithin,
} from '../interaction.js';

const longDiff = `@@ -1 +1 @@\n${'+说明文字\n'.repeat(400)}`;
const manyChanges = {
  grantRoot: null,
  changes: [
    { path: 'README.md', kind: { type: 'update' }, diff: longDiff },
    { path: '.env', kind: { type: 'update' }, diff: '-A=1\n+A=2' },
    { path: 'old/a.ts', kind: { type: 'update', move_path: 'new/a.ts' }, diff: '' },
    { path: '数据库备份.sql', kind: { type: 'delete' }, diff: '-select 1' },
  ],
};
const listing = '共 4 个文件：\n修改 README.md\n修改 .env\n修改 old/a.ts → new/a.ts\n删除 数据库备份.sql';

describe('permission preview', () => {
  it('lists every changed file and marks deletions before the change contents', () => {
    const text = permissionPreviewText(describePermissionAction('file_change', manyChanges), { maxLength: 600 });
    expect(text.startsWith(`${listing}\n\n修改 README.md\n@@ -1 +1 @@`)).toBe(true);
    const whole = permissionPreviewText(describePermissionAction('file_change', manyChanges), { maxLength: Infinity });
    const hidden = Number(/还有 (\d+) 个字没有显示$/.exec(text)?.[1]);
    expect(text.slice(0, text.lastIndexOf('…')).length + hidden).toBe(whole.length);
    expect(whole).toContain('删除 数据库备份.sql\n-select 1');
  });

  it('says how many files are missing when the list itself does not fit', () => {
    const changes = Array.from({ length: 50 }, (_, index) => ({ path: `src/file-${index}.ts`, kind: { type: 'delete' }, diff: '-x' }));
    const text = permissionPreviewText(describePermissionAction('file_change', { changes }), { maxLength: 200 });
    const listed = text.match(/^删除 src\/file-\d+\.ts/gm)!.length;
    expect(listed).toBeGreaterThan(5);
    expect(text).toContain('共 50 个文件：');
    expect(text).toContain(`还有 ${50 - listed} 个文件没有列出`);
    expect(text).toMatch(/还有 \d+ 个字没有显示$/);
  });

  it('keeps the full tool arguments and counts the characters a short surface leaves out', () => {
    const action = describePermissionAction('mcp__db__run', { sql: `${'x'.repeat(900)} DROP TABLE users` });
    expect(action.preview).toContain('DROP TABLE users');
    const text = permissionPreviewText(action, { maxLength: 500 });
    expect(text).toBe(`${action.preview.slice(0, 500)}…\n还有 ${action.preview.length - 500} 个字没有显示`);
  });

  it('does not split characters or let a path add lines to the list', () => {
    expect(permissionPreviewText({ preview: '😀😀😀' }, { maxLength: 3 })).toBe('😀…\n还有 2 个字没有显示');
    const text = permissionPreviewText(describePermissionAction('file_change', {
      changes: [{ path: 'a\nb', kind: { type: 'add' } }, { path: 'c', kind: { type: 'delete' } }],
    }), { maxLength: 500 });
    expect(text).toBe('共 2 个文件：\n新增 a\\nb\n删除 c');
  });

  it('fits the notice inside a hard limit', () => {
    const action = describePermissionAction('file_change', manyChanges);
    const text = permissionPreviewTextWithin(action, { maxLength: 320 });
    expect(text.length).toBeLessThanOrEqual(320);
    expect(text.startsWith(listing)).toBe(true);
    expect(text).toMatch(/还有 \d+ 个字没有显示$/);
  });

  it('shows phones the list with the contents and never shortens commands', () => {
    const present = (toolName: string, input: unknown) =>
      buildPermissionReviewPresentation({ kind: 'permission', requestId: 'p', toolName, input }).code;
    const code = present('file_change', manyChanges);
    expect(code.startsWith(listing)).toBe(true);
    expect(code).toContain('-select 1');
    expect(present('mcp__db__run', { sql: 'y'.repeat(30_000) })).toMatch(/还有 \d+ 个字没有显示$/);
    const command = `echo ${'z'.repeat(30_000)}`;
    expect(present('Bash', { command })).toBe(command);
  });

  it('keeps the kind and contents of changes keyed by path', () => {
    const text = permissionPreviewText(describePermissionAction('apply_patch', { changes: {
      'backup.sql': { kind: 'delete', diff: '-select 1' },
      'a.ts': { type: 'update', unified_diff: '+1', move_path: 'b.ts' },
      'old.ts': { delete: { content: 'gone' } },
      'plain.ts': null,
    } }), { maxLength: 1000 });
    expect(text.startsWith('共 4 个文件：\n删除 backup.sql\n修改 a.ts → b.ts\nold.ts\nplain.ts\n\n')).toBe(true);
    expect(text).toContain('删除 backup.sql\n-select 1');
    expect(text).toContain('修改 a.ts → b.ts\n+1');
    expect(text).toContain('{"delete":{"content":"gone"}}');
  });

  it.each([
    ['kind.move_path', { kind: { type: 'update', move_path: 'b.ts' } }],
    ['kind.movePath', { kind: { type: 'update', movePath: 'b.ts' } }],
    ['move_path', { kind: { type: 'update' }, move_path: 'b.ts' }],
    ['movePath', { kind: 'update', movePath: 'b.ts' }],
  ])('shows the new location given as %s', (_field, change) => {
    for (const changes of [[{ path: 'a.ts', diff: '', ...change }], { 'a.ts': change }]) {
      expect(permissionPreviewText(describePermissionAction('file_change', { changes }), { maxLength: 1000 }))
        .toBe('修改 a.ts → b.ts');
    }
  });

  it('shows fields it does not recognise next to the change', () => {
    const text = permissionPreviewText(describePermissionAction('file_change', { changes: [
      { path: 'a.ts', kind: { type: 'update', move_path: null, mode: '755' }, diff: '+1', target: 'c.ts', note: null },
    ] }), { maxLength: 1000 });
    expect(text).toBe('修改 a.ts\n{"kind":{"mode":"755"},"target":"c.ts"}\n+1');
  });

  it('never drops a change it cannot read', () => {
    const text = permissionPreviewText(describePermissionAction('file_change', {
      changes: [{ path: 'a.ts', kind: { type: 'update' } }, { target: 'b.ts', kind: { type: 'delete' } }],
    }), { maxLength: 1000 });
    expect(text).toBe('共 2 个文件：\n修改 a.ts\n{"target":"b.ts","kind":{"type":"delete"}}');
  });

  it.each(['patch', 'input'])('keeps every file listed and the %s text shown together', (field) => {
    const action = describePermissionAction('apply_patch', { ...manyChanges, [field]: '*** unique-patch' });
    const short = formatPermissionPreview(action, { maxLength: 500, listAllFiles: true });
    expect(short.text.startsWith(`${listing}\n\n修改 README.md\n`)).toBe(true);
    expect(short.text).not.toContain('unique-patch');
    expect(short.hiddenFiles).toBe(0);
    const whole = formatPermissionPreview(action, { maxLength: Infinity });
    expect(whole.text.startsWith(listing)).toBe(true);
    expect(whole.text).toContain('删除 数据库备份.sql\n-select 1');
    expect(whole.text.endsWith('\n\n*** unique-patch')).toBe(true);
    expect(short.text.length + short.hiddenCharacters).toBe(whole.text.length);
    expect(whole.hiddenCharacters).toBe(0);
  });

  it('shows the patch text next to a single changed file', () => {
    const action = describePermissionAction('file_change', { changes: [{ path: 'a.ts', kind: 'delete' }], patch: `+one${'x'.repeat(600)}`, cwd: '/repo' });
    expect(permissionPreviewText(action, { maxLength: Infinity })).toBe(`删除 a.ts\n{"cwd":"/repo"}\n+one${'x'.repeat(600)}`);
    expect(permissionPreviewText(action, { maxLength: 100 })).toMatch(/^删除 a\.ts\n[^]*还有 \d+ 个字没有显示$/);
  });

  it('keeps the whole patch in the alert text', () => {
    const changes = [{ path: 'a.ts', kind: 'update', diff: '+1' }, { path: 'b.ts', kind: 'delete' }];
    expect(permissionAlertOperation(describePermissionAction('apply_patch', { changes, patch: '+one' })))
      .toBe('update a.ts\n+1\ndelete b.ts\n+one');
  });

  it('leaves short alert text unchanged', () => {
    expect(permissionAlertOperation(describePermissionAction('file_change', {
      changes: [{ path: 'a.ts', kind: { type: 'update' }, diff: '+1' }, { path: 'b.ts', kind: { type: 'delete' } }],
    }))).toBe('update a.ts\n+1\ndelete b.ts');
  });
});

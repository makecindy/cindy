import { describe, expect, it } from 'vitest';

import { collectGeneratedFiles } from '../lib/generatedFiles';

function toolUse(toolName: string, toolInput: unknown) {
  return { role: 'tool_use', toolName, toolInput };
}

describe('collectGeneratedFiles command outputs after edits', () => {
  it('keeps a command output that the same turn later edits', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('Bash', { command: "python gen.py > 'C:/work/out/report.csv'" }),
        toolUse('Edit', {
          file_path: 'C:/work/out/report.csv',
          old_string: 'a',
          new_string: 'b',
        }),
      ],
      'C:/work',
    );
    expect(files.map((file) => file.name)).toEqual(['report.csv']);
    expect(files[0].source).toBe('command');
  });

  it('keeps a command output updated by a later file_change', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('Bash', { command: 'cp draft.csv C:/work/out/report.csv' }),
        toolUse('file_change', {
          changes: [
            {
              path: 'C:/work/out/report.csv',
              kind: { type: 'update' },
              diff: '-a\n+b',
            },
          ],
        }),
      ],
      'C:/work',
    );
    expect(files.map((file) => file.name)).toEqual(['report.csv']);
    expect(files[0].source).toBe('command');
  });

  it('keeps a Windows command output when a later edit uses different case and slashes', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('Bash', { command: "python gen.py > 'C:/Work/Out/Report.CSV'" }),
        toolUse('Edit', {
          file_path: 'c:\\work\\out\\report.csv',
          old_string: 'a',
          new_string: 'b',
        }),
      ],
      'C:/work',
    );
    expect(files).toHaveLength(1);
    expect(files[0].path).toBe('C:\\Work\\Out\\Report.CSV');
    expect(files[0].source).toBe('command');
  });

  it('keeps a command output separate from a differently-cased edit on POSIX', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('Bash', { command: "python gen.py > '/w/out/Report.csv'" }),
        toolUse('Edit', {
          file_path: '/w/out/report.csv',
          old_string: 'a',
          new_string: 'b',
        }),
      ],
      '/w',
    );
    expect(files.map((file) => file.name)).toEqual(['Report.csv']);
    expect(files[0].path).toBe('/w/out/Report.csv');
  });

  it('keeps only the command output when a later edit touches only its input file', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('Bash', {
          command:
            "python convert.py --input 'C:/work/input/source.csv' --output 'C:/work/out/report.csv'",
        }),
        toolUse('Edit', {
          file_path: 'C:/work/input/source.csv',
          old_string: 'a',
          new_string: 'b',
        }),
      ],
      'C:/work',
    );
    expect(files.map((file) => file.name)).toEqual(['report.csv']);
    expect(files[0].source).toBe('command');
  });

  it('hides a command candidate when an edit succeeded before the command wrote the file', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('Edit', {
          file_path: 'C:/work/config.json',
          old_string: 'a',
          new_string: 'b',
        }),
        toolUse('Bash', { command: "python gen.py > 'C:/work/config.json'" }),
      ],
      'C:/work',
    );
    expect(files).toEqual([]);
  });

  it('hides a command candidate when a file_change update succeeded before the command wrote the file', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('file_change', {
          changes: [
            {
              path: 'C:/work/config.json',
              kind: { type: 'update' },
              diff: '-a\n+b',
            },
          ],
        }),
        toolUse('Bash', { command: "python gen.py > 'C:/work/config.json'" }),
      ],
      'C:/work',
    );
    expect(files).toEqual([]);
  });

  it('keeps a command output when a later command rewrites it after an edit', () => {
    const files = collectGeneratedFiles(
      [
        toolUse('Bash', { command: "python gen.py > 'C:/work/out/report.csv'" }),
        toolUse('Edit', {
          file_path: 'C:/work/out/report.csv',
          old_string: 'a',
          new_string: 'b',
        }),
        toolUse('Bash', { command: "python post.py > 'C:/work/out/report.csv'" }),
      ],
      'C:/work',
    );
    expect(files.map((file) => file.name)).toEqual(['report.csv']);
    expect(files[0].source).toBe('command');
  });

  it('does not count failed or unfinished edits before a command', () => {
    const files = collectGeneratedFiles(
      [
        {
          ...toolUse('Edit', {
            file_path: 'C:/work/out/report.csv',
            old_string: 'a',
            new_string: 'b',
          }),
          toolUseId: 'failed-edit',
        },
        { role: 'tool_result', toolUseId: 'failed-edit', content: JSON.stringify({ ok: false }) },
        {
          ...toolUse('Edit', {
            file_path: 'C:/work/out/report.csv',
            old_string: 'a',
            new_string: 'b',
          }),
          toolUseId: 'pending-edit',
        },
        toolUse('Bash', { command: "python gen.py > 'C:/work/out/report.csv'" }),
      ],
      'C:/work',
    );
    expect(files.map((file) => file.name)).toEqual(['report.csv']);
    expect(files[0].source).toBe('command');
  });
});

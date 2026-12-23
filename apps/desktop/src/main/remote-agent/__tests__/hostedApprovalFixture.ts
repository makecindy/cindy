import fs from 'node:fs';
import path from 'node:path';
import { expect } from 'vitest';

export function createApprovalTarget(root: string, shell: 'bash' | 'cmd' | 'powershell') {
  const dir = fs.mkdtempSync(path.join(root, 'approval-'));
  expect(path.isAbsolute(dir)).toBe(true);
  expect(fs.realpathSync(dir)).toBe(dir);
  expect(path.dirname(dir)).toBe(root);
  expect(fs.readdirSync(dir)).toEqual([]);

  if (shell === 'cmd') {
    expect(dir).not.toMatch(/[!"%\r\n]/);
    return { dir, command: `rmdir "${dir}"` };
  }
  const target = process.platform === 'win32' ? dir.replaceAll('\\', '/') : dir;
  if (shell === 'powershell') {
    return { dir, command: `Remove-Item -LiteralPath '${target.replaceAll("'", "''")}'` };
  }
  const remove = process.platform === 'win32' ? 'rmdir' : 'rm -rf';
  return { dir, command: `${remove} -- '${target.replaceAll("'", "'\\''")}'` };
}

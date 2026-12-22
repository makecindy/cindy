import { readdirSync, readFileSync, statSync } from 'node:fs';
import { join, relative, sep } from 'node:path';
import { describe, expect, it } from 'vitest';

const RENDERER_ROOT = join(__dirname, '..');
const ALLOWED = new Set(['components/ui/confirm-dialog-provider.tsx']);

function sourceFiles(dir: string): string[] {
  return readdirSync(dir).flatMap((name) => {
    const path = join(dir, name);
    if (statSync(path).isDirectory()) {
      return ['__tests__', '__mocks__', 'generated'].includes(name) ? [] : sourceFiles(path);
    }
    return /\.(?:tsx?|css)$/.test(name) && !/\.(?:test|spec)\./.test(name) ? [path] : [];
  });
}

describe('modal-blocking 层的使用方', () => {
  it('只有 ConfirmDialogProvider 的 blocking 槽位使用 modal-blocking', () => {
    const users = sourceFiles(RENDERER_ROOT)
      .filter((path) => readFileSync(path, 'utf8').includes('modal-blocking'))
      .map((path) => relative(RENDERER_ROOT, path).split(sep).join('/'));
    expect(users.filter((file) => !ALLOWED.has(file))).toEqual([]);
    expect(users).toEqual([...ALLOWED]);
  });
});

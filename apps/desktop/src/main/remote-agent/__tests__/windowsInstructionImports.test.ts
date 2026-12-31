import { expect, it, vi } from 'vitest';

import { collectInstructionImports } from '../controller/projectFiles';

vi.mock('node:path', async (importOriginal) => {
  const original = await importOriginal<typeof import('node:path')>();
  return { ...original, default: original.win32 };
});

vi.mock('node:fs/promises', () => {
  const files = new Map([
    ['c:\\proj\\docs\\a.md', '@../DOCS/b.md @c:/PROJ/docs/c.md'],
    ['c:\\proj\\docs\\b.md', 'b'],
    ['c:\\proj\\docs\\c.md', 'c'],
  ]);
  return {
    default: {
      async stat(file: string) {
        const data = files.get(file.toLowerCase());
        return { isFile: () => data !== undefined, size: data?.length };
      },
      async readFile(file: string) {
        return Buffer.from(files.get(file.toLowerCase())!);
      },
    },
  };
});

it('preserves Windows import placement casing for a case-sensitive host', async () => {
  const claude = { path: 'CLAUDE.md', data: Buffer.from('@docs/a.md').toString('base64') };
  const files = await collectInstructionImports(
    { workingDir: 'C:\\proj', projectFiles: [claude], ancestorFiles: [], personal: { files: [] } },
    { env: {}, home: 'C:\\home' },
  );
  expect(Object.fromEntries(files.map(file => [file.path, Buffer.from(file.data, 'base64').toString()]))).toEqual({
    'docs/a.md': '@../DOCS/b.md @c.md',
    'DOCS/b.md': 'b',
    'docs/c.md': 'c',
  });
});

import fs from 'node:fs';
import path from 'node:path';
import { expect, it } from 'vitest';

it('starts settings reinstalls without wrapping them in a deadline', () => {
  const source = fs.readFileSync(path.resolve(__dirname, '../bootstrap-electron.ts'), 'utf8').replace(/\r\n?/g, '\n');
  const ports = /createManagedCliOperations\(\{\n([\s\S]*?)\n {4}\}\);/.exec(source)?.[1];
  expect(ports).toMatch(/^ {6}install: installManagedCli,$/m);
  expect(source).toMatch(/^ {6}return managedCliOperations\.run\(kind, action\);$/m);
  expect(source.match(/\binstallManagedCli\b/g)).toHaveLength(2);
});

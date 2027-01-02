import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';
import { describe, expect, it } from 'vitest';

describe('macOS disk-space native path wiring', () => {
  it('configures the Desktop addon from packaged or development resources', () => {
    const source = readFileSync(resolve(process.cwd(), 'src/main/index.ts'), 'utf8');

    expect(source).toContain(
      "import { configureMacImportantCapacityNativePath } from './worktree/idleWorktreeCleanup.js';",
    );
    expect(source).toContain('configureMacImportantCapacityNativePath(path.join(');
    expect(source).toContain(
      "app.isPackaged ? process.resourcesPath : path.join(app.getAppPath(), 'resources')",
    );
    expect(source).toContain("'tools/macos-disk-space/cindy-macos-disk-space.node'");
  });
});

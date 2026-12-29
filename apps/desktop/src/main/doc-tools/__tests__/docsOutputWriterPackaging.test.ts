import { EventEmitter } from 'node:events';
import { readFileSync } from 'node:fs';
import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';

import { describe, expect, it } from 'vitest';
import { createDocsOutputWriter, type DocsOutputWriterChildLike } from '../docsOutputWriterCore.js';

const desktopRoot = path.resolve(__dirname, '../../../..');

describe('docs output writer packaging', () => {
  it('ships the cwd-bound utility entry and forks that packaged file', () => {
    const forge = readFileSync(path.join(desktopRoot, 'forge.config.ts'), 'utf8');
    const controller = readFileSync(
      path.join(desktopRoot, 'src/main/doc-tools/docsOutputWriter.ts'),
      'utf8',
    );
    expect(forge).toContain("entry: 'src/main/doc-tools/docsOutputWriterUtilityProcess.ts'");
    expect(controller).toContain("path.join(__dirname, 'docsOutputWriterUtilityProcess.js')");
    expect(controller).toContain('cwd: rootDir');
    expect(controller).toContain('createDocsOutputWriter');
  });

  it('verifies grant currency before posting write requests and rejects symlinked outside parents', async () => {
    const tmp = await fs.realpath(await fs.mkdtemp(path.join(os.tmpdir(), 'docs-writer-core-')));
    const workDir = path.join(tmp, 'work');
    const outsideDir = path.join(tmp, 'outside');
    await fs.mkdir(workDir, { recursive: true });
    await fs.mkdir(outsideDir, { recursive: true });
    try {
      let posted = 0;
      let grantCurrent = true;
      const writeDocsOutput = createDocsOutputWriter((): DocsOutputWriterChildLike => {
        const emitter = new EventEmitter();
        queueMicrotask(() => {
          grantCurrent = false;
          emitter.emit('message', { type: 'ready' });
        });
        return {
          postMessage() {
            posted += 1;
          },
          on(event, listener) {
            emitter.on(event, listener);
          },
          kill() {
            return true;
          },
          stderr: null,
        };
      });

      await expect(
        writeDocsOutput({
          root: workDir,
          path: path.join(workDir, 'out.bin'),
          data: new Uint8Array([1, 2, 3]),
          overwrite: false,
          isCurrent: () => grantCurrent,
        }),
      ).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' });
      expect(posted).toBe(0);

      await expect(
        writeDocsOutput({
          root: workDir,
          path: path.join(outsideDir, 'out.bin'),
          data: new Uint8Array([1, 2, 3]),
          overwrite: false,
          authorizedOutsideWorkdir: false,
        }),
      ).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' });

      const symlinkParent = path.join(tmp, 'outside-link');
      await fs.symlink(outsideDir, symlinkParent);
      await expect(
        writeDocsOutput({
          root: workDir,
          path: path.join(symlinkParent, 'out.bin'),
          data: new Uint8Array([1, 2, 3]),
          overwrite: false,
          authorizedOutsideWorkdir: true,
        }),
      ).rejects.toMatchObject({ code: 'PATH_NOT_ALLOWED' });
    } finally {
      await fs.rm(tmp, { recursive: true, force: true });
    }
  });
});

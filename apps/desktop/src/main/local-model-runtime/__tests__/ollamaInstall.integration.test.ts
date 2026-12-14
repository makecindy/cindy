import { execFileSync } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, stat, writeFile } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { zstdCompressSync } from 'node:zlib';

import { describe, expect, it } from 'vitest';

import { extractOfficialArchive, resolveLinuxTarBin } from '../ollamaInstall.js';

describe('extractOfficialArchive Linux .tar.zst integration', () => {
  it.skipIf(process.platform === 'win32')(
    'extracts a real Linux .tar.zst archive via built-in zstd and marks bin/ollama executable',
    async () => {
      const root = await mkdtemp(path.join(os.tmpdir(), 'ollama-zst-'));
      try {
        const srcDir = path.join(root, 'src');
        await mkdir(path.join(srcDir, 'bin'), { recursive: true });
        await writeFile(path.join(srcDir, 'bin', 'ollama'), '#!/bin/sh\necho ollama\n', 'utf8');
        const tarPath = path.join(root, 'ollama.tar');
        const tarBin = process.platform === 'linux' ? await resolveLinuxTarBin() : '/usr/bin/tar';
        execFileSync(tarBin, ['-cf', tarPath, '-C', srcDir, 'bin/ollama']);
        const archivePath = path.join(root, 'ollama-linux-arm64.tar.zst');
        await writeFile(archivePath, zstdCompressSync(await readFile(tarPath)));

        const destDir = path.join(root, 'dest');
        const binary = await extractOfficialArchive(archivePath, destDir, 'linux');
        expect(binary).toBe(path.join(destDir, 'bin', 'ollama'));
        expect((await stat(binary)).mode & 0o111).not.toBe(0);

        const corruptPath = path.join(root, 'corrupt.tar.zst');
        await writeFile(corruptPath, Buffer.from('not-valid-zstd-data'));
        await expect(
          extractOfficialArchive(corruptPath, path.join(root, 'dest-bad'), 'linux'),
        ).rejects.toThrow();
      } finally {
        await rm(root, { recursive: true, force: true });
      }
    },
  );
});

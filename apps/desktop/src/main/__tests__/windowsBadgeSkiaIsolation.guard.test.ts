import fs from 'node:fs';
import path from 'node:path';
import { describe, expect, it } from 'vitest';

const desktopRoot = path.resolve(__dirname, '../../..');

function listSources(directory: string): string[] {
  return fs.readdirSync(directory, { withFileTypes: true }).flatMap((entry) => {
    const absolute = path.join(directory, entry.name);
    if (entry.isDirectory()) return entry.name === '__tests__' ? [] : listSources(absolute);
    return /\.(?:ts|tsx|mts|cts)$/.test(entry.name) && !/\.test\./.test(entry.name)
      ? [absolute]
      : [];
  });
}

describe('Windows taskbar badge Skia isolation', () => {
  it('keeps Skia out of the main process: only isolated utility-process entries import @napi-rs/canvas', () => {
    const importers = listSources(path.join(desktopRoot, 'src/main'))
      .filter((file) => /['"]@napi-rs\/canvas['"]/.test(fs.readFileSync(file, 'utf8')))
      .map((file) => path.relative(desktopRoot, file).split(path.sep).join('/'))
      .sort();
    expect(importers).toEqual([
      'src/main/reviewer/pdfNodeDomPolyfills.ts',
      'src/main/reviewer/reviewPdfRuntimeDeps.ts',
      'src/main/windowsBadgeRenderProcess.ts',
    ]);
  });

  it('packages the badge renderer as a dedicated utility process with a minimal environment', () => {
    const forge = fs.readFileSync(path.join(desktopRoot, 'forge.config.ts'), 'utf8');
    const host = fs.readFileSync(
      path.join(desktopRoot, 'src/main/windowsBadgeRenderHost.ts'),
      'utf8',
    );
    const viteConfig = fs.readFileSync(
      path.join(desktopRoot, 'vite.windows-badge-process.config.ts'),
      'utf8',
    );
    expect(forge).toContain("entry: 'src/main/windowsBadgeRenderProcess.ts'");
    expect(forge).toContain("config: 'vite.windows-badge-process.config.ts'");
    expect(forge).toContain('...reviewPdfRuntimePackages(targetPlatform, targetArch)');
    expect(viteConfig).toContain("external: ['@napi-rs/canvas']");
    expect(host).toContain("path.join(__dirname, 'windowsBadgeRenderProcess.js')");
    expect(host).toContain('utilityProcess.fork');
    expect(host).toContain('const env: NodeJS.ProcessEnv = {}');
    expect(host).not.toContain('...process.env');
    expect(host).toContain("stdio: 'ignore'");
  });
});

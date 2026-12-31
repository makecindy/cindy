import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('usage widget account picker Swift intent', () => {
  it('uses the sparkles symbol for smart routes and keeps nested legacy account logos', ({ skip }) => {
    if (process.platform !== 'darwin') return skip();
    const dir = mkdtempSync(join(tmpdir(), 'cindy-widget-picker-'));
    try {
      const binary = join(dir, 'widget-picker');
      const target = `${process.arch === 'x64' ? 'x86_64' : 'arm64'}-apple-macos14.0`;
      const compiled = spawnSync('xcrun', [
        'swiftc',
        '-swift-version', '5',
        '-parse-as-library',
        '-target', target,
        '-module-cache-path', join(dir, 'module-cache'),
        resolve(process.cwd(), 'plugins/usage-widgets/UsageWidgetModel.swift'),
        resolve(process.cwd(), 'plugins/usage-widgets/ComputerIntent.swift'),
        resolve(process.cwd(), 'scripts/test-usage-widget-account-picker.swift'),
        '-o', binary,
      ], { encoding: 'utf8', timeout: 120_000, killSignal: 'SIGKILL' });
      if ((compiled.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return skip();
      if (compiled.error) throw compiled.error;
      expect(compiled.status, compiled.stderr).toBe(0);
      const run = spawnSync(binary, [], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
      if (run.error) throw run.error;
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('PASS: usage widget account picker contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 150_000);
});

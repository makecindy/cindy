import { mkdtempSync, rmSync } from 'node:fs';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { spawnSync } from 'node:child_process';
import { describe, expect, it } from 'vitest';

describe('usage widget two-window Swift model', () => {
  it('decodes both windows, missing windows, equal/high/exhausted pairs and keeps cycleFill', ({ skip }) => {
    const dir = mkdtempSync(join(tmpdir(), 'cindy-widget-windows-'));
    try {
      const binary = join(dir, 'widget-windows');
      const compiled = spawnSync('swiftc', [
        resolve(process.cwd(), 'plugins/usage-widgets/UsageWidgetModel.swift'),
        resolve(process.cwd(), 'scripts/test-usage-widget-windows.swift'),
        '-o', binary,
      ], { encoding: 'utf8', timeout: 60_000, killSignal: 'SIGKILL' });
      if ((compiled.error as NodeJS.ErrnoException | undefined)?.code === 'ENOENT') return skip();
      if (compiled.error) throw compiled.error;
      expect(compiled.status, compiled.stderr).toBe(0);
      const run = spawnSync(binary, [], { encoding: 'utf8', timeout: 15_000, killSignal: 'SIGKILL' });
      if (run.error) throw run.error;
      expect(run.status, run.stderr).toBe(0);
      expect(run.stdout).toContain('PASS: usage widget two-window contract');
    } finally {
      rmSync(dir, { recursive: true, force: true });
    }
  }, 90_000);
});

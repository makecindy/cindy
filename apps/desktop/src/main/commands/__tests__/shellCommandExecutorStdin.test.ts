import fs from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it } from 'vitest';

import { runShellCommand } from '../shellCommandExecutor';

const tempDirs: string[] = [];

afterEach(async () => {
  for (const dir of tempDirs.splice(0)) {
    await fs.rm(dir, { recursive: true, force: true });
  }
});

async function makeTempDir(): Promise<string> {
  const dir = await fs.mkdtemp(path.join(os.tmpdir(), 'cindy-cmd-stdin-'));
  tempDirs.push(dir);
  return dir;
}

describe('runShellCommand non-interactive stdin', () => {
  it('delivers immediate EOF to child processes that read stdin', async () => {
    const dir = await makeTempDir();
    const scriptPath = path.join(dir, 'read-stdin.cjs');
    await fs.writeFile(
      scriptPath,
      [
        "const timer = setTimeout(() => { process.stderr.write('STILL_WAITING_FOR_STDIN'); process.exit(42); }, 1500);",
        "let data = '';",
        "process.stdin.setEncoding('utf8');",
        "process.stdin.on('data', (chunk) => { data += chunk; });",
        "process.stdin.on('end', () => { clearTimeout(timer); process.stdout.write('EOF:' + data.length); });",
      ].join('\n'),
      'utf8',
    );

    const result = await runShellCommand({
      cmdLine: `"${process.execPath}" "${scriptPath}"`,
      cwd: dir,
    });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout).toBe('EOF:0');
    expect(result.stderr).toBe('');
  });

  it('does not hang on sort without file arguments', async () => {
    const result = await runShellCommand({ cmdLine: 'sort', cwd: os.tmpdir() });

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(result.stdout.trim()).toBe('');
  });

  it('preserves explicit stdin file redirection', async () => {
    const dir = await makeTempDir();
    const inputPath = path.join(dir, 'lines.txt');
    await fs.writeFile(inputPath, 'charlie\nalpha\nbravo\n', 'utf8');

    const result = await runShellCommand({ cmdLine: `sort < "${inputPath}"`, cwd: dir });
    const lines = result.stdout
      .replace(/\r\n/g, '\n')
      .trim()
      .split('\n');

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(lines).toEqual(['alpha', 'bravo', 'charlie']);
  });

  it('preserves shell pipelines feeding stdin', async () => {
    const dir = await makeTempDir();
    const emitPath = path.join(dir, 'emit.cjs');
    await fs.writeFile(emitPath, "process.stdout.write('charlie\\nalpha\\nbravo\\n');\n", 'utf8');

    const result = await runShellCommand({
      cmdLine: `"${process.execPath}" "${emitPath}" | sort`,
      cwd: dir,
    });
    const lines = result.stdout
      .replace(/\r\n/g, '\n')
      .trim()
      .split('\n');

    expect(result.timedOut).toBe(false);
    expect(result.exitCode).toBe(0);
    expect(lines).toEqual(['alpha', 'bravo', 'charlie']);
  });
});

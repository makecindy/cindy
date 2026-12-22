import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { RemoteExecutor } from '../executor';
import { ExecutorGate } from '../gate';
import { ExecutorWorkspace } from '../workspace';
import './foregroundScopeFixture.js';

const SYSTEM_PATH = '/usr/bin:/bin';
const LOCATE_PKILL = 'command -v pkill';
const GUARDED_PKILL = /\/cindy-pkill-guard-[^/]+\/bin\/pkill$/m;

let root: string;
let executor: RemoteExecutor;

function createExecutor(rgPath: string): RemoteExecutor {
  const workspace = new ExecutorWorkspace({ workingDir: root });
  return new RemoteExecutor({
    workspace,
    gate: new ExecutorGate(workspace, 'full'),
    rgPath,
    tempDir: path.join(root, 'shell-temp'),
  });
}

function text(result: { content: Array<{ type: string; text?: string }> }): string {
  return result.content.map((item) => item.text ?? '').join('');
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-exec-pkill-')));
  vi.stubEnv('HOME', root);
  vi.stubEnv('PATH', SYSTEM_PATH);
});

afterEach(async () => {
  await executor.close();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === 'darwin')('forwarded commands on macOS', () => {
  it.each([
    { shell: '/bin/zsh', rgPath: 'unused' },
    { shell: '/bin/bash', rgPath: 'unused' },
    { shell: '/bin/zsh', rgPath: '/opt/cindy-test-tools/rg' },
    { shell: '/bin/zsh', rgPath: '/usr/bin/rg' },
  ])('resolves pkill to the guard in $shell with ripgrep at $rgPath', async ({ shell, rgPath }) => {
    vi.stubEnv('SHELL', shell);
    executor = createExecutor(rgPath);

    expect(text(await executor.callTool('Bash', { command: LOCATE_PKILL }))).toMatch(GUARDED_PKILL);
    expect(process.env.PATH).toBe(SYSTEM_PATH);
  });

  it('resolves pkill to the guard in background commands', async () => {
    executor = createExecutor('unused');
    const started = text(await executor.callTool('Bash', { command: LOCATE_PKILL, run_in_background: true }));
    const id = /ID: (bash_[0-9a-f]+)/.exec(started)?.[1];

    let output = '';
    await vi.waitFor(async () => {
      output += text(await executor.callTool('BashOutput', { bash_id: id }));
      expect(output).toContain('<status>completed</status>');
    }, { timeout: 10_000 });

    expect(output).toMatch(GUARDED_PKILL);
  });

  it('resolves pkill to the guard in commands forwarded for Pi', async () => {
    executor = createExecutor('unused');

    const result = await executor.handle('exec.run', { command: LOCATE_PKILL }) as { output: string };

    expect(Buffer.from(result.output, 'base64').toString()).toMatch(GUARDED_PKILL);
  });
});

describe.skipIf(process.platform === 'win32')('forwarded commands on other systems', () => {
  it('keeps the inherited PATH', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    executor = createExecutor('unused');
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      const output = text(await executor.callTool('Bash', { command: 'printf "path=%s" "$PATH"' }));
      expect(output).toContain(`path=${SYSTEM_PATH}`);
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

import './foregroundScopeFixture.js';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it } from 'vitest';

import { RemoteExecutor } from '../executor';
import { ExecutorGate } from '../gate';
import { ExecutorWorkspace } from '../workspace';

const SHOW = 'echo "$CARGO_BUILD_JOBS/$VITEST_MAX_FORKS"; sh -c \'echo "$CARGO_BUILD_JOBS"\'';

describe.skipIf(process.platform === 'win32')('thread limits for forwarded commands', () => {
  let root: string;
  let limits: Record<string, string>;
  let executor: RemoteExecutor;

  beforeEach(() => {
    root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-command-limits-')));
    limits = { CARGO_BUILD_JOBS: '9', VITEST_MAX_FORKS: '9' };
    const workspace = new ExecutorWorkspace({ workingDir: root });
    executor = new RemoteExecutor({
      workspace, gate: new ExecutorGate(workspace, 'normal'), rgPath: 'unused',
      tempDir: path.join(root, 'tmp'), commandLimits: () => limits,
    });
  });

  afterEach(async () => {
    await executor.close();
    fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
  });

  const output = async (args: Record<string, unknown>) => {
    const result = await executor.callTool('Bash', args);
    return result.content.map((item) => ('text' in item ? item.text : '')).join('');
  };

  it('reach foreground commands and follow the current setting', async () => {
    expect(await output({ command: SHOW })).toBe('9/9\n9');
    limits = { CARGO_BUILD_JOBS: '5', VITEST_MAX_FORKS: '5' };
    expect(await output({ command: SHOW })).toBe('5/5\n5');
  });

  it('reach background commands', async () => {
    const file = path.join(root, 'seen.txt');
    await output({ command: `(${SHOW}) > "${file}"`, run_in_background: true });
    await expect.poll(() => (fs.existsSync(file) ? fs.readFileSync(file, 'utf8') : ''), { timeout: 5000 }).toBe('9/9\n9\n');
  });
});

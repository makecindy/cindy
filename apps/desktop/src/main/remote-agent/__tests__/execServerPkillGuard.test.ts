import { spawnSync } from 'node:child_process';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import { ExecServerRelay } from '../controller/execServerRelay';
import { ExecutorWorkspace } from '../executor/workspace';

const SYSTEM_PATH = '/usr/bin:/bin';
const LOCATE_PKILL = 'command -v pkill';
const GUARDED_PKILL = /\/cindy-pkill-guard-[^/]+\/bin\/pkill$/m;

let root: string;
let relay: ExecServerRelay;

async function captureExecServerEnv(env?: NodeJS.ProcessEnv): Promise<NodeJS.ProcessEnv> {
  const captured = path.join(root, 'env.json');
  const codexPath = path.join(root, 'codex');
  fs.writeFileSync(codexPath, `#!/bin/sh\nexec '${process.execPath.replaceAll("'", "'\\''")}' "$0.cjs" "$@"\n`, { mode: 0o700 });
  fs.writeFileSync(`${codexPath}.cjs`, [
    'const fs = require("node:fs");',
    `fs.writeFileSync(${JSON.stringify(captured + '.partial')}, JSON.stringify(process.env));`,
    `fs.renameSync(${JSON.stringify(captured + '.partial')}, ${JSON.stringify(captured)});`,
    '',
  ].join('\n'));
  relay = new ExecServerRelay({
    codexPath,
    cwd: root,
    workspace: new ExecutorWorkspace({ workingDir: root }),
    authorize: () => ({ ok: true }),
    push: async () => undefined,
    ...(env ? { env } : {}),
  });
  relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
  await vi.waitFor(() => expect(fs.existsSync(captured)).toBe(true), { timeout: 10_000 });
  return JSON.parse(fs.readFileSync(captured, 'utf8')) as NodeJS.ProcessEnv;
}

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-pkill-')));
});

afterEach(() => {
  relay.close();
  vi.unstubAllEnvs();
  fs.rmSync(root, { recursive: true, force: true });
});

describe.runIf(process.platform === 'darwin')('exec-server environment on macOS', () => {
  it.each(['supplied', 'inherited'] as const)('resolves pkill to the guard in a login shell with the %s environment', async (source) => {
    vi.stubEnv('HOME', root);
    vi.stubEnv('PATH', SYSTEM_PATH);
    vi.stubEnv('ZDOTDIR', undefined);
    vi.stubEnv('BASH_ENV', undefined);
    const supplied = { HOME: root, PATH: SYSTEM_PATH };

    const env = await captureExecServerEnv(source === 'supplied' ? supplied : undefined);
    const result = spawnSync(os.userInfo().shell ?? '/bin/zsh', ['-lc', LOCATE_PKILL], { env, encoding: 'utf8' });

    expect(result.stdout).toMatch(GUARDED_PKILL);
    expect(supplied).toEqual({ HOME: root, PATH: SYSTEM_PATH });
    expect(process.env.PATH).toBe(SYSTEM_PATH);
    expect(process.env.ZDOTDIR).toBeUndefined();
  });
});

describe.skipIf(process.platform === 'win32')('exec-server environment on other systems', () => {
  it('passes the supplied environment through unchanged', async () => {
    const platform = Object.getOwnPropertyDescriptor(process, 'platform')!;
    try {
      Object.defineProperty(process, 'platform', { ...platform, value: 'linux' });
      const env = await captureExecServerEnv({ HOME: root, PATH: SYSTEM_PATH });
      expect(env).toMatchObject({ HOME: root, PATH: SYSTEM_PATH });
      expect(env).not.toHaveProperty('ZDOTDIR');
      expect(env).not.toHaveProperty('BASH_ENV');
    } finally {
      Object.defineProperty(process, 'platform', platform);
    }
  });
});

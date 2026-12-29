import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';

import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

import type { RemoteAgentPushFrame } from '@cindy/device-link';
import { ExecServerRelay } from '../controller/execServerRelay';
import { ExecutorWorkspace } from '../executor/workspace';

const EXIT_ON_INPUT = "process.stdin.once('data', () => process.exit(3));";
const STOP_READING = "require('node:fs').closeSync(0); setInterval(() => {}, 60_000);";

let root: string;
let relay: ExecServerRelay | undefined;

beforeEach(() => {
  root = fs.realpathSync(fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-relay-stdin-')));
});

afterEach(() => {
  relay?.close();
  relay = undefined;
  fs.rmSync(root, { recursive: true, force: true, maxRetries: 10, retryDelay: 100 });
});

async function writeLargeFile(execServer: string, needsApproval: boolean) {
  fs.writeFileSync(path.join(root, 'exec-server'), execServer);
  const frames: RemoteAgentPushFrame[] = [];
  const warn = vi.fn();
  let approved = !needsApproval;
  relay = new ExecServerRelay({
    codexPath: process.execPath,
    cwd: root,
    workspace: new ExecutorWorkspace({ workingDir: root }),
    authorize: () => (approved ? { ok: true } : { ok: false, reason: 'needs confirmation' }),
    confirm: async () => (approved = true),
    push: async (batch) => { frames.push(...batch); },
    log: { warn },
  });
  relay.handle({ t: 'ws', connId: 'c1', kind: 'open', path: '/ws/exec-server' });
  relay.handle({ t: 'ws', connId: 'c1', kind: 'message', data: JSON.stringify({
    id: 1,
    method: 'fs/writeFile',
    params: { path: path.join(root, 'large.bin'), dataBase64: Buffer.alloc(4 * 1024 * 1024).toString('base64') },
  }) });
  await vi.waitFor(() => expect(frames).toContainEqual({ connId: 'c1', kind: 'close' }), { timeout: 10_000 });
  expect(relay.busy()).toBe(false);
  return warn;
}

describe.each([
  { approval: 'without approval', needsApproval: false },
  { approval: 'after approval', needsApproval: true },
])('exec-server stdin during a large write $approval', ({ needsApproval }) => {
  it('closes the connection and keeps the exit code when exec-server exits', async () => {
    const warn = await writeLargeFile(EXIT_ON_INPUT, needsApproval);
    expect(warn).toHaveBeenCalledWith('remote agent: exec-server exited', expect.objectContaining({ exitCode: 3 }));
  });

  it.skipIf(process.platform === 'win32')('closes the connection when exec-server stops reading but keeps running', async () => {
    const warn = await writeLargeFile(STOP_READING, needsApproval);
    expect(warn).toHaveBeenCalledWith('remote agent: exec-server input closed', { connId: 'c1', code: 'EPIPE' });
    expect(warn).toHaveBeenCalledWith('remote agent: exec-server exited', expect.objectContaining({ signal: 'SIGTERM' }));
  });
});

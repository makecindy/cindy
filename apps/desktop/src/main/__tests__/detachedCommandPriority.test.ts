import { spawn } from 'node:child_process';
import { once } from 'node:events';

import { afterEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({ app: { getPath: () => '', getAppPath: () => '', on: vi.fn(), isPackaged: false } }));

import { scanAgentProcessTree } from '../agent-process-priority';
import {
  _resetCodexProcessRegistryForTests,
  listDetachedCommandGroups,
  listTaskExecutorProcesses,
  trackTaskExecutionProcess,
} from '../process-monitor/codex-process-registry';

describe.skipIf(process.platform === 'win32')('scripts that outlive the command that started them', () => {
  let groupId: number | undefined;

  afterEach(() => {
    if (groupId) {
      try { process.kill(-groupId, 'SIGKILL'); } catch { expect(listDetachedCommandGroups()).toEqual([]); }
    }
    _resetCodexProcessRegistryForTests();
  });

  it('stay covered until the last one exits', async () => {
    const command = spawn('sh', ['-c', 'nohup sleep 30 >/dev/null 2>&1 & echo $!'], {
      detached: true, stdio: ['ignore', 'pipe', 'ignore'],
    });
    groupId = command.pid!;
    trackTaskExecutionProcess(command, 'claude', 'test');
    const [chunk] = await once(command.stdout, 'data') as [Buffer];
    await once(command, 'exit');
    const detachedPid = Number(chunk.toString().trim());

    expect(listTaskExecutorProcesses()).toEqual([]);
    expect(listDetachedCommandGroups()).toEqual([{ groupId, kind: 'claude' }]);
    const rows = await scanAgentProcessTree({ listTaskExecutorProcesses, listDetachedCommandGroups }, []);
    expect(rows.find((row) => row.pid === detachedPid)).toMatchObject({ kind: 'claude' });

    process.kill(detachedPid, 'SIGKILL');
    await expect.poll(() => listDetachedCommandGroups()).toEqual([]);
  });

  it('are not remembered when nothing is left behind', async () => {
    const command = spawn('sh', ['-c', 'true'], { detached: true, stdio: 'ignore' });
    trackTaskExecutionProcess(command, 'codex', 'test');
    await once(command, 'close');
    expect(listDetachedCommandGroups()).toEqual([]);
  });
});

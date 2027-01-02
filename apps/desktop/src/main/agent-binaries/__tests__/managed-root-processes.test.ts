import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, expect, it, vi } from 'vitest';

const state = vi.hoisted(() => ({
  userData: '',
  ipcHandle: vi.fn(),
  ipcRemoveHandler: vi.fn(),
}));

vi.mock('electron', () => ({
  app: {
    isPackaged: true,
    getPath: () => state.userData,
    getVersion: () => '1.0.0',
    getAppMetrics: () => [],
  },
  ipcMain: { handle: state.ipcHandle, removeHandler: state.ipcRemoveHandler },
  webContents: { getAllWebContents: () => [] },
  BrowserWindow: { fromWebContents: () => ({}) },
}));

vi.mock('../../security/trustedAppRenderer.js', () => ({
  assertTrustedAppRendererEvent: () => {},
  isTrustedAppRendererWindow: () => true,
}));

vi.mock('../../logger', () => ({
  createLogger: () => ({ info: vi.fn(), warn: vi.fn(), debug: vi.fn(), error: vi.fn() }),
}));

import { PROCESS_MONITOR_SAMPLE_CHANNEL, PROCESS_MONITOR_SUBSCRIBE_CHANNEL } from '../../../shared/processMonitor.js';
import { classifyAgentCommandLine } from '../../agent-process-priority.js';
import { startDesktopAgentProcessPriorityWatcher } from '../../agent-process-priority.desktop.js';
import { selectInitialEngineRoot } from '../managed-root.js';
import { buildChildrenByParent, type OsProcessRow, type OsProcessSnapshot } from '../../process-monitor/agent-scan.js';
import { _resetProcessMonitorIpcForTests, registerProcessMonitorIpc } from '../../process-monitor/ipc.js';

const SELF_PID = 4242;

function row(partial: Partial<OsProcessRow> & { pid: number; ppid: number }): OsProcessRow {
  return {
    state: 'S',
    cmdLineLower: '',
    memoryKb: 0,
    cpuPercent: 0,
    cpuTimeMs: null,
    startIdentity: `start:${partial.pid}`,
    ...partial,
  };
}

afterEach(() => {
  _resetProcessMonitorIpcForTests();
  state.ipcHandle.mockClear();
  state.ipcRemoveHandler.mockClear();
  if (state.userData) {
    selectInitialEngineRoot('');
    fs.rmSync(state.userData, { recursive: true, force: true });
    state.userData = '';
  }
});

it('registers the chosen managed engine directory for agent process priority discovery', () => {
  state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-root-priority-'));
  const engineRoot = path.join(state.userData, 'Custom Engines');
  fs.mkdirSync(engineRoot);
  selectInitialEngineRoot(engineRoot);
  const watcher = startDesktopAgentProcessPriorityWatcher();
  try {
    expect(classifyAgentCommandLine(path.join(engineRoot, 'claude-code', '2.1.219', 'claude').toLowerCase())).toBe('claude');
    expect(classifyAgentCommandLine(path.join(engineRoot, 'codex-package', '0.180.0', 'bin', 'codex').toLowerCase())).toBe('codex');
  } finally {
    watcher.stop();
  }
});

it('lists Claude Code and Codex running from a chosen managed engine directory as agent processes', async () => {
  state.userData = fs.mkdtempSync(path.join(os.tmpdir(), 'managed-root-processes-'));
  const engineRoot = path.join(state.userData, 'Custom Engines');
  fs.mkdirSync(engineRoot);
  selectInitialEngineRoot(engineRoot);

  const claudeCmd = path.join(engineRoot, 'claude-code', '2.1.219', 'claude').toLowerCase();
  const codexCmd = path.join(engineRoot, 'codex-package', '0.180.0', 'bin', 'codex').toLowerCase();
  const rows = [
    row({ pid: 5101, ppid: SELF_PID, cmdLineLower: `${claudeCmd} --setting-sources user`, cpuPercent: 12, memoryKb: 256_000 }),
    row({ pid: 5102, ppid: SELF_PID, cmdLineLower: `${codexCmd} app-server`, cpuPercent: 8, memoryKb: 128_000 }),
  ];
  const snapshot: OsProcessSnapshot = { rows, childrenByParent: buildChildrenByParent(rows) };

  registerProcessMonitorIpc({
    scanOsProcesses: async () => snapshot,
    scanOsProcessesSync: () => snapshot,
    resolveAgentProcessRegistration: () => null,
    platform: 'linux',
    selfPid: SELF_PID,
    sampleIntervalMs: 60_000,
  });

  const subscribe = state.ipcHandle.mock.calls.find(([channel]) => channel === PROCESS_MONITOR_SUBSCRIBE_CHANNEL)?.[1] as
    ((event: { sender: unknown }) => void) | undefined;
  expect(subscribe).toBeDefined();
  const sender = { isDestroyed: () => false, send: vi.fn(), once: vi.fn(), removeListener: vi.fn() };
  subscribe!({ sender });

  await vi.waitFor(() => {
    const call = sender.send.mock.calls.find(([channel]) => channel === PROCESS_MONITOR_SAMPLE_CHANNEL);
    expect(call).toBeDefined();
    const sample = call![1] as { entries: Array<{ pid: number; kind: string }> };
    expect(sample.entries).toEqual(expect.arrayContaining([
      expect.objectContaining({ pid: 5101, kind: 'agent-claude' }),
      expect.objectContaining({ pid: 5102, kind: 'agent-codex' }),
    ]));
  });
});

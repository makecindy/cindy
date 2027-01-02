import { describe, expect, it, vi } from 'vitest';

import type { ProcessMonitorSample } from '../../../shared/processMonitor.js';
import type { OsProcessRow, OsProcessSnapshot } from '../agent-scan.js';
import { formatWin32ProcessTableForAgentScan } from '../../utils/win32NativeProbe.js';
import { buildChildrenByParent, parseWindowsProcessTable } from '../agent-scan.js';
import {
  createProcessMonitorSampler,
  type ChromiumProcessMetric,
  type ProcessMonitorSamplerDeps,
} from '../sampler.js';

const SELF_PID = 100;

it('tracks the registered task and all its children while reading current activity each sample', async () => {
  let busy = false;
  const { sampler } = makeHarness({
    snapshot: snapshotOf([
      osRow({ pid: 801, ppid: SELF_PID, cmdLineLower: 'codex-marker', memoryKb: 200 }),
      osRow({ pid: 802, ppid: 801, memoryKb: 150, cpuPercent: 43 }),
    ]),
    deps: {
      resolveAgentProcessRegistration: (_pid, purpose) => ({
        kind: 'codex', role: 'task-host', sessionId: 'a', instanceId: 'one',
        registeredAtMs: purpose === 'sample' ? 2000 : undefined,
      }),
      resolveSessionLabel: () => 'Build',
      isSessionBusy: () => busy,
    },
  });
  await sampler.sample();
  expect(entryByPid(await sampler.sample(), 801)).toMatchObject({
    sessionId: 'a', sessionLabel: 'Build', busy: false, registeredAtMs: 2000,
    cpuPercent: 43, memoryKb: 350, processCount: 2,
  });
  busy = true;
  expect(entryByPid(await sampler.sample(), 801)?.busy).toBe(true);
});

function osRow(partial: Partial<OsProcessRow> & { pid: number; ppid: number }): OsProcessRow {
  return {
    state: null,
    cmdLineLower: '',
    memoryKb: 0,
    cpuPercent: 0,
    cpuTimeMs: null,
    startIdentity: `start:${partial.pid}`,
    ...partial,
  };
}

function snapshotOf(rows: OsProcessRow[]): OsProcessSnapshot {
  return { rows, childrenByParent: buildChildrenByParent(rows) };
}

function metric(partial: Partial<ChromiumProcessMetric> & { pid: number }): ChromiumProcessMetric {
  return {
    type: 'Utility',
    cpu: { percentCPUUsage: 1 },
    memory: { workingSetSize: 1024 },
    ...partial,
  };
}

interface HarnessOverrides {
  metrics?: ChromiumProcessMetric[];
  snapshot?: OsProcessSnapshot;
  deps?: Partial<ProcessMonitorSamplerDeps>;
}

function makeHarness(overrides: HarnessOverrides = {}) {
  const state = {
    metrics: overrides.metrics ?? [],
    snapshot: overrides.snapshot ?? snapshotOf([]),
    nowMs: 10_000,
    scanCalls: 0,
  };
  const log = { warn: vi.fn() };
  const sampler = createProcessMonitorSampler({
    getMetrics: () => state.metrics,
    scanOsProcesses: () => {
      state.scanCalls += 1;
      return Promise.resolve(state.snapshot);
    },
    describeRendererProcess: () => null,
    classify: (cmd) => {
      if (cmd.includes('claude-marker')) return 'claude';
      if (cmd.includes('codex-marker')) return 'codex';
      if (cmd.includes('pi-marker')) return 'pi';
      return null;
    },
    resolveAgentProcessRegistration: (pid) => {
      const row = state.snapshot.rows.find((candidate) => candidate.pid === pid);
      if (!row) return null;
      const kind = row.cmdLineLower.includes('claude-marker')
        ? 'claude'
        : row.cmdLineLower.includes('codex-marker')
          ? 'codex'
          : row.cmdLineLower.includes('pi-marker')
            ? 'pi'
            : null;
      return kind
        ? { kind, role: 'task-host', sessionId: null, instanceId: `start:${pid}` }
        : null;
    },
    selfPid: SELF_PID,
    log,
    osScanIntervalMs: 5_000,
    now: () => state.nowMs,
    ...overrides.deps,
  });
  return { state, sampler, log };
}

function entryByPid(sample: ProcessMonitorSample, pid: number) {
  return sample.entries.find((e) => e.pid === pid);
}

describe('createProcessMonitorSampler', () => {
  it.each(['codex', 'claude', 'pi', 'acp'] as const)('counts only registered %s execution trees and never offers to terminate them', async (kind) => {
    const { sampler, state } = makeHarness({
      metrics: [metric({ pid: 322 })],
      snapshot: snapshotOf([
        osRow({ pid: 321, ppid: SELF_PID, cmdLineLower: 'bash script.sh', memoryKb: 90 }),
        osRow({ pid: 322, ppid: 321, cmdLineLower: 'node build', cpuPercent: 70, memoryKb: 230 }),
        osRow({ pid: 323, ppid: SELF_PID, cmdLineLower: 'bash script.sh', memoryKb: 600 }),
        osRow({ pid: 324, ppid: 999, cmdLineLower: 'bash script.sh', memoryKb: 200 }),
      ]),
      deps: {
        resolveAgentProcessRegistration: pid => pid === 323 ? null : {
          kind, role: 'task-executor', sessionId: 'build', instanceId: 'command', registeredAtMs: 9999,
        },
        resolveSessionLabel: () => 'Build',
      },
    });
    await sampler.sample();
    expect((await sampler.sample()).entries).toMatchObject([{
      pid: 321, kind: `agent-${kind}`, processCount: 2, cpuPercent: 70, memoryKb: 320,
      sessionId: 'build', sessionLabel: 'Build', processInstanceId: 'command', terminable: false,
    }]);
    expect(state.scanCalls).toBe(1);
  });

  it('drops exited executions from a cached scan and rejects a replacement with the same PID', async () => {
    let task: string | null = 'first';
    const { sampler, state } = makeHarness({
      snapshot: snapshotOf([osRow({ pid: 331, ppid: SELF_PID, cmdLineLower: 'codex-marker exec-server' })]),
      deps: {
        resolveAgentProcessRegistration: () => task ? {
          kind: 'codex', role: 'task-executor', sessionId: task, instanceId: task,
          registeredAtMs: 10000,
        } : null,
        resolveSessionLabel: id => id,
      },
    });
    await sampler.sample();
    expect(entryByPid(await sampler.sample(), 331)?.sessionId).toBe('first');
    task = null;
    expect((await sampler.sample()).entries).toEqual([]);
    task = 'second';
    state.nowMs += 2;
    expect((await sampler.sample()).entries).toEqual([]);
    state.nowMs += 5000;
    await sampler.sample();
    expect(entryByPid(await sampler.sample(), 331)?.sessionId).toBe('second');
  });

  it('ignores executions started while an OS scan was in flight', async () => {
    const { sampler, state } = makeHarness({
      snapshot: snapshotOf([osRow({ pid: 332, ppid: SELF_PID, cmdLineLower: 'bash' })]),
      deps: {
        resolveAgentProcessRegistration: () => ({
          kind: 'pi', role: 'task-executor', sessionId: 'late', instanceId: 'new', registeredAtMs: 10001,
        }),
        resolveSessionLabel: id => id,
      },
    });
    const pending = sampler.sample();
    state.nowMs += 2;
    expect((await pending).entries).toEqual([]);
    state.nowMs += 5000;
    await sampler.sample();
    expect(entryByPid(await sampler.sample(), 332)?.sessionId).toBe('late');
  });

  it('命令行保留目录联接时按系统映像路径采样', async () => {
    const executable = 'D:\\codex\\1.2.3\\codex.exe';
    const start = '638901092960000000';
    const rows = parseWindowsProcessTable(formatWin32ProcessTableForAgentScan([{
      pid: 301, ppid: SELF_PID, executableName: 'codex.exe', executablePath: executable,
      commandLine: 'D:\\codex\\current\\codex.exe app-server', creationTimeTicks: start,
      workingSetBytes: 4096, cpuTime100ns: 0,
    }]));
    const { sampler } = makeHarness({
      snapshot: snapshotOf(rows),
      deps: {
        listLocalAgentProcesses: () => [{ pid: 301, kind: 'codex', executablePath: executable }],
        resolveAgentProcessRegistration: () => ({
          kind: 'codex', role: 'task-host', sessionId: null, instanceId: 'local',
          osIdentity: { start, executable, commandHash: 'hash' },
        }),
      },
    });
    expect((await sampler.sample()).entries).toMatchObject([
      { pid: 301, kind: 'agent-codex', memoryKb: 4, terminable: true },
    ]);
  });

  it('按登记的本机路径采样，排除已复用的 PID 和仅参数中匹配的路径', async () => {
    const executable = 'D:\\My Tools\\codex.exe';
    const row = osRow({ pid: 301, ppid: SELF_PID, cmdLineLower: '"d:\\my tools\\codex.exe" app-server', memoryKb: 123 });
    const { sampler } = makeHarness({
      snapshot: snapshotOf([row, { ...row, pid: 302, startIdentity: 'other' },
        { ...row, pid: 303, cmdLineLower: 'other.exe ' + row.cmdLineLower }, { ...row, pid: 304 }]),
      deps: {
        listLocalAgentProcesses: () => [301, 302, 303, 304].map(pid => ({ pid, kind: 'codex' as const, executablePath: executable })),
        resolveAgentProcessRegistration: pid => ({
          kind: 'codex', role: 'task-host', sessionId: null, instanceId: 'local',
          osIdentity: pid === 304 ? null : { start: 'start:301', executable, commandHash: 'hash' },
        }),
      },
    });
    expect((await sampler.sample()).entries).toMatchObject([
      { pid: 301, kind: 'agent-codex', memoryKb: 123, terminable: true, processInstanceId: 'local' },
      { pid: 304, kind: 'agent-codex', terminable: false },
    ]);
  });

  it('Chromium 指标映射 kind 与标签;renderer 走注入的标签查询', async () => {
    const { sampler } = makeHarness({
      metrics: [
        metric({ pid: 100, type: 'Browser' }),
        metric({ pid: 200, type: 'Tab' }),
        metric({ pid: 300, type: 'GPU' }),
        metric({ pid: 400, type: 'Utility', serviceName: 'node-runtime' }),
      ],
      deps: { describeRendererProcess: (pid) => (pid === 200 ? '设置' : null) },
    });
    const sample = await sampler.sample();
    expect(entryByPid(sample, 100)).toMatchObject({ kind: 'main', terminable: false });
    expect(entryByPid(sample, 200)).toMatchObject({ kind: 'renderer', label: '设置' });
    expect(entryByPid(sample, 300)).toMatchObject({ kind: 'gpu' });
    expect(entryByPid(sample, 400)).toMatchObject({ kind: 'utility', label: 'node-runtime' });
  });

  it('agent 根进程按整棵子树聚合 CPU / 内存 / 进程数,外部进程不认领', async () => {
    const { sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 501, ppid: SELF_PID, cmdLineLower: 'x claude-marker y', cpuPercent: 10, memoryKb: 100 }),
        osRow({ pid: 502, ppid: 501, cmdLineLower: 'bash worker', cpuPercent: 40, memoryKb: 200 }),
        osRow({ pid: 503, ppid: 502, cmdLineLower: 'node mcp', cpuPercent: 5, memoryKb: 300 }),
        osRow({ pid: 601, ppid: 999, cmdLineLower: 'claude-marker other', cpuPercent: 99, memoryKb: 999 }),
      ]),
    });
    const sample = await sampler.sample();
    const agent = entryByPid(sample, 501);
    expect(agent).toMatchObject({
      kind: 'agent-claude',
      cpuPercent: 55,
      memoryKb: 600,
      processCount: 3,
      terminable: true,
      processInstanceId: 'start:501',
    });
    expect(entryByPid(sample, 601)).toBeUndefined();
  });

  it('Codex 任务宿主与控制面服务带角色，控制面不可终止', async () => {
    const { sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 701, ppid: SELF_PID, cmdLineLower: 'codex-marker task' }),
        osRow({ pid: 702, ppid: SELF_PID, cmdLineLower: 'codex-marker service' }),
      ]),
      deps: {
        resolveAgentProcessRegistration: (pid) => ({
          kind: 'codex',
          role: pid === 701 ? 'task-host' : 'control-plane-service',
          sessionId: null,
          instanceId: `instance:${pid}`,
        }),
      },
    });
    const sample = await sampler.sample();
    expect(entryByPid(sample, 701)).toMatchObject({
      agentRole: 'task-host',
      terminable: true,
    });
    expect(entryByPid(sample, 702)).toMatchObject({
      agentRole: 'control-plane-service',
      terminable: false,
    });
  });

  it('Codex 角色未知时按不可终止处理', async () => {
    const { sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 703, ppid: SELF_PID, cmdLineLower: 'codex-marker unknown' }),
      ]),
      deps: { resolveAgentProcessRegistration: () => null },
    });
    expect(entryByPid(await sampler.sample(), 703)).toMatchObject({
      kind: 'agent-codex',
      terminable: false,
    });
  });

  it('OS 未提供出生身份时即使归属明确也不可终止', async () => {
    const { sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({
          pid: 704,
          ppid: SELF_PID,
          cmdLineLower: 'claude-marker unknown-start',
          startIdentity: null,
        }),
      ]),
    });
    expect(entryByPid(await sampler.sample(), 704)).toMatchObject({
      kind: 'agent-claude',
      terminable: false,
    });
    expect(entryByPid(await sampler.sample(), 704)?.processInstanceId).toBeUndefined();
  });

  it('Windows conhost 不计入可见进程数，但资源仍计入整棵树', async () => {
    const { sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({
          pid: 801,
          ppid: SELF_PID,
          cmdLineLower: 'c:\\cindy\\codex-marker.exe app-server',
          cpuPercent: 4,
          memoryKb: 100,
        }),
        osRow({
          pid: 802,
          ppid: 801,
          cmdLineLower: '\\??\\c:\\windows\\system32\\conhost.exe 0x4',
          cpuPercent: 1,
          memoryKb: 20,
        }),
      ]),
    });
    const entry = entryByPid(await sampler.sample(), 801);
    expect(entry).toMatchObject({
      processCount: 1,
      cpuPercent: 5,
      memoryKb: 120,
    });
  });

  it('任务标题后台解析:首帧不带,解析完成后下一帧生效;失败与无归属只丢标题', async () => {
    const lookups: string[] = [];
    const { sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 901, ppid: SELF_PID, cmdLineLower: 'pi-marker one' }),
        osRow({ pid: 902, ppid: SELF_PID, cmdLineLower: 'pi-marker two' }),
        osRow({ pid: 903, ppid: SELF_PID, cmdLineLower: 'pi-marker three' }),
      ]),
      deps: {
        resolveAgentProcessRegistration: (pid) =>
          pid === 901
            ? { kind: 'pi', role: 'task-host', sessionId: 'session-1', instanceId: `i:${pid}` }
            : pid === 902
              ? { kind: 'pi', role: 'task-host', sessionId: 'session-2', instanceId: `i:${pid}` }
              : { kind: 'pi', role: 'task-host', sessionId: null, instanceId: `i:${pid}` },
        resolveSessionLabel: (sessionId) => {
          lookups.push(sessionId);
          if (sessionId === 'session-1') return Promise.resolve('修复登录页');
          if (sessionId === 'session-2') return Promise.reject(new Error('db busy'));
          return Promise.resolve(null);
        },
      },
    });
    expect(entryByPid(await sampler.sample(), 901)?.sessionLabel).toBeUndefined();
    expect(lookups).toEqual(['session-1', 'session-2']);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(entryByPid(await sampler.sample(), 901)).toMatchObject({
      sessionLabel: '修复登录页',
    });
    expect(entryByPid(await sampler.sample(), 902)?.sessionLabel).toBeUndefined();
    expect(entryByPid(await sampler.sample(), 903)?.sessionLabel).toBeUndefined();
    expect(lookups).toEqual(['session-1', 'session-2']);
  });

  it('标题缓存按 TTL 后台刷新:刷新期间沿用旧值,不阻塞采样', async () => {
    const { state, sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 911, ppid: SELF_PID, cmdLineLower: 'pi-marker host' }),
      ]),
      deps: {
        sessionLabelTtlMs: 5_000,
        resolveSessionLabel: (sessionId) =>
          Promise.resolve(sessionId === 'session-9' ? `标题@${state.nowMs}` : null),
        resolveAgentProcessRegistration: () => ({
          kind: 'pi',
          role: 'task-host',
          sessionId: 'session-9',
          instanceId: 'inst:911',
        }),
      },
    });
    await sampler.sample();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(entryByPid(await sampler.sample(), 911)).toMatchObject({
      sessionLabel: '标题@10000',
    });
    state.nowMs += 4_000;
    expect(entryByPid(await sampler.sample(), 911)).toMatchObject({
      sessionLabel: '标题@10000',
    });
    state.nowMs += 5_100;
    expect(entryByPid(await sampler.sample(), 911)).toMatchObject({
      sessionLabel: '标题@10000',
    });
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(entryByPid(await sampler.sample(), 911)).toMatchObject({
      sessionLabel: '标题@19100',
    });
  });

  it('进程退出后剪枝对应任务的标题缓存', async () => {
    const lookups: string[] = [];
    const { state, sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 921, ppid: SELF_PID, cmdLineLower: 'pi-marker host' }),
      ]),
      deps: {
        resolveAgentProcessRegistration: () => ({
          kind: 'pi',
          role: 'task-host',
          sessionId: 'session-7',
          instanceId: 'inst:921',
        }),
        resolveSessionLabel: (sessionId) => {
          lookups.push(sessionId);
          return Promise.resolve('任务七');
        },
      },
    });
    await sampler.sample();
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(entryByPid(await sampler.sample(), 921)).toMatchObject({ sessionLabel: '任务七' });
    expect(lookups).toEqual(['session-7']);

    state.nowMs += 5_000;
    state.snapshot = snapshotOf([]);
    await sampler.sample();
    state.nowMs += 5_000;
    state.snapshot = snapshotOf([
      osRow({ pid: 922, ppid: SELF_PID, cmdLineLower: 'pi-marker host' }),
    ]);
    await sampler.sample();
    expect(lookups).toEqual(['session-7', 'session-7']);
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(entryByPid(await sampler.sample(), 922)).toMatchObject({ sessionLabel: '任务七' });
  });

  it('OS 扫描按周期缓存:未过期不重扫,过期后重扫', async () => {
    const { state, sampler } = makeHarness();
    await sampler.sample();
    expect(state.scanCalls).toBe(1);
    state.nowMs += 2_000;
    await sampler.sample();
    expect(state.scanCalls).toBe(1);
    state.nowMs += 5_000;
    await sampler.sample();
    expect(state.scanCalls).toBe(2);
  });

  it('Windows CPU 差分:首个样本 0,第二个样本按累计时间差算百分比', async () => {
    const { state, sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 700, ppid: SELF_PID, cmdLineLower: 'codex-marker', cpuPercent: null, cpuTimeMs: 1_000, memoryKb: 10 }),
      ]),
    });
    const first = await sampler.sample();
    expect(entryByPid(first, 700)?.cpuPercent).toBe(0);

    state.nowMs += 5_000;
    state.snapshot = snapshotOf([
      osRow({ pid: 700, ppid: SELF_PID, cmdLineLower: 'codex-marker', cpuPercent: null, cpuTimeMs: 2_500, memoryKb: 10 }),
    ]);
    const second = await sampler.sample();
    expect(entryByPid(second, 700)?.cpuPercent).toBe(30);
  });

  it('Windows 同一 pid 的出生身份变化时重置 CPU 差分基线', async () => {
    const { state, sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({
          pid: 710,
          ppid: SELF_PID,
          cmdLineLower: 'claude-marker',
          cpuPercent: null,
          cpuTimeMs: 8_000,
          startIdentity: 'start:old',
        }),
      ]),
    });
    await sampler.sample();

    state.nowMs += 5_000;
    state.snapshot = snapshotOf([
      osRow({
        pid: 710,
        ppid: SELF_PID,
        cmdLineLower: 'claude-marker',
        cpuPercent: null,
        cpuTimeMs: 500,
        startIdentity: 'start:new',
      }),
    ]);
    expect(entryByPid(await sampler.sample(), 710)?.cpuPercent).toBe(0);
  });

  it('OS 扫描失败降级为无 agent 条目,Chromium 部分照常且失败被记录', async () => {
    const { sampler, log } = makeHarness({
      metrics: [metric({ pid: 100, type: 'Browser' })],
      deps: { scanOsProcesses: () => Promise.reject(new Error('ps blew up')) },
    });
    const sample = await sampler.sample();
    expect(sample.entries).toHaveLength(1);
    expect(entryByPid(sample, 100)?.kind).toBe('main');
    expect(log.warn).toHaveBeenCalledWith(
      'process monitor os scan failed',
      expect.objectContaining({
        childProcessSource: 'process-monitor.os-process-scan',
        error: 'ps blew up',
      }),
    );
  });

  it('Windows active sampling does not await OS scan before its first frame', async () => {
    let resolveScan!: (snapshot: OsProcessSnapshot) => void;
    const pendingScan = new Promise<OsProcessSnapshot>((resolve) => {
      resolveScan = resolve;
    });
    const { sampler } = makeHarness({
      metrics: [metric({ pid: 100, type: 'Browser' })],
      deps: {
        deferOsScan: true,
        scanOsProcesses: () => pendingScan,
      },
    });

    const first = await sampler.sample();
    expect(first.entries).toHaveLength(1);
    expect(entryByPid(first, 100)?.kind).toBe('main');

    resolveScan(
      snapshotOf([osRow({ pid: 501, ppid: SELF_PID, cmdLineLower: 'x claude-marker y' })]),
    );
    await pendingScan;
    await Promise.resolve();

    expect(entryByPid(await sampler.sample(), 501)?.kind).toBe('agent-claude');
  });

  it('aggregates registered ACP harness trees as agent-acp, deduplicates Chromium utility, and leaves shared plugin workers untouched', async () => {
    const nodeServiceCmd =
      '/applications/cindy.app/contents/frameworks/electron helper --type=utility --utility-sub-type=node.mojom.nodeservice';
    const { sampler } = makeHarness({
      metrics: [
        metric({ pid: 801, type: 'Utility', serviceName: 'cindy-ghost-node:_root__agy:child' }),
        metric({ pid: 810, type: 'Utility', serviceName: 'cindy-ghost-node:_root__agy' }),
      ],
      snapshot: snapshotOf([
        osRow({ pid: 801, ppid: SELF_PID, cmdLineLower: nodeServiceCmd, cpuPercent: 1, memoryKb: 50 }),
        osRow({ pid: 802, ppid: 801, cmdLineLower: '/users/me/.local/bin/agy acp', cpuPercent: 5, memoryKb: 250 }),
        osRow({ pid: 803, ppid: 802, cmdLineLower: 'node tsc --noemit', cpuPercent: 120, memoryKb: 900 }),
        osRow({ pid: 810, ppid: SELF_PID, cmdLineLower: nodeServiceCmd, cpuPercent: 2, memoryKb: 80 }),
        osRow({ pid: 820, ppid: SELF_PID, cmdLineLower: '/usr/bin/unrelated-helper', cpuPercent: 1, memoryKb: 10 }),
      ]),
      deps: {
        resolveAgentProcessRegistration: (pid) => {
          if (pid === 801) {
            return {
              kind: 'acp',
              role: 'task-host',
              sessionId: 'sess-acp-1',
              label: 'Antigravity',
              instanceId: 'acp-gen-1',
            };
          }
          if (pid === 820) {
            return {
              kind: 'acp',
              role: 'task-host',
              sessionId: null,
              label: 'Spoofed',
              instanceId: 'acp-gen-2',
            };
          }
          return null;
        },
        resolveSessionLabel: (sessionId) => (sessionId === 'sess-acp-1' ? '修构建卡顿' : null),
      },
    });

    const first = await sampler.sample();
    await Promise.resolve();
    const second = await sampler.sample();

    expect(first.entries.filter((e) => e.pid === 801)).toHaveLength(1);
    expect(entryByPid(second, 801)).toMatchObject({
      kind: 'agent-acp',
      label: 'Antigravity',
      sessionLabel: '修构建卡顿',
      cpuPercent: 126,
      memoryKb: 1200,
      processCount: 3,
      terminable: true,
      processInstanceId: 'acp-gen-1',
    });
    expect(entryByPid(second, 810)).toMatchObject({
      kind: 'utility',
      label: 'cindy-ghost-node:_root__agy',
      terminable: false,
    });
    expect(entryByPid(second, 820)).toBeUndefined();
  });
});

import { describe, expect, it, vi } from 'vitest';

import type { ProcessMonitorSample } from '../../../shared/processMonitor.js';
import type { OsProcessRow, OsProcessSnapshot } from '../agent-scan.js';
import { buildChildrenByParent } from '../agent-scan.js';
import {
  createProcessMonitorSampler,
  type ChromiumProcessMetric,
  type ProcessMonitorSamplerDeps,
} from '../sampler.js';

const SELF_PID = 100;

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
        // ppid 不是本进程:哪怕命中 marker 也不算我们的(另一实例的 agent)。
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

  it('常驻脚本由控制面登记时可从资源面板终止', async () => {
    const { sampler } = makeHarness({
      snapshot: snapshotOf([
        osRow({ pid: 706, ppid: SELF_PID, cmdLineLower: 'python resident.py' }),
      ]),
      deps: {
        resolveAgentProcessRegistration: (pid) => ({
          kind: 'script',
          role: 'control-plane-service',
          sessionId: null,
          instanceId: `instance:${pid}`,
          label: '夜间巡检',
        }),
      },
    });
    expect(entryByPid(await sampler.sample(), 706)).toMatchObject({
      kind: 'agent-script',
      label: '夜间巡检',
      terminable: true,
      processInstanceId: 'instance:706',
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
        // 无归属(如 Codex 共享服务):不查询也不带标题。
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
    // 首帧立即返回,不等标题查询(库慢不阻塞 CPU / 内存刷新)。
    expect(entryByPid(await sampler.sample(), 901)?.sessionLabel).toBeUndefined();
    expect(lookups).toEqual(['session-1', 'session-2']);
    // 查询落定后,下一帧带上标题;失败/无归属的条目不带 sessionLabel 字段。
    await Promise.resolve();
    await Promise.resolve();
    await Promise.resolve();
    expect(entryByPid(await sampler.sample(), 901)).toMatchObject({
      sessionLabel: '修复登录页',
    });
    expect(entryByPid(await sampler.sample(), 902)?.sessionLabel).toBeUndefined();
    expect(entryByPid(await sampler.sample(), 903)?.sessionLabel).toBeUndefined();
    // 缓存未过期时不再重复查询。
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
    // TTL 未过期:沿用缓存,不重查。
    state.nowMs += 4_000;
    expect(entryByPid(await sampler.sample(), 911)).toMatchObject({
      sessionLabel: '标题@10000',
    });
    // 过期后仍先返回旧值,刷新在后台落定,下一帧生效。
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

    // 进程退出后,缓存被剪枝;进程重新出现时重新后台解析。
    // (快照按 5s 周期缓存,先推进时钟让换入的快照生效。)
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
    state.nowMs += 2_000; // 未过期
    await sampler.sample();
    expect(state.scanCalls).toBe(1);
    state.nowMs += 5_000; // 过期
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
    // Δcpu 1500ms / Δwall 5000ms = 30%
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

  // 测试价值
  // - 生产入口与可观察结果：createProcessMonitorSampler 对已登记的 ACP harness Electron utilityProcess
  //   聚合完整子进程树(utility + agy + 构建子进程)为 agent-acp 条目(带引擎展示名与任务标题),去重 Chromium
  //   utility 条目,同时把未登记的共享插件 worker 留在 utility 且拒绝命令行形态不符的假冒登记。
  // - Bug／规则依据：ACP 进程此前在活动监视器只暴露薄壳 utilityProcess,丢失 agy 及子命令 CPU/内存。
  // - 现有覆盖缺口：sampler.test 此前仅覆盖 claude / codex / pi 三种内置引擎。
  // - 最小失败输入：同命令行形态的两个 Electron NodeService utilityProcess(一个已登记 ACP、一个未登记共享 worker)。
  // - tier：unit(内存快照注入)。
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
        // 未登记的共享插件 worker(同命令行形态):必须保留在 utility,绝不认成 agent-acp
        osRow({ pid: 810, ppid: SELF_PID, cmdLineLower: nodeServiceCmd, cpuPercent: 2, memoryKb: 80 }),
        // 已登记但命令行不是 NodeService utility:必须拒绝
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
    // 首帧后台触发标题查询,再采一帧拿到缓存标题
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

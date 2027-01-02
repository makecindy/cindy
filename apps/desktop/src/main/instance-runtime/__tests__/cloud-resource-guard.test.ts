import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, describe, expect, it, vi } from 'vitest';
import {
  classifyProcess,
  createInitialResourceGuardState,
  evaluateResourceGuard,
  parseCgroupMemory,
  parseLoadAverage,
  parseMemoryInfo,
  parsePressureFile,
  type ClassifiedProcess,
  type ResourceGuardSample,
} from '../cloud-resource-guard-core.js';
import { createCloudResourceGuard } from '../cloud-resource-guard.js';

const cleanup: Array<() => void> = [];
afterEach(() => {
  for (const stop of cleanup.splice(0).reverse()) stop();
});

function healthySample(overrides: Partial<ResourceGuardSample> = {}): ResourceGuardSample {
  return {
    nowMs: 1_000_000,
    memoryTotalMiB: 8_000,
    memoryAvailableMiB: 3_000,
    swapTotalMiB: 2_000,
    swapUsedMiB: 0,
    memoryPressureSome10: 0,
    memoryPressureFull10: 0,
    cpuPressureSome10: 0,
    load1: 1,
    cpuCount: 2,
    ...overrides,
  };
}

function processInfo(
  pid: number,
  role: ClassifiedProcess['role'],
  buildClient = false,
): ClassifiedProcess {
  return { pid, role, label: role, buildClient };
}

describe('cloud resource guard parsing', () => {
  it('parses proc memory, pressure and load files', () => {
    const memory = parseMemoryInfo(
      'MemTotal: 8192000 kB\nMemAvailable: 409600 kB\nSwapTotal: 2048000 kB\nSwapFree: 1024000 kB\n',
    );
    expect(memory).toEqual({
      totalMiB: 8_000,
      availableMiB: 400,
      swapTotalMiB: 2_000,
      swapFreeMiB: 1_000,
    });
    expect(
      parsePressureFile(
        'some avg10=12.50 avg60=1.00 avg300=0.50 total=10\nfull avg10=3.25 avg60=0.20 avg300=0.10 total=5\n',
      ),
    ).toEqual({ some10: 12.5, full10: 3.25 });
    expect(parsePressureFile('')).toEqual({ some10: 0, full10: 0 });
    expect(parseLoadAverage('14.50 8.00 2.00 3/500 12345\n')).toBe(14.5);
  });

  it('parses cgroup v2 memory limits, usage, swap and pressure', () => {
    expect(
      parseCgroupMemory({
        maxText: '104857600\n',
        currentText: '52428800\n',
        statText: 'inactive_file 0\n',
        pressureText:
          'some avg10=20.50 avg60=0.00 avg300=0.00 total=0\nfull avg10=9.50 avg60=0.00 avg300=0.00 total=0\n',
        swapMaxText: '209715200\n',
        swapCurrentText: '104857600\n',
      }),
    ).toEqual({
      memoryTotalMiB: 100,
      memoryAvailableMiB: 50,
      swapTotalMiB: 200,
      swapUsedMiB: 100,
      memoryPressureSome10: 20.5,
      memoryPressureFull10: 9.5,
    });
    expect(
      parseCgroupMemory({
        maxText: '104857600\n',
        currentText: '52428800\n',
        statText: 'inactive_file 52428800\n',
        pressureText: '',
      }),
    ).toMatchObject({
      memoryTotalMiB: 100,
      memoryAvailableMiB: 100,
      memoryPressureSome10: null,
      memoryPressureFull10: null,
    });
    expect(
      parseCgroupMemory({
        maxText: 'max\n',
        currentText: '52428800\n',
        statText: '',
        pressureText: '',
      }),
    ).toBeNull();
  });
});

describe('cloud resource guard process classification', () => {
  it('protects runtime processes and labels reclaimable build processes', () => {
    expect(
      classifyProcess({ pid: 10, comm: 'Cindy', argv: ['/usr/lib/cindy/Cindy'] }),
    ).toMatchObject({ role: 'protected', label: 'cindy' });
    expect(classifyProcess({ pid: 11, comm: 'Xvfb', argv: ['Xvfb', ':99'] })?.label).toBe(
      'display',
    );
    expect(
      classifyProcess({
        pid: 12,
        comm: 'node',
        argv: [
          '/home/cindy/.config/Cindy/remote-desktop-service/versions/0.1.210/native/node',
          'daemon.mjs',
          'start',
        ],
      })?.label,
    ).toBe('remote-daemon');
    expect(
      classifyProcess({
        pid: 20,
        comm: 'java',
        argv: [
          '/usr/lib/jvm/java-17/bin/java',
          '-cp',
          '/home/cindy/.gradle/caches/gradle-daemon-main-8.14.4.jar',
          'org.gradle.launcher.daemon.bootstrap.GradleDaemon',
          '8.14.4',
        ],
      }),
    ).toMatchObject({ role: 'build', label: 'gradle-daemon', buildClient: false });
    expect(
      classifyProcess({
        pid: 21,
        comm: 'java',
        argv: [
          'java',
          '-classpath',
          '/home/cindy/.gradle/wrapper/gradle-wrapper.jar',
          'org.gradle.wrapper.GradleWrapperMain',
          'test',
        ],
      }),
    ).toMatchObject({ role: 'build', label: 'gradle-client', buildClient: true });
    expect(
      classifyProcess({
        pid: 22,
        comm: 'java',
        argv: [
          '/opt/jdk-21/bin/java',
          '-cp',
          '/opt/kotlin/kotlin-daemon.jar',
          'org.jetbrains.kotlin.daemon.KotlinCompileDaemon',
        ],
      }),
    ).toMatchObject({ role: 'build', label: 'kotlin-daemon', buildClient: false });
    expect(
      classifyProcess({ pid: 23, comm: 'bash', argv: ['bash', '-c', 'echo hello'] }),
    ).toBeNull();
    expect(
      classifyProcess({ pid: 24, comm: 'vim', argv: ['vim', '/tmp/GradleDaemon.java'] }),
    ).toBeNull();
    expect(
      classifyProcess({
        pid: 25,
        comm: 'node',
        argv: ['node', '/tmp/gradle-launcher-metrics.js'],
      }),
    ).toBeNull();
    expect(
      classifyProcess({ pid: 26, comm: 'java', argv: ['java', '-jar', '/tmp/unrelated.jar'] }),
    ).toBeNull();
    expect(classifyProcess({ pid: 0, comm: 'Cindy', argv: ['Cindy'] })).toBeNull();
  });
});

describe('cloud resource guard evaluation', () => {
  it('reclaims build processes under memory pressure with cooldown and recovery events', () => {
    const processes = [
      processInfo(10, 'protected'),
      processInfo(20, 'build'),
      processInfo(21, 'build', true),
    ];
    const pressureSample = healthySample({ nowMs: 100_000, memoryAvailableMiB: 500 });
    const first = evaluateResourceGuard({
      sample: pressureSample,
      processes,
      state: createInitialResourceGuardState(),
    });
    expect(first.reclaimPids).toEqual([20, 21]);
    expect(first.events.map((event) => event.type)).toEqual(
      expect.arrayContaining(['pressure_started', 'reclaim_builds', 'heartbeat']),
    );
    expect(first.events.find((event) => event.type === 'pressure_started')?.triggers).toEqual([
      'memory-available',
    ]);
    expect(first.state.pressureActive).toBe(true);
    expect(first.state.lastReclaimAtMs).toBe(100_000);
    const duringCooldown = evaluateResourceGuard({
      sample: { ...pressureSample, nowMs: 105_000 },
      processes,
      state: first.state,
    });
    expect(duringCooldown.reclaimPids).toEqual([]);
    expect(duringCooldown.events.some((event) => event.type === 'reclaim_builds')).toBe(false);
    const afterCooldown = evaluateResourceGuard({
      sample: { ...pressureSample, nowMs: 121_000 },
      processes,
      state: duringCooldown.state,
    });
    expect(afterCooldown.reclaimPids).toEqual([20, 21]);
    const recovered = evaluateResourceGuard({
      sample: healthySample({ nowMs: 122_000 }),
      processes,
      state: afterCooldown.state,
    });
    expect(recovered.reclaimPids).toEqual([]);
    expect(recovered.events.map((event) => event.type)).toContain('pressure_ended');
    expect(recovered.state.pressureActive).toBe(false);
  });

  it('does not reclaim for CPU overload with a single build client', () => {
    const sample = healthySample({ cpuPressureSome10: 95, load1: 12, cpuCount: 2 });
    const singleClient = [
      processInfo(10, 'protected'),
      processInfo(20, 'build'),
      processInfo(21, 'build', true),
    ];
    const single = evaluateResourceGuard({
      sample,
      processes: singleClient,
      state: createInitialResourceGuardState(),
    });
    expect(single.reclaimPids).toEqual([]);
    const twoClients = [
      ...singleClient,
      processInfo(22, 'build'),
      processInfo(23, 'build', true),
    ];
    const overloaded = evaluateResourceGuard({
      sample,
      processes: twoClients,
      state: createInitialResourceGuardState(),
    });
    expect(overloaded.reclaimPids).toEqual([20, 21, 22, 23]);
    expect(
      overloaded.events.find((event) => event.type === 'pressure_started')?.triggers,
    ).toEqual(['cpu-overload']);
  });

  it('scales the memory floor with host size and detects swap pressure', () => {
    const bigHost = healthySample({ memoryTotalMiB: 16_000, memoryAvailableMiB: 1_700 });
    const healthy = evaluateResourceGuard({
      sample: bigHost,
      processes: [],
      state: createInitialResourceGuardState(),
    });
    expect(healthy.events.some((event) => event.type === 'pressure_started')).toBe(false);
    const low = evaluateResourceGuard({
      sample: { ...bigHost, memoryAvailableMiB: 1_500 },
      processes: [],
      state: createInitialResourceGuardState(),
    });
    expect(low.events.find((event) => event.type === 'pressure_started')?.triggers).toEqual([
      'memory-available',
    ]);
    const swap = evaluateResourceGuard({
      sample: healthySample({
        swapTotalMiB: 2_000,
        swapUsedMiB: 1_900,
        memoryAvailableMiB: 1_000,
      }),
      processes: [],
      state: createInitialResourceGuardState(),
    });
    expect(swap.events.find((event) => event.type === 'pressure_started')?.triggers).toContain(
      'swap-pressure',
    );
  });

  it('emits resource heartbeats at the configured interval', () => {
    const first = evaluateResourceGuard({
      sample: healthySample({ nowMs: 1_000 }),
      processes: [],
      state: createInitialResourceGuardState(),
    });
    expect(first.events.filter((event) => event.type === 'heartbeat')).toHaveLength(1);
    const early = evaluateResourceGuard({
      sample: healthySample({ nowMs: 30_000 }),
      processes: [],
      state: first.state,
    });
    expect(early.events.some((event) => event.type === 'heartbeat')).toBe(false);
    const due = evaluateResourceGuard({
      sample: healthySample({ nowMs: 61_000 }),
      processes: [],
      state: early.state,
    });
    expect(due.events.filter((event) => event.type === 'heartbeat')).toHaveLength(1);
  });
});

describe('cloud resource guard adapter', () => {
  function createProcFixture() {
    const root = fs.mkdtempSync(path.join(fs.realpathSync(os.tmpdir()), 'cloud-guard-'));
    cleanup.push(() => fs.rmSync(root, { recursive: true, force: true }));
    fs.mkdirSync(path.join(root, 'pressure'), { recursive: true });
    fs.writeFileSync(
      path.join(root, 'meminfo'),
      'MemTotal: 8192000 kB\nMemAvailable: 204800 kB\nSwapTotal: 2048000 kB\nSwapFree: 2048000 kB\n',
    );
    fs.writeFileSync(path.join(root, 'loadavg'), '1.00 1.00 1.00 1/100 100\n');
    fs.writeFileSync(
      path.join(root, 'pressure', 'memory'),
      'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    );
    fs.writeFileSync(
      path.join(root, 'pressure', 'cpu'),
      'some avg10=0.00 avg60=0.00 avg300=0.00 total=0\n',
    );
    const uids = new Map<string, number>();
    const addProcess = (pid: number, comm: string, cmdline: string, uid = 1000) => {
      const directory = path.join(root, String(pid));
      fs.mkdirSync(directory);
      fs.writeFileSync(path.join(directory, 'comm'), `${comm}\n`);
      fs.writeFileSync(path.join(directory, 'cmdline'), `${cmdline.split(' ').join('\0')}\0`);
      fs.writeFileSync(path.join(directory, 'oom_score_adj'), '0\n');
      uids.set(directory, uid);
    };
    return { root, uids, addProcess };
  }

  it('applies priorities and signals only reclaimable build processes', () => {
    const { root, uids, addProcess } = createProcFixture();
    addProcess(100, 'Cindy', '/usr/lib/cindy/Cindy');
    addProcess(101, 'Xvfb', 'Xvfb :99');
    addProcess(
      102,
      'node',
      '/home/cindy/.config/Cindy/remote-desktop-service/versions/0.1.210/native/node daemon.mjs start',
    );
    addProcess(
      200,
      'java',
      'java -cp /home/cindy/.gradle/caches/gradle-daemon-main-8.14.4.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon 8.14.4',
    );
    addProcess(
      201,
      'java',
      'java -classpath /home/cindy/.gradle/wrapper/gradle-wrapper.jar org.gradle.wrapper.GradleWrapperMain',
    );
    addProcess(300, 'bash', 'bash -c echo hello');
    addProcess(
      400,
      'java',
      'java -cp /home/cindy/.gradle/caches/gradle-daemon-main-8.14.4.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon',
      2000,
    );
    addProcess(301, 'vim', 'vim /tmp/GradleDaemon.java');
    addProcess(302, 'node', 'node /tmp/gradle-launcher-metrics.js');
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const killProcess = vi.fn();
    const setNice = vi.fn();
    const scheduled: Array<() => void> = [];
    const guard = createCloudResourceGuard({
      logger,
      platform: 'linux',
      procRoot: root,
      uid: 1000,
      now: () => 50_000,
      thresholds: { heartbeatIntervalMs: 300_000 },
      statUid: (target) => uids.get(target) ?? -1,
      getNice: () => 0,
      setNice,
      killProcess,
      schedule: (callback) => {
        scheduled.push(callback);
        return () => {};
      },
    });
    guard.tickOnce();
    expect(killProcess).toHaveBeenCalledWith(200, 'SIGTERM');
    expect(killProcess).toHaveBeenCalledWith(201, 'SIGTERM');
    expect(killProcess).not.toHaveBeenCalledWith(100, 'SIGTERM');
    expect(killProcess).not.toHaveBeenCalledWith(102, 'SIGTERM');
    expect(killProcess).not.toHaveBeenCalledWith(300, 'SIGTERM');
    expect(killProcess).not.toHaveBeenCalledWith(301, 'SIGTERM');
    expect(killProcess).not.toHaveBeenCalledWith(302, 'SIGTERM');
    expect(killProcess).not.toHaveBeenCalledWith(400, 'SIGTERM');
    expect(fs.readFileSync(path.join(root, '301', 'oom_score_adj'), 'utf8').trim()).toBe('0');
    expect(fs.readFileSync(path.join(root, '302', 'oom_score_adj'), 'utf8').trim()).toBe('0');
    expect(fs.readFileSync(path.join(root, '100', 'oom_score_adj'), 'utf8').trim()).toBe('-800');
    expect(fs.readFileSync(path.join(root, '102', 'oom_score_adj'), 'utf8').trim()).toBe('-800');
    expect(fs.readFileSync(path.join(root, '200', 'oom_score_adj'), 'utf8').trim()).toBe('500');
    expect(setNice).toHaveBeenCalledWith(100, -5);
    expect(setNice).toHaveBeenCalledWith(102, -5);
    expect(setNice).toHaveBeenCalledWith(200, 15);
    expect(logger.warn).toHaveBeenCalledWith(
      'reclaimed cloud host build processes',
      expect.objectContaining({ pids: [200, 201] }),
    );
    for (const callback of scheduled) callback();
    expect(killProcess).toHaveBeenCalledWith(200, 'SIGKILL');
    expect(killProcess).toHaveBeenCalledWith(201, 'SIGKILL');
    guard.stop();
  });

  it('uses the cgroup memory limit and pressure when available', () => {
    const { root, uids, addProcess } = createProcFixture();
    addProcess(
      200,
      'java',
      'java -cp /home/cindy/.gradle/caches/gradle-daemon-main-8.14.4.jar org.gradle.launcher.daemon.bootstrap.GradleDaemon',
    );
    const cgroupRoot = path.join(root, 'cgroup');
    fs.mkdirSync(cgroupRoot);
    fs.writeFileSync(path.join(cgroupRoot, 'memory.max'), '2147483648\n');
    fs.writeFileSync(path.join(cgroupRoot, 'memory.current'), '1992294400\n');
    fs.writeFileSync(path.join(cgroupRoot, 'memory.stat'), 'inactive_file 0\n');
    fs.writeFileSync(
      path.join(cgroupRoot, 'memory.pressure'),
      'some avg10=20.00 avg60=0.00 avg300=0.00 total=0\nfull avg10=9.00 avg60=0.00 avg300=0.00 total=0\n',
    );
    fs.writeFileSync(path.join(cgroupRoot, 'memory.swap.max'), 'max\n');
    fs.writeFileSync(path.join(cgroupRoot, 'memory.swap.current'), '0\n');
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const killProcess = vi.fn();
    const guard = createCloudResourceGuard({
      logger,
      platform: 'linux',
      procRoot: root,
      cgroupRoot,
      uid: 1000,
      now: () => 60_000,
      thresholds: { heartbeatIntervalMs: 300_000 },
      statUid: (target) => uids.get(target) ?? -1,
      getNice: () => 0,
      setNice: vi.fn(),
      killProcess,
      schedule: () => () => {},
    });
    guard.tickOnce();
    expect(logger.warn).toHaveBeenCalledWith(
      'cloud resource pressure detected',
      expect.objectContaining({
        triggers: expect.arrayContaining(['memory-available', 'memory-pressure']),
      }),
    );
    expect(killProcess).toHaveBeenCalledWith(200, 'SIGTERM');
    guard.stop();
  });

  it('is a no-op outside linux', () => {
    const logger = { info: vi.fn(), warn: vi.fn(), debug: vi.fn() };
    const guard = createCloudResourceGuard({ logger, platform: 'darwin' });
    guard.start();
    guard.tickOnce();
    guard.stop();
    expect(logger.info).not.toHaveBeenCalled();
    expect(logger.warn).not.toHaveBeenCalled();
  });
});

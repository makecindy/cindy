import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import { afterEach, beforeEach, describe, expect, it, vi } from 'vitest';

vi.mock('electron', () => ({
  app: {
    getPath: vi.fn(() => os.tmpdir()),
    getVersion: vi.fn(() => '0.1.173'),
  },
  crashReporter: {
    start: vi.fn(),
  },
}));

import { runSingleInstanceStartupGate } from '../singleInstanceStartupGate';
import { RunMarkerStore, type PreviousRunReport } from '../startup-diagnostics';

let tmpDir: string;

beforeEach(() => {
  tmpDir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-single-instance-gate-'));
});

afterEach(() => {
  fs.rmSync(tmpDir, { recursive: true, force: true });
});

describe('runSingleInstanceStartupGate', () => {
  it('preserves prior crash run-markers and blocks all primary startup side effects when lock is rejected, allowing the winning primary instance to diagnose them', () => {
    const markerDir = path.join(tmpDir, 'diagnostics', 'run-markers');
    fs.mkdirSync(markerDir, { recursive: true });
    const deadMarkerPath = path.join(markerDir, 'run-999991.json');
    fs.writeFileSync(
      deadMarkerPath,
      JSON.stringify({
        pid: 999991,
        version: '0.1.173',
        startedAt: '2026-12-10T10:00:00.000Z',
        heartbeatAt: '2026-12-10T10:01:00.000Z',
        heartbeatIntervalMs: 30_000,
        state: 'running',
      }),
    );

    const loserEvents: string[] = [];
    const loserResult = runSingleInstanceStartupGate({
      shouldRequestLock: true,
      isPackaged: true,
      acquireLock: () => {
        loserEvents.push('acquireLock');
        return false;
      },
      onLockAcquired: () => loserEvents.push('onLockAcquired'),
      onLockRejected: () => loserEvents.push('onLockRejected'),
      initStartupDiagnostics: () => {
        loserEvents.push('initStartupDiagnostics');
        const store = new RunMarkerStore({
          dir: markerDir,
          pid: 200001,
          version: '0.1.173',
          isPidAlive: () => false,
          warn: () => {},
        });
        store.analyzePreviousRuns();
        store.begin();
      },
      shouldDeliverVersionOpenEvents: () => true,
      deliverVersionOpenEvents: () => loserEvents.push('deliverVersionOpenEvents'),
      runColdStartLaunchAction: () => loserEvents.push('runColdStartLaunchAction'),
      registerPackagedOsIntegrations: () => loserEvents.push('registerPackagedOsIntegrations'),
    });

    expect(loserResult.singleInstanceRejected).toBe(true);
    expect(loserResult.canRunPrimaryLifecycle).toBe(false);
    expect(loserResult.shouldRunAppReady()).toBe(false);
    expect(loserEvents).toEqual(['acquireLock', 'onLockRejected']);
    expect(fs.existsSync(deadMarkerPath)).toBe(true);
    expect(fs.readdirSync(markerDir)).toEqual(['run-999991.json']);

    const winnerEvents: string[] = [];
    let winnerReports: PreviousRunReport[] = [];
    const winnerResult = runSingleInstanceStartupGate({
      shouldRequestLock: true,
      isPackaged: true,
      acquireLock: () => {
        winnerEvents.push('acquireLock');
        return true;
      },
      onLockAcquired: () => winnerEvents.push('onLockAcquired'),
      onLockRejected: () => winnerEvents.push('onLockRejected'),
      initStartupDiagnostics: () => {
        winnerEvents.push('initStartupDiagnostics');
        const store = new RunMarkerStore({
          dir: markerDir,
          pid: 200002,
          version: '0.1.173',
          isPidAlive: () => false,
          warn: () => {},
        });
        winnerReports = store.analyzePreviousRuns();
        store.begin();
      },
      shouldDeliverVersionOpenEvents: () => true,
      deliverVersionOpenEvents: () => winnerEvents.push('deliverVersionOpenEvents'),
      runColdStartLaunchAction: () => winnerEvents.push('runColdStartLaunchAction'),
      registerPackagedOsIntegrations: () => winnerEvents.push('registerPackagedOsIntegrations'),
    });

    expect(winnerResult.singleInstanceRejected).toBe(false);
    expect(winnerResult.canRunPrimaryLifecycle).toBe(true);
    expect(winnerResult.shouldRunAppReady()).toBe(true);
    expect(winnerEvents).toEqual([
      'acquireLock',
      'onLockAcquired',
      'initStartupDiagnostics',
      'deliverVersionOpenEvents',
      'runColdStartLaunchAction',
      'registerPackagedOsIntegrations',
    ]);
    expect(winnerReports).toHaveLength(1);
    expect(winnerReports[0]?.kind).toBe('abnormal');
    expect(winnerReports[0]?.marker?.pid).toBe(999991);
    expect(fs.existsSync(deadMarkerPath)).toBe(false);
    expect(fs.readdirSync(markerDir)).toEqual(['run-200002.json']);
  });

  it('runs diagnostics and cold-start actions without packaged OS integrations in passive dev mode', () => {
    const events: string[] = [];
    const result = runSingleInstanceStartupGate({
      shouldRequestLock: false,
      isPackaged: false,
      acquireLock: () => {
        events.push('acquireLock');
        return true;
      },
      onLockAcquired: () => events.push('onLockAcquired'),
      onLockRejected: () => events.push('onLockRejected'),
      initStartupDiagnostics: () => events.push('initStartupDiagnostics'),
      shouldDeliverVersionOpenEvents: () => true,
      deliverVersionOpenEvents: () => events.push('deliverVersionOpenEvents'),
      runColdStartLaunchAction: () => events.push('runColdStartLaunchAction'),
      registerPackagedOsIntegrations: () => events.push('registerPackagedOsIntegrations'),
    });

    expect(result.singleInstanceRejected).toBe(false);
    expect(result.canRunPrimaryLifecycle).toBe(true);
    expect(result.shouldRunAppReady()).toBe(true);
    expect(events).toEqual([
      'initStartupDiagnostics',
      'deliverVersionOpenEvents',
      'runColdStartLaunchAction',
    ]);
  });

  it('skips lock acquisition, diagnostics, and primary startup work during Squirrel startup events', () => {
    const events: string[] = [];
    const result = runSingleInstanceStartupGate({
      shouldRequestLock: true,
      isPackaged: true,
      squirrelStartup: true,
      acquireLock: () => {
        events.push('acquireLock');
        return true;
      },
      onLockAcquired: () => events.push('onLockAcquired'),
      onLockRejected: () => events.push('onLockRejected'),
      initStartupDiagnostics: () => events.push('initStartupDiagnostics'),
      shouldDeliverVersionOpenEvents: () => true,
      deliverVersionOpenEvents: () => events.push('deliverVersionOpenEvents'),
      runColdStartLaunchAction: () => events.push('runColdStartLaunchAction'),
      registerPackagedOsIntegrations: () => events.push('registerPackagedOsIntegrations'),
    });

    expect(result.singleInstanceRejected).toBe(false);
    expect(result.canRunPrimaryLifecycle).toBe(false);
    expect(result.shouldRunAppReady()).toBe(false);
    expect(events).toEqual([]);
  });

  it('skips version open event delivery when shouldDeliverVersionOpenEvents returns false', () => {
    const events: string[] = [];
    const result = runSingleInstanceStartupGate({
      shouldRequestLock: true,
      isPackaged: false,
      acquireLock: () => true,
      onLockAcquired: () => events.push('onLockAcquired'),
      onLockRejected: () => events.push('onLockRejected'),
      initStartupDiagnostics: () => events.push('initStartupDiagnostics'),
      shouldDeliverVersionOpenEvents: () => false,
      deliverVersionOpenEvents: () => events.push('deliverVersionOpenEvents'),
      runColdStartLaunchAction: () => events.push('runColdStartLaunchAction'),
      registerPackagedOsIntegrations: () => events.push('registerPackagedOsIntegrations'),
    });

    expect(result.canRunPrimaryLifecycle).toBe(true);
    expect(events).toEqual([
      'onLockAcquired',
      'initStartupDiagnostics',
      'runColdStartLaunchAction',
    ]);
  });
});

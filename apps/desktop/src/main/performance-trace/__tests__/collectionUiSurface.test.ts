// Unit: production authorization, query and preload bridge; fake native geometry.
// Regression: a different app window or ungranted capture must not locate the tray.
// No OS pointer, app launch, account or benchmark runs in this tier.
import { expect, it, vi } from 'vitest';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import path from 'node:path';
import os from 'node:os';
import { readQuotaTraySurface } from '../collection-ui-surface';
import { authorizeCollectionWindow, type CollectionWindow } from '../collection-windows';
import { createCollectionPreloadBridge } from '../../../preload/collectionBridge';

const window: CollectionWindow = { scope: { runId: 'run', buildId: 'build', scenarioId: 'entry', windowId: 'owned' }, source: 'unused', uiSurfaceLocations: ['quota-tray'] };
const geometry = { enabled: true, boundsDip: { x: -900, y: 800, width: 20, height: 20 },
  centerScreenPixels: { x: -1335, y: 1215 }, displayScreenPixels: { x: -2880, y: 0, width: 2880, height: 1440 } };
const base = { activeWindow: window, requestedWindowId: 'owned', mainSender: true, shutdown: false, mainPid: 123, processInstanceId: 'process' };

it('returns only explicitly granted current-owner geometry, preserving multi-display physical coordinates', () => {
  const read = vi.fn(() => geometry);
  expect(readQuotaTraySurface({ ...base, read })).toEqual({ ...geometry, located: true, mainPid: 123, processInstanceId: 'process', runId: 'run', buildId: 'build', scenarioId: 'entry', captureWindowId: 'owned' });
  expect(read).toHaveBeenCalledTimes(1);
  for (const denial of [{ mainSender: false }, { shutdown: true }, { requestedWindowId: 'old' }, { activeWindow: undefined }, { activeWindow: { ...window, uiSurfaceLocations: undefined } }]) {
    read.mockClear();
    expect(readQuotaTraySurface({ ...base, ...denial, read }).located).toBe(false);
    expect(read).not.toHaveBeenCalled();
  }
  for (const surface of [{ ...geometry, enabled: false }, { ...geometry, boundsDip: { ...geometry.boundsDip, width: 0 } },
    { ...geometry, centerScreenPixels: { x: 9000, y: 9000 } }, { ...geometry, centerScreenPixels: { x: NaN, y: 0 } }])
    expect(readQuotaTraySurface({ ...base, read: () => surface }).located).toBe(false);
  expect(readQuotaTraySurface({ ...base, read: () => { throw Error('native failure'); } })).toEqual({ located: false, reason: 'owned-tray-location-failed' });
});

it('binds the narrow grant to the existing authorized request rather than renderer-provided capabilities', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'quota-surface-grant-'));
  try {
    const dir = path.join(root, 'windows', 'owned'); await mkdir(dir, { recursive: true });
    const request = path.join(dir, 'request.json'), identity = { runId: 'run', buildId: 'build', scenarioId: 'entry', windowId: 'owned' };
    for (const grant of [undefined, ['quota-tray'], ['arbitrary-window'], ['quota-tray', 'quota-tray'], true]) {
      await writeFile(request, JSON.stringify({ ...identity, uiSurfaceLocations: grant }));
      const authorized = await authorizeCollectionWindow(root, 'owned', identity);
      if (grant === undefined) expect(authorized?.uiSurfaceLocations).toBeUndefined();
      else if (Array.isArray(grant) && grant.length === 1 && grant[0] === 'quota-tray') expect(authorized?.uiSurfaceLocations).toEqual(['quota-tray']);
      else expect(authorized).toBeUndefined();
    }
    await writeFile(request, JSON.stringify({ ...identity, buildId: 'other', uiSurfaceLocations: ['quota-tray'] }));
    expect(await authorizeCollectionWindow(root, 'owned', identity)).toBeUndefined();
    const invoke = vi.fn(async () => ({ located: false, reason: 'test' }));
    const bridge = createCollectionPreloadBridge({ on: () => {}, send: () => {}, invoke });
    await bridge.api.quotaTraySurface?.('owned');
    expect(invoke).toHaveBeenCalledWith('performance-trace:collection-control', { command: 'quota-tray-surface', windowId: 'owned' });
  } finally { await rm(root, { recursive: true, force: true }); }
});

import { readFileSync } from 'node:fs';
import { resolve } from 'node:path';

import { describe, expect, it } from 'vitest';

const source = readFileSync(resolve(__dirname, '..', 'register.ts'), 'utf8').replace(/\r\n?/g, '\n');
const memorySource = readFileSync(resolve(__dirname, '../../app-settings/memory.ts'), 'utf8').replace(/\r\n?/g, '\n');

describe('ensureRemoteReadyForSessionStart Maker Memory flag (R1 P1)', () => {
  it('no longer hard-forces makerMemoryEnabled=false on remote createOpts', () => {
    expect(source).not.toMatch(
      /remoteHostId = remoteHostIdToEnsure;\s*\n\s*mutableCreateOpts\.makerMemoryEnabled = false;/,
    );
  });

  it('preserves the caller flag and only backfills from the global manager state', () => {
    const fnStart = source.indexOf('async function ensureRemoteReadyForSessionStart');
    expect(fnStart).toBeGreaterThan(-1);
    const backfill = source.indexOf(
      'mutableCreateOpts.makerMemoryEnabled ??= maker.makerMemory?.isEnabled() ?? false;',
      fnStart,
    );
    expect(backfill).toBeGreaterThan(fnStart);
  });

  it('clamps the session flag when the active (stale) bridge lacks cindy_memory (R2 P2)', () => {
    expect(source).toContain('function activeBridgeMissingMemory()');
    const fnStart = source.indexOf('async function ensureRemoteReadyForSessionStart');
    const backfill = source.indexOf('mutableCreateOpts.makerMemoryEnabled ??=', fnStart);
    const clamp = source.indexOf(
      'if (mutableCreateOpts.makerMemoryEnabled && activeBridgeMissingMemory()) {',
      backfill,
    );
    const clampAssign = source.indexOf('mutableCreateOpts.makerMemoryEnabled = false;', clamp);
    expect(backfill).toBeGreaterThan(fnStart);
    expect(clamp).toBeGreaterThan(backfill);
    expect(clampAssign).toBeGreaterThan(clamp);
  });
});

describe('codex remote drift uses the bridge-clamped memory flag (R2 P2)', () => {
  it('routes both hasPendingRemoteMcpDrift call sites through the shared bridge-clamped opts', () => {
    expect(source).toContain('function remoteMakerMemoryEnabledForBridge()');
    expect(source).toContain('makerMemoryEnabled: remoteMakerMemoryEnabledForBridge()');
    const driftCalls =
      source.match(
        /hasPendingRemoteMcpDrift\(\s*live\.remoteHostId\s*,\s*codexRemoteDriftOpts\(\)\s*,?\s*\)/g,
      ) ?? [];
    expect(driftCalls.length).toBe(2);
    expect(source).not.toContain('makerMemoryEnabled: maker.makerMemory?.isEnabled() ?? false');
  });
});

describe('maker-memory toggle rebuilds the codex MCP bridge (R1 P2)', () => {
  it('MAKER_MEMORY_SET_ENABLED applyRuntime shuts down the codex environment when the flag flips', () => {
    const handler = source.indexOf('const updateMakerMemorySetting = async');
    expect(handler).toBeGreaterThan(-1);
    const ipc = source.indexOf('ipcMain.handle(MAKER_INVOKE.MAKER_MEMORY_SET_ENABLED', handler);
    expect(ipc).toBeGreaterThan(handler);
    expect(source.slice(ipc, source.indexOf('\n', ipc))).toContain('return updateMakerMemorySetting(enabled);');
    const binding = source.slice(handler, ipc);
    expect(binding).toContain('return updateMakerMemorySettings(enabled, nativePatch, {');
    expect(binding).toContain('invalidateBridge: shutdownAgentMcpEnvironmentsBestEffort');
    const runtime = memorySource.indexOf('applyRuntime: async () => {');
    const guard = memorySource.indexOf('if (wasEnabled !== enabled) {', runtime);
    const shutdown = memorySource.indexOf("await deps.invalidateBridge('maker-memory toggle')", guard);
    expect(runtime).toBeGreaterThan(-1);
    expect(guard).toBeGreaterThan(runtime);
    expect(shutdown).toBeGreaterThan(guard);
    const wasEnabledSnapshot = memorySource.indexOf('const wasEnabled = makerMemory.isEnabled();');
    expect(wasEnabledSnapshot).toBeGreaterThan(-1);
    expect(wasEnabledSnapshot).toBeLessThan(runtime);
  });

  it('MEMORY_RESET_SETTINGS applyRuntime shuts down the codex environment when the maker flag flips', () => {
    const handler = source.indexOf('const restoreMemorySettings = async');
    expect(handler).toBeGreaterThan(-1);
    const ipc = source.indexOf('ipcMain.handle(MAKER_INVOKE.MEMORY_RESET_SETTINGS', handler);
    expect(ipc).toBeGreaterThan(handler);
    expect(source.slice(ipc, source.indexOf('\n', ipc))).toContain('return restoreMemorySettings();');
    const guard = source.indexOf('if (wasMakerEnabled !== resetSettings_.maker) {', handler);
    expect(guard).toBeGreaterThan(handler);
    const shutdown = source.indexOf('await shutdownAgentMcpEnvironmentsBestEffort(', guard);
    expect(shutdown).toBeGreaterThan(guard);
    expect(shutdown).toBeLessThan(ipc);
  });
});

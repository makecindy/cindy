import { readFileSync } from 'node:fs';

import { describe, expect, it } from 'vitest';

const source = readFileSync(new URL('../bootstrap-electron.ts', import.meta.url), 'utf8');

describe('im default settings IPC security contract', () => {
  it('fences the automatic-model projection by the owner generation before returning', () => {
    const start = source.indexOf('async function imDefaultSettingsWire(');
    const end = source.indexOf('\nfunction parseImDefaultSettingsChannel', start);
    const body = source.slice(start, end);
    const capture = body.indexOf('const ownerGeneration = getActiveAppSession().generation;');
    const resolve = body.indexOf('await projectImDefaultSettings(');
    const guard = body.indexOf('getActiveAppSession().generation !== ownerGeneration');
    expect(capture).toBeGreaterThan(0);
    expect(resolve).toBeGreaterThan(capture);
    expect(guard).toBeGreaterThan(resolve);
    expect(body.indexOf('return {')).toBeGreaterThan(guard);
    expect(body).toContain('isAppSessionBoundaryPending()');
  });
  it.each([
    ['IM_DEFAULT_SETTINGS_SET', 'writeImDefaultSettingsPatch('],
    ['IM_DEFAULT_SETTINGS_RESET', 'resetImDefaultSettings'],
  ] as const)('guards %s before any backfill or settings write', (channel, writeCall) => {
    const handler = source.indexOf(`MAKER_IPC_INVOKE.${channel},`);
    expect(handler).toBeGreaterThanOrEqual(0);
    const guard = source.indexOf('assertTrustedAppRendererEvent(event);', handler);
    const backfill = source.indexOf('prepareImDefaultSettingsChange(', handler);
    const write = source.indexOf(writeCall, handler);
    expect(guard).toBeGreaterThan(handler);
    expect(backfill).toBeGreaterThan(guard);
    expect(write).toBeGreaterThan(guard);
  });

  it.each([
    ['IM_DEFAULT_SETTINGS_SET', 'writeImDefaultSettingsPatch('],
    ['IM_DEFAULT_SETTINGS_RESET', 'resetImDefaultSettings'],
  ] as const)('pins the owner scope at entry and re-checks it right before %s writes', (channel, writeCall) => {
    const handler = source.indexOf(`MAKER_IPC_INVOKE.${channel},`);
    expect(handler).toBeGreaterThanOrEqual(0);
    const capture = source.indexOf('const ownerScopeKey = activeOwnerScopeKey();', handler);
    const backfill = source.indexOf('prepareImDefaultSettingsChange(', handler);
    const ownerGuard = source.indexOf('assertOwnerScopeSettledForWrite(ownerScopeKey);', handler);
    const write = source.indexOf(writeCall, handler);
    expect(capture).toBeGreaterThan(handler);
    expect(backfill).toBeGreaterThan(capture);
    expect(ownerGuard).toBeGreaterThan(backfill);
    expect(write).toBeGreaterThan(ownerGuard);
  });

  it.each(['IM_DEFAULT_SETTINGS_SET', 'IM_DEFAULT_SETTINGS_RESET'] as const)(
    'requires the blocking backfill only when the route default actually changes (%s)',
    (channel) => {
      const handler = source.indexOf(`MAKER_IPC_INVOKE.${channel},`);
      expect(handler).toBeGreaterThanOrEqual(0);
      const gate = source.indexOf('routeDefaultChanged', handler);
      const backfill = source.indexOf('prepareImDefaultSettingsChange(', handler);
      expect(gate).toBeGreaterThan(handler);
      expect(gate).toBeLessThan(backfill);
    },
  );
});

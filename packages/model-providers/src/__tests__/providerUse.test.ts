import fc from 'fast-check';
import { describe, expect, it } from 'vitest';
import {
  PROVIDER_LIST_INDEX_KEY,
  PROVIDER_TOMBSTONE_TTL_MS,
  PROVIDER_USE_HEADER_KEY,
  applyProviderDefinitionChange,
  applyProviderSyncIntent,
  assembleProviderUseTable,
  checkProviderUseChange,
  effectiveProviderUse,
  isProviderDefinitionFingerprint,
  isProviderDeviceId,
  isProviderEntryKey,
  liveProviderEntryKeys,
  parseProviderDefinition,
  parseProviderDeviceStatus,
  parseProviderListIndex,
  parseProviderSyncIntent,
  parseProviderSyncKey,
  parseProviderUseColumn,
  parseProviderUseHeader,
  pickProviderViaDevice,
  providerDefinitionKey,
  providerDeviceStatusKey,
  providerSyncIntentKey,
  providerSyncValueBytes,
  providerUseColumnKey,
  providerUseDependents,
  providerUseViaDemand,
  parseProviderSyncSwitch,
  providerSyncSwitchValue,
  stampProviderSyncChange,
  type ProviderDefinitionChange,
  type ProviderSyncIntent,
  type ProviderUseChoice,
  type ProviderUseFacts,
} from '../providerUse.js';

const STUDIO = 'studio';
const LAPTOP = 'laptop';
const CLOUD = 'cloud';
const NOW = 1_800_000_000_000;

const entry = (kind: string, extra: Record<string, unknown> = {}) => ({
  kind, name: `${kind} provider`, origin: { deviceId: STUDIO }, updatedAt: 10, ...extra,
});
const device = (addedAt: number, extra: Record<string, unknown> = {}) => ({
  name: `computer ${addedAt}`, platform: 'darwin', addedAt, ...extra,
});
const cell = (mode: string, via?: string[]) => ({ mode, ...(via ? { via } : {}), updatedAt: 20, updatedBy: STUDIO });

interface Fixture {
  entries?: Record<string, unknown>;
  devices?: Record<string, unknown>;
  defaults?: Record<string, unknown>;
  columns?: Record<string, Record<string, unknown>>;
  statuses?: Record<string, Record<string, string>>;
}

function facts(fixture: Fixture): ProviderUseFacts {
  const index = parseProviderListIndex({ v: 1, entries: fixture.entries ?? {}, order: [] });
  const header = parseProviderUseHeader({ v: 1, devices: fixture.devices ?? {}, deviceDefaults: fixture.defaults ?? {} });
  if (index.status !== 'ok' || header.status !== 'ok') throw new Error('fixture is not a v1 record');
  const columns = Object.fromEntries(Object.entries(fixture.columns ?? {}).map(([deviceId, cells]) => {
    const column = parseProviderUseColumn(deviceId, { v: 1, cells });
    if (column.status !== 'ok') throw new Error('fixture is not a v1 record');
    return [deviceId, column.value];
  }));
  const statuses = Object.fromEntries(Object.entries(fixture.statuses ?? {}).map(([deviceId, entries]) =>
    [deviceId, parseProviderDeviceStatus({ v: 1, appVersion: '1.0.0', entries, updatedAt: 30 })]));
  return { index: index.value, table: assembleProviderUseTable(header.value, columns), statuses };
}

function applied(raw: unknown, intent: ProviderSyncIntent, now = NOW): Record<string, unknown> {
  const result = applyProviderSyncIntent(raw, intent, now);
  if (result.status !== 'changed') throw new Error(`expected a change, got ${result.status}`);
  return result.value;
}

const setCell = (
  entryKey: string, deviceId: string, choice: ProviderUseChoice, at: number, base?: number,
): ProviderSyncIntent => ({ type: 'cell.set', entryKey, deviceId, choice, by: deviceId, at, ...(base ? { base } : {}) });

describe('provider sync record keys', () => {
  it('recognizes its own records and nothing else', () => {
    expect(parseProviderSyncKey(PROVIDER_LIST_INDEX_KEY)).toEqual({ kind: 'index' });
    expect(parseProviderSyncKey(PROVIDER_USE_HEADER_KEY)).toEqual({ kind: 'use-header' });
    expect(parseProviderSyncKey(providerUseColumnKey(STUDIO))).toEqual({ kind: 'use-column', deviceId: STUDIO });
    expect(parseProviderSyncKey(providerDeviceStatusKey(STUDIO))).toEqual({ kind: 'status', deviceId: STUDIO });
    expect(parseProviderSyncKey(providerDefinitionKey('sub:abc'))).toEqual({ kind: 'definition', entryKey: 'sub:abc' });
    for (const key of [
      'relay.offers.v1', 'providers.index.v2', 'providers.use.v1:', 'providers.use.v1:a b',
      'providers.def.v1:__proto__', 'providers.status.v1:constructor',
    ]) expect(parseProviderSyncKey(key)).toBeNull();
  });

  it('keeps the longest keys within the server limit', () => {
    const deviceId = 'd'.repeat(128);
    const entryKey = 'e'.repeat(120);
    expect(isProviderDeviceId(deviceId) && isProviderEntryKey(entryKey)).toBe(true);
    expect(isProviderDeviceId(`${deviceId}d`) || isProviderEntryKey(`${entryKey}e`)).toBe(false);
    for (const key of [providerUseColumnKey(deviceId), providerDeviceStatusKey(deviceId), providerDefinitionKey(entryKey)]) {
      expect(key.length).toBeLessThanOrEqual(160);
    }
  });

  it('measures a value the way the server does', () => {
    for (const value of ['中文名', '🙂', '\ud800', { name: 'é', list: ['a', '𝒳'] }]) {
      expect(providerSyncValueBytes(value)).toBe(Buffer.byteLength(JSON.stringify(value)));
    }
    fc.assert(fc.property(fc.string({ unit: 'binary' }), (value) => {
      expect(providerSyncValueBytes(value)).toBe(Buffer.byteLength(JSON.stringify(value)));
    }));
  });
});

describe('reading provider sync records', () => {
  it('reads a record that was never written as empty and one from a newer version as unreadable', () => {
    for (const raw of [null, undefined, 'text', [], { v: 'one' }, { cells: {} }]) {
      expect(parseProviderListIndex(raw)).toEqual({ status: 'ok', value: { v: 1, entries: {}, order: [] } });
      expect(parseProviderUseHeader(raw)).toEqual({ status: 'ok', value: { v: 1, devices: {}, deviceDefaults: {} } });
      expect(parseProviderUseColumn(STUDIO, raw)).toEqual({ status: 'ok', value: { v: 1, cells: {} } });
      expect(parseProviderDeviceStatus(raw)).toBeNull();
    }
    const newer = { v: 2, entries: {}, cells: {}, devices: {} };
    expect(parseProviderListIndex(newer)).toEqual({ status: 'unsupported' });
    expect(parseProviderUseHeader(newer)).toEqual({ status: 'unsupported' });
    expect(parseProviderUseColumn(STUDIO, newer)).toEqual({ status: 'unsupported' });
    expect(parseProviderDeviceStatus(newer)).toBeNull();
  });

  it('lists every provider still in use exactly once, in the saved order', () => {
    const parsed = parseProviderListIndex({
      v: 1,
      entries: {
        zeta: entry('api'),
        alpha: entry('subscription', { identity: 'digest', family: 'anthropic' }),
        gone: entry('api', { deleted: { at: 15 } }),
        'no-home': entry('local-model'),
        future: entry('gateway'),
        constructor: entry('api'),
        mid: entry('builtin'),
      },
      order: ['mid', 'gone', 'mid', 'missing', 'zeta'],
    });
    if (parsed.status !== 'ok') throw new Error('unreadable');
    expect(Object.keys(parsed.value.entries).sort()).toEqual(['alpha', 'gone', 'mid', 'zeta']);
    expect(parsed.value.order).toEqual(['mid', 'zeta', 'alpha']);
    expect(liveProviderEntryKeys(parsed.value)).toEqual(['mid', 'zeta', 'alpha']);
    expect(parsed.value.entries.alpha).toEqual({
      kind: 'subscription', name: 'subscription provider', family: 'anthropic', identity: 'digest',
      origin: { deviceId: STUDIO }, updatedAt: 10,
    });
  });

  it('reads a mode it does not know as off, and cleans the candidate list', () => {
    const parsed = parseProviderUseColumn(LAPTOP, { v: 1, cells: {
      a: { mode: 'via', via: [STUDIO, LAPTOP, STUDIO, 'bad id', 7, CLOUD], updatedAt: 5, updatedBy: CLOUD },
      b: { mode: 'rotate', via: [STUDIO], updatedAt: 6, updatedBy: CLOUD },
      c: { mode: 'via', via: [], updatedAt: 7 },
      d: { mode: 'direct' },
      e: 'direct',
    } });
    expect(parsed).toEqual({ status: 'ok', value: { v: 1, cells: {
      a: { mode: 'via', via: [STUDIO, CLOUD], updatedAt: 5, updatedBy: CLOUD },
      b: { mode: 'off', updatedAt: 6, updatedBy: CLOUD, unsupported: true },
      c: { mode: 'via', updatedAt: 7, updatedBy: LAPTOP },
    } } });
  });

  it('counts only the columns of computers that have registered', () => {
    const header = parseProviderUseHeader({ v: 1, devices: { [STUDIO]: device(1), 'bad id': device(2), [CLOUD]: { name: 'x' } } });
    const column = parseProviderUseColumn(STUDIO, { v: 1, cells: { api: cell('off') } });
    if (header.status !== 'ok' || column.status !== 'ok') throw new Error('unreadable');
    const table = assembleProviderUseTable(header.value, { [STUDIO]: column.value, [LAPTOP]: column.value });
    expect(Object.keys(table.devices)).toEqual([STUDIO]);
    expect(table.cells).toEqual({ api: { [STUDIO]: { mode: 'off', updatedAt: 20, updatedBy: STUDIO } } });
  });

  it('reads the account switch, and treats anything unreadable as never set', () => {
    expect(parseProviderSyncSwitch(providerSyncSwitchValue(true, 5, STUDIO))).toEqual({ on: true, updatedAt: 5, updatedBy: STUDIO });
    expect(parseProviderSyncSwitch(providerSyncSwitchValue(false, 6, 'bad id'))).toEqual({ on: false, updatedAt: 6 });
    expect(parseProviderSyncSwitch({ v: 2, on: true, updatedAt: 5 })).toBeNull();
    expect(parseProviderSyncSwitch({ v: 1, on: 'yes', updatedAt: 5 })).toBeNull();
    expect(parseProviderSyncSwitch(null)).toBeNull();
  });

  it('keeps only the status codes it knows', () => {
    expect(parseProviderDeviceStatus({ v: 1, appVersion: '2.0.0', updatedAt: 9, entries: {
      a: 'ready', b: 'needs-login', c: 'rate-limited', __proto__: 'ready',
    } })).toEqual({ v: 1, appVersion: '2.0.0', updatedAt: 9, entries: { a: 'ready', b: 'needs-login' } });
  });
});

describe('how a computer ends up using a provider', () => {
  const devices = { [STUDIO]: device(1), [LAPTOP]: device(2), [CLOUD]: device(3) };

  it('follows an explicit choice before anything else', () => {
    const f = facts({
      entries: { api: entry('api', { origin: { deviceId: STUDIO, migrated: true } }) },
      devices: { ...devices, [LAPTOP]: device(2, { legacy: true }) },
      defaults: { [LAPTOP]: cell('direct') },
      columns: { [LAPTOP]: { api: cell('off') } },
    });
    expect(effectiveProviderUse(f, 'api', LAPTOP)).toEqual({ mode: 'off', via: [], source: 'cell' });
  });

  it('lets a computer that never chose borrow a provider brought in during the upgrade, as before', () => {
    const f = facts({
      entries: { brought: entry('api', { origin: { deviceId: STUDIO, migrated: true } }), closed: entry('api') },
      devices: { [STUDIO]: device(1, { legacy: true }), [LAPTOP]: device(2, { legacy: true }), [CLOUD]: device(3) },
      columns: { [STUDIO]: { brought: cell('direct'), closed: cell('direct') } },
      statuses: { [STUDIO]: { brought: 'ready', closed: 'serving-closed' } },
    });
    expect(effectiveProviderUse(f, 'brought', LAPTOP)).toEqual({ mode: 'via', via: [STUDIO], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'brought', CLOUD)).toEqual({ mode: 'via', via: [STUDIO], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'closed', LAPTOP)).toEqual({ mode: 'off', via: [], source: 'kind-default' });
  });

  it('defaults by kind when nothing was chosen', () => {
    const f = facts({
      entries: {
        api: entry('api'),
        sub: entry('subscription'),
        unused: entry('builtin'),
        local: entry('local-model', { homeDeviceId: STUDIO }),
      },
      devices,
      statuses: {
        [STUDIO]: { sub: 'ready', api: 'ready', local: 'ready' },
        [CLOUD]: { sub: 'serving-closed', api: 'serving-closed', unused: 'needs-login' },
        [LAPTOP]: { sub: 'needs-login', unused: 'needs-login' },
      },
    });
    expect(effectiveProviderUse(f, 'api', STUDIO)).toEqual({ mode: 'direct', via: [], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'api', CLOUD)).toEqual({ mode: 'direct', via: [], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'api', LAPTOP)).toEqual({ mode: 'via', via: [STUDIO], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'sub', STUDIO)).toMatchObject({ mode: 'direct' });
    expect(effectiveProviderUse(f, 'sub', LAPTOP)).toEqual({ mode: 'via', via: [STUDIO], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'unused', LAPTOP)).toEqual({ mode: 'direct', via: [], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'unused', STUDIO)).toEqual({ mode: 'off', via: [], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'local', STUDIO)).toMatchObject({ mode: 'direct' });
    expect(effectiveProviderUse(f, 'local', LAPTOP)).toEqual({ mode: 'via', via: [STUDIO], source: 'kind-default' });
    expect(effectiveProviderUse(f, 'cindy-ai', LAPTOP)).toEqual({ mode: 'off', via: [], source: 'kind-default' });
  });

  it('does not borrow a local model whose computer keeps it closed', () => {
    const f = facts({
      entries: { local: entry('local-model', { homeDeviceId: STUDIO }) },
      devices,
      statuses: { [STUDIO]: { local: 'serving-closed' } },
    });
    expect(effectiveProviderUse(f, 'local', LAPTOP)).toEqual({ mode: 'off', via: [], source: 'kind-default' });
  });

  it('lists the computers that explicitly go through this one', () => {
    const f = facts({
      entries: { api: entry('api') },
      devices: { ...devices, gone: device(4) },
      columns: {
        [LAPTOP]: { api: { ...cell('via', [STUDIO]), updatedAt: 40 } },
        [CLOUD]: { api: { ...cell('via', [CLOUD, STUDIO]), updatedAt: 30 } },
        [STUDIO]: { api: cell('direct') },
      },
    });
    expect(providerUseViaDemand(f, 'api', STUDIO)).toEqual({ deviceIds: [LAPTOP, CLOUD], latest: 40 });
    expect(providerUseViaDemand(f, 'api', CLOUD)).toEqual({ deviceIds: [], latest: 0 });
  });

  it('only goes through computers that use the provider directly, in the chosen order', () => {
    const f = facts({
      entries: { api: entry('api') },
      devices: { ...devices, relay: device(4) },
      columns: {
        [LAPTOP]: { api: cell('via', [CLOUD, 'relay', STUDIO, 'unregistered']) },
        relay: { api: cell('via', [STUDIO]) },
      },
      statuses: { [STUDIO]: { api: 'serving-closed' }, [CLOUD]: { api: 'needs-key' } },
    });
    expect(effectiveProviderUse(f, 'api', LAPTOP)).toEqual({ mode: 'via', via: [CLOUD, STUDIO], source: 'cell' });
  });

  it('stays unavailable rather than switching when no chosen computer uses the provider directly', () => {
    const f = facts({
      entries: { api: entry('api') },
      devices,
      columns: { [LAPTOP]: { api: cell('via', [CLOUD]) }, [CLOUD]: { api: cell('off') } },
    });
    expect(effectiveProviderUse(f, 'api', LAPTOP)).toEqual({
      mode: 'via', via: [], source: 'cell', issue: 'via-unavailable',
    });
  });

  it('orders automatic candidates by when each computer joined', () => {
    const f = facts({
      entries: { api: entry('api') },
      devices: { late: device(9), early: device(2), [LAPTOP]: device(5), 'tie-b': device(4), 'tie-a': device(4), away: device(1) },
      columns: { [LAPTOP]: { api: cell('via') }, away: { api: cell('off') } },
      statuses: Object.fromEntries(['late', 'early', 'tie-a', 'tie-b', 'away'].map((id) => [id, { api: 'ready' }])),
    });
    expect(effectiveProviderUse(f, 'api', LAPTOP).via).toEqual(['early', 'tie-a', 'tie-b', 'late']);
  });

  it('applies the whole-computer default, except where it cannot hold', () => {
    const f = facts({
      entries: { api: entry('api'), local: entry('local-model', { homeDeviceId: STUDIO }), elsewhere: entry('api') },
      devices,
      defaults: { [LAPTOP]: cell('via', [STUDIO]), [CLOUD]: cell('direct') },
      columns: { [STUDIO]: { elsewhere: cell('off') } },
      statuses: { [STUDIO]: { api: 'ready', local: 'ready' } },
    });
    expect(effectiveProviderUse(f, 'api', LAPTOP)).toEqual({ mode: 'via', via: [STUDIO], source: 'device-default' });
    expect(effectiveProviderUse(f, 'elsewhere', LAPTOP)).toMatchObject({ mode: 'via', via: [], issue: 'via-unavailable' });
    expect(effectiveProviderUse(f, 'local', CLOUD)).toEqual({ mode: 'via', via: [STUDIO], source: 'kind-default' });
  });

  it('treats a choice it cannot honour as off and says why', () => {
    const f = facts({
      entries: {
        local: entry('local-model', { homeDeviceId: STUDIO }),
        api: entry('api'),
        gone: entry('api', { deleted: { at: 15 } }),
      },
      devices,
      defaults: { [CLOUD]: cell('rotate') },
      columns: { [LAPTOP]: { local: cell('direct'), api: cell('rotate'), gone: cell('direct') } },
    });
    expect(effectiveProviderUse(f, 'local', LAPTOP)).toEqual({
      mode: 'off', via: [], source: 'cell', issue: 'local-model-elsewhere',
    });
    expect(effectiveProviderUse(f, 'api', LAPTOP)).toEqual({ mode: 'off', via: [], source: 'cell', issue: 'unsupported' });
    expect(effectiveProviderUse(f, 'api', CLOUD)).toEqual({
      mode: 'off', via: [], source: 'device-default', issue: 'unsupported',
    });
    expect(effectiveProviderUse(f, 'gone', LAPTOP)).toEqual({ mode: 'off', via: [], source: 'removed' });
  });

  it('takes the first candidate that works and reports the ones it skipped', () => {
    const blocks: Record<string, 'offline' | 'closed'> = { [STUDIO]: 'offline', [CLOUD]: 'closed' };
    expect(pickProviderViaDevice([STUDIO, CLOUD, LAPTOP], (id) => blocks[id])).toEqual({
      deviceId: LAPTOP, blocked: [{ deviceId: STUDIO, reason: 'offline' }, { deviceId: CLOUD, reason: 'closed' }],
    });
    expect(pickProviderViaDevice([STUDIO, CLOUD], (id) => blocks[id])).toEqual({
      deviceId: null, blocked: [{ deviceId: STUDIO, reason: 'offline' }, { deviceId: CLOUD, reason: 'closed' }],
    });
  });
});

describe('checking a change of use before it is written', () => {
  const f = facts({
    entries: {
      api: entry('api'),
      sub: entry('subscription'),
      local: entry('local-model', { homeDeviceId: STUDIO }),
      gone: entry('api', { deleted: { at: 15 } }),
    },
    devices: { [STUDIO]: device(1), [LAPTOP]: device(2), [CLOUD]: device(3), spare: device(4) },
    columns: { [LAPTOP]: { api: cell('via', [STUDIO]) }, [CLOUD]: { api: cell('via', [STUDIO, 'spare']) } },
    statuses: { [STUDIO]: { api: 'serving-closed' }, spare: { api: 'ready' } },
  });

  it('lists the computers that go through the one being changed', () => {
    expect(providerUseDependents(f, 'api', STUDIO)).toEqual([
      { deviceId: LAPTOP, others: [] }, { deviceId: CLOUD, others: ['spare'] },
    ]);
    expect(checkProviderUseChange(f, { entryKey: 'api', deviceId: STUDIO, choice: { mode: 'off' } })).toEqual([
      { code: 'has-dependents', deviceIds: [LAPTOP, CLOUD], stranded: [LAPTOP] },
    ]);
    expect(checkProviderUseChange(f, { entryKey: 'api', deviceId: 'spare', choice: { mode: 'off' } })).toEqual([
      { code: 'has-dependents', deviceIds: [CLOUD], stranded: [] },
    ]);
  });

  it('rejects candidates that cannot serve', () => {
    expect(checkProviderUseChange(f, { entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'via', via: [LAPTOP, CLOUD, 'spare'] } }))
      .toEqual([{ code: 'via-self' }, { code: 'via-not-direct', deviceIds: [CLOUD] }]);
    expect(checkProviderUseChange(f, { entryKey: 'sub', deviceId: LAPTOP, choice: { mode: 'via' } }))
      .toEqual([{ code: 'via-unavailable' }]);
    expect(checkProviderUseChange(f, { entryKey: 'local', deviceId: LAPTOP, choice: { mode: 'direct' } }))
      .toEqual([{ code: 'local-model-elsewhere' }]);
    expect(checkProviderUseChange(f, { entryKey: 'gone', deviceId: LAPTOP, choice: { mode: 'direct' } }))
      .toEqual([{ code: 'removed' }]);
  });

  it('accepts a change that holds', () => {
    expect(checkProviderUseChange(f, { entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'via', via: ['spare', STUDIO] } })).toEqual([]);
    expect(checkProviderUseChange(f, { entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'off' } })).toEqual([]);
    expect(checkProviderUseChange(f, { entryKey: 'local', deviceId: LAPTOP, choice: { mode: 'via' } })).toEqual([]);
  });
});

describe('applying a change to the latest record', () => {
  it('writes one cell and leaves the rest of the record as it was', () => {
    const raw = { v: 1, future: { nested: [1, 2] }, cells: { other: { mode: 'rotate', weights: [1] }, broken: 7 } };
    expect(applied(raw, setCell('api', LAPTOP, { mode: 'via', via: [STUDIO, LAPTOP, STUDIO] }, 100))).toEqual({
      v: 1,
      future: { nested: [1, 2] },
      cells: {
        other: { mode: 'rotate', weights: [1] },
        broken: 7,
        api: { mode: 'via', via: [STUDIO], updatedAt: 100, updatedBy: LAPTOP },
      },
    });
    for (const never of [null, 'text', { v: 'one' }]) {
      expect(applied(never, setCell('api', LAPTOP, { mode: 'off' }, 100))).toEqual({
        v: 1, cells: { api: { mode: 'off', updatedAt: 100, updatedBy: LAPTOP } },
      });
    }
  });

  it('replaces only the fields it knows in the cell it writes', () => {
    const added = { note: 'kept', weights: [2, 1] };
    const column = { v: 1, cells: { api: { ...cell('via', [STUDIO]), ...added } } };
    expect(applied(column, setCell('api', LAPTOP, { mode: 'direct' }, 100)).cells).toEqual({
      api: { mode: 'direct', updatedAt: 100, updatedBy: LAPTOP, ...added },
    });
    expect(applied(column, setCell('api', LAPTOP, { mode: 'via', via: [CLOUD] }, 100)).cells).toEqual({
      api: { mode: 'via', via: [CLOUD], updatedAt: 100, updatedBy: LAPTOP, ...added },
    });
    const rotating = { v: 1, cells: { api: { mode: 'rotate', updatedAt: 20, updatedBy: STUDIO, ...added } } };
    expect(applied(rotating, setCell('api', LAPTOP, { mode: 'off' }, 100)).cells).toEqual({
      api: { mode: 'off', updatedAt: 100, updatedBy: LAPTOP, ...added },
    });
    const header = { v: 1, devices: {}, deviceDefaults: { [LAPTOP]: { ...cell('via', [STUDIO]), ...added } } };
    expect(applied(header, { type: 'deviceDefault.set', deviceId: LAPTOP, choice: { mode: 'off' }, by: STUDIO, at: 100 }).deviceDefaults).toEqual({
      [LAPTOP]: { mode: 'off', updatedAt: 100, updatedBy: STUDIO, ...added },
    });
  });

  it('does nothing the second time, so a retried write cannot apply twice', () => {
    const intent = setCell('api', LAPTOP, { mode: 'off' }, 100, 40);
    const once = applied({ v: 1, cells: { api: cell('direct') } }, intent);
    expect(applyProviderSyncIntent(once, intent, NOW)).toEqual({ status: 'unchanged' });
  });

  it('lets the later change win, and a change made after seeing the current value win regardless of clocks', () => {
    let column = applied(null, setCell('api', LAPTOP, { mode: 'off' }, 500));
    expect(applyProviderSyncIntent(column, setCell('api', LAPTOP, { mode: 'direct' }, 400), NOW)).toEqual({ status: 'superseded' });
    expect(applyProviderSyncIntent(column, setCell('api', LAPTOP, { mode: 'off' }, 400), NOW)).toEqual({ status: 'unchanged' });
    column = applied(column, setCell('api', LAPTOP, { mode: 'direct' }, 400, 500));
    expect(column.cells).toEqual({ api: { mode: 'direct', updatedAt: 501, updatedBy: LAPTOP } });
    column = applied(column, setCell('api', LAPTOP, { mode: 'direct' }, 900));
    expect(applyProviderSyncIntent(column, setCell('api', LAPTOP, { mode: 'off' }, 800), NOW)).toEqual({ status: 'superseded' });
  });

  it('refuses to change a record written by a newer version, and drops a change it cannot read', () => {
    expect(applyProviderSyncIntent({ v: 2, cells: {} }, setCell('api', LAPTOP, { mode: 'off' }, 100), NOW)).toEqual({ status: 'unsupported' });
    expect(applyProviderSyncIntent(null, { type: 'cell.merge', at: 1 } as unknown as ProviderSyncIntent, NOW)).toEqual({ status: 'invalid' });
    expect(applyProviderSyncIntent(null, setCell('__proto__', LAPTOP, { mode: 'off' }, 100), NOW)).toEqual({ status: 'invalid' });
    for (const raw of [
      null, { type: 'cell.merge', at: 1 }, { type: 'cell.set', entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'off' }, by: LAPTOP },
      { type: 'cell.set', entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'rotate' }, by: LAPTOP, at: 1 },
      { type: 'entry.add', entryKey: 'm', entry: { kind: 'local-model', name: 'm' }, origin: { deviceId: LAPTOP }, at: 1 },
      { type: 'entry.update', entryKey: 'api', patch: { name: '' }, at: 1 }, { type: 'entry.update', entryKey: 'api', patch: {}, at: 1 },
      { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['bad key'], at: 1 }, { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['api'] },
    ]) expect(parseProviderSyncIntent(raw)).toBeNull();
  });

  it('sends each change to the record it belongs to', () => {
    const at = 1;
    expect(providerSyncIntentKey({ type: 'entry.remove', entryKey: 'api', at })).toBe(PROVIDER_LIST_INDEX_KEY);
    expect(providerSyncIntentKey({ type: 'order.set', order: [], at })).toBe(PROVIDER_LIST_INDEX_KEY);
    expect(providerSyncIntentKey({ type: 'device.register', deviceId: LAPTOP, name: 'n', platform: 'darwin', at })).toBe(PROVIDER_USE_HEADER_KEY);
    expect(providerSyncIntentKey({ type: 'deviceDefault.set', deviceId: LAPTOP, choice: { mode: 'off' }, by: STUDIO, at }))
      .toBe(PROVIDER_USE_HEADER_KEY);
    expect(providerSyncIntentKey(setCell('api', LAPTOP, { mode: 'off' }, at))).toBe(providerUseColumnKey(LAPTOP));
    expect(providerSyncIntentKey({ type: 'cells.prune', deviceId: CLOUD, entryKeys: ['api'], at })).toBe(providerUseColumnKey(CLOUD));
  });

  it('turns a change into an intent that records when, where and on top of what it was made', () => {
    const column = { v: 1, cells: { api: { mode: 'off', updatedAt: 70, updatedBy: STUDIO } } };
    expect(stampProviderSyncChange({ type: 'cell.set', entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'direct' } }, { at: 50, deviceId: CLOUD, raw: column }))
      .toEqual({ type: 'cell.set', entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'direct' }, by: CLOUD, at: 50, base: 70 });
    expect(stampProviderSyncChange({ type: 'cell.set', entryKey: 'new', deviceId: LAPTOP, choice: { mode: 'off' } }, { at: 50, deviceId: CLOUD, raw: column }))
      .toEqual({ type: 'cell.set', entryKey: 'new', deviceId: LAPTOP, choice: { mode: 'off' }, by: CLOUD, at: 50 });
    expect(stampProviderSyncChange({ type: 'entry.add', entryKey: 'api', entry: { kind: 'api', name: 'API' }, migrated: true }, { at: 50, deviceId: CLOUD, raw: null }))
      .toEqual({ type: 'entry.add', entryKey: 'api', entry: { kind: 'api', name: 'API' }, origin: { deviceId: CLOUD, migrated: true }, at: 50 });
    const index = { v: 1, entries: { api: entry('api') }, order: ['api'], orderUpdatedAt: 33 };
    expect(stampProviderSyncChange({ type: 'entry.remove', entryKey: 'api' }, { at: 50, deviceId: CLOUD, raw: index })).toMatchObject({ base: 10 });
    expect(stampProviderSyncChange({ type: 'order.set', order: ['api'] }, { at: 50, deviceId: CLOUD, raw: index })).toMatchObject({ base: 33 });
    const header = { v: 1, deviceDefaults: { [LAPTOP]: cell('off') } };
    expect(stampProviderSyncChange({ type: 'deviceDefault.set', deviceId: LAPTOP, choice: { mode: 'direct' } }, { at: 50, deviceId: CLOUD, raw: header }))
      .toMatchObject({ by: CLOUD, base: 20 });
    const rename = { type: 'device.register', deviceId: LAPTOP, name: 'Laptop', platform: 'darwin' } as const;
    expect(stampProviderSyncChange(rename, { at: 50, deviceId: CLOUD, raw: header })).toEqual({ ...rename, at: 50 });
    expect(stampProviderSyncChange(rename, { at: 50, deviceId: CLOUD, raw: { v: 1, devices: { [LAPTOP]: device(100) } } })).toEqual({ ...rename, at: 50, base: 100 });
    expect(stampProviderSyncChange(rename, { at: 50, deviceId: CLOUD, raw: { v: 1, devices: { [LAPTOP]: device(100, { updatedAt: 300 }) } } }))
      .toEqual({ ...rename, at: 50, base: 300 });
    expect(stampProviderSyncChange({ type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['api'] }, { at: 50, deviceId: CLOUD, raw: column }))
      .toEqual({ type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['api'], at: 50 });
    expect(stampProviderSyncChange({ type: 'cell.set', entryKey: 'bad key', deviceId: LAPTOP, choice: { mode: 'off' } }, { at: 50, deviceId: CLOUD, raw: null })).toBeNull();
    const intent = stampProviderSyncChange({ type: 'cell.set', entryKey: 'api', deviceId: LAPTOP, choice: { mode: 'direct' } }, { at: 50, deviceId: CLOUD, raw: column })!;
    expect(applied(column, intent).cells).toEqual({ api: { mode: 'direct', updatedAt: 71, updatedBy: CLOUD } });
  });

  it('adds, renames and removes list entries without letting a stale copy bring a removed one back', () => {
    const add = (entryKey: string, at: number, migrated = false, name = entryKey): ProviderSyncIntent => ({
      type: 'entry.add', entryKey, entry: { kind: 'api', name }, origin: { deviceId: STUDIO, ...(migrated ? { migrated: true as const } : {}) }, at,
    });
    const now = 1000;
    let index = applied(null, add('a', 100, true), now);
    index = applied(index, add('b', 110), now);
    expect(index).toEqual({
      v: 1,
      entries: {
        a: { kind: 'api', name: 'a', origin: { deviceId: STUDIO, migrated: true }, updatedAt: 100 },
        b: { kind: 'api', name: 'b', origin: { deviceId: STUDIO }, updatedAt: 110 },
      },
      order: ['a', 'b'],
    });
    expect(applyProviderSyncIntent(index, add('a', 999, false, 'other name'), now)).toEqual({ status: 'unchanged' });

    index = applied(index, { type: 'entry.update', entryKey: 'a', patch: { name: 'renamed', family: 'openai' }, at: 120 }, now);
    index = applied(index, { type: 'entry.update', entryKey: 'a', patch: { family: null, conflictWith: 'b' }, at: 130 }, now);
    expect((index.entries as Record<string, unknown>).a).toEqual({
      kind: 'api', name: 'renamed', conflictWith: 'b', origin: { deviceId: STUDIO, migrated: true }, updatedAt: 130,
    });

    index = applied(index, { type: 'entry.remove', entryKey: 'a', at: 200 }, now);
    expect(index.order).toEqual(['b']);
    expect((index.entries as Record<string, { deleted?: unknown }>).a?.deleted).toEqual({ at: 200 });
    expect(applyProviderSyncIntent(index, add('a', 900, true), now)).toEqual({ status: 'superseded' });
    expect(applyProviderSyncIntent(index, { type: 'entry.update', entryKey: 'a', patch: { name: 'late' }, at: 900 }, now)).toEqual({ status: 'superseded' });
    expect(applyProviderSyncIntent(index, add('a', 150), now)).toEqual({ status: 'superseded' });
    expect(applyProviderSyncIntent(index, { type: 'entry.remove', entryKey: 'a', at: 900 }, now)).toEqual({ status: 'unchanged' });
    expect(applyProviderSyncIntent(index, { type: 'entry.remove', entryKey: 'never', at: 900 }, now)).toEqual({ status: 'unchanged' });
    expect(applyProviderSyncIntent(index, { type: 'entry.update', entryKey: 'b', patch: { name: 'late' }, at: 105 }, now)).toEqual({ status: 'superseded' });
    expect(applyProviderSyncIntent(index, { type: 'entry.update', entryKey: 'b', patch: { name: 'b', family: null }, at: 105 }, now)).toEqual({ status: 'unchanged' });
    expect(applyProviderSyncIntent(index, { type: 'entry.remove', entryKey: 'b', at: 105 }, now)).toEqual({ status: 'superseded' });
    const seen = stampProviderSyncChange({ type: 'entry.add', entryKey: 'a', entry: { kind: 'api', name: 'slow clock' } }, { at: 150, deviceId: LAPTOP, raw: index })!;
    if (seen.type !== 'entry.add') throw new Error('expected an entry.add intent');
    expect(seen).toMatchObject({ at: 150, base: 200 });
    const readded = applied(index, seen, now);
    expect((readded.entries as Record<string, unknown>).a).toEqual({ kind: 'api', name: 'slow clock', origin: { deviceId: LAPTOP }, updatedAt: 201 });
    expect(applyProviderSyncIntent(readded, seen, now)).toEqual({ status: 'unchanged' });
    expect(applyProviderSyncIntent(index, { ...seen, origin: { deviceId: LAPTOP, migrated: true } }, now)).toEqual({ status: 'superseded' });
    index = applied(index, add('a', 300, false, 'again'), now);
    expect(index.order).toEqual(['b', 'a']);
    expect((index.entries as Record<string, unknown>).a).toEqual({ kind: 'api', name: 'again', origin: { deviceId: STUDIO }, updatedAt: 300 });
  });

  it('keeps the fields it does not know when it renames or removes, and starts clean when a provider is added again', () => {
    const now = 1000;
    const index = { v: 1, entries: { a: entry('api', { badge: 'kept' }) }, order: ['a'] };
    const renamed = applied(index, { type: 'entry.update', entryKey: 'a', patch: { name: 'renamed' }, at: 100 }, now);
    expect((renamed.entries as Record<string, unknown>).a).toEqual({ ...entry('api', { badge: 'kept' }), name: 'renamed', updatedAt: 100 });
    const removed = applied(renamed, { type: 'entry.remove', entryKey: 'a', at: 200 }, now);
    expect((removed.entries as Record<string, unknown>).a).toMatchObject({ badge: 'kept', deleted: { at: 200 } });
    const again = applied(removed, { type: 'entry.add', entryKey: 'a', entry: { kind: 'api', name: 'again' }, origin: { deviceId: LAPTOP }, at: 300 }, now);
    expect((again.entries as Record<string, unknown>).a).toEqual({ kind: 'api', name: 'again', origin: { deviceId: LAPTOP }, updatedAt: 300 });

    const header = { v: 1, devices: { [LAPTOP]: device(100, { badge: 'kept' }) }, deviceDefaults: {} };
    const renamedDevice = applied(header, { type: 'device.register', deviceId: LAPTOP, name: 'Work laptop', platform: 'darwin', at: 600 });
    expect((renamedDevice.devices as Record<string, unknown>)[LAPTOP]).toEqual({
      name: 'Work laptop', platform: 'darwin', addedAt: 100, updatedAt: 600, badge: 'kept',
    });
  });

  it('forgets a removal once it is older than the retention period', () => {
    const removedAt = NOW - PROVIDER_TOMBSTONE_TTL_MS;
    const index = {
      v: 1,
      entries: {
        old: entry('api', { deleted: { at: removedAt } }),
        recent: entry('api', { deleted: { at: removedAt + 1 } }),
        live: entry('api'),
      },
      order: ['live'],
    };
    const next = applied(index, { type: 'entry.update', entryKey: 'live', patch: { name: 'renamed' }, at: NOW });
    expect(Object.keys(next.entries as object).sort()).toEqual(['live', 'recent']);
  });

  it('reorders the list around entries the change did not mention', () => {
    const index = { v: 1, entries: { a: entry('api'), b: entry('api'), c: entry('api'), gone: entry('api', { deleted: { at: 15 } }) }, order: ['a', 'b', 'c'] };
    const next = applied(index, { type: 'order.set', order: ['c', 'gone', 'missing', 'a'], at: 100 }, 1000);
    expect(next.order).toEqual(['c', 'a', 'b']);
    expect(next.orderUpdatedAt).toBe(100);
    expect(applyProviderSyncIntent(next, { type: 'order.set', order: ['b', 'a', 'c'], at: 90 }, NOW)).toEqual({ status: 'superseded' });
    expect(applyProviderSyncIntent(next, { type: 'order.set', order: ['c', 'a'], at: 90 }, NOW)).toEqual({ status: 'unchanged' });
  });

  it('registers a computer once and only updates its name afterwards', () => {
    const register = (name: string, at: number, legacy = false): ProviderSyncIntent => ({
      type: 'device.register', deviceId: LAPTOP, name, platform: 'darwin', at, ...(legacy ? { legacy: true as const, migratedAt: at } : {}),
    });
    let header = applied({ v: 1, future: true }, register('Laptop', 100, true));
    expect(header).toEqual({
      v: 1, future: true, deviceDefaults: {},
      devices: { [LAPTOP]: { name: 'Laptop', platform: 'darwin', addedAt: 100, legacy: true, migratedAt: 100 } },
    });
    expect(applyProviderSyncIntent(header, register('Laptop', 500), NOW)).toEqual({ status: 'unchanged' });
    header = applied(header, register('Work laptop', 600));
    expect((header.devices as Record<string, unknown>)[LAPTOP]).toEqual({
      name: 'Work laptop', platform: 'darwin', addedAt: 100, updatedAt: 600, legacy: true, migratedAt: 100,
    });
    expect(parseProviderUseHeader(header)).toMatchObject({ value: { devices: { [LAPTOP]: { name: 'Work laptop', addedAt: 100, updatedAt: 600 } } } });

    header = applied(header, { type: 'deviceDefault.set', deviceId: LAPTOP, choice: { mode: 'via', via: [STUDIO] }, by: STUDIO, at: 700 });
    expect(header.deviceDefaults).toEqual({ [LAPTOP]: { mode: 'via', via: [STUDIO], updatedAt: 700, updatedBy: STUDIO } });
  });

  it('keeps the newer name when an older registration of the same computer arrives late', () => {
    const register = (name: string, at: number, base?: number, platform = 'darwin'): ProviderSyncIntent => ({
      type: 'device.register', deviceId: LAPTOP, name, platform, at, ...(base ? { base } : {}),
    });
    const named = (header: unknown) => (header as { devices: Record<string, unknown> }).devices[LAPTOP];
    let header = applied(null, register('Laptop', 100));
    header = applied(header, register('Work laptop', 600));
    for (const stale of [register('Laptop', 300), register('Laptop', 600), register('Laptop', 300, 100), register('Work laptop', 300, 100, 'linux')]) {
      expect(applyProviderSyncIntent(header, stale, NOW)).toEqual({ status: 'superseded' });
    }
    expect(applyProviderSyncIntent(applied(null, register('Laptop', 100)), register('Older', 90), NOW)).toEqual({ status: 'superseded' });
    header = applied(header, register('Slow clock', 50, 600));
    expect(named(header)).toEqual({ name: 'Slow clock', platform: 'darwin', addedAt: 100, updatedAt: 601 });
    expect(applyProviderSyncIntent(header, register('Slow clock', 50, 600), NOW)).toEqual({ status: 'unchanged' });
    expect(applyProviderSyncIntent(header, register('Laptop', 601), NOW)).toEqual({ status: 'superseded' });
    header = applied(header, register('Latest', 602));
    expect(named(header)).toEqual({ name: 'Latest', platform: 'darwin', addedAt: 100, updatedAt: 602 });
  });

  it('clears the cells left behind by removed providers', () => {
    const column = { v: 1, cells: { a: cell('off'), b: cell('direct') } };
    expect(applied(column, { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['a', 'never'], at: 100 }).cells).toEqual({ b: cell('direct') });
    expect(applyProviderSyncIntent(column, { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['never'], at: 100 }, NOW)).toEqual({ status: 'unchanged' });
  });

  it('does not clear a cell that was chosen after the clean-up was issued', () => {
    const chosenLater = { ...cell('direct'), updatedAt: 150 };
    const column = { v: 1, cells: { a: chosenLater, b: cell('off'), c: { mode: 'off' } } };
    expect(applied(column, { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['a', 'b', 'c'], at: 100 }).cells).toEqual({ a: chosenLater });
    expect(applyProviderSyncIntent(column, { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['a'], at: 100 }, NOW)).toEqual({ status: 'unchanged' });
    expect(applyProviderSyncIntent(column, { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['a'], at: 150 }, NOW)).toEqual({ status: 'unchanged' });
    expect(applied(column, { type: 'cells.prune', deviceId: LAPTOP, entryKeys: ['a'], at: 151 }).cells).toEqual({ b: cell('off'), c: { mode: 'off' } });
  });
});

describe('provider use properties', () => {
  const DEVICES = ['d1', 'd2', 'd3', 'd4'] as const;
  const ENTRIES = ['api', 'sub', 'local', 'builtin', 'unlisted'] as const;
  const deviceId = fc.constantFrom(...DEVICES);
  const entryKey = fc.constantFrom(...ENTRIES);

  const choice: fc.Arbitrary<ProviderUseChoice> = fc.oneof(
    fc.constant<ProviderUseChoice>({ mode: 'direct' }),
    fc.constant<ProviderUseChoice>({ mode: 'off' }),
    fc.subarray([...DEVICES]).map((via): ProviderUseChoice => ({ mode: 'via', ...(via.length > 0 ? { via } : {}) })),
  );
  const rawCell = fc.oneof(choice, fc.constant({ mode: 'rotate' })).map((value) => ({ ...value, updatedAt: 20, updatedBy: 'd1' }));
  const listEntry = (kind: string) => fc.record({ from: deviceId, migrated: fc.boolean(), home: deviceId, deleted: fc.boolean() })
    .map(({ from, migrated, home, deleted }) => entry(kind, {
      origin: { deviceId: from, ...(migrated ? { migrated: true } : {}) },
      ...(kind === 'local-model' ? { homeDeviceId: home } : {}),
      ...(deleted ? { deleted: { at: 15 } } : {}),
    }));
  const fixture: fc.Arbitrary<Fixture> = fc.record({
    entries: fc.record(
      { api: listEntry('api'), sub: listEntry('subscription'), local: listEntry('local-model'), builtin: listEntry('builtin') },
      { requiredKeys: [] },
    ),
    devices: fc.dictionary(deviceId, fc.record({ addedAt: fc.integer({ min: 1, max: 4 }), legacy: fc.boolean() })
      .map(({ addedAt, legacy }) => device(addedAt, legacy ? { legacy: true } : {}))),
    defaults: fc.dictionary(deviceId, rawCell),
    columns: fc.dictionary(deviceId, fc.dictionary(entryKey, rawCell)),
    statuses: fc.dictionary(deviceId, fc.dictionary(entryKey, fc.constantFrom('ready', 'needs-login', 'serving-closed'))),
  });

  it('never routes a computer through itself, through an unregistered computer, or through one that is not direct', () => {
    fc.assert(fc.property(fixture, (input) => {
      const f = facts(input);
      for (const key of ENTRIES) {
        for (const id of DEVICES) {
          const effective = effectiveProviderUse(f, key, id);
          expect(effective.via).not.toContain(id);
          expect(new Set(effective.via).size).toBe(effective.via.length);
          for (const candidate of effective.via) {
            expect(Object.keys(f.table.devices)).toContain(candidate);
            expect(effectiveProviderUse(f, key, candidate).mode).toBe('direct');
          }
          if (effective.mode !== 'via') expect(effective.via).toEqual([]);
          expect(effective.issue === 'via-unavailable').toBe(effective.mode === 'via' && effective.via.length === 0);
        }
      }
    }));
  });

  it('gives exactly the chosen use once a change passed the check and was written', () => {
    fc.assert(fc.property(fixture, entryKey, deviceId, choice, (input, key, id, next) => {
      fc.pre(input.devices?.[id] !== undefined);
      fc.pre(checkProviderUseChange(facts(input), { entryKey: key, deviceId: id, choice: next }).length === 0);
      const column = applied({ v: 1, cells: input.columns?.[id] ?? {} }, setCell(key, id, next, 1000));
      const after = facts({ ...input, columns: { ...input.columns, [id]: column.cells as Record<string, unknown> } });
      const effective = effectiveProviderUse(after, key, id);
      expect(effective).toMatchObject({ mode: next.mode, source: 'cell' });
      expect(effective.issue).toBeUndefined();
      if (next.mode === 'via' && next.via) expect(effective.via).toEqual(next.via);
    }));
  });

  it('ends with the latest change to a cell whatever order the changes arrive in', () => {
    const others = fc.subarray(['d2', 'd3', 'd4']).map((via): ProviderUseChoice => ({ mode: 'via', ...(via.length > 0 ? { via } : {}) }));
    const change = fc.record({
      at: fc.integer({ min: 1, max: 1000 }),
      choice: fc.oneof(fc.constant<ProviderUseChoice>({ mode: 'direct' }), fc.constant<ProviderUseChoice>({ mode: 'off' }), others),
    });
    const changes = fc.uniqueArray(change, { minLength: 1, maxLength: 6, selector: (item) => item.at })
      .chain((items) => fc.tuple(fc.constant(items), fc.shuffledSubarray(items, { minLength: items.length })));
    fc.assert(fc.property(changes, ([items, arrival]) => {
      let column: unknown = null;
      for (const item of arrival) {
        const result = applyProviderSyncIntent(column, setCell('api', 'd1', item.choice, item.at), NOW);
        if (result.status === 'changed') column = result.value;
      }
      const latest = items.reduce((a, b) => (b.at > a.at ? b : a));
      const parsed = parseProviderUseColumn('d1', column);
      if (parsed.status !== 'ok') throw new Error('unreadable');
      const { updatedAt, updatedBy, ...written } = parsed.value.cells.api!;
      expect(written).toEqual(latest.choice);
      expect(updatedAt).toBe(latest.at);
      expect(updatedBy).toBe('d1');
    }));
  });

  const stamp = fc.record({ at: fc.integer({ min: 1, max: 60 }), base: fc.integer({ min: 1, max: 60 }) }, { requiredKeys: ['at'] });
  const listKey = fc.constantFrom('a', 'b', 'c');
  const intents: Record<'index' | 'header' | 'column', fc.Arbitrary<ProviderSyncIntent>> = {
    index: fc.oneof(
      fc.record({ entryKey: listKey, migrated: fc.boolean(), stamp }).map(({ entryKey: key, migrated, stamp: s }): ProviderSyncIntent => ({
        type: 'entry.add', entryKey: key, entry: { kind: 'api', name: key }, origin: { deviceId: 'd1', ...(migrated ? { migrated: true as const } : {}) }, ...s,
      })),
      fc.record({ entryKey: listKey, name: fc.constantFrom('x', 'y'), family: fc.constantFrom('openai', null), stamp })
        .map(({ entryKey: key, name, family, stamp: s }): ProviderSyncIntent => ({ type: 'entry.update', entryKey: key, patch: { name, family }, ...s })),
      fc.record({ entryKey: listKey, stamp }).map(({ entryKey: key, stamp: s }): ProviderSyncIntent => ({ type: 'entry.remove', entryKey: key, ...s })),
      fc.record({ order: fc.shuffledSubarray(['a', 'b', 'c']), stamp }).map(({ order, stamp: s }): ProviderSyncIntent => ({ type: 'order.set', order, ...s })),
    ),
    header: fc.oneof(
      fc.record({ deviceId, name: fc.constantFrom('x', 'y'), legacy: fc.boolean(), stamp })
        .map(({ deviceId: id, name, legacy, stamp: s }): ProviderSyncIntent => ({
          type: 'device.register', deviceId: id, name, platform: 'darwin', ...(legacy ? { legacy: true as const } : {}), ...s,
        })),
      fc.record({ deviceId, choice, stamp })
        .map(({ deviceId: id, choice: c, stamp: s }): ProviderSyncIntent => ({ type: 'deviceDefault.set', deviceId: id, choice: c, by: 'd2', ...s })),
    ),
    column: fc.oneof(
      fc.record({ entryKey: listKey, choice, stamp })
        .map(({ entryKey: key, choice: c, stamp: s }): ProviderSyncIntent => ({ type: 'cell.set', entryKey: key, deviceId: 'd1', choice: c, by: 'd2', ...s })),
      fc.record({ entryKeys: fc.subarray(['a', 'b', 'c'], { minLength: 1 }), at: fc.integer({ min: 1, max: 60 }) })
        .map(({ entryKeys, at }): ProviderSyncIntent => ({ type: 'cells.prune', deviceId: 'd1', entryKeys, at })),
    ),
  };
  const foreign = { mode: 'rotate', kind: 'gateway', name: 'future', origin: { deviceId: 'd9' }, updatedAt: 5, weights: [1, 2] };
  const extended = (member: Record<string, unknown>) => ({ ...member, 'x-added': { keep: [2] } });
  const seeds: Record<'index' | 'header' | 'column', Record<string, unknown>> = {
    index: {
      v: 1, future: { keep: [1] }, order: ['zz-future', 'a', 'b'],
      entries: { 'zz-future': foreign, a: extended(entry('api')), b: extended(entry('api')) },
    },
    header: {
      v: 1, future: { keep: [1] },
      devices: { 'zz-future': foreign, d1: extended(device(1)), d2: extended(device(2)) },
      deviceDefaults: { 'zz-future': foreign, d1: extended(cell('via', ['d2'])), d2: extended(cell('off')) },
    },
    column: { v: 1, future: { keep: [1] }, cells: { 'zz-future': foreign, a: extended(cell('via', ['d3'])), b: extended(cell('direct')) } },
  };
  const PARTS = ['entries', 'devices', 'deviceDefaults', 'cells'] as const;
  const members = (doc: Record<string, unknown>, part: string) => (doc[part] ?? {}) as Record<string, Record<string, unknown> | undefined>;
  const foreignParts = (doc: Record<string, unknown>) => ({
    future: doc.future,
    members: PARTS.map((part) => members(doc, part)['zz-future']),
  });
  const survivors = (before: Record<string, unknown>, after: Record<string, unknown>) =>
    PARTS.flatMap((part) => Object.entries(members(before, part))
      .filter(([key, member]) => member?.['x-added'] !== undefined && members(after, part)[key] !== undefined)
      .map(([key]) => ({ key, added: members(after, part)[key]?.['x-added'] })));

  const sameChoice = (written: ProviderUseChoice | undefined, wanted: ProviderUseChoice) =>
    written !== undefined && written.mode === wanted.mode && (wanted.mode !== 'via' || JSON.stringify(written.via ?? []) === JSON.stringify(wanted.via ?? []));
  const alreadySays = (doc: unknown, raw: ProviderSyncIntent): boolean | undefined => {
    const intent = parseProviderSyncIntent(raw)!;
    const index = parseProviderListIndex(doc);
    const header = parseProviderUseHeader(doc);
    const column = parseProviderUseColumn('d1', doc);
    if (index.status !== 'ok' || header.status !== 'ok' || column.status !== 'ok') throw new Error('unreadable');
    switch (intent.type) {
      case 'entry.add': return liveProviderEntryKeys(index.value).includes(intent.entryKey);
      case 'entry.remove': return !liveProviderEntryKeys(index.value).includes(intent.entryKey);
      case 'entry.update': {
        const current = index.value.entries[intent.entryKey];
        return current !== undefined && !current.deleted && current.name === intent.patch.name && (current.family ?? null) === intent.patch.family;
      }
      case 'device.register': return header.value.devices[intent.deviceId]?.name === intent.name;
      case 'deviceDefault.set': return sameChoice(header.value.deviceDefaults[intent.deviceId], intent.choice);
      case 'cell.set': return sameChoice(column.value.cells[intent.entryKey], intent.choice);
      default: return undefined;
    }
  };

  it.each(['index', 'header', 'column'] as const)(
    'applies a change at most once and never touches what it does not own: %s',
    (record) => {
      fc.assert(fc.property(fc.array(intents[record], { maxLength: 12 }), (sequence) => {
        let doc = seeds[record];
        for (const intent of sequence) {
          const result = applyProviderSyncIntent(doc, intent, NOW);
          expect(['changed', 'unchanged', 'superseded']).toContain(result.status);
          const says = alreadySays(doc, intent);
          if (result.status !== 'changed' && says !== undefined) expect(result.status).toBe(says ? 'unchanged' : 'superseded');
          if (result.status !== 'changed') continue;
          expect(applyProviderSyncIntent(result.value, intent, NOW)).toEqual({ status: 'unchanged' });
          expect(foreignParts(result.value)).toEqual(foreignParts(seeds[record]));
          for (const { key, added } of survivors(doc, result.value)) {
            if (intent.type === 'entry.add' && intent.entryKey === key) continue;
            expect(added).toEqual({ keep: [2] });
          }
          doc = result.value;
        }
      }));
    },
  );
});

describe('provider definitions', () => {
  const ONE = '1'.repeat(64);
  const TWO = '2'.repeat(64);
  const THREE = 'abcdef0123456789'.repeat(4);
  const change = (fingerprint: string, at: number, base?: number): ProviderDefinitionChange =>
    ({ fingerprint, by: STUDIO, at, ...(base ? { base } : {}) });
  const written = (raw: unknown, input: ProviderDefinitionChange): Record<string, unknown> => {
    const result = applyProviderDefinitionChange(raw, input);
    if (result.status !== 'changed') throw new Error(`expected a change, got ${result.status}`);
    return result.value;
  };

  it('takes for a fingerprint only what a fingerprint looks like', () => {
    for (const good of [ONE, THREE]) expect(isProviderDefinitionFingerprint(good)).toBe(true);
    for (const bad of [ONE.slice(1), `${ONE}1`, THREE.toUpperCase(), `${ONE.slice(1)}g`, ` ${ONE.slice(1)}`, 'https://relay.example/v1', '', 5, null, [ONE]]) {
      expect(isProviderDefinitionFingerprint(bad)).toBe(false);
    }
  });

  it('reads a definition that was never written as absent and one from a newer version as unreadable', () => {
    for (const raw of [
      null, 'text', { v: 1 }, { v: 1, fingerprint: ONE }, { v: 1, fingerprint: ONE, updatedAt: 0 },
      { v: 1, fingerprint: 'https://relay.example/v1', updatedAt: 5 }, { v: 1, config: { id: 'relay' }, auth: 'apiKey', updatedAt: 5 },
    ]) {
      expect(parseProviderDefinition(raw)).toEqual({ status: 'ok', value: null });
    }
    expect(parseProviderDefinition({ v: 2, fingerprint: ONE, updatedAt: 5 })).toEqual({ status: 'unsupported' });
    expect(parseProviderDefinition({ v: 1, fingerprint: ONE, config: { id: 'relay' }, updatedAt: 5, updatedBy: 'a b' }))
      .toEqual({ status: 'ok', value: { v: 1, fingerprint: ONE, updatedAt: 5 } });
  });

  it('writes the first definition and reads it back, with nothing in it but the fingerprint, when and by which computer', () => {
    const value = written(null, change(ONE, 100));
    expect(value).toEqual({ v: 1, fingerprint: ONE, updatedAt: 100, updatedBy: STUDIO });
    expect(parseProviderDefinition(value)).toEqual({ status: 'ok', value: { v: 1, fingerprint: ONE, updatedAt: 100, updatedBy: STUDIO } });
  });

  it('does not write a definition that already says the same thing', () => {
    const value = written(null, change(ONE, 100));
    expect(applyProviderDefinitionChange(value, change(ONE, 900))).toEqual({ status: 'unchanged' });
    expect(applyProviderDefinitionChange(value, change(ONE, 100))).toEqual({ status: 'unchanged' });
    expect(applyProviderDefinitionChange(value, { ...change(ONE, 50), by: LAPTOP })).toEqual({ status: 'unchanged' });
  });

  it('lets the later edit win, and an edit made after seeing the current one regardless of clocks', () => {
    const first = written(null, change(ONE, 100));
    expect(applyProviderDefinitionChange(first, change(TWO, 90))).toEqual({ status: 'superseded' });
    expect(applyProviderDefinitionChange(first, change(TWO, 100))).toEqual({ status: 'superseded' });
    expect(written(first, change(TWO, 150))).toMatchObject({ fingerprint: TWO, updatedAt: 150 });
    const seen = written(first, change(TWO, 90, 100));
    expect(seen).toMatchObject({ fingerprint: TWO, updatedAt: 101 });
    expect(applyProviderDefinitionChange(seen, change(TWO, 90, 100))).toEqual({ status: 'unchanged' });
    expect(applyProviderDefinitionChange(seen, change(ONE, 90, 100))).toEqual({ status: 'superseded' });
  });

  it('does not let a first publication replace a definition that is already there, however late it comes', () => {
    const first = written(null, change(ONE, 100));
    expect(applyProviderDefinitionChange(first, { ...change(TWO, 500), ifAbsent: true })).toEqual({ status: 'superseded' });
    expect(applyProviderDefinitionChange(first, { ...change(TWO, 500, 100), ifAbsent: true })).toEqual({ status: 'superseded' });
    expect(written(null, { ...change(TWO, 500), ifAbsent: true }).updatedAt).toBe(500);
    expect(applyProviderDefinitionChange(first, { ...change(ONE, 500), ifAbsent: true })).toEqual({ status: 'unchanged' });
    expect(written({ v: 1, fingerprint: 'unreadable', updatedAt: 900 }, { ...change(TWO, 500), ifAbsent: true }).updatedAt).toBe(500);
    expect(written({ v: 1, fingerprint: ONE }, { ...change(TWO, 500), ifAbsent: true }).updatedAt).toBe(500);
  });

  it('replaces only its own fields and leaves what a newer version added', () => {
    const stored = { ...written(null, change(ONE, 100)), futureField: { keep: 'me' } };
    const value = written(stored, { ...change(TWO, 200), by: LAPTOP });
    expect(value).toEqual({ v: 1, fingerprint: TWO, updatedAt: 200, updatedBy: LAPTOP, futureField: { keep: 'me' } });
    expect(applyProviderDefinitionChange({ ...stored, v: 2 }, change(TWO, 300))).toEqual({ status: 'unsupported' });
  });

  it('rejects a change that is not well formed and replaces a stored record that is not', () => {
    for (const bad of [
      { fingerprint: 'https://relay.example/v1', by: STUDIO, at: 100 },
      { fingerprint: ONE.slice(1), by: STUDIO, at: 100 },
      { by: STUDIO, at: 100 },
      { fingerprint: ONE, by: 'a b', at: 100 },
      { fingerprint: ONE, by: STUDIO, at: 0 },
    ]) expect(applyProviderDefinitionChange(null, bad as ProviderDefinitionChange)).toEqual({ status: 'invalid' });
    expect(written({ v: 1, fingerprint: 'unreadable', updatedAt: 900 }, change(ONE, 100)).updatedAt).toBe(100);
    expect(written('text', change(ONE, 100))).toEqual({ v: 1, fingerprint: ONE, updatedAt: 100, updatedBy: STUDIO });
  });

  it('gives the same result however often the same edits are replayed', () => {
    const edit = fc.record({
      fingerprint: fc.constantFrom(ONE, TWO, THREE),
      at: fc.integer({ min: 1, max: 50 }),
      seen: fc.boolean(),
    });
    fc.assert(fc.property(fc.array(edit, { maxLength: 8 }), (edits) => {
      let raw: unknown = null;
      for (const item of edits) {
        const base = item.seen && isRecordWithTime(raw) ? raw.updatedAt : undefined;
        const input = change(item.fingerprint, item.at, base);
        const result = applyProviderDefinitionChange(raw, input);
        if (result.status === 'changed') {
          raw = result.value;
          expect(applyProviderDefinitionChange(raw, input).status).toBe('unchanged');
        } else {
          expect(['unchanged', 'superseded']).toContain(result.status);
        }
      }
    }));
  });
});

function isRecordWithTime(value: unknown): value is { updatedAt: number } {
  return typeof value === 'object' && value !== null && typeof (value as { updatedAt?: unknown }).updatedAt === 'number';
}

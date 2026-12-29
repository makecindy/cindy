import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import fs from 'node:fs';
import os from 'node:os';
import path from 'node:path';
import test, { type TestContext } from 'node:test';
import {
  CROSS_REGION_PARITY_SCENARIOS, crossRegionParityFailure, crossRegionParityShare, normalizeCrossRegionParityMarker, runCrossRegionParityScenario,
  type CrossRegionParityRead,
} from '../../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParity.ts';
import { CROSS_REGION_PARITY_GOLDEN } from '../../../../desktop/src/main/device-link/__tests__/providerShareCrossRegionParityGolden.ts';
import {
  CrossRegionMarkerUnreadableError, createCrossRegionMarkerStore, crossRegionAccountKey, nodeCrossRegionMarkerFs,
  parseCrossRegionMarkerRecords, type CrossRegion, type CrossRegionMarkerFs,
} from '../../../../desktop/src/main/device-link/providerShareCrossRegionCore.ts';
import type { ProviderShareGuestCrossRegion } from '../../../../desktop/src/main/device-link/providerShareGuestCore.ts';
import {
  createHostCrossRegionMarkerWriteSerializer,
  createHostCrossRegionReceived,
  createSerializedCrossRegionMarkerStore,
  type HostCrossRegionPeerRead,
  type HostCrossRegionReadScope,
  type HostCrossRegionReceived,
} from './providerShareCrossRegionHostCore.ts';

type GuestReadSurface = Pick<ProviderShareGuestCrossRegion, 'received' | 'isShareListUnavailable' | 'hasUnconfirmedReceivedList'
  | 'membershipConfirmedRegions' | 'unavailableShareIds' | 'confirmedRegionBudgets' | 'confirmedRegions' | 'isReceivedComplete' | 'isReceivedReady' | 'stop'>;
export const guestReadSurface = (cross: HostCrossRegionReceived): GuestReadSurface => cross;

const A = 'a'.repeat(64);
const B = 'b'.repeat(64);

function legacyReadMarkers(text: string, field: 'accounts' | 'emptyAccounts' = 'accounts'): Record<string, CrossRegion[]> {
  try {
    const parsed = JSON.parse(text) as { version?: unknown; accounts?: unknown; emptyAccounts?: unknown };
    const records = parsed[field];
    if (parsed.version !== 1 || !records || typeof records !== 'object') return {};
    const out: Record<string, CrossRegion[]> = {};
    for (const [key, value] of Object.entries(records as Record<string, unknown>)) {
      if (!/^[a-f0-9]{64}$/.test(key) || !Array.isArray(value)) continue;
      out[key] = value.filter((item): item is CrossRegion => item === 'cn' || item === 'global');
    }
    return out;
  } catch { return {}; }
}

function legacyWrite(text: string | null, account: string, region: CrossRegion, present: boolean, confirmedEmpty: boolean): string {
  const markers = text ? legacyReadMarkers(text, 'accounts') : {};
  const emptyAccounts = text ? legacyReadMarkers(text, 'emptyAccounts') : {};
  const emptyRegions = new Set(emptyAccounts[account] ?? []);
  if (confirmedEmpty && !present) emptyRegions.add(region); else emptyRegions.delete(region);
  if (emptyRegions.size > 0) emptyAccounts[account] = [...emptyRegions]; else delete emptyAccounts[account];
  const regions = new Set(markers[account] ?? []);
  if (present) regions.add(region); else regions.delete(region);
  if (regions.size > 0) markers[account] = [...regions]; else delete markers[account];
  return JSON.stringify({ version: 1, accounts: markers, emptyAccounts });
}

function tempDir(t: TestContext) {
  const dir = fs.mkdtempSync(path.join(os.tmpdir(), 'cindy-cross-region-'));
  t.after(() => fs.rmSync(dir, { recursive: true, force: true }));
  return dir;
}

function markerFile(dir: string) { return path.join(dir, 'remote-agent', 'provider-share-regions.json'); }
function stores(dir: string, extra: Partial<Parameters<typeof createCrossRegionMarkerStore>[0]> = {}) {
  const base = { file: () => markerFile(dir), fs: nodeCrossRegionMarkerFs, ...extra };
  return { host: createCrossRegionMarkerStore({ ...base, preserve: true }), desktop: createCrossRegionMarkerStore({ ...base, preserve: false }) };
}
function put(dir: string, text: string) { fs.mkdirSync(path.dirname(markerFile(dir)), { recursive: true }); fs.writeFileSync(markerFile(dir), text); }
function bytes(dir: string) { return fs.existsSync(markerFile(dir)) ? fs.readFileSync(markerFile(dir), 'utf8') : null; }
function leftovers(dir: string) { return fs.existsSync(path.dirname(markerFile(dir))) ? fs.readdirSync(path.dirname(markerFile(dir))).filter(name => name.endsWith('.tmp')) : []; }

const sequence: Array<[string, CrossRegion, boolean, boolean]> = [
  [A, 'global', true, false], [A, 'cn', false, true], [B, 'cn', true, false], [A, 'global', false, true], [A, 'cn', true, false], [B, 'cn', false, false],
];

test('the Host marker store writes the bytes an older Desktop wrote, and an older reader reads what it writes', async t => {
  const dir = tempDir(t);
  const { host, desktop } = stores(dir);
  let expected: string | null = null;
  for (const [account, region, present, empty] of sequence) {
    expected = legacyWrite(expected, account, region, present, empty);
    await host.write(account, region, present, empty);
    assert.equal(bytes(dir), expected);
    assert.deepEqual(legacyReadMarkers(bytes(dir)!), parseCrossRegionMarkerRecords(bytes(dir)));
  }
  const other = tempDir(t);
  const { desktop: second } = stores(other);
  for (const [account, region, present, empty] of sequence) await second.write(account, region, present, empty);
  assert.equal(bytes(other), expected);
  await desktop.write(B, 'global', true);
  assert.deepEqual(legacyReadMarkers(bytes(dir)!)[B], ['global']);
  assert.deepEqual(host.read(B), { present: ['global'], confirmedEmpty: [] });
});

test('an older Desktop file is read as written, and the old reader ignores what the Host adds', async t => {
  const dir = tempDir(t);
  put(dir, legacyWrite(legacyWrite(null, A, 'global', true, false), A, 'cn', false, true));
  const { host } = stores(dir);
  assert.deepEqual(host.read(A), { present: ['global'], confirmedEmpty: ['cn'] });
  assert.deepEqual(host.read(B), { present: [], confirmedEmpty: [] });
  put(dir, JSON.stringify({ version: 1, accounts: { [A]: ['global', 'eu'], zzz: ['cn'] }, emptyAccounts: {}, future: { keep: [1] } }));
  await host.write(A, 'cn', true);
  const saved = JSON.parse(bytes(dir)!);
  assert.deepEqual(saved, { version: 1, accounts: { [A]: ['global', 'eu', 'cn'], zzz: ['cn'] }, emptyAccounts: {}, future: { keep: [1] } });
  assert.deepEqual(legacyReadMarkers(bytes(dir)!), { [A]: ['global', 'cn'] });
  await host.write(A, 'global', false);
  await host.write(A, 'cn', false);
  assert.deepEqual(JSON.parse(bytes(dir)!).accounts, { [A]: ['eu'], zzz: ['cn'] });
});

test('the Desktop mode keeps its legacy rewrite: unknown fields and malformed entries are dropped, an unreadable file is replaced', async t => {
  const dir = tempDir(t);
  const { desktop } = stores(dir);
  put(dir, JSON.stringify({ version: 1, accounts: { [A]: ['global', 'eu'], zzz: ['cn'] }, knownAccounts: { [A]: ['cn'] } }));
  await desktop.write(A, 'cn', true);
  assert.deepEqual(JSON.parse(bytes(dir)!), { version: 1, accounts: { [A]: ['global', 'cn'] }, emptyAccounts: {} });
  put(dir, '{ broken');
  await desktop.write(B, 'cn', true);
  assert.deepEqual(JSON.parse(bytes(dir)!), { version: 1, accounts: { [B]: ['cn'] }, emptyAccounts: {} });
});

const unreadable: Array<[string, string]> = [
  ['truncated JSON', '{"version":1,"accounts":{"'], ['not an object', '[]'], ['future version', '{"version":2,"accounts":{}}'],
  ['no version', '{"accounts":{}}'], ['accounts is a list', '{"version":1,"accounts":[]}'], ['emptyAccounts is a string', '{"version":1,"accounts":{},"emptyAccounts":"x"}'], ['empty file', ''],
];
for (const [name, text] of unreadable) {
  test(`an unreadable marker file (${name}) is unknown to the Host and is never overwritten`, async t => {
    const dir = tempDir(t);
    put(dir, text);
    const { host } = stores(dir);
    assert.equal(host.read(A), null);
    await assert.rejects(host.write(A, 'global', true), CrossRegionMarkerUnreadableError);
    await assert.rejects(host.write(A, 'cn', false, true), CrossRegionMarkerUnreadableError);
    assert.equal(bytes(dir), text);
    assert.deepEqual(leftovers(dir), []);
    put(dir, '{"version":1,"accounts":{}}');
    assert.deepEqual(host.read(A), { present: [], confirmedEmpty: [] });
    await host.write(A, 'global', true);
    assert.deepEqual(host.read(A), { present: ['global'], confirmedEmpty: [] });
  });
}

test('a missing file is an empty record, but a file that cannot be read is unknown', async t => {
  const dir = tempDir(t);
  const { host } = stores(dir);
  assert.deepEqual(host.read(A), { present: [], confirmedEmpty: [] });
  fs.mkdirSync(markerFile(dir), { recursive: true });
  assert.equal(host.read(A), null);
  await assert.rejects(host.write(A, 'global', true), CrossRegionMarkerUnreadableError);
  assert.ok(fs.statSync(markerFile(dir)).isDirectory());
  assert.equal(createCrossRegionMarkerStore({ file: () => null, fs: nodeCrossRegionMarkerFs, preserve: true }).read(A), null);
});

test('a malformed entry for one account makes only that account unknown and survives other accounts writing', async t => {
  const dir = tempDir(t);
  put(dir, JSON.stringify({ version: 1, accounts: { [A]: 'cn' }, emptyAccounts: { [A]: ['global'] } }));
  const { host } = stores(dir);
  assert.equal(host.read(A), null);
  assert.deepEqual(host.read(B), { present: [], confirmedEmpty: [] });
  await assert.rejects(host.write(A, 'cn', true), CrossRegionMarkerUnreadableError);
  await host.write(B, 'cn', true);
  assert.deepEqual(JSON.parse(bytes(dir)!), { version: 1, accounts: { [A]: 'cn', [B]: ['cn'] }, emptyAccounts: { [A]: ['global'] } });
});

function faultyFs(fault: Partial<CrossRegionMarkerFs>): CrossRegionMarkerFs & { calls: string[] } {
  const calls: string[] = [];
  const wrap = <K extends keyof CrossRegionMarkerFs>(key: K) => (...args: Parameters<CrossRegionMarkerFs[K]>) => {
    calls.push(key);
    return ((fault[key] ?? nodeCrossRegionMarkerFs[key]) as (...input: unknown[]) => ReturnType<CrossRegionMarkerFs[K]>)(...args);
  };
  return { readText: wrap('readText'), mkdirp: wrap('mkdirp'), writeFile: wrap('writeFile'), rename: wrap('rename'), remove: wrap('remove'), calls };
}

for (const stage of ['writeFile', 'rename'] as const) {
  test(`a write interrupted at ${stage} leaves the old file intact, removes its temporary file and lets the next write succeed`, async t => {
    const dir = tempDir(t);
    put(dir, legacyWrite(null, A, 'global', true, false));
    const before = bytes(dir);
    let failures = 1;
    const broken = faultyFs({
      [stage]: async (...args: unknown[]) => {
        if (failures-- > 0) {
          if (stage === 'writeFile') fs.writeFileSync(args[0] as string, '{"version":1,"acc');
          throw new Error('disk interrupted');
        }
        return (nodeCrossRegionMarkerFs[stage] as (...input: unknown[]) => Promise<void>)(...args);
      },
    });
    const { host } = stores(dir, { fs: broken });
    await assert.rejects(host.write(A, 'cn', true), /disk interrupted/);
    assert.equal(bytes(dir), before);
    assert.deepEqual(leftovers(dir), []);
    await host.write(A, 'cn', true);
    assert.deepEqual(host.read(A), { present: ['global', 'cn'], confirmedEmpty: [] });
  });
}

test('queued marker writes are serialized, and a failed one does not block the next', async t => {
  const dir = tempDir(t);
  let slow = true;
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  const { host } = stores(dir, { fs: faultyFs({ rename: async (from: string, to: string) => {
    if (slow) { slow = false; entered.resolve(); await gate.promise; throw new Error('first rename failed'); }
    await nodeCrossRegionMarkerFs.rename(from, to);
  } }) });
  const first = host.write(A, 'global', true);
  await entered.promise;
  const second = host.write(B, 'cn', true);
  const third = host.write(A, 'cn', true);
  gate.resolve();
  await assert.rejects(first, /first rename failed/);
  await Promise.all([second, third]);
  assert.deepEqual(JSON.parse(bytes(dir)!), { version: 1, accounts: { [B]: ['cn'], [A]: ['cn'] }, emptyAccounts: {} });
});

test('the write gate is consulted before the file is read and again before the rename; a refusal changes nothing', async t => {
  const dir = tempDir(t);
  put(dir, legacyWrite(null, A, 'global', true, false));
  const before = bytes(dir);
  let allowed = false;
  const recorded = faultyFs({});
  const { host } = stores(dir, { fs: recorded, assertWritable() { if (!allowed) throw new Error('write authority lost'); } });
  await assert.rejects(host.write(A, 'cn', true), /write authority lost/);
  assert.deepEqual(recorded.calls, []);
  allowed = true;
  let checks = 0;
  const second = faultyFs({});
  const late = stores(dir, { fs: second, assertWritable() { if (++checks === 2) throw new Error('lost at commit'); } });
  await assert.rejects(late.host.write(A, 'cn', true), /lost at commit/);
  assert.equal(bytes(dir), before);
  assert.deepEqual(leftovers(dir), []);
  assert.deepEqual(second.calls, ['readText', 'mkdirp', 'writeFile', 'remove']);
});

test('a write whose caller went stale before or during the write is dropped without touching the file', async t => {
  const dir = tempDir(t);
  put(dir, legacyWrite(null, A, 'global', true, false));
  const before = bytes(dir);
  const { host } = stores(dir);
  await host.write(A, 'cn', true, false, () => false);
  let calls = 0;
  await host.write(A, 'cn', true, false, () => ++calls < 2);
  assert.equal(bytes(dir), before);
  assert.deepEqual(leftovers(dir), []);
});

function hostHarness(t: TestContext, options: { dir?: string; peerRegion?: CrossRegion } = {}) {
  const dir = options.dir ?? tempDir(t);
  const world = { account: A as string | null, epoch: 'e1' as string | null, writable: true };
  const reads: Record<CrossRegion, Array<(scope: HostCrossRegionReadScope) => Promise<HostCrossRegionPeerRead>>> = { cn: [], global: [] };
  const log = { reads: 0, changed: 0, warnings: [] as string[] };
  const cross = createHostCrossRegionReceived({
    account: () => world.account, epoch: () => world.epoch, peerRegion: () => options.peerRegion ?? 'global',
    readPeerList: async (region, scope) => {
      log.reads++;
      const next = reads[region].shift();
      assert.ok(next, 'unexpected read of ' + region);
      return next(scope);
    },
    markerFile: () => markerFile(dir),
    assertMarkerWritable: () => { if (!world.writable) throw new Error('write authority lost'); },
    changed: () => { log.changed++; },
    log: { warn: message => { log.warnings.push(message); } },
  });
  const ok = (region: CrossRegion, ids: string[], credential = true) => reads[region].push(async () => ({ shares: ids.map(id => crossRegionParityShare(id, region)), credentialPresent: credential }));
  const fail = (region: CrossRegion, kind: 'network' | 'denied') => reads[region].push(async () => { throw crossRegionParityFailure(kind); });
  const held = (region: CrossRegion, ids: string[], credential = true) => {
    const gate = Promise.withResolvers<void>();
    const entered = Promise.withResolvers<void>();
    reads[region].push(async () => { entered.resolve(); await gate.promise; return { shares: ids.map(id => crossRegionParityShare(id, region)), credentialPresent: credential }; });
    return { entered: entered.promise, release: () => gate.resolve() };
  };
  return { dir, world, cross, log, ok, fail, held, marker: () => normalizeCrossRegionParityMarker(bytes(dir)) };
}

for (const name of Object.keys(CROSS_REGION_PARITY_SCENARIOS)) {
  test(`the Host list and marker match the Desktop golden trace: ${name}`, async t => {
    const h = hostHarness(t);
    const read = (value: CrossRegionParityRead, region: CrossRegion) => 'fail' in value ? h.fail(region, value.fail) : h.ok(region, value.ok, value.credential);
    const trace = await runCrossRegionParityScenario(name, {
      async step(step) { read(step.read, step.region); await h.cross.refresh(step.region); },
      observe: () => ({
        received: h.cross.received().map(item => item.shareId), loaded: h.cross.confirmedRegions(), membership: h.cross.membershipConfirmedRegions(),
        unavailable: h.cross.unavailableShareIds(), unconfirmed: h.cross.hasUnconfirmedReceivedList(), complete: h.cross.isReceivedComplete(), marker: h.marker(),
      }),
    });
    assert.deepEqual(trace, CROSS_REGION_PARITY_GOLDEN[name]);
  });
}

test('each region records its own success, failure and unconfirmed state, and one failing never clears the other', async t => {
  const h = hostHarness(t);
  assert.deepEqual(['cn', 'global'].map(region => h.cross.status(region as CrossRegion)), ['unconfirmed', 'unconfirmed']);
  h.ok('global', ['g1', 'g2']);
  h.fail('cn', 'network');
  await h.cross.refreshRegions(['global', 'cn']);
  assert.equal(h.cross.status('global'), 'confirmed');
  assert.equal(h.cross.status('cn'), 'failed');
  assert.deepEqual(h.cross.received().map(item => item.shareId), ['g1', 'g2']);
  h.ok('cn', ['c1']);
  await h.cross.refresh('cn');
  h.fail('global', 'network');
  await h.cross.refresh('global');
  assert.equal(h.cross.status('global'), 'failed');
  assert.equal(h.cross.status('cn'), 'confirmed');
  assert.deepEqual(h.cross.received().map(item => item.shareId), ['g1', 'g2', 'c1']);
  assert.deepEqual(h.cross.unavailableShareIds(), ['g1', 'g2']);
  assert.equal(h.cross.isShareListUnavailable('g1'), true);
  assert.equal(h.cross.isShareListUnavailable('c1'), false);
  assert.deepEqual(h.marker(), { accounts: [['global', 'cn']], emptyAccounts: [] });
});

test('only a successful read of the share’s own region in this run proves it is gone', async t => {
  const h = hostHarness(t);
  h.ok('global', ['g1']);
  await h.cross.refresh('global');
  assert.equal(h.cross.absenceConfirmed('global', 'g1'), false);
  assert.equal(h.cross.absenceConfirmed('global', 'g2'), true);
  assert.equal(h.cross.absenceConfirmed('cn', 'g2'), false);
  h.ok('cn', []);
  await h.cross.refresh('cn');
  assert.equal(h.cross.absenceConfirmed('cn', 'g1'), true);
  h.fail('global', 'network');
  await h.cross.refresh('global');
  assert.equal(h.cross.absenceConfirmed('global', 'g2'), false);
  assert.equal(h.cross.absenceConfirmed('global', 'g1'), false);
  h.fail('global', 'denied');
  await h.cross.refresh('global');
  assert.deepEqual(h.cross.received(), []);
  assert.equal(h.cross.absenceConfirmed('global', 'g1'), false);
  assert.equal(h.cross.hasUnconfirmedReceivedList(), true);
});

test('the full-region confirmed set is null unless both regions are confirmed, never an empty set', async t => {
  const h = hostHarness(t);
  const local = (confirmed: boolean, ids: string[] = []) => ({ region: 'cn' as const, confirmed, shareIds: ids });
  assert.equal(h.cross.confirmedShareIds(local(true)), null);
  h.ok('global', ['g1']);
  await h.cross.refresh('global');
  assert.equal(h.cross.confirmedShareIds(local(false, ['l1'])), null);
  assert.deepEqual([...h.cross.confirmedShareIds(local(true, ['l1']))!].sort(), ['g1', 'l1']);
  assert.deepEqual([...h.cross.confirmedShareIds(local(true))!], ['g1']);
  h.fail('global', 'network');
  await h.cross.refresh('global');
  assert.equal(h.cross.confirmedShareIds(local(true, ['l1'])), null);
  h.ok('global', []);
  await h.cross.refresh('global');
  assert.deepEqual([...h.cross.confirmedShareIds(local(true))!], []);
  assert.equal(h.cross.confirmedShareIds(local(false)), null);
});

const staleCases: Array<[string, (h: ReturnType<typeof hostHarness>) => void]> = [
  ['the account switches', h => { h.world.account = B; }],
  ['the owner, endpoint or generation changes', h => { h.world.epoch = 'e2'; }],
  ['the profile is held or the boundary is pending', h => { h.world.epoch = null; }],
  ['the account signs out', h => { h.world.account = null; }],
  ['the module is stopped', h => { h.cross.stop(); }],
  ['the region’s membership changes and it is invalidated', h => { h.cross.invalidate('global'); }],
];
for (const [name, change] of staleCases) {
  test(`a read in flight is discarded without a marker or notification when ${name}`, async t => {
    const h = hostHarness(t);
    const pending = h.held('global', ['g1']);
    const refreshing = h.cross.refresh('global');
    await pending.entered;
    change(h);
    pending.release();
    await refreshing;
    assert.equal(bytes(h.dir), null);
    assert.equal(h.log.changed, 0);
    assert.deepEqual(h.cross.received(), []);
    assert.equal(h.cross.absenceConfirmed('global', 'x'), false);
    assert.equal(h.cross.hasUnconfirmedReceivedList(), true);
    assert.deepEqual(h.cross.confirmedRegions(), []);
  });
}

test('after a switch away and back the earlier confirmation is gone, because the epoch carries the owner lifetime', async t => {
  const h = hostHarness(t);
  h.ok('global', ['g1']);
  await h.cross.refresh('global');
  assert.equal(h.cross.absenceConfirmed('global', 'x'), true);
  h.world.account = B; h.world.epoch = 'e2';
  assert.equal(h.cross.absenceConfirmed('global', 'x'), false);
  h.world.account = A; h.world.epoch = 'e3';
  assert.equal(h.cross.absenceConfirmed('global', 'x'), false);
  assert.deepEqual(h.cross.received(), []);
  assert.equal(h.cross.status('global'), 'unconfirmed');
});

test('a refresh while the module is not admissible reads nothing, and a refresh after a stale read starts clean', async t => {
  const h = hostHarness(t);
  h.world.epoch = null;
  await h.cross.refresh('global');
  assert.equal(h.log.reads, 0);
  h.world.epoch = 'e1';
  const stale = h.held('global', ['old']);
  const first = h.cross.refresh('global');
  await stale.entered;
  h.cross.invalidate('global');
  h.ok('global', ['new']);
  const second = h.cross.refresh('global');
  stale.release();
  await Promise.all([first, second]);
  assert.deepEqual(h.cross.received().map(item => item.shareId), ['new']);
  assert.equal(h.log.reads, 2);
  assert.deepEqual(h.marker(), { accounts: [['global']], emptyAccounts: [] });
});

test('concurrent refreshes of one region share a single read', async t => {
  const h = hostHarness(t);
  const pending = h.held('global', ['g1']);
  const one = h.cross.refresh('global');
  const two = h.cross.refresh('global');
  await pending.entered;
  pending.release();
  await Promise.all([one, two]);
  assert.equal(h.log.reads, 1);
  assert.equal(h.log.changed, 1);
});

test('a refused or failing marker write is logged, the list still applies and the file is untouched', async t => {
  const h = hostHarness(t);
  put(h.dir, '{"version":1,"accounts":{}}');
  h.world.writable = false;
  h.ok('global', ['g1']);
  await h.cross.refresh('global');
  assert.equal(bytes(h.dir), '{"version":1,"accounts":{}}');
  assert.deepEqual(h.log.warnings, ['cross-region marker write failed']);
  assert.equal(h.cross.status('global'), 'confirmed');
  const corrupt = hostHarness(t);
  put(corrupt.dir, 'garbage');
  corrupt.ok('global', ['g1']);
  await corrupt.cross.refresh('global');
  assert.equal(bytes(corrupt.dir), 'garbage');
  assert.deepEqual(corrupt.log.warnings, ['cross-region marker write failed']);
  assert.equal(corrupt.cross.markerState(), null);
  assert.equal(corrupt.cross.absenceConfirmed('global', 'g2'), true);
});

test('the marker state is unknown for an unreadable file and empty only for a missing or empty record', async t => {
  const h = hostHarness(t);
  assert.deepEqual(h.cross.markerState(), { present: [], confirmedEmpty: [] });
  h.ok('global', []);
  await h.cross.refresh('global');
  assert.deepEqual(h.cross.markerState(), { present: [], confirmedEmpty: ['global'] });
  put(h.dir, '{');
  assert.equal(h.cross.markerState(), null);
  h.world.account = null;
  assert.equal(h.cross.markerState(), null);
});

test('the account key matches the Desktop key for the same realm and user', () => {
  assert.equal(crossRegionAccountKey('cn', 'user-1'), createHash('sha256').update('cn:user-1', 'utf8').digest('hex'));
  assert.match(crossRegionAccountKey('global', 'user-1'), /^[a-f0-9]{64}$/);
  assert.notEqual(crossRegionAccountKey('cn', 'user-1'), crossRegionAccountKey('global', 'user-1'));
});

test('a membership change retracts the proof of absence until the region is read again, without hiding the list', async t => {
  const h = hostHarness(t);
  h.ok('global', ['g1']);
  h.ok('cn', []);
  await h.cross.refreshRegions(['global', 'cn']);
  const local = { region: 'cn' as const, confirmed: true, shareIds: [] };
  assert.equal(h.cross.absenceConfirmed('global', 'x'), true);
  assert.deepEqual([...h.cross.confirmedShareIds(local)!], ['g1']);
  h.cross.invalidate('global');
  h.cross.invalidate('cn');
  assert.equal(h.cross.absenceConfirmed('global', 'x'), false);
  assert.equal(h.cross.absenceConfirmed('cn', 'x'), false);
  assert.equal(h.cross.confirmedShareIds(local), null);
  assert.deepEqual(h.cross.received().map(item => item.shareId), ['g1']);
  assert.deepEqual(h.cross.unavailableShareIds(), []);
  assert.deepEqual(h.cross.membershipConfirmedRegions(), ['global']);
  assert.deepEqual(h.cross.confirmedRegions(), ['global']);
  h.ok('global', ['g1']);
  await h.cross.refresh('global');
  assert.equal(h.cross.absenceConfirmed('global', 'x'), true);
});

test('a throwing change listener neither fails the refresh nor unconfirms the region', async t => {
  const dir = tempDir(t);
  const warnings: string[] = [];
  const cross = createHostCrossRegionReceived({
    account: () => A, epoch: () => 'e1', peerRegion: () => 'global',
    readPeerList: async () => ({ shares: [crossRegionParityShare('g1', 'global')], credentialPresent: true }),
    markerFile: () => markerFile(dir), changed: () => { throw new Error('listener failed'); }, log: { warn: message => { warnings.push(message); } },
  });
  await cross.refresh('global');
  assert.equal(cross.status('global'), 'confirmed');
  assert.deepEqual(warnings, ['cross-region change notification failed']);
  assert.deepEqual(cross.markerState(), { present: ['global'], confirmedEmpty: [] });
});

test('the local side decides its own confirmation, however its region was refreshed here', async t => {
  const h = hostHarness(t);
  h.ok('global', ['g1']);
  h.ok('cn', []);
  await h.cross.refreshRegions(['global', 'cn']);
  assert.equal(h.cross.confirmedShareIds({ region: 'cn', confirmed: false, shareIds: ['stale-local'] }), null);
  assert.deepEqual([...h.cross.confirmedShareIds({ region: 'cn', confirmed: true, shareIds: ['l1'] })!].sort(), ['g1', 'l1']);
});

test('a scope change signalled while a read is in flight discards it even if the epoch string comes back identical', async t => {
  const listeners = new Set<() => void>();
  const dir = tempDir(t);
  const gate = Promise.withResolvers<void>();
  const entered = Promise.withResolvers<void>();
  let changed = 0;
  const cross = createHostCrossRegionReceived({
    account: () => A, epoch: () => 'same', peerRegion: () => 'global',
    onScopeChange: listener => { listeners.add(listener); return () => { listeners.delete(listener); }; },
    readPeerList: async () => { entered.resolve(); await gate.promise; return { shares: [crossRegionParityShare('g1', 'global')], credentialPresent: true }; },
    markerFile: () => markerFile(dir), changed: () => { changed++; },
  });
  const refreshing = cross.refresh('global');
  await entered.promise;
  assert.equal(listeners.size, 1);
  for (const listener of [...listeners]) listener();
  assert.equal(listeners.size, 0);
  gate.resolve();
  await refreshing;
  assert.equal(bytes(dir), null);
  assert.equal(changed, 0);
  assert.deepEqual(cross.received(), []);
  assert.equal(cross.absenceConfirmed('global', 'x'), false);
});

test('the Desktop marker reader still returns valid accounts when only emptyAccounts is malformed', () => {
  const text = JSON.stringify({ version: 1, accounts: { [A]: ['global'] }, emptyAccounts: 'x' });
  assert.deepEqual(parseCrossRegionMarkerRecords(text, 'accounts'), legacyReadMarkers(text, 'accounts'));
  assert.deepEqual(parseCrossRegionMarkerRecords(text, 'accounts'), { [A]: ['global'] });
  assert.deepEqual(parseCrossRegionMarkerRecords(text, 'emptyAccounts'), {});
});

test('shared per-path marker write serializer serializes full read-modify-writes across separate stores and path aliases within the same millisecond', async t => {
  const dir = tempDir(t);
  const canonical = markerFile(dir);
  const aliased = path.join(path.dirname(canonical), '.', 'sub', '..', path.basename(canonical));
  const disk = new Map<string, string>();
  const trace: string[] = [];
  const keyOf = (file: string) => path.resolve(file);
  const fsMock: CrossRegionMarkerFs = {
    readText(file) {
      trace.push('read');
      return disk.get(keyOf(file)) ?? null;
    },
    async mkdirp() {},
    async writeFile(file, text) {
      trace.push('write');
      disk.set(keyOf(file), text);
    },
    async rename(from, to) {
      assert.ok(disk.has(keyOf(from)), `missing temp file: ${from}`);
      trace.push('rename');
      disk.set(keyOf(to), disk.get(keyOf(from))!);
      disk.delete(keyOf(from));
    },
    async remove(file) {
      trace.push('remove');
      disk.delete(keyOf(file));
    },
  };
  disk.set(keyOf(canonical), JSON.stringify({ version: 1, accounts: { [B]: ['global'] }, emptyAccounts: {}, extra: 'kept' }));
  const serialize = createHostCrossRegionMarkerWriteSerializer();
  const storeA = createSerializedCrossRegionMarkerStore({ file: () => canonical, fs: fsMock, preserve: true }, serialize);
  const storeB = createSerializedCrossRegionMarkerStore({ file: () => aliased, fs: fsMock, preserve: true }, serialize);

  const realNow = Date.now;
  Date.now = () => 1710000000000;
  try {
    await Promise.all([storeA.write(A, 'cn', true), storeB.write(A, 'global', true)]);
  } finally {
    Date.now = realNow;
  }

  const parsed = JSON.parse(disk.get(keyOf(canonical))!) as { accounts: Record<string, string[]>; extra?: string };
  assert.equal(parsed.extra, 'kept');
  assert.deepEqual(parsed.accounts[B], ['global']);
  assert.deepEqual([...(parsed.accounts[A] ?? [])].sort(), ['cn', 'global']);
  assert.deepEqual(trace, ['read', 'write', 'rename', 'remove', 'read', 'write', 'rename', 'remove']);
});

test('host core rejects mixed or all foreign-region rows directly from readPeerList without clearing existing shares and recovers on next normal read', async t => {
  const dir = tempDir(t);
  const queue: Array<() => Promise<{ shares: ReturnType<typeof crossRegionParityShare>[]; credentialPresent: boolean }>> = [];
  const cross = createHostCrossRegionReceived({
    account: () => A,
    epoch: () => 'e1',
    peerRegion: () => 'global',
    readPeerList: async () => queue.shift()!(),
    markerFile: () => markerFile(dir),
    changed: () => {},
  });

  queue.push(async () => ({ shares: [crossRegionParityShare('g1', 'global')], credentialPresent: true }));
  await cross.refresh('global');
  assert.equal(cross.status('global'), 'confirmed');
  assert.deepEqual(cross.received().map(item => item.shareId), ['g1']);

  queue.push(async () => ({
    shares: [crossRegionParityShare('g1', 'global'), crossRegionParityShare('wrong-cn', 'cn')],
    credentialPresent: true,
  }));
  await cross.refresh('global');
  assert.equal(cross.status('global'), 'failed');
  assert.deepEqual(cross.received().map(item => item.shareId), ['g1']);
  assert.equal(cross.isShareListUnavailable('g1'), true);
  assert.equal(cross.absenceConfirmed('global', 'g1'), false);
  assert.deepEqual(normalizeCrossRegionParityMarker(bytes(dir)), { accounts: [['global']], emptyAccounts: [] });

  queue.push(async () => ({
    shares: [crossRegionParityShare('only-cn', 'cn')],
    credentialPresent: true,
  }));
  await cross.refresh('global');
  assert.equal(cross.status('global'), 'failed');
  assert.deepEqual(cross.received().map(item => item.shareId), ['g1']);
  assert.equal(cross.isShareListUnavailable('g1'), true);
  assert.equal(cross.absenceConfirmed('global', 'g1'), false);

  queue.push(async () => ({
    shares: [crossRegionParityShare('g1', 'global'), crossRegionParityShare('g2', 'global')],
    credentialPresent: true,
  }));
  await cross.refresh('global');
  assert.equal(cross.status('global'), 'confirmed');
  assert.deepEqual(cross.received().map(item => item.shareId), ['g1', 'g2']);
  assert.equal(cross.isShareListUnavailable('g1'), false);
});

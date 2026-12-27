import { gzipSync } from 'node:zlib';
import { compareRecovery, mobileRecoveryReport } from '../benchmarks/connection-lab/recovery.mjs';
import { expect, it } from 'vitest';
import { desktopReport } from '../benchmarks/connection-lab/desktop.mjs';
import { compare, report, validateBaseline } from '../benchmarks/connection-lab/report.mjs';

const profile = 'qa-lan';

function desktopRuns() {
  const runs = ['a-to-b', 'b-to-a'].flatMap((direction, index) => [1, 2, 3].map(trial => {
    const sessions = ['reference', 'candidate'].map(version => ({ kind: 'session', trial, version, verified: true,
      bytes: 262144, fileMs: 4500, ackAt: 330, ackMs: 880, stalls: 0, reopens: 0, unexpectedClose: 0,
      blocks: [{ offset: 0, bytes: 262144, duration: 4490 }] }));
    return { direction, events: [{ kind: 'start', trial, start: 1700000000000 + trial * 30000 + index * 14000, mode: 'trace' },
      ...(trial === 2 ? sessions.reverse() : sessions), { kind: 'done', trial, elapsed: 11000 }] };
  }));
  return { format: 'desktop-trace-v1', profile, reference: 'a'.repeat(64), candidate: 'b'.repeat(64), runs };
}

it('requires complete interleaved desktop pairs in both directions and strips raw fields', () => {
  const data = desktopRuns();
  data.runs[0].events[1].private = 'local-only';
  expect(desktopReport(data, profile).eligible).toBe(true);
  expect(JSON.stringify(desktopReport(data, profile))).not.toContain('local-only');
  const shifted = desktopRuns();
  for (const run of shifted.runs.slice(3)) for (const event of run.events) event.trial += 3;
  expect(desktopReport(shifted, profile).eligible).toBe(false);
  data.runs[1].events.splice(1, 2, ...data.runs[1].events.slice(1, 3).reverse());
  expect(desktopReport(data, profile).eligible).toBe(false);
  data.runs.splice(0, 3);
  expect(desktopReport(data, profile).eligible).toBe(false);
});

it('excludes late controls, overlapping rounds and impossible elapsed times from the desktop baseline', () => {
  const slow = desktopRuns();
  slow.runs[0].events[1].ackMs = 16001;
  slow.runs[0].events.at(-1).elapsed = 22000;
  const report = desktopReport(slow, profile);
  expect(report.eligible).toBe(false);
  expect(report.groups['a-to-b'].reference).toMatchObject({ controls: 2, timeouts: 1, files: 3 });
  const overlap = desktopRuns();
  overlap.runs[1].events[0].start = overlap.runs[0].events[0].start + 1;
  expect(desktopReport(overlap, profile).eligible).toBe(false);
  const short = desktopRuns();
  short.runs[0].events.at(-1).elapsed = 200;
  expect(desktopReport(short, profile).eligible).toBe(false);
});

it('counts a timed-out control, interrupted file and missing comparison independently', () => {
  const data = desktopRuns();
  const [first, second] = data.runs;
  Object.assign(first.events[1], { ackError: 'INVOKE_TIMEOUT' });
  Object.assign(second.events[1], { verified: false, unexpectedClose: 1, error: 'DEVICE_OFFLINE' });
  second.events.splice(2, 1);
  const report = desktopReport(data, profile);
  expect(report.eligible).toBe(false);
  expect(report.groups['a-to-b'].reference).toMatchObject({ files: 2, controls: 1, timeouts: 1, missing: 1 });
  expect(report.groups['a-to-b'].candidate).toMatchObject({ files: 2, controls: 3, disconnections: 1 });
  expect(report.groups['b-to-a'].candidate.complete).toBe(3);
});

it('rejects duplicate receipts and non-contiguous blocks even with a success flag', () => {
  const data = desktopRuns();
  data.runs.push(data.runs[0]);
  expect(() => desktopReport(data, profile)).toThrow(/duplicate/);
  data.runs.pop();
  data.runs[0].events[1].blocks[0].offset = 1;
  expect(() => desktopReport(data, profile)).toThrow(/contiguous/);
});
const names = 'home-loaded sample-task-visible open-existing-task composer-ready file-cards back-to-list new-task-page new-task-editor leave-without-sending navigation-drawer open-settings';
const videoSteps = 'sample-home mp4-card native-first-frame duration advancing pause stationary resume ended replayed';

function sample(index) {
  const zero = Date.UTC(2025, 0, 1, 0, index);
  const iso = ms => new Date(zero + ms).toISOString();
  const stages = {};
  const add = (kind, offset, fields) => {
    const start = zero + offset;
    const data = kind === 'wifi' ? fields : {
      build: 22, run: start.toString(16).padStart(24, '0'), start, updated: start + 5000,
      hostStarted: start, fixture: true, matched: true, kind, requested: kind,
      status: 'pass', localOnly: true, ...fields,
    };
    const attempt = { status: 'pass', verdict: 'pass', data: { ...data, receivedBy: 'console' },
      began: iso(offset), ended: iso(offset + 6000) };
    if (kind === 'wifi') attempt.checks = { newBuild: true, wifiOnly: true, files: true, reconnect: true };
    stages[kind] = { status: 'pass', attempts: [attempt] };
  };
  add('wifi', 0, {
    wifi: true, nativeInterface: 'WIFI', wire: 'session-body-32k', build: '8', time: iso(5000),
    rounds: Array.from({ length: 3 }, () => ({
      verified: true, Mbps: 80, '4MiBms': 419.4304, controlMs: [8, 12, 10, 10], blockMs: Array(16).fill(90),
    })),
    cases: { all: ['Before', 'After'].map(version => ({
      version, mode: 'reconnect', requests: 3, errors: [],
      stats: Array.from({ length: 3 }, () => ({ oldReadsRejected: 4, linkMs: 20, readMs: 35 })),
    })) },
  });
  add('ui', 10000, {
    samplePinned: true, clipboardScan: false, receipts: [['local-db:messages:view', 'sample', 1200]],
    checks: names.split(' ').map(name => ({ name, ok: true })),
  });
  add('video', 20000, {
    fromNativeFrame: true, target: 'sample-attachment-session',
    controls: ['play-button', 'pause-button', 'resume-button', 'replay-button'],
    checks: videoSteps.split(' ').map((name, i) => ({ name, at: i * 500 })),
    frameMs: 200, openToProgressMs: 600, durationMs: 4000, pausePositionMs: 340, pauseDriftMs: 0,
    endedAt: 3900, replayMs: 250,
  });
  for (const kind of ['confirmation', 'retry']) {
    const retry = kind === 'retry';
    add(kind, retry ? 40000 : 30000, {
      version: 1, rows: 1, confirmed: true, sameId: true, history: 1, visible: true, pending: false,
      correctSession: true, draftReady: true, submitted: true, composerVerified: true,
      attempts: retry ? 2 : 1, pressedRetry: retry, pressedAt: 300, recheckAt: 1500, acceptedAt: 3000,
      lastSendAt: retry ? 1900 : 350,
    });
  }
  return { created: iso(0), completed: iso(47000), stages };
}

const batches = () => [0, 1, 2].map(sample);

it('reports only allowlisted measurements, keeping raw device data and run IDs local', () => {
  const records = batches();
  const data = records[0].stages.ui.attempts[0].data;
  data.text = 'sensitive fixture';
  const result = report(records, profile);
  expect(result.medians).toMatchObject({ fileMbps: 80, controlMs: 10, localFrameMs: 200, afterReadMs: 35 });
  expect(JSON.stringify(result)).not.toContain(data.run);
  expect(JSON.stringify(result)).not.toContain(data.text);
});

it.each([
  ['mixed builds', s => { s.ui.build++; }],
  ['incorrect route', s => { s.wifi.nativeInterface = 'CELLULAR'; }],
  ['bad file', s => { s.wifi.rounds[1].verified = false; }],
  ['unverified throughput', s => { s.wifi.rounds[0].Mbps = 500; }],
  ['old reads left open', s => { s.wifi.cases.all[1].stats[0].oldReadsRejected = 2; }],
  ['reused launch', s => { s.video.run = s.ui.run; }],
  ['recovered file', s => { s.ui.receivedBy = 'file-recovery'; }],
  ['wrong session', s => { s.ui.receipts[0][1] = 'outbox'; }],
  ['missing page', s => { s.ui.checks.pop(); }],
  ['no frame', s => { s.video.fromNativeFrame = false; }],
  ['no pause', s => { s.video.pauseDriftMs = 200; }],
  ['skipped controls', s => { s.video.controls[1] = 'pause-native-api'; }],
  ['missing replay', s => { s.video.checks.pop(); }],
  ['wrong composer', s => { s.retry.composerVerified = false; }],
  ['no enqueue', s => { s.retry.attempts = 0; }],
  ['early retry', s => { s.retry.lastSendAt = 700; }],
  ['duplicate message', s => { s.confirmation.rows = 2; }],
  ['still pending', s => { s.confirmation.pending = true; }],
  ['new id', s => { s.retry.sameId = false; }],
])('rejects %s', (_, edit) => {
  const records = batches();
  edit(Object.fromEntries(Object.entries(records[1].stages).map(([k, s]) => [k, s.attempts[0].data])));
  expect(() => report(records, profile)).toThrow();
});

it('keeps a failed attempt and rejects duplicates, partial samples and incompatible baselines', () => {
  const records = batches();
  const original = report(records, profile);
  expect(() => report(records.slice(1), profile)).toThrow();
  expect(() => report([records[0], ...records], profile)).toThrow();
  records[1].stages.retry.attempts.unshift({ status: 'blocked' });
  expect(() => report(records, profile)).toThrow();
  const next = report([3, 4, 5].map(sample), profile);
  expect(compare(original, next).every(x => x.changePercent === 0)).toBe(true);
  expect(() => compare(original, original)).toThrow();
  expect(() => compare(original, { ...next, profile: 'other-lab' })).toThrow();
  original.medians.fileMbps = 1;
  expect(() => compare(original, next)).toThrow();
});

it('requires an isolated session with an empty outbox and a saved message for current QA builds', () => {
  const records = batches();
  for (const { stages } of records) {
    for (const kind of ['ui', 'video', 'confirmation', 'retry']) {
      const data = stages[kind].attempts[0].data;
      Object.assign(data, { build: 23, isolatedSession: true, phases: [['entered', 0], ['accepted', null]] });
    }
  }
  expect(report(records, profile).builds.ui).toBe(23);
  const retry = records[0].stages.retry.attempts[0].data;
  retry.phases[0][1] = 5;
  expect(() => report(records, profile)).toThrow(/outbox/);
  retry.phases[0][1] = 0;
  retry.isolatedSession = false;
  expect(() => report(records, profile)).toThrow(/fixture/);
  retry.isolatedSession = true;
  retry.phases.pop();
  expect(() => report(records, profile)).toThrow(/fixture/);
});

it('checks the whole reference, preserving only build numbers', () => {
  const reference = report(batches(), profile);
  reference.builds.local = 'private';
  expect(validateBaseline(reference, profile)).toEqual({ wifi: 8, ui: 22 });
  const current = report([3, 4, 5].map(sample), profile);
  current.builds.wifi++;
  expect(() => compare(reference, current)).toThrow(/fixture/);
  reference.runs[1].end = reference.runs[2].end;
  expect(() => validateBaseline(reference, profile)).toThrow(/time/);
  reference.runs[1].end = reference.runs[2].start;
  reference.runs[0].controlMs.pop();
  expect(() => validateBaseline(reference, profile)).toThrow(/incomplete/);
});

it('computes throughput and latency changes from measured samples with opposite directions', () => {
  const next = [3, 4, 5].map(sample);
  for (const record of next) {
    for (const row of record.stages.wifi.attempts[0].data.rounds) {
      row.Mbps = 100;
      row['4MiBms'] = 335.54432;
      row.controlMs = [5, 5, 5, 5];
    }
  }
  const comparison = compare(report(batches(), profile), report(next, profile));
  expect(comparison).toContainEqual(expect.objectContaining({ metric: 'fileMbps', changePercent: 25, betterWhen: 'higher' }));
  expect(comparison).toContainEqual(expect.objectContaining({ metric: 'controlMs', changePercent: -50, betterWhen: 'lower' }));
});

it('does not report a page speedup when the startup readiness checks changed', () => {
  const prior = report(batches(), profile);
  const current = report([3, 4, 5].map(sample), profile);
  current.builds.ui = 24;
  const comparison = compare(prior, current);
  expect(comparison.find(x => x.metric === 'pageFlowMs')).toMatchObject({
    changePercent: null, excluded: 'different page readiness checks',
  });
  expect(comparison.find(x => x.metric === 'fileMbps').changePercent).toBe(0);
});

it('counts taps, not cached renders or stray completions, after a network return', () => {
  const path = (at, type) => ({ at, args: ['network path notification', { type, connected: type !== 'NONE' }] });
  const open = (at, openId, stage, elapsedMs = 0) => ({ at, args: ['session open', { openId, stage, elapsedMs, title: 'private' }] });
  const rows = [
    open(10, 5, 'latest', 1), path(11, 'NONE'), path(20, 'CELLULAR'), path(21, 'CELLULAR'),
    open(22, 1, 'tap'), open(23, 1, 'visible', 1), open(5022, 1, 'left', 5000),
    open(5100, 2, 'tap'), open(10100, 2, 'latest', 5000), open(10101, 2, 'latest', 5001),
    path(50_000, 'CELLULAR'), open(60_021, 3, 'tap'), open(67_021, 3, 'latest', 7000),
    path(70_010, 'NONE'), path(70_020, 'WIFI'), open(70_030, 1, 'tap'),
  ];
  const data = mobileRecoveryReport(gzipSync(rows.reverse().map(row => JSON.stringify(row)).join('\n')));
  expect(data).toMatchObject({
    returns: 2, unmatchedEnds: 2,
    all: { taps: 4, visibleWithinBudget: 1, latest: 2, withinBudget: 1, withinBudgetPercent: 25, leftBeforeLatest: 1,
      leftAfterBudget: 1, incomplete: 1, latestMedianMs: 6000, latestP95Ms: 7000 },
    afterCellularReturn: { taps: 2, withinBudgetPercent: 50 },
    firstAfterCellularReturn: { taps: 1, withinBudget: 0, leftBeforeLatest: 1 },
    firstAfterWifiReturn: { taps: 1, incomplete: 1 },
    afterWifiReturn: { taps: 1, latest: 0, latestP95Ms: null },
  });
  expect(JSON.stringify(data)).not.toContain('private');
});

it('separates connection, scheduling, response and display delays using matched latest events', () => {
  const rows = [
    { at: 1, args: ['network path notification', { type: 'NONE' }] },
    { at: 2, args: ['network path notification', { type: 'WIFI', connected: true }] },
  ];
  const open = (at, openId, stage, elapsedMs, fields = {}) => {
    rows.push({ at, args: ['session open', { openId, stage, elapsedMs, ...fields }] });
  };
  const times = { linkOpenAtMs: 0, linkReadyAtMs: 150, queuedAtMs: 40, dispatchAtMs: 160, responseAtMs: 450 };
  open(3, 1, 'tap', 0);
  open(503, 1, 'latest', 500, times);
  open(504, 2, 'tap', 0);
  open(1304, 2, 'left', 800, times);
  open(1305, 3, 'tap', 0);
  open(2305, 3, 'latest', 1000, { queuedAtMs: 200, dispatchAtMs: 180, responseAtMs: 760 });
  open(2306, 4, 'tap', 0);
  open(2406, 4, 'latest', 100, { linkOpenAtMs: -1, linkReadyAtMs: 5, dispatchAtMs: 25, responseAtMs: 150 });
  const data = mobileRecoveryReport(gzipSync(rows.map(row => JSON.stringify(row)).join('\n')));
  expect(data.all).toMatchObject({
    taps: 4, latest: 3, leftBeforeLatest: 1,
    stages: {
      linkOpenToReady: { samples: 1, medianMs: 150, p95Ms: 150 },
      queuedToDispatch: { samples: 1, medianMs: 120, p95Ms: 120 },
      dispatchToResponse: { samples: 2, medianMs: 435, p95Ms: 580 },
      responseToLatest: { samples: 2, medianMs: 145, p95Ms: 240 },
    },
  });
  expect(data.firstAfterWifiReturn.stages.responseToLatest).toEqual({ samples: 1, medianMs: 50, p95Ms: 50 });
  expect(data.firstAfterCellularReturn.stages.linkOpenToReady).toEqual({ samples: 0, medianMs: null, p95Ms: null });
});

it('rejects missing or unreadable mobile samples without exposing their contents', () => {
  expect(() => mobileRecoveryReport(gzipSync('private'))).toThrow(/^expected a gzip mobile diagnostic export/);
  expect(() => mobileRecoveryReport(gzipSync('{"at":1,"args":"private"}'))).toThrow(/^expected a gzip mobile diagnostic export/);
  expect(() => mobileRecoveryReport(gzipSync('{"at":0,"args":[]}'))).toThrow('no session opening samples');
});

it('does not attribute taps across a second network change to the first recovered route', () => {
  const rows = [[1, 'NONE'], [2, 'CELLULAR'], [3, 'WIFI']].map(([at, type]) =>
    ({ at, args: ['network path notification', { type, connected: type !== 'NONE' }] }));
  rows.push({ at: 4, args: ['session open', { openId: 2, stage: 'tap', elapsedMs: 0 }] });
  const data = mobileRecoveryReport(gzipSync(rows.map(row => JSON.stringify(row)).join('\n')));
  expect(data.all.taps).toBe(1);
  expect(data.firstAfterCellularReturn.taps + data.firstAfterWifiReturn.taps).toBe(0);
});

it('requires independent returns and counts late, missing and abandoned first opens against the targets', () => {
  function reportFor(taps, quick, ten, completed = taps) {
    const rows = [];
    for (let i = 0; i < taps; i++) {
      const at = i * 100_000;
      const elapsedMs = i < quick ? 5000 : i < ten ? 10_000 : 10_001;
      rows.push({ at, args: ['network path notification', { type: 'NONE' }] },
        { at: at + 1, args: ['network path notification', { type: 'CELLULAR', connected: true }] },
        { at: at + 2, args: ['session open', { stage: 'tap', openId: i, elapsedMs: 0 }] },
        { at: at + 2 + elapsedMs, args: ['session open', { stage: i < completed ? 'latest' : 'left', openId: i, elapsedMs }] });
    }
    return mobileRecoveryReport(gzipSync(rows.map(row => JSON.stringify(row)).join('\n')));
  }
  const old = reportFor(30, 18, 24);
  const compare = next => compareRecovery(old, next, 'cellular').outcome;
  expect(compare(reportFor(29, 29, 29))).toBe('insufficient-samples');
  expect(compare(reportFor(30, 27, 29))).toBe('improved');
  expect(compare(reportFor(30, 27, 28))).toBe('below-target');
  expect(compare(reportFor(30, 27, 29, 29))).toBe('regressed');
  expect(compareRecovery(old, old, 'wifi').outcome).toBe('insufficient-samples');
  const identical = reportFor(30, 30, 30);
  expect(compareRecovery(identical, identical, 'cellular').outcome).toBe('no-five-second-gain');
  expect(() => compare({ ...old, returns: 12 })).toThrow('invalid recovery comparison report');
});

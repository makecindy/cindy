import { stages } from './collect.mjs';

const protocol = 'ios-wifi-session-body-32k-v1';
const pageChecks = 'home-loaded sample-task-visible open-existing-task composer-ready file-cards back-to-list new-task-page new-task-editor leave-without-sending navigation-drawer open-settings'.split(' ');
const videoChecks = 'sample-home mp4-card native-first-frame duration advancing pause stationary resume ended replayed'.split(' ');
const nonnegative = value => Number.isFinite(value) && value >= 0;
const same = (array, expected) => Array.isArray(array) && array.length === expected.length
  && array.every((item, i) => item === expected[i]);

function requireValue(valid, reason) {
  if (!valid) throw new Error(reason);
}

function median(values) {
  requireValue(values.length > 0 && values.every(nonnegative), 'invalid sample');
  const sorted = values.toSorted((a, b) => a - b);
  const mid = Math.floor(sorted.length / 2);
  return Number(((sorted[mid] + sorted[sorted.length - 1 - mid]) / 2).toFixed(2));
}

function readStages(record, seen, builds) {
  let cursor = Date.parse(record.created);
  const end = Date.parse(record.completed);
  requireValue(Number.isFinite(cursor) && cursor <= end && end <= Date.now() + 4000, 'invalid batch time');
  const rows = {};
  for (const key of stages) {
    const stage = record.stages?.[key];
    requireValue(stage?.status === 'pass' && stage.attempts?.length === 1, key + ': missing, retried or not passed');
    const attempt = stage.attempts[0];
    const begin = Date.parse(attempt.began);
    const finish = Date.parse(attempt.ended);
    const data = attempt.data;
    requireValue(attempt.status === 'pass' && data?.receivedBy === 'console'
      && cursor <= begin && begin <= finish && finish <= end, key + ': invalid receipt or time range');
    cursor = finish;
    if (key === 'wifi') {
      const time = Date.parse(data.time);
      requireValue(data.build === String(builds.wifi) && time >= begin && time <= finish
        && !seen.has(time) && ['newBuild', 'wifiOnly', 'files', 'reconnect'].every(k => attempt.checks?.[k] === true),
      'wifi: wrong build, stale or incomplete checks');
      seen.add(time);
    } else {
      requireValue(data.build === builds.ui && data.kind === key && data.requested === key
        && data.fixture === true && data.matched === true && data.status === 'pass' && !data.error
        && attempt.verdict === 'pass' && (key === 'ui' || data.localOnly === true), key + ': wrong build or scenario');
      requireValue(typeof data.run === 'string' && /^[0-9a-f]{24}$/.test(data.run) && !seen.has(data.run)
        && [data.hostStarted, data.start, data.updated].every(Number.isSafeInteger)
        && data.hostStarted >= begin && data.hostStarted <= finish + 999
        && data.start >= data.hostStarted - 3500 && data.start <= data.hostStarted + 45000
        && data.updated >= data.start && data.updated <= finish + 4499 && data.updated - data.start <= 68000,
      key + ': reused or stale result');
      seen.add(data.run);
    }
    rows[key] = data;
  }
  return rows;
}

function checkNetwork(wifi) {
  requireValue(wifi.nativeInterface === 'WIFI' && wifi.wifi === true && wifi.wire === 'session-body-32k'
    && wifi.rounds?.length === 3, 'wifi: wrong path or incomplete sample');
  for (const row of wifi.rounds) {
    requireValue(row.verified === true && nonnegative(row.Mbps) && row.Mbps > 0 && nonnegative(row['4MiBms'])
      && Math.abs(row.Mbps * row['4MiBms'] - 33554.432) < 1
      && row.controlMs?.length === 4 && row.controlMs.every(nonnegative)
      && row.blockMs?.length === 16 && row.blockMs.every(nonnegative), 'wifi: invalid 4 MiB receipt');
  }
  const cases = wifi.cases?.all;
  requireValue(cases?.length === 2, 'wifi: missing reconnect case');
  for (const version of ['Before', 'After']) {
    const run = cases.find(c => c.version === version);
    requireValue(run?.mode === 'reconnect' && run.errors?.length === 0 && run.requests === 3
      && run.stats?.length === 3 && run.stats.every(s => s.oldReadsRejected === 4
        && nonnegative(s.linkMs) && nonnegative(s.readMs) && s.readMs >= s.linkMs), 'wifi: incomplete reconnect');
  }
}

function checkApp(ui, video) {
  requireValue(ui.samplePinned === true && ui.clipboardScan === false && ui.updated - ui.start <= 30000
    && ui.receipts?.some(([channel, target]) => channel === 'local-db:messages:view' && target === 'sample')
    && same(ui.checks?.map(c => c.name), pageChecks) && ui.checks.every(c => c.ok === true), 'ui: incomplete sample task');
  const at = video.checks?.map(c => c.at);
  requireValue(video.target === 'sample-attachment-session' && video.fromNativeFrame === true
    && same(video.controls, ['play-button', 'pause-button', 'resume-button', 'replay-button'])
    && same(video.checks?.map(c => c.name), videoChecks)
    && at.every((time, i) => nonnegative(time) && (!i || time >= at[i - 1])) && at.at(-1) <= video.updated - video.start + 30
    && nonnegative(video.frameMs) && nonnegative(video.openToProgressMs) && video.frameMs < video.openToProgressMs
    && Math.abs(video.durationMs - 4000) <= 100 && video.pausePositionMs >= 300
    && nonnegative(video.pauseDriftMs) && video.pauseDriftMs < 80 && at[6] - at[5] >= 480
    && at[7] < video.endedAt && video.endedAt <= at[8] && at[8] < at[9] && nonnegative(video.replayMs),
  'video: frame, pause or replay not verified');
}

function checkDelivery(data, retry) {
  if (data.build >= 23) requireValue(data.isolatedSession === true
    && same(data.phases?.[0], ['entered', 0]) && data.phases.some(step => step[0] === 'accepted'),
  data.kind + ': unverified fixture or previous outbox entries');
  if (data.build >= 22) requireValue(data.correctSession === true && data.draftReady === true
    && data.submitted === true && data.composerVerified === true, data.kind + ': composer was not verified');
  requireValue(data.version === 1 && data.confirmed === true && data.rows === 1 && data.sameId === true
    && data.visible === true && data.pending === false && data.history >= 1
    && data.attempts === (retry ? 2 : 1) && (retry ? data.pressedRetry === true : !data.pressedRetry)
    && data.pressedAt > 0 && data.pressedAt < data.recheckAt && data.recheckAt <= data.acceptedAt
    && data.acceptedAt < data.updated - data.start && (!retry || data.lastSendAt >= data.recheckAt),
  data.kind + ': unconfirmed, missing or duplicate message');
}

export function report(records, profile) {
  requireValue(typeof profile === 'string' && /^[a-z][a-z0-9-]{1,39}$/.test(profile), 'use an anonymous lab profile');
  requireValue(records.length >= 3, 'at least three complete batches required');
  const builds = {
    wifi: Number(records[0]?.stages?.wifi?.attempts?.[0]?.data?.build),
    ui: records[0]?.stages?.ui?.attempts?.[0]?.data?.build,
  };
  requireValue([builds.wifi, builds.ui].every(n => Number.isSafeInteger(n) && n > 0), 'missing build');
  requireValue(builds.ui >= 21, 'unsupported QA build');
  const seen = new Set();
  let previous = -Infinity;
  const runs = records.toSorted((a, b) => Date.parse(a.created) - Date.parse(b.created)).map(record => {
    requireValue(Date.parse(record.created) >= previous, 'duplicate or overlapping batches');
    const { wifi, ui, video, confirmation, retry } = readStages(record, seen, builds);
    previous = Date.parse(record.completed);
    checkNetwork(wifi);
    checkApp(ui, video);
    checkDelivery(confirmation, false);
    checkDelivery(retry, true);
    const readTimes = version => wifi.cases.all.find(c => c.version === version).stats.map(s => s.readMs);
    return {
      start: new Date(record.created).toISOString(), end: new Date(record.completed).toISOString(),
      reinstall: record.installedForRun === true, restoredSession: ui.restoredSession === true,
      fileMbps: wifi.rounds.map(r => Number(r.Mbps.toFixed(4))), controlMs: wifi.rounds.flatMap(r => r.controlMs),
      beforeReadMs: readTimes('Before'), afterReadMs: readTimes('After'),
      pageFlowMs: ui.updated - ui.start, localFrameMs: video.frameMs, localProgressMs: video.openToProgressMs,
    };
  });
  return { protocol, profile, builds, batches: runs.length, runs, medians: summarize(runs) };
}

function summarize(runs) {
  return Object.fromEntries(['fileMbps', 'controlMs', 'beforeReadMs', 'afterReadMs', 'pageFlowMs', 'localFrameMs', 'localProgressMs']
    .map(metric => [metric, median(runs.flatMap(r => r[metric]))]));
}

export function validateBaseline(baseline, profile) {
  requireValue(baseline.protocol === protocol && baseline.profile === profile
    && [baseline.builds?.wifi, baseline.builds?.ui].every(n => Number.isSafeInteger(n) && n > 0),
  'different environment or invalid build');
  requireValue(Array.isArray(baseline.runs) && baseline.batches === baseline.runs.length && baseline.batches >= 3,
    'incomplete baseline');
  let previous = -Infinity;
  for (const run of baseline.runs) {
    const start = Date.parse(run.start);
    const end = Date.parse(run.end);
    requireValue(previous <= start && start < end && end <= Date.now() + 4000, 'invalid baseline time');
    previous = end;
    for (const [metric, count] of [['fileMbps', 3], ['controlMs', 12], ['beforeReadMs', 3], ['afterReadMs', 3]]) {
      const values = run[metric];
      requireValue(Array.isArray(values) && values.length === count && values.every(nonnegative)
        && (metric !== 'fileMbps' || values.every(v => v > 0)), 'incomplete baseline samples');
    }
    requireValue([run.pageFlowMs, run.localFrameMs, run.localProgressMs].every(nonnegative)
      && run.localFrameMs < run.localProgressMs, 'invalid baseline timings');
  }
  const reference = summarize(baseline.runs);
  requireValue(Object.entries(reference).every(([key, value]) => value === baseline.medians?.[key]),
    'baseline summary mismatch');
  return { wifi: baseline.builds.wifi, ui: baseline.builds.ui };
}

export function compare(baseline, current) {
  const builds = validateBaseline(baseline, current.profile);
  requireValue(current.protocol === protocol && builds.wifi === current.builds.wifi,
    'different environment or Wi-Fi fixture');
  requireValue(Date.parse(baseline.runs.at(-1).end) <= Date.parse(current.runs[0].start),
    'newer or overlapping baseline');
  return Object.entries(current.medians).map(([metric, value]) => {
    const old = baseline.medians[metric];
    const changedTiming = metric === 'pageFlowMs' && (builds.ui >= 24) !== (current.builds.ui >= 24);
    return {
      ...(changedTiming ? { excluded: 'different page readiness checks' } : {}),
      metric, reference: old, current: value,
      changePercent: changedTiming || old === 0 ? null : Number(((value / old - 1) * 100).toFixed(2)),
      betterWhen: metric === 'fileMbps' ? 'higher' : 'lower',
    };
  });
}

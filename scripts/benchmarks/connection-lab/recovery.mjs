import { gunzipSync } from 'node:zlib';

const budgetMs = 5000;
const recoveryWindowMs = 60_000;
const networks = new Set(['WIFI', 'CELLULAR']);

function timings(values) {
  values.sort((a, b) => a - b);
  const n = values.length;
  const middle = Math.floor(n / 2);
  return {
    samples: n,
    medianMs: n ? (values[middle] + values[n - 1 - middle]) / 2 : null,
    p95Ms: n ? values[Math.ceil(n * 0.95) - 1] : null,
  };
}

function summary(opens) {
  const completed = opens.filter(open => open.latest !== undefined);
  const times = completed.map(open => open.latest);
  const total = timings(times);
  const span = (start, end) => timings(completed.flatMap(open => {
    const from = open[start], to = open[end];
    return Number.isSafeInteger(from) && Number.isSafeInteger(to) && from >= 0 && from <= to && to <= open.latest
      ? [to - from] : [];
  }));
  const withinBudget = times.filter(ms => ms <= budgetMs).length;
  const left = opens.filter(open => open.left !== undefined);
  return {
    taps: opens.length, visibleWithinBudget: opens.filter(open => open.visible <= budgetMs).length,
    latest: times.length, withinBudget, withinTenSeconds: times.filter(ms => ms <= 10_000).length,
    withinBudgetPercent: opens.length ? Number((100 * withinBudget / opens.length).toFixed(1)) : null,
    leftBeforeLatest: left.length, leftAfterBudget: left.filter(open => open.left >= budgetMs).length,
    incomplete: opens.length - times.length - left.length,
    latestMedianMs: total.medianMs, latestP95Ms: total.p95Ms,
    stages: {
      linkOpenToReady: span('linkOpenAtMs', 'linkReadyAtMs'),
      queuedToDispatch: span('queuedAtMs', 'dispatchAtMs'),
      dispatchToResponse: span('dispatchAtMs', 'responseAtMs'),
      responseToLatest: span('responseAtMs', 'latest'),
    },
  };
}

export function mobileRecoveryReport(compressed) {
  const rows = [];
  try {
    const text = gunzipSync(compressed, { maxOutputLength: 64 * 1024 * 1024 }).toString('utf8');
    for (const [line] of text.matchAll(/[^\r\n]+/g)) {
      const row = JSON.parse(line);
      if (!Number.isSafeInteger(row?.at) || !Array.isArray(row.args)) throw new Error();
      if (row.args[0] === 'session open' || row.args[0] === 'network path notification') rows.push(row);
    }
  } catch {
    throw new Error('expected a gzip mobile diagnostic export up to 64 MiB after decompression');
  }
  const opens = [];
  let active, lastReturn, offline = false, returns = 0, unmatchedEnds = 0;
  for (const { at, args: [event, data] } of rows.sort((a, b) => a.at - b.at)) {
    if (event === 'network path notification') {
      if (data?.type === 'NONE') {
        offline = true;
        lastReturn = undefined;
      } else if (offline && networks.has(data?.type) && data.connected === true) {
        offline = false;
        returns++;
        lastReturn = { at, type: data.type, opened: false };
      } else if (lastReturn && data?.connected === true && networks.has(data.type) && lastReturn.type !== data.type) {
        lastReturn = undefined;
      }
    }
    if (event !== 'session open') continue;
    if (!Number.isSafeInteger(data?.openId) || !Number.isSafeInteger(data.elapsedMs) || data.elapsedMs < 0) {
      throw new Error('invalid session opening measurement');
    }
    if (data.stage === 'tap') {
      const recent = lastReturn && at - lastReturn.at <= recoveryWindowMs ? lastReturn : undefined;
      active = { id: data.openId, afterReturn: recent?.type, first: recent?.opened === false };
      if (recent) recent.opened = true;
      opens.push(active);
    } else if (data.stage === 'visible' && active?.id === data.openId) {
      active.visible ??= data.elapsedMs;
    } else if (data.stage === 'latest' || data.stage === 'left') {
      if (active?.id !== data.openId) {
        unmatchedEnds++;
        continue;
      }
      if (data.stage === 'latest') {
        const { linkOpenAtMs, linkReadyAtMs, queuedAtMs, dispatchAtMs, responseAtMs } = data;
        Object.assign(active, { linkOpenAtMs, linkReadyAtMs, queuedAtMs, dispatchAtMs, responseAtMs });
      }
      active[data.stage] = data.elapsedMs;
      active = undefined;
    }
  }
  if (!opens.length) throw new Error('no session opening samples');
  return {
    format: 'mobile-recovery-v2', budgetMs, recoveryWindowMs, returns, unmatchedEnds,
    all: summary(opens),
    firstAfterWifiReturn: summary(opens.filter(open => open.first && open.afterReturn === 'WIFI')),
    firstAfterCellularReturn: summary(opens.filter(open => open.first && open.afterReturn === 'CELLULAR')),
    afterWifiReturn: summary(opens.filter(open => open.afterReturn === 'WIFI')),
    afterCellularReturn: summary(opens.filter(open => open.afterReturn === 'CELLULAR')),
  };
}

export function compareRecovery(reference, candidate, network) {
  if (network !== 'wifi' && network !== 'cellular') throw new Error('choose wifi or cellular for recovery comparison');
  const key = network === 'wifi' ? 'firstAfterWifiReturn' : 'firstAfterCellularReturn';
  const sample = (report) => {
    const row = report?.[key];
    if (report?.format !== 'mobile-recovery-v2' || report.budgetMs !== budgetMs || report.recoveryWindowMs !== recoveryWindowMs
      || !row || ![row.taps, row.withinBudget, row.withinTenSeconds, row.latest, row.leftBeforeLatest, row.incomplete, report.returns]
        .every(n => Number.isSafeInteger(n) && n >= 0)
      || row.taps > report.returns || row.withinBudget > row.withinTenSeconds || row.withinTenSeconds > row.latest
      || row.latest + row.leftBeforeLatest + row.incomplete !== row.taps) throw new Error('invalid recovery comparison report');
    return row;
  };
  const before = sample(reference), after = sample(candidate);
  const minimumReturns = 30;
  const enough = before.taps >= minimumReturns && after.taps >= minimumReturns;
  const changed = field => Math.sign(after[field] * before.taps - before[field] * after.taps);
  const meetsBudget = after.taps > 0 && 100 * after.withinBudget >= 90 * after.taps && 100 * after.withinTenSeconds >= 95 * after.taps;
  const outcome = !enough ? 'insufficient-samples'
    : changed('withinBudget') < 0 || changed('withinTenSeconds') < 0 || changed('latest') < 0 ? 'regressed'
    : !meetsBudget ? 'below-target'
    : changed('withinBudget') === 0 ? 'no-five-second-gain' : 'improved';
  return { network, minimumReturns, referenceReturns: before.taps, candidateReturns: after.taps,
    referenceWithinBudget: before.withinBudget, candidateWithinBudget: after.withinBudget,
    referenceWithinTenSeconds: before.withinTenSeconds, candidateWithinTenSeconds: after.withinTenSeconds, outcome };
}

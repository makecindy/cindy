import { otherWindows } from './report-observation-details.mjs';
// Supplementary adapter: call alongside existing adapters, not as an exclusive
// early return. Emits only assigned measurements, once per id/context here.
const finite = Number.isFinite;
const nonnegative = (n) => finite(n) && n >= 0;
const types = new Set(['main', 'renderer', 'gpu', 'utility', 'other']);
const wanted = new Set([
  'H1.cpu',
  'H1.gpu',
  'H1.utility',
  'H1.other',
  'H2.cpu',
  'H2.main',
  'H2.renderer',
  'H2.gpu',
  'H2.utility',
  'H2.other',
  ...['main','renderer','gpu','utility'].flatMap(role=>['H3.'+role,'H4.'+role]),
  'H3.other',
  'H4.other',
  'I4.wall',
  'F3.readable',
]);
function distribution(values, unit) {
  const a = values.filter(finite).sort((a, b) => a - b),
    n = a.length;
  if (!n) return null;
  return {
    unit,
    count: n,
    median: n % 2 ? a[n >> 1] : a[n / 2 - 1] / 2 + a[n / 2] / 2,
    p95: a[Math.ceil(n * 0.95) - 1],
    max: a[n - 1],
  };
}
const birth = (value) =>
  typeof value === 'string' ? value.length > 0 : finite(value) && value > 0;
const identity = (p) => Number.isSafeInteger(p?.pid) && p.pid > 0 && birth(p.createdAt);
const key = (p) => `${p.pid}:${p.createdAt}`;
const engine = (x) => (['pi', 'codex', 'claude'].includes(x.engine) ? x.engine : 'shared');
function nativeRoleMatches(p) {
  const map = { Browser: 'main', Tab: 'renderer', GPU: 'gpu', Utility: 'utility' };
  // Only positively documented Electron "other" process types, not arbitrary
  // unknown strings or native engine roles. Missing type never means other.
  return (
    map[p.nativeType] === p.role ||
    (p.role === 'other' &&
      ['Zygote', 'Sandbox helper', 'Pepper Plugin', 'Pepper Plugin Broker'].includes(p.nativeType))
  );
}

// H3 sums simultaneous working sets by native role. H4 compares one continuous
// process identity from first to last sample; values may decrease.
function fixtureMemory(rows, metadata, emit) {
  if (!rows.length || rows.some((s,i)=>!finite(s.atMs) || (i && s.atMs <= rows[i-1].atMs) ||
      !Array.isArray(s.processes) || new Set(s.processes.map(p=>p.pid)).size !== s.processes.length)) return;
  for (const role of ['main','renderer','gpu','utility']) {
    const totals=[], history=new Map();
    for (const s of rows) {
      const native = {main:'Browser',renderer:'Tab',gpu:'GPU',utility:'Utility'}[role];
      const peers=s.processes.filter(p=>p.role===role || p.nativeType===native);
      if (!peers.length || peers.some(p=>p.role!==role||!identity(p)||!nativeRoleMatches(p)||!nonnegative(p.workingSetBytes))) continue;
      totals.push(peers.reduce((a,p)=>a+p.workingSetBytes,0)/1048576);
      for (const p of peers) {
        const id=key(p);
        if (!history.has(id)) history.set(id,[]);
        history.get(id).push(p.workingSetBytes);
      }
    }
    emit('H3.'+role,totals,'MiB','/samples',metadata,false);
    const delta=[...history.values()].filter(v=>v.length>=2 && v.length===rows.length)
      .map(v=>(v.at(-1)-v[0])/1048576);
    emit('H4.'+role,delta,'MiB','/samples',metadata,false);
  }
}
export function projectMissing(x, sha, add) {
  if (
    !x ||
    typeof x !== 'object' ||
    typeof sha !== 'string' ||
    !/^[a-f\d]{64}$/i.test(sha) ||
    typeof add !== 'function'
  )
    return false;
  const emit = (id, values, unit, pointer, metadata, eligible = true, run = sha) => {
    const data = distribution(values, unit);
    if (wanted.has(id) && data) add(id, data, pointer, metadata, run, eligible);
  };
  // Direct monotonic parent timestamps include the method→read gap; never add
  // the legacy forkCallMs and childReadMs as if their endpoints were adjacent.
  if (x.schema === 'cindy-s6-fork-first-turn') {
    const phases = x.phases ?? [],
      forks = phases.filter((p) => p.phase === 'clone-method-return'),
      reads = phases.filter((p) => p.phase === 'child-history-first-read');
    const f = forks[0],
      r = reads[0],
      ids = x.identity;
    if (
      x.passed === true &&
      x.cleanupSucceeded === true &&
      x.processesExited === true &&
      JSON.stringify(x.sourceBefore) === JSON.stringify(x.sourceAfter) &&
      x.sourceBefore &&
      forks.length === 1 &&
      reads.length === 1 &&
      [f.startedAtMs, f.endedAtMs, r.startedAtMs, r.endedAtMs].every(nonnegative) &&
      f.startedAtMs <= f.endedAtMs &&
      f.endedAtMs <= r.startedAtMs &&
      r.startedAtMs <= r.endedAtMs &&
      nonnegative(r.bytes) &&
      r.bytes > 0 &&
      ids?.sourceSdkSessionId &&
      ids?.childSdkSessionId &&
      ids.sourceSdkSessionId !== ids.childSdkSessionId &&
      f.childSdkSessionId === ids.childSdkSessionId &&
      x.denominator?.forkAttempts === 1 &&
      x.denominator.failed === 0 &&
      x.denominator.timeouts === 0
    ) {
      emit('F3.readable', [r.endedAtMs - f.startedAtMs], 'ms', '/phases', {
        engine: engine(x),
        scenario: 'native-clone',
        scope: 'isolated-native-method-start-to-child-first-read',
        workloadId: 'synthetic-source-turn-fork-first-turn',
        platform: 'win32',
        viewport: 'inapplicable',
      });
    }
    return true;
  }
  if (x.schema === 'cindy-h1-owned-login-idle') {
    if (
      x.status !== 'completed' ||
      x.eligible !== true ||
      x.uiActionsIssued !== 0 ||
      x.modelRequestsIssued !== 0 ||
      (x.restartIssued !== 0 && x.restartIssued !== false)
    )
      return true;
    const samples = x.samples ?? [],
      a = samples[0]?.resource,
      b = samples.at(-1)?.resource;
    if (!a || !b || !(b.startedAtMs > a.startedAtMs)) return true;
    const start = (a.startedAtMs + a.endedAtMs) / 2,
      end = (b.startedAtMs + b.endedAtMs) / 2;
    const before = a.processes ?? [],
      after = b.processes ?? [];
    if (
      !before.length ||
      before.length !== after.length ||
      ![start, end].every(nonnegative) ||
      end <= start
    )
      return true;
    if (
      samples.some(
        (s) =>
          !s.resource ||
          s.resource.processes?.length !== before.length ||
          s.resource.processes.some(
            (p) =>
              !identity(p) ||
              !before.some((q) => identity(q) && key(q) === key(p) && q.role === p.role),
          ),
      )
    )
      return true;
    const percents = [];
    for (const p of before) {
      const q = after.find((q) => identity(q) && key(q) === key(p));
      if (
        !identity(p) ||
        !q ||
        !nonnegative(p.cpuSeconds) ||
        !nonnegative(q.cpuSeconds) ||
        q.cpuSeconds < p.cpuSeconds
      )
        return true;
      percents.push((100000 * (q.cpuSeconds - p.cpuSeconds)) / (end - start));
    }
    // Observed Main+Renderer subset only, not a claim about unmeasured GPU,
    // Utility, Worker or native agents. Scope is deliberately incompatible.
    emit('H1.cpu', [percents.reduce((a, b) => a + b, 0)], 'percent', '/samples', {
      engine: 'shared',
      platform: 'win32',
      scenario: 'visible-login-page-idle',
      scope: 'owned-main-renderer-observed-subset-not-all-processes',
      workloadId: 'login-idle-300s',
      viewport: 'inapplicable',
    });
    return true;
  }
  if (x.schema === 'cindy-resource-soak') {
    if (
      x.status !== 'completed' ||
      x.runtimeInputsStable !== true ||
      x.closed !== true ||
      x.mainExited !== true ||
      x.mainIdentity?.pid !== x.mainPid ||
      x.exitIdentity?.mainPid !== x.mainPid
    )
      return true;
    const rows = (x.samples ?? []).filter((s) =>
      ['active-start', 'active', 'active-end'].includes(s.phase),
    );
    const values = { main: [], renderer: [] },
      totals = [];
    for (let i = 1; i < rows.length; i++) {
      const a = rows[i - 1],
        b = rows[i],
        dt = b.atMs - a.atMs;
      if (!(dt > 0)) continue;
      const pair = {};
      for (const role of ['main', 'renderer']) {
        const p = a.processes?.find((p) => p.role === role),
          q = b.processes?.find((p) => p.role === role);
        if (
          !identity(p) ||
          !identity(q) ||
          key(p) !== key(q) ||
          !nonnegative(p.cpuSeconds) ||
          !nonnegative(q.cpuSeconds) ||
          q.cpuSeconds < p.cpuSeconds
        )
          continue;
        const v = (100000 * (q.cpuSeconds - p.cpuSeconds)) / dt;
        values[role].push(v);
        pair[role] = v;
      }
      if (Object.keys(pair).length === 2) totals.push(pair.main + pair.renderer);
    }
    const m = {
      engine: 'shared',
      platform: 'win32',
      scenario: 'fixed-ui-switch-active',
      scope: 'isolated-offscreen-main-renderer-ui-not-full-desktop',
      workloadId: 'alpha-beta-300-rows-2s-switch',
    };
    for (const role of ['main', 'renderer'])
      emit('H2.' + role, values[role], 'percent', '/samples', m);
    emit('H2.cpu', totals, 'percent', '/samples', {
      ...m,
      scope: 'isolated-ui-observed-main-renderer-cpu-sum',
    });
    return true;
  }
  if (x.schema === 'cindy-engine-resource-concurrency') {
    // Engine role is not Electron native type. Do not relabel engine children
    // as PROCESS_TYPES.other to fill a chart merely because they are external.
    // No I4.wall from max(sendToTerminalMs): per-session clocks start at
    // different times and exclude group fan-out/fan-in. Leave it missing.
    const g = x.groupObservation,
      states = x.sessions ?? [];
    if (
      x.passed === true &&
      g?.clock === 'parent-performance-now' &&
      nonnegative(g.startedAtMs) &&
      nonnegative(g.endedAtMs) &&
      g.endedAtMs >= g.startedAtMs &&
      states.length === x.sessionsPlanned &&
      states.length > 0 &&
      states.every(
        (s) =>
          nonnegative(s.terminalAtMs) &&
          s.terminalAtMs >= g.startedAtMs &&
          s.terminalAtMs <= g.endedAtMs &&
          s.terminalObservation === 'direct-product-terminal' &&
          ['done', 'terminal-error'].includes(s.terminalSource) &&
          s.closed === true &&
          s.processExited === true,
      ) &&
      g.endedAtMs === Math.max(...states.map((s) => s.terminalAtMs))
    )
      emit('I4.wall', [g.endedAtMs - g.startedAtMs], 'ms', '/groupObservation', {
        engine: engine(x),
        scope: 'isolated-native-concurrent-group',
        scenario: 'local-gateway',
        workloadId: `sessions-${x.sessionsPlanned}-loopback-resource-gates`,
        platform: 'win32',
        viewport: 'inapplicable',
      });
    return true;
  }
  if (x.schema === 'cindy-resource-role-fixture-v1') {
    if (
      x.status !== 'completed' ||
      x.cleanup?.mainExited !== true ||
      x.cleanup?.allObservedExited !== true ||
      x.exit?.code !== 0 ||
      x.externalRequests !== 0 ||
      !x.sourceStable
    )
      return true;
    for (const phase of ['idle', 'active']) {
      const rows = (x.samples ?? []).filter((s) => s.phase === phase),
        per = { main: [], renderer: [], gpu: [], utility: [], other: [] },
        totals = [];
      for (let i = 0; i < rows.length; i++) {
        const s = rows[i];
        if (!i) continue;
        const prev = rows[i - 1],
          dt = s.atMs - prev.atMs;
        if (!(dt > 0)) continue;
        let total = 0,
          complete = true;
        const sums = new Map();
        if ((prev.processes ?? []).length !== (s.processes ?? []).length) continue;
        for (const p of prev.processes ?? []) {
          const q = s.processes?.find((q) => identity(q) && key(q) === key(p) && q.role === p.role);
          if (
            !identity(p) ||
            !types.has(p.role) ||
            !nativeRoleMatches(p) ||
            !q ||
            !nativeRoleMatches(q) ||
            !nonnegative(p.cpuSeconds) ||
            !nonnegative(q.cpuSeconds) ||
            q.cpuSeconds < p.cpuSeconds
          ) {
            complete = false;
            break;
          }
          const v = (100000 * (q.cpuSeconds - p.cpuSeconds)) / dt;
          sums.set(p.role, (sums.get(p.role) ?? 0) + v);
          total += v;
        }
        if (complete) {
          for (const [role, v] of sums) per[role].push(v);
          if (sums.size) totals.push(total);
        }
      }
      const group = phase === 'idle' ? 'H1' : 'H2',
        m = {
          engine: 'shared',
          platform: 'win32',
          scenario: `blank-renderer-${phase}`,
          scope: 'isolated-electron-api-fixture-not-cindy-desktop',
          workloadId: `fixed-blank-then-raf-cpu-${phase}`,
        };
      if (x.sourceBefore === x.sourceAfter && /^[a-f0-9]{64}$/.test(x.sourceBefore)) fixtureMemory(rows,m,emit);
      for (const role of types) if (role !== 'other') emit(group + '.' + role, per[role], 'percent', '/samples', m);
      emit(group + '.cpu', totals, 'percent', '/samples', {
        ...m,
        scope: 'isolated-electron-reported-process-subset-sum',
      });
    }
    for (const detail of otherWindows(x, sha)) {
      if (detail.data) add(detail.id, detail.data, '/samples', {
        engine: 'shared', platform: x.platform, scope: 'isolated-electron-api-fixture-not-cindy-desktop',
        scenario: 'blank-renderer-' + detail.phase, workloadId: 'fixed-blank-then-raf-cpu-' + detail.phase,
      }, sha, false);
    }
    return true;
  }
  // H6 physical is explicitly deferred; no probing or reinterpretation.
  if (x.schema === 'cindy-h6-physical-io-readiness-v1') return true;
  return false;
}

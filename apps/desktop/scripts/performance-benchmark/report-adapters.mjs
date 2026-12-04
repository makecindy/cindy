import {projectWaitStages} from './report-wait-stages.mjs';
import { validReconstruction } from './real-usage/reconstruction.mjs';
import { diagnosticSample, projectScoped } from './report-baseline-diagnostic.mjs';
import { createHash } from 'node:crypto';
import {
  distribution,
  PROCESS_TYPES,
  summarizeHeadlessReport,
  summarizeReport,
} from './metrics.mjs';
import { definitions } from './report-catalog.mjs';
import { summarizeIdlePhase } from './idle-metrics.mjs';
import { summarizeToolOutputRun, H5_SCOPE } from './tool-output-memory-metrics.mjs';
import { projectMissing as projectDesktopReceipts } from './report-missing-abg.mjs';
import { projectMissing as projectEngineReceipts } from './report-missing-cde.mjs';
import { projectMissing as projectResourceReceipts } from './report-missing-resource.mjs';

const receiptAdapters = new Map([
  ['desktop-receipts', projectDesktopReceipts],
  ['engine-receipts', projectEngineReceipts],
  ['resource-receipts', projectResourceReceipts],
]);
const receiptLabels = new Set([
  'blank-renderer-active', 'blank-renderer-idle', 'buffered', 'component', 'error-body', 'error-empty',
  'final-snapshot-renderer-ingress-to-row-layout-effect', 'fixed-local-summary', 'fixed-ui-switch-active',
  'fixture', 'host-stdio', 'isolated-electron-api-fixture-not-cindy-desktop',
  'isolated-electron-reported-process-subset-sum', 'isolated-native-concurrent-group',
  'isolated-native-method-start-to-child-first-read', 'isolated-offscreen-main-renderer-ui-not-full-desktop',
  'isolated-plugin-headless-first-discovered-fixture', 'isolated-ui-observed-main-renderer-cpu-sum',
  'loopback-undici-connect', 'owned-main-renderer-observed-subset-not-all-processes',
  'plugin-discovery-to-first-callable-confirmation', 'process-create-to-tools-list-return',
  'product-renderer-synthetic-host', 'responses-bridge', 'responses-bridge-loopback',
  'completed', 'non-success', 'stream', 'visible-login-page-idle',
]);

const hash = (x) => createHash('sha256').update(JSON.stringify(x)).digest('hex');
const valid = Number.isFinite;
const digest = (x) => typeof x === 'string' && /^[a-f0-9]{64}$/i.test(x);
const unknown = (x) =>
  x == null || /^(unknown|unrecorded|unavailable|unspecified|none|na|n-a|n\/a)$/i.test(x);
const enumValue = (x, allowed) => (allowed.includes(x) ? x : null);
// Public condition labels emitted by the earlier local report extensions.
const historicalLabels = new Set(["blank-renderer-active", "blank-renderer-idle", "buffered", "completed", "component", "composition-beforeinput-preedit", "composition-beforeinput-replacement", "dev-lazy", "dev-mock", "dev-reply-cadence", "dev-reply-codex-success", "distinct-dom-interval-rate", "error-body", "error-empty", "final-snapshot-renderer-ingress-to-row-layout-effect", "fixed-local-summary", "fixed-ui-switch-active", "host-stdio", "input-composition", "isolated-electron-api-fixture-not-cindy-desktop", "isolated-electron-reported-process-subset-sum", "isolated-native-concurrent-group", "isolated-native-method-start-to-child-first-read", "isolated-offscreen-main-renderer-ui-not-full-desktop", "isolated-plugin-headless-first-discovered-fixture", "isolated-renderer-commit-window", "isolated-ui-observed-main-renderer-cpu-sum", "loopback-undici-connect", "native-compaction", "native-compaction-sequence", "non-success", "owned-main-renderer-observed-subset-not-all-processes", "plugin-discovery-to-first-callable-confirmation", "process-create-to-first-result", "process-create-to-tools-list-return", "product-renderer-synthetic-host", "renderer-fetch-provider-models", "responses-bridge", "responses-bridge-loopback", "sdk-next-turn", "sdk-preparation", "sdk-result-append", "stream", "submit-to-visible-marker", "visible-login-page-idle"]);

// First-card fixture: the first three manual operations in one measured profile
// are successful; later HTTP rejection and extension cancellation are controls.
function piSuccessCycle(sample, diagnostic = false) {
  if (!Number.isSafeInteger(sample.index) || sample.index < (diagnostic ? 0 : 1)) return null;
  const ops = sample.compactions;
  if (!Array.isArray(ops) || ops.length < 3 || !ops.every((op, i) => op?.ordinal === i + 1))
    return null;
  const points = [],
    rpcIds = new Set();
  let previousEnd = 0;
  for (const op of ops.slice(0, 3)) {
    const { startReceiptMs: start, endReceiptMs: end, receiptMs, rpcId } = op;
    if (
      op.reason !== 'manual' ||
      op.outcome !== 'success' ||
      op.rpcSuccess !== true ||
      op.terminalAborted !== false ||
      op.terminalHasError !== false ||
      op.verifiedActiveSummary !== 'matches-returned' ||
      op.activeSummaryCount !== 1 ||
      typeof rpcId !== 'string' ||
      !rpcId ||
      rpcIds.has(rpcId) ||
      !valid(start) ||
      !valid(end) ||
      start < previousEnd ||
      end < start ||
      !valid(receiptMs) ||
      receiptMs < 0 ||
      Math.abs(end - start - receiptMs) > 1e-6
    )
      return null;
    points.push([op.ordinal, end - start]);
    previousEnd = end;
    rpcIds.add(rpcId);
  }
  return points;
}
const publicLabels = new Set([
  'isolated-renderer-commit-window',
  'pi-stdio-transport-success','pi-stdio-transport-failure','pi-bridge-client-success','pi-bridge-client-failure',
  'pi-bridge-process-create-success','pi-bridge-process-create-failure','pi-mcp-chain','codex-native-stdio','claude-native-stdio',
  'local-input','input-queue','input-acceptance','fixture','tool-server-success','tool-server-failure',
  'dev-mock','dev-lazy','dev-reply-cadence','dev-reply-codex-success','sdk-next-turn','sdk-preparation','sdk-result-append',
  'host-stdio','pi-mcp-chain','input-composition','native-compaction','native-compaction-sequence',
  'process-create-to-first-result','composition-beforeinput-preedit','composition-beforeinput-replacement',
  'submit-to-visible-marker','distinct-dom-interval-rate','renderer-fetch-provider-models','pi-bridge-client-success',
  'pi-bridge-client-failure','pi-bridge-process-create-success','pi-bridge-process-create-failure',
  'long-history-route',
  'sqlite-page',
  'sqlite-write',
  'native-growth',
  'resource-soak',
  'markdown-render',
  'foreground-submit',
  'otel-history',
  'long-scroll',
  'performance',
  'task-chain',
  'headless-fixture',
  'desktop-renderer',
  'new-session-first-turn',
  'same-session-reuse',
  'warm-same-sqlite-connection',
  'new-readonly-connection-os-cache-uncontrolled',
  'success',
  'failed',
  'cancelled',
]);
for (const k of [
  'trusted-keydown',
  'provider-directory',
  'packaged',
  'packaged-desktop',
  'prepared-profile',
  'os-cache-uncontrolled',
  'fixed-local-reply',
  'cold',
  'warm',
  'local-gateway',
  'next-turn',
  'native-clone',
  'desktop-startup',
  'pi-sdk-preparation',
  'cindy-estimate',
  'pi-estimate',
  'tool-result-json',
  'controlled-compaction-sequence',
  'success',
  'fail',
  'cancel',
  'blank-idle',
  'companion-idle',
  'readTransferBytes',
  'writeTransferBytes',
  'isolated-sdk',
  'isolated-pi',
  'serialMs',
  'parallelMs',
  'initializeAndListMs',
  'warmToolMs',
  'coldToFirstToolMs',
  'main-working-set',
  'renderer-working-set',
  'tool-host-working-set',
  'injected-delay-reattach',
])
  publicLabels.add(k);
const label = (x) =>
  unknown(x)
    ? null
    : publicLabels.has(x) || (typeof x === 'string' && /^(rows|turns|bytes)-\d{1,12}$/.test(x))
      ? x
      : 'id-' + hash(x).slice(0, 16);
function context(m = {}, receipt = false) {
  const viewport = m.viewport;
  const scopeLabel = value => receipt && receiptLabels.has(value) ? value : label(value);
  return {
    platform: enumValue(m.platform, ['win32', 'linux', 'darwin']),
    arch: enumValue(m.arch, ['x64', 'arm64', 'ia32']),
    hardware: label(m.hardwareId),
    runtime: label(m.runtimeVersion),
    workload: label(m.workloadId),
    workloadProtocol: label(m.workloadProtocol),
    buildType: scopeLabel(m.buildType),
    scope: scopeLabel(m.scope),
    cache: label(m.cacheState),
    mode: scopeLabel(m.mode),
    engine: enumValue(m.engine, ['shared', 'codex', 'pi', 'claude']),
    scenario: scopeLabel(m.scenario),
    viewport:
      viewport === 'inapplicable'
        ? 'inapplicable'
        : [viewport?.width, viewport?.height].every(
              (n) => Number.isInteger(n) && n > 0 && n <= 32768,
            )
          ? [viewport.width, viewport.height].map(Number).join('x')
          : null,
    revision: unknown(m.revision)
      ? null
      : typeof m.revision === 'string' && /^[a-f0-9]{7,64}$/i.test(m.revision)
        ? m.revision
        : label(m.revision),
    build:
      m.dirtyFingerprint === 'clean'
        ? 'clean'
        : digest(m.dirtyFingerprint)
          ? m.dirtyFingerprint
          : null,
  };
}
export function adapt(x, sha, manifest = {}, proof) {
  const rows = [];
  if (!x || typeof x !== 'object') return { adapter: 'unsupported-input', rows };
  const diagnostic = diagnosticSample(proof?.scene, x);
  const compactDiagnostic = ['native-compaction','native-compaction-sequence'].includes(proof?.scene) && x.kind === 'diagnostic';
  let adapter = 'unknown';
  function add(id, data, pointer, m = {}, run = sha, eligible = true) {
    if (!definitions.has(id)) throw new Error('Unknown measurement');
    if (!data || data.count === 0 || data.unavailable) return;
    const metadata = { ...manifest, workloadProtocol: manifest.workloadId, ...m };
    if (diagnostic || compactDiagnostic) Object.assign(metadata, { mode: 'fixture', scope: proof.scene });
    const conditions = context(metadata, receiptAdapters.has(adapter));
    // Keep the anonymous fixture mode used by this diagnostic protocol in earlier reports.
    if (metadata.mode === 'fixture' && !receiptAdapters.has(adapter) &&
        (adapter === 'baseline-diagnostic' || diagnostic || compactDiagnostic))
      conditions.mode = 'id-' + hash('fixture').slice(0, 16);
    rows.push({
      id,
      data,
      conditions,
      run,
      eligible: diagnostic || compactDiagnostic ? false : eligible,
      adapter,
      evidence: { sha256: sha, pointer },
      protocol: 1,
      definitionVersion: definitions.get(id).definitionVersion,
    });
  }
  const dist = (values, unit = 'ms') =>
    distribution(
      values.filter((x) => valid(x) && x >= 0),
      unit,
    );
  if (x.schema === 'cindy-account-physical-fields-v1' && proof?.verifiedAccountFields === true) {
    adapter = 'account-physical-fields';
    for (const [i,field] of x.fields.entries()) {
      add(field.id,dist([field.value],field.unit),'/fields/'+i+'/value',
        {engine:x.engine,mode:'account',scope:'authenticated-cindy-ui',scenario:x.sceneId},sha,false);
    }
  }
  if(x.kind==='cindy-native-reconstruction-v1' && x.engine==='pi' && validReconstruction(x)){
    adapter='native-reconstruction';
    add('E3.reconstruct',dist([x.durationMs]),'/durationMs',{engine:'pi',scenario:x.trigger,scope:'internal-finalized-context'},sha,false);
  }
  if(x.kind==='cindy-account-turn-v1' && ['pi','claude-code','codex'].includes(x.engine) && x.provider==='cindy' &&
      ['success','cancelled'].includes(x.terminal) && /^[a-f0-9]{64}$/.test(x.traceSha256)){
    adapter='account-ui';
    const meta={engine:x.engine,mode:'account',scope:'authenticated-cindy-ui',scenario:x.terminal};
    add('B1.firstDom',dist([x.firstDomMs]),'/firstDomMs',meta,sha,false);
    add('B3.terminal',dist([x.submitToTerminalMs]),'/submitToTerminalMs',meta,sha,false);
    if (digest(x.resourceSha256)) {
      if (valid(x.visibleDomHz) && x.visibleDomHz>0)
        add('B2.cadence',dist([x.visibleDomHz],'Hz'),'/visibleDomHz',meta,sha,false);
      for (const role of ['main','renderer','gpu','utility','heap']) {
        const pair=x.memory?.[role];
        if (!Array.isArray(pair) || pair.length!==2 || !pair.every(n=>valid(n) && n>=0)) continue;
        const pointer='/memory/'+role;
        add('H3.'+role,distribution(pair,'MiB'),pointer,meta,sha,false);
        add('H4.'+(role==='heap'?'heapGrowth':role),distribution([pair[1]-pair[0]],'MiB'),pointer,meta,sha,false);
      }
    }
  }
  if (x.kind==='candidate-local-navigation-v1' && Array.isArray(x.actions)) {
    const i=x.actions.findIndex(a=>a.mode==='history-cycles'), times=x.actions[i]?.intervalsMs;
    if (times?.length===12 && times.every(n=>valid(n) && n>=0)) {
      adapter='candidate-history-cycles';
      add('F2.routeToFirstDomMs',dist(times),'/actions/'+i+'/intervalsMs',{scope:'warm-candidate-local-history',scenario:'package-history'},sha,false);
    }
  }
  if (x.kind==='candidate-login-idle-v1' && digest(x.asarSha256) && x.sampleCount===11 && x.elapsedMs>=299000) {
    adapter='candidate-login-idle';
    for (const role of ['main','renderer','gpu','utility']) {
      if(valid(x.cpu?.[role]) && x.cpu[role]>=0)
        add('H1.'+role,dist([x.cpu[role]],'percent'),'/cpu/'+role,{scope:'candidate-signed-out-login',scenario:'idle'},sha,false);
    }
  }
  if (x.kind === 'cindy-unified-performance') {
    if (x.schemaVersion !== 1 || x.protocolVersion !== 1 || !Array.isArray(x.evidence))
      return { adapter: 'unsupported-version', rows };
    const side =
      x.health?.side === 'candidate' || x.inputs?.some((e) => e.side === 'candidate')
        ? 'candidate'
        : 'baseline';
    for (const [i, e] of x.evidence.entries()) {
      const def = definitions.get(e.id),
        v = e.data;
      if (e.side !== side || !def || !digest(e.run) || !v || typeof v !== 'object' || !e.conditions)
        continue;
      // Reproject numeric data and anonymous condition labels at this trust boundary.
      const c = Object.fromEntries(
        Object.keys(context()).map((k) => {
          const val = e.conditions[k];
          const allowed =
            typeof val === 'string' &&
            (publicLabels.has(val) || historicalLabels.has(val) ||
              /^(id-[a-f0-9]{16}|[a-f0-9]{7,64}|(?:rows|bytes|turns)-\d{1,12}|\d{1,5}x\d{1,5}|inapplicable|clean|shared|pi|claude|codex|x64|arm64|ia32|win32|linux|darwin)$/.test(
                val,
              ));
          return [k, allowed ? val : null];
        }),
      );
      let data;
      if (
        def.statistic === 'ordered-points' &&
        Array.isArray(v.points) &&
        v.points.length &&
        v.points.every((p) => Array.isArray(p) && p.length === 2 && p.every(valid))
      )
        data = { points: v.points.map(([a, b]) => [a, b]) };
      else if (
        def.statistic === 'failures/attempted' &&
        [v.numerator, v.denominator].every((n) => Number.isSafeInteger(n) && n >= 0) &&
        v.numerator <= v.denominator
      )
        data = {
          numerator: v.numerator,
          denominator: v.denominator,
          rate: v.denominator ? (100 * v.numerator) / v.denominator : null,
        };
      else if (
        !['ordered-points', 'failures/attempted'].includes(def.statistic) &&
        [v.median, v.p95, v.max].every(valid) &&
        Number.isSafeInteger(v.count) &&
        v.count > 0 &&
        v.median <= v.p95 &&
        v.p95 <= v.max
      )
        data = { count: v.count, median: v.median, p95: v.p95, max: v.max };
      const knownAdapters = [
        'native-reconstruction',
        'history-route',
        'sqlite-page',
        'desktop-stream',
        'native-growth',
        'sqlite-write',
        'resource-soak',
        'performance-summary-v1',
        'desktop-idle',
        'tool-output-memory',
        'sqlite-logical-io',
        'headless-input',
        'provider-directory',
        'native-clone',
        'pi-next-turn',
        'ssh-reattach',
        'engine-concurrency',
        'desktop-startup',
        'pi-mcp',
        'pi-sdk-preparation',
        'pi-sdk-encoding',
        'pi-compaction',
        'otel-history-spans',
        'markdown-render',
        'wait-stages','engine-receipts','desktop-receipts','resource-receipts',
        'claude-native-clone','desktop-native-clone','resource-short-cycles',
        'baseline-diagnostic',
        'desktop-live-turn',
        'package-reply',
        'package-startup-prepared',
        'turn-terminal',
      ];
      if(e.adapter==='native-reconstruction'&&(e.id!=='E3.reconstruct'||c.engine!=='pi'||!data||data.median<0))continue;
      if (data && (receiptAdapters.has(e.adapter) || [...knownAdapters, 'process-platform-smoke'].includes(e.adapter)))
        rows.push({
          id: e.id,
          data,
          run: e.run,
          conditions: c,
          eligible: e.adapter==='native-reconstruction'?false:e.eligible === true,
          adapter: e.adapter,
          protocol: Number.isSafeInteger(e.protocol) ? e.protocol : 0,
          definitionVersion: Number.isSafeInteger(e.definitionVersion) ? e.definitionVersion : 0,
          evidence: { sha256: sha, pointer: '/evidence/' + i,
            ...(digest(e.evidence?.recordingSha256 ?? e.evidence?.sha256)
              ? {recordingSha256:e.evidence.recordingSha256??e.evidence.sha256}: {}) },
        });
    }
    return { adapter: 'unified-report', rows };
  }
  if (['cindy-package-startup-prepared-v1','cindy-package-startup-fresh-v1'].includes(x.schema)) {
    const fresh=x.schema==='cindy-package-startup-fresh-v1';
    adapter = 'package-startup-prepared';
    const lines = x.startupLines;
    const editable = Array.isArray(lines) ? lines.filter((line) =>
      typeof line === 'string' && line.includes('main-window-composer-editable-dom')) : [];
    if (
      x.status === 'passed' && x.mainExited === true &&
      x.editor?.editable === 1 && x.editor?.hash?.startsWith('#/cc-agent/') &&
      Array.isArray(lines) && lines.filter((line) => line.includes('=== App started ===')).length === 1 &&
      lines.filter((line) => line.includes('main-window-protected-shell-committed')).length === 1 &&
      lines.every((line) => !line.includes('main-window-login-page-committed')) &&
      editable.length === 1 &&
      Number(editable[0].match(/ t\+(\d+)ms$/)?.[1]) === x.processToComposerEditableDomMs &&
      digest(x.package?.exeSha256) && digest(x.package?.asarSha256) &&
      digest(x.package?.buildSourceDigest) && digest(fresh?x.receiptSha256:x.priorReceiptSha256) &&
      valid(x.processToComposerEditableDomMs) && x.processToComposerEditableDomMs >= 0
    )
      add('A1.editable', dist([x.processToComposerEditableDomMs]),
        '/processToComposerEditableDomMs', {
          platform: 'win32', arch: 'x64', buildType: 'packaged',
          engine: 'shared', scenario: 'desktop-startup', scope: 'packaged-desktop',
          mode: fresh?'fresh-local-profile':'prepared-profile', cacheState: 'os-cache-uncontrolled',
          revision: x.package.sourceRevision, dirtyFingerprint: x.package.buildSourceDigest,
        }, sha, proof?.formalStartup===true);
  } else if (x.kind === 'cindy-package-reply-v1') {
    adapter = 'package-reply';
    if (
      Object.hasOwn({'package-reply':1,'package-reply-pi':1,'package-reply-claude':1},x.sceneId) && x.passed === true && x.domProof === true &&
      x.dispatch === 'acknowledged' && x.turn?.terminal === 'success' &&
      x.turn?.engine === ({'package-reply':'codex','package-reply-pi':'pi','package-reply-claude':'claude-code'})[x.sceneId] && typeof x.turn?.reportId === 'string' &&
      typeof x.turn?.traceId === 'string' && typeof x.turn?.turnSpanId === 'string' &&
      x.endState?.settled === true && x.primaryRequestCount === 1 && x.sdkCount === 1 &&
      Array.isArray(x.terminalSignals) && x.terminalSignals.length === 1 &&
      x.terminalSignals[0] === 'success' && digest(x.rawSha256) && digest(x.otelSha256) &&
      valid(x.firstDomMs) && x.firstDomMs >= 0
    )
      add('B1.firstDom', dist([x.firstDomMs]), '/firstDomMs', {
        platform: 'win32', arch: 'x64', buildType: 'packaged',
        engine: x.turn.engine==='claude-code'?'claude':x.turn.engine, scenario: 'foreground-submit', scope: 'desktop-renderer',
        workloadId: 'fixed-local-reply',
      }, x.rawSha256);
  } else if (
    Array.isArray(x.attempts) &&
    Number.isInteger(x.count) &&
    x.attempts.some((a) => a && 'routeToFirstDomMs' in a)
  ) {
    adapter = 'history-route';
    x.attempts.forEach((a, i) => {
      if (!/^run\d+$/.test(a.name)) return;
      const m = {
        scenario: 'long-history-route',
        engine: 'shared',
        workloadId: 'rows-' + x.count,
        revision: x.revision,
        scope: 'desktop-renderer',
      };
      for (const key of [
        'routeToFirstDomMs',
        'responseToFirstDomMs',
        'rendererInvokeMs',
        'mainIpcMs',
        'readerMs',
      ])
        add(
          'F2.' + key,
          dist([a[key]]),
          '/attempts/' + i + '/' + key,
          m,
          digest(a.rawSha256) ? a.rawSha256 : sha,
          x.status === 'passed' &&
            a.status === 'passed' &&
            digest(a.rawSha256) &&
            digest(a.otelSha256),
        );
      for (const [field, id] of [
        ['read_wait_ms', 'readWait'],
        ['projection_ms', 'projection'],
        ['hydration_ms', 'hydration'],
        ['validation_ms', 'validation'],
      ]) {
        const attr = 'db.history.' + field;
        add(
          'F2.' + id,
          dist([a.readerAttributes?.[attr]]),
          '/attempts/' + i + '/readerAttributes/' + attr,
          m,
          digest(a.rawSha256) ? a.rawSha256 : sha,
          x.status === 'passed' && a.status === 'passed' && digest(a.otelSha256),
        );
      }
    });
  } else if (x.kind === 'cindy-synthetic-sqlite-history-benchmark' && x.schemaVersion === 1) {
    adapter = 'sqlite-page';
    for (const [key, cache] of [
      ['samples', x.cacheState],
      ['freshConnectionSamples', x.freshConnectionCacheState],
    ]) {
      const pages = (x[key] ?? []).map((s) => (key === 'samples' ? s : s.page));
      for (const field of ['pageMs', 'queryMs', 'decodeMs', 'resultSerializeMs'])
        add(
          'F2.' + field,
          dist(pages.map((s) => s?.[field])),
          '/' + key,
          {
            ...x.environment,
            engine: 'shared',
            scenario: 'sqlite-page',
            cacheState: cache,
            workloadId: x.integrity?.workloadDigest,
            scope: x.scope,
            runtimeVersion: x.environment?.sqlite,
          },
          sha,
          pages.length > 0 && pages.every((s) => valid(s?.[field])),
        );
    }
  } else if (
    Array.isArray(x.pairs) &&
    x.pairs.some((p) => p.rounds?.some((r) => Array.isArray(r.samples)))
  ) {
    adapter = 'desktop-stream';
    x.pairs.forEach((p, i) =>
      p.rounds.forEach((r, j) => {
        const q = r.quality ?? {},
          samples = r.samples ?? [],
          pointer = '/pairs/' + i + '/rounds/' + j + '/samples';
        const ok =
          r.passed === true &&
          q.partial === false &&
          q.coverage === 'complete' &&
          q.droppedEvents === 0 &&
          q.droppedSpans === 0 &&
          q.incompleteSpans === 0 &&
          q.domCommits === samples.length &&
          q.emittedDeltaEvents === q.sampledDeltaEvents;
        const m = {
          scenario: r.condition,
          cacheState: r.condition,
          engine: r.engine ?? x.engine ?? manifest.engine,
          workloadId: x.workload ? hash(x.workload) : manifest.workloadId,
          scope: 'desktop-renderer',
          mode: r.stop?.mode,
        };
        const run = r.stop?.reportId ? hash(r.stop.reportId) : sha;
        for (const [id, k] of [
          ['G2.oldestAge', 'oldestAgeMs'],
          ['G2.latestAge', 'latestAgeMs'],
        ]) {
          const values = samples
            .map((s) => s[k])
            .filter(valid)
            .sort((a, b) => a - b);
          if (!values.length) continue;
          const data = dist(values),
            at = (values.length - 1) * 0.95,
            lo = Math.floor(at);
          data.p95 = values[lo] + (values[Math.ceil(at)] - values[lo]) * (at - lo);
          add(id, data, pointer, m, run, ok && values.length === samples.length);
        }
        const elapsed = samples.at(-1)?.at - samples[0]?.at;
        if (elapsed > 0)
          add(
            'B2.cadence',
            dist([((samples.length - 1) * 1000) / elapsed], 'Hz'),
            pointer,
            m,
            run,
            ok,
          );
      }),
    );
  } else if (
    x.schema === 'cindy-native-session-growth' ||
    (x.kind === 'measured' && Array.isArray(x.turns) && 'nativeBefore' in x)
  ) {
    adapter = 'native-growth';
    const turns = x.turns ?? [],
      m = {
        engine: x.schema ? x.engine : 'pi',
        scenario: 'native-growth',
        workloadId: 'turns-' + turns.length,
        scope: 'native-file',
      };
    for (const [id, k] of [
      ['nativeBytes', 'afterBytes'],
      ['deltaBytes', 'deltaBytes'],
    ]) {
      const points = turns
        .filter((t) => Number.isInteger(t.turn) && valid(t[k]))
        .map((t) => [t.turn, t[k]]);
      if (points.length)
        add(
          'F4.' + id,
          { points },
          '/turns',
          m,
          sha,
          x.passed === true &&
            points.length === turns.length &&
            turns.every((t) => t.afterBytes - t.beforeBytes === t.deltaBytes),
        );
    }
  } else if (Array.isArray(x.snapshots) && Array.isArray(x.appendMs)) {
    adapter = 'sqlite-write';
    for (const key of ['append', 'encode'])
      add('F1.' + key, dist(x[key + 'Ms'] ?? []), '/' + key + 'Ms', {
        engine: 'shared',
        scenario: 'sqlite-write',
      });
    for (const k of ['databaseBytes', 'walBytes', 'shmBytes']) {
      const points = x.snapshots
        .filter((s) => Number.isInteger(s.committedEntries) && valid(s[k]))
        .map((s) => [s.committedEntries, s[k]]);
      if (points.length)
        add('F4.' + k, { points }, '/snapshots', { engine: 'shared', scenario: 'sqlite-write' });
    }
  } else if (
    x.schema === 'cindy-linux-process-resource-smoke-v2' ||
    x.schema === 'cindy-cross-platform-process-smoke-v1'
  ) {
    adapter = 'process-platform-smoke';
    const m = {
      engine: 'shared',
      scenario: 'isolated-node-functional',
      scope: 'process-sampler-validation',
    };
    if (x.observed) {
      const o = x.observed;
      if (
        o.identityHashA === o.identityHashB &&
        digest(o.identityHashA) &&
        x.independentCalculation?.matchesSource === true
      )
        add(
          'H2.probeCpu',
          dist([o.cpuPercentOneCore], 'percent'),
          '/observed/cpuPercentOneCore',
          { ...m, platform: o.platform, runtimeVersion: o.nodeVersion },
          sha,
          false,
        );
    } else {
      const values = (x.samples ?? [])
        .filter((s) => s.phase === 'running-second')
        .flatMap((s) => s.processes ?? [])
        .filter((p) => p.receipt === 'sampled')
        .map((p) => p.cpuPercentOneCore);
      add(
        'H2.probeCpu',
        dist(values, 'percent'),
        '/samples',
        { ...m, platform: x.platform, arch: x.arch },
        sha,
        false,
      );
    }
  } else if (x.blank?.samples && x.companion?.samples && x.runtimeVersion) {
    adapter = 'desktop-idle';
    for (const phase of ['blank', 'companion']) {
      let result;
      try {
        result = summarizeIdlePhase(x[phase]);
      } catch {
        continue;
      }
      for (const role of ['main', 'renderer'])
        add(
          'H1.' + role,
          dist([result.processes[role].cpuCorePercent], 'percent'),
          '/' + phase + '/samples',
          {
            engine: 'shared',
            scenario: phase + '-idle',
            runtimeVersion: x.runtimeVersion,
            scope: 'offscreen-idle',
          },
        );
    }
  } else if (x.scope === H5_SCOPE && x.schemaVersion === 1) {
    adapter = 'tool-output-memory';
    const r = summarizeToolOutputRun(x);
    for (const role of ['main', 'renderer', 'tool-host'])
      for (const metric of ['peak', 'recovery'])
        add(
          'H5.' + metric,
          dist([r.processes?.[role]?.[metric + 'MiB']], 'MiB'),
          '/samples',
          {
            engine: 'shared',
            scenario: role + '-working-set',
            workloadId: 'bytes-' + x.bytes,
            scope: x.scope,
          },
          sha,
          r.eligible,
        );
  } else if (x.kind === 'cindy-isolated-sqlite-disk-io-probe' && x.schemaVersion === 1) {
    adapter = 'sqlite-logical-io';
    for (const k of ['readTransferBytes', 'writeTransferBytes'])
      add(
        'H6.logical',
        dist([x.processIo?.windowsLogicalBytes?.[k]], 'B'),
        '/processIo/windowsLogicalBytes/' + k,
        {
          ...x.environment,
          engine: 'shared',
          scenario: k,
          scope: x.scope,
          workloadId: hash(x.workload),
        },
      );
  } else if (x.scope === 'production-chatinput-headless-fixture' && x.schemaVersion === 1) {
    adapter = 'headless-input';
    add(
      'G4.input',
      dist((x.measurements ?? []).map((s) => s.keydownToMutationMs)),
      '/measurements',
      {
        engine: 'shared',
        scenario: 'trusted-keydown',
        scope: x.scope,
        workloadId: hash([x.inputCount, x.targetDelayMs]),
      },
      sha,
      x.partial === false,
    );
  } else if (x.agent && Array.isArray(x.measurements) && 'discoveryRequests' in x) {
    adapter = 'provider-directory';
    x.measurements.forEach((s, i) => {
      if (s.stage === 'provider_directory' && s.valid === true)
        add(
          'A4.catalog',
          dist([s.validResponseMs]),
          '/measurements/' + i + '/validResponseMs',
          {
            engine: x.agent === 'claude-code' ? 'claude' : x.agent,
            scenario: 'provider-directory',
            cacheState: s.condition,
            scope: 'settings-fixture',
          },
          sha,
          x.passed === true,
        );
    });
  } else if (
    x.kind === 'measured' &&
    Number.isSafeInteger(x.sourceRows) && x.sourceRows > 0 &&
    x.sourceUnchanged === true &&
    x.childSessionIdsValid === true &&
    x.childMessageRows === x.sourceRows &&
    valid(x.sdkForkMs) && valid(x.childReadMs)
  ) {
    adapter = 'claude-native-clone';
    const m = { engine: 'claude', scenario: 'native-clone', scope: 'isolated-native',
      workloadId: 'rows-' + x.sourceRows };
    add('F3.call', dist([x.sdkForkMs]), '/sdkForkMs', m, sha, true);
    add('F3.firstRead', dist([x.childReadMs]), '/childReadMs', m, sha, true);
  } else if (
    x.kind === 'measured' &&
    Number.isSafeInteger(x.sourceRows) && x.sourceRows > 0 &&
    x.sourceUnchanged === true &&
    x.childRows === x.sourceRows && x.childBytes === x.sourceBytes &&
    valid(x.forkTxMs) && valid(x.firstChildQueryMs)
  ) {
    adapter = 'desktop-native-clone';
    const m = { engine: 'shared', scenario: 'native-clone', scope: 'isolated-desktop-db',
      workloadId: 'rows-' + x.sourceRows };
    add('F3.call', dist([x.forkTxMs]), '/forkTxMs', m, sha, true);
    add('F3.firstRead', dist([x.firstChildQueryMs]), '/firstChildQueryMs', m, sha, true);
  } else if (
    x.kind === 'measured' &&
    (x.schema === 'cindy-codex-fork-sample' || 'childHistoryValid' in x)
  ) {
    adapter = 'native-clone';
    const m = {
      engine: x.schema ? 'codex' : 'pi',
      scenario: 'native-clone',
      workloadId: 'rows-' + x.sourceRows,
      scope: 'isolated-native',
    };
    for (const [k, id] of [
      ['forkCallMs', 'F3.call'],
      ['childReadMs', 'F3.firstRead'],
    ])
      add(id, dist([x[k]]), '/' + k, m, sha, (x.passed ?? x.childHistoryValid) === true);
  } else if (x.calls && valid(x.toolBytes) && valid(x.restoreMs) && (Number(x.index) > 0 || diagnostic)) {
    adapter = 'pi-next-turn';
    add(
      'D5.restore',
      dist([x.restoreMs]),
      '/restoreMs',
      {
        engine: 'pi',
        scenario: 'next-turn',
        scope: 'isolated-sdk',
        workloadId: 'bytes-' + x.toolBytes,
      },
      sha,
      x.terminal === 'accepted-by-fixture',
    );
  } else if (Array.isArray(x.phases) && x.phases.some((s) => s.name === 'reattached_state')) {
    adapter = 'ssh-reattach';
    const i = x.phases.findIndex((s) => s.name === 'reattached_state');
    add(
      'I3.recover',
      dist([x.phases[i].reconnectElapsedMs]),
      '/phases/' + i + '/reconnectElapsedMs',
      { engine: 'pi', scenario: 'injected-delay-reattach', scope: 'ssh-fixture' },
      sha,
      false,
    );
  } else if (x.schema === 'cindy-engine-resource-concurrency') {
    adapter = 'engine-concurrency';
    const m = {
        engine: x.engine,
        scenario: 'local-gateway',
        scope: 'isolated-engine',
        workloadId: hash([x.sessionsPlanned, x.faultSession]),
      },
      ok = x.passed === true;
    add(
      'I4.session',
      dist((x.sessions ?? []).map((s) => s.sendToTerminalMs)),
      '/sessions',
      m,
      sha,
      ok,
    );
    add(
      'H7.request',
      dist(
        (x.requests ?? []).map((s) => s.requestBytes),
        'B',
      ),
      '/requests',
      m,
      sha,
      ok,
    );
    // Retain per-PID cumulative CPU; never subtract observations across process identities.
    const procs = (x.resourceSamples ?? [])
      .flatMap((s) => s.processes ?? [])
      .filter(
        (p) =>
          p.receipt === 'sampled' &&
          p.role === 'driver-node-host' &&
          Number.isSafeInteger(p.pid) &&
          p.createdAt,
      );
    if (
      procs.length &&
      procs.every((p) => p.pid === procs[0].pid && p.createdAt === procs[0].createdAt)
    )
      add(
        'H2.driverCpu',
        dist(
          procs.map((p) => p.cpuSeconds),
          's',
        ),
        '/resourceSamples',
        m,
        sha,
        ok,
      );
  } else if (x.scope === 'full-desktop-isolated-mock-hidden' && x.schemaVersion === 1) {
    adapter = 'desktop-startup';
    const c = x.conditions ?? {},
      m = {
        ...c,
        engine: 'shared',
        scenario: 'desktop-startup',
        workloadId: hash([x.profile, c.region, c.mock, c.isolated, c.hiddenRequested]),
        scope: x.scope,
        cacheState: hash([x.profile, c.osCache]),
        runtimeVersion: c.electronVersion,
        dirtyFingerprint: c.sourceFingerprint,
        mode: 'hidden-mock',
      };
    add(
      'A1.editable',
      dist([x.metrics?.processToComposerEditableDomMs]),
      '/metrics/processToComposerEditableDomMs',
      m,
      sha,
      x.eligible === true,
    );
    for (const [phase, id] of [
      ['plugin-first-async-scan', 'A2.scan'],
      ['mcp-local-http-bridge-listen', 'A3.listen'],
    ]) {
      const s = x.phases?.[phase];
      if (s?.status === 'ok')
        add(
          id,
          dist([s.durationMs]),
          '/phases/' + phase + '/durationMs',
          m,
          sha,
          x.eligible === true,
        );
    }
  } else if (x.kind === 'cindy-pi-mcp-cold-parallel-benchmark' && x.schemaVersion === 1) {
    adapter = 'pi-mcp';
    for (const [i, s] of (x.samples ?? []).entries()) {
      if (s.kind !== 'measured') continue;
      const m = {
        ...x.environment,
        engine: 'pi',
        scope: x.scope,
        runtimeVersion: x.environment?.node,
        workloadId: hash(x.workload),
        mode: 'fixture',
      };
      for (const [key, id] of [
        ['initializeAndListMs', 'A3.initializeList'],
        ['coldToFirstToolMs', 'D2.coldCall'],
        ['warmToolMs', 'D1.rpc'],
        ['serialMs', 'D4.wall'],
        ['parallelMs', 'D4.wall'],
      ])
        add(
          id,
          dist([s[key]]),
          '/samples/' + i + '/' + key,
          { ...m, scenario: key },
          hash([sha, i]),
          false,
        );
    }
  } else if (
    Array.isArray(x.totalSpans) &&
    x.countInputs &&
    valid(x.inputBytes) &&
    (Number(x.index) > 0 || diagnostic)
  ) {
    adapter = 'pi-sdk-preparation';
    const m = {
        engine: 'pi',
        scope: 'isolated-sdk',
        scenario: 'pi-sdk-preparation',
        workloadId: 'bytes-' + x.inputBytes,
      },
      ok = x.terminal === 'accepted-by-fixture';
    for (const [k, id] of [
      ['buildSessionContextMs', 'C1.restore'],
      ['convertToLlmMs', 'C1.projection'],
    ])
      add(id, dist([x[k]]), '/' + k, m, sha, ok);
    for (const fn of ['cindy', 'pi'])
      add(
        'C3.estimate',
        dist([x.counters?.[fn]?.elapsedMs]),
        '/counters/' + fn + '/elapsedMs',
        { ...m, scenario: fn + '-estimate' },
        sha,
        ok,
      );
    const i = x.totalSpans.findIndex(
      (s) => s.name === 'context_restore_to_payload_ready' && s.requestId === x.id,
    );
    if (i >= 0)
      add(
        'C4.payload',
        dist([x.totalSpans[i].elapsedMs]),
        '/totalSpans/' + i + '/elapsedMs',
        m,
        sha,
        ok,
      );
  } else if (Array.isArray(x.encoderCalls) && x.encoderScope && (Number(x.index) > 0 || diagnostic)) {
    adapter = 'pi-sdk-encoding';
    if (x.encoderCalls.length === 1)
      add(
        'D3.encode',
        dist([x.encoderCalls[0].elapsedMs]),
        '/encoderCalls/0/elapsedMs',
        {
          engine: 'pi',
          scope: 'isolated-sdk',
          scenario: 'tool-result-json',
          workloadId: 'bytes-' + x.toolBytes,
        },
        sha,
        x.terminal === 'append-and-read-verified' && x.capturedNonTargetCalls === 0,
      );
  } else if (
    (x.kind === 'formal' || compactDiagnostic) &&
    x.meta?.piVersion &&
    x.samples?.some((s) => Array.isArray(s.compactions))
  ) {
    adapter = 'pi-compaction';
    x.samples.forEach((s, i) => {
      if ((compactDiagnostic ? s.role !== 'diagnostic' || s.index !== 0 : s.role !== 'measured') || !Array.isArray(s.compactions)) return;
      if (compactDiagnostic && !s.compactions.every(c=>Number.isFinite(c.startReceiptMs) && Number.isFinite(c.endReceiptMs) && c.endReceiptMs >= c.startReceiptMs && Number.isFinite(c.receiptMs) && Math.abs(c.endReceiptMs-c.startReceiptMs-c.receiptMs)<1e-6)) return;
      const points = piSuccessCycle(s, compactDiagnostic);
      if (
        points &&
        x.samples.filter((peer) => peer.role === s.role && peer.index === s.index).length === 1
      )
        add(
          'E4.cycle',
          { points },
          '/samples/' + i + '/compactions',
          {
            ...x.meta,
            engine: 'pi',
            scope: 'isolated-pi',
            scenario: 'controlled-compaction-sequence',
            workloadId: x.meta.probeSha256,
          },
          hash([sha, i]),
          false,
        );
      for (const outcome of ['success', 'fail', 'cancel', 'failed', 'error', 'aborted']) {
        const cs = s.compactions.filter((c) => c?.outcome === outcome),
          m = {
            ...x.meta,
            engine: 'pi',
            scope: 'isolated-pi',
            scenario: outcome,
            workloadId: x.meta.probeSha256,
            runtimeVersion: x.meta.piVersion,
          };
        add(
          'E1.compact',
          dist(cs.map((c) => c.receiptMs)),
          '/samples/' + i + '/compactions',
          m,
          hash([sha, i]),
          false,
        );
        const requests = cs
          .flatMap((c) => c.summaryRequests ?? [])
          .filter((r) => r.isSummary === true);
        add(
          'E2.server',
          dist(requests.map((r) => r.serverReceiveToFinishMs)),
          '/samples/' + i + '/compactions',
          m,
          hash([sha, i]),
          false,
        );
      }
    });
  } else if (Array.isArray(x.resourceSpans)) {
    adapter = 'otel-history-spans';
    x.resourceSpans.forEach((resource, i) =>
      (resource.scopeSpans ?? []).forEach((scope, j) => {
        for (const [name, id] of [
          ['db.history.page', 'F2.readerMs'],
          ['local-db:messages:view', 'F2.mainIpcMs'],
        ]) {
          const spans = (scope.spans ?? []).filter((s) => s.name === name);
          const values = spans.flatMap((s) => {
            if (
              ![s.startTimeUnixNano, s.endTimeUnixNano].every(
                (v) => typeof v === 'string' && /^\d{1,22}$/.test(v),
              )
            )
              return [];
            const ns = BigInt(s.endTimeUnixNano) - BigInt(s.startTimeUnixNano);
            return ns >= 0n ? [Number(ns) / 1e6] : [];
          });
          add(
            id,
            dist(values),
            '/resourceSpans/' + i + '/scopeSpans/' + j + '/spans',
            { engine: 'shared', scenario: 'otel-history', mode: 'otlp' },
            sha,
            false,
          );
        }
      }),
    );
  } else if (x.kind === 'cindy-markdown-render-benchmark' && x.schemaVersion === 1) {
    adapter = 'markdown-render';
    (x.samples ?? []).forEach((s, i) =>
      add(
        'G3.ready',
        dist([s.readyMutationMs]),
        '/samples/' + i + '/readyMutationMs',
        {
          engine: 'shared',
          scenario: 'markdown-render',
          workloadId: hash([s.kind, s.count, s.sourceBytes]),
          mode: x.mode,
        },
        hash([sha, s.sample]),
        x.status === 'passed',
      ),
    );
  } else if (Array.isArray(x.files) || (x.files && typeof x.files === 'object')) {
    if (Array.isArray(x.rows) && x.rows.some((r) => 'domMs' in r && 'intended' in r)) {
      adapter = 'desktop-live-turn';
      x.rows.forEach((r, i) =>
        add(
          'B1.firstDom',
          dist([r.domMs]),
          '/rows/' + i + '/domMs',
          {
            engine: r.engine === 'claude-code' ? 'claude' : r.engine,
            scenario: 'foreground-submit',
            workloadId: r.intended,
          },
          hash(r.reportId ?? sha),
          r.partial === false && r.terminal === 'success',
        ),
      );
    }
  } else if (x.reconcilerSha256 && Array.isArray(x.rows)) {
    adapter = 'turn-terminal';
    x.rows.forEach((r, i) => {
      if (!r.hostStages) return;
      const spans = Object.values(r.hostStages)
        .flat()
        .filter(
          (s) =>
            valid(s?.startFromTurnMs) &&
            valid(s?.endFromTurnMs) &&
            s.endFromTurnMs >= s.startFromTurnMs,
        )
        .sort((a, b) => a.startFromTurnMs - b.startFromTurnMs);
      let end = -Infinity,
        total = 0;
      for (const s of spans) {
        total += Math.max(0, s.endFromTurnMs - Math.max(end, s.startFromTurnMs));
        end = Math.max(end, s.endFromTurnMs);
      }
      if (spans.length)
        add(
          'B4.union',
          dist([total]),
          '/rows/' + i + '/hostStages',
          { engine: r.engine, scenario: r.terminal, scope: 'observed-host-stages' },
          hash(r.reportId ?? sha),
          false,
        );
    });
    x.rows.forEach((r, i) =>
      add(
        'B3.turnTerminal',
        dist([r.turnToTerminalMs]),
        '/rows/' + i + '/turnToTerminalMs',
        { engine: r.engine, scenario: r.terminal, scope: 'task-turn' },
        hash(r.reportId ?? sha),
        digest(x.reconcilerSha256) && !!r.turnSpanId,
      ),
    );
  } else if (x.kind === 'cindy-resource-stability-report' && x.version === 1) {
    adapter = 'resource-short-cycles';
    const cycles = x.cycles ?? [], samples = x.samples ?? [];
    const complete = x.outcome === 'completed' &&
      Number.isSafeInteger(x.cyclesPlanned) && x.cyclesPlanned > 0 &&
      cycles.length === x.cyclesPlanned &&
      cycles.every((c, i) => c.index === i + 1 && c.status === 'completed' &&
        valid(c.durationMs) && c.durationMs >= 0);
    const m = { engine: 'shared', scenario: 'resource-short-cycles',
      scope: x.scope, workloadId: 'turns-' + x.cyclesPlanned };
    if (complete)
      add('I1.cycle', { points: cycles.map((c) => [c.index, c.durationMs]) }, '/cycles', m, sha, true);
    for (const role of ['main', 'renderer']) {
      const observations = samples.map((s) => ({ at: s.atEpochMs,
        process: (s.processes ?? []).filter((p) => p.role === role) }));
      if (!complete || observations.length < 2 || observations.some((o) => o.process.length !== 1 ||
        !Number.isSafeInteger(o.process[0].pid) || !valid(o.process[0].createdAt) ||
        !valid(o.process[0].workingSetKB) || !valid(o.process[0].cpuSeconds) || !valid(o.at)))
        continue;
      const first = observations[0].process[0];
      if (!observations.every((o) => o.process[0].pid === first.pid &&
        o.process[0].createdAt === first.createdAt)) continue;
      add('H3.' + role,
        dist(observations.map((o) => o.process[0].workingSetKB / 1024), 'MiB'),
        '/samples', m, sha, true);
      const cpu = [];
      for (let i = 1; i < observations.length; i++) {
        const previous = observations[i - 1], current = observations[i];
        const wall = current.at - previous.at;
        const used = current.process[0].cpuSeconds - previous.process[0].cpuSeconds;
        if (wall <= 0 || used < 0) { cpu.length = 0; break; }
        cpu.push(100000 * used / wall);
      }
      if (cpu.length === observations.length - 1)
        add('H2.' + role, dist(cpu, 'percent'), '/samples', m, sha, true);
    }
  } else if (x.schema === 'cindy-resource-soak') {
    adapter = 'resource-soak';
    const m = { engine: 'shared', scenario: 'resource-soak' },
      d = x.operationDenominator ?? {};
    const ok =
      ['failed', 'timeout', 'completed', 'attempted'].every(
        (k) => Number.isSafeInteger(d[k]) && d[k] >= 0,
      ) && d.completed + d.failed + d.timeout === d.attempted;
    if (ok)
      for (const k of ['failed', 'timeout'])
        add(
          'I2.' + k,
          {
            numerator: d[k],
            denominator: d.attempted,
            rate: d.attempted ? (100 * d[k]) / d.attempted : null,
          },
          '/operationDenominator',
          m,
          sha,
          x.status === 'completed',
        );
    const points = (x.cycles ?? [])
      .filter((c) => valid(c.index) && valid(c.durationMs))
      .map((c) => [c.index, c.durationMs]);
    if (points.length) add('I1.cycle', { points }, '/cycles', m, sha, x.status === 'completed');
  } else if (
    x.kind === 'cindy-performance-summary' ||
    (x.version === 1 && (Array.isArray(x.events) || x.headless === true))
  ) {
    adapter = 'performance-summary-v1';
    if (x.kind === 'cindy-performance-summary' && x.schemaVersion !== 1)
      return { adapter: 'unsupported-version', rows };
    const m = {
      ...Object.fromEntries(
        [
          'scenario',
          'workloadId',
          'scope',
          'cacheState',
          'platform',
          'arch',
          'runtimeVersion',
          'hardwareId',
          'revision',
        ].map((k) => [k, 'unrecorded']),
      ),
      viewport: null,
      ...Object.fromEntries(Object.entries(manifest).filter(([, value]) => value != null)),
    };
    for (const k of ['scope', 'platform', 'arch']) if (x[k]) m[k] = x[k];
    const analyzerManifest = { ...m };
    if (analyzerManifest.dirtyFingerprint === 'clean') delete analyzerManifest.dirtyFingerprint;
    const summary =
      x.kind === 'cindy-performance-summary'
        ? x
        : (x.headless ? summarizeHeadlessReport : summarizeReport)(x, analyzerManifest, {
            sha256: sha,
          });
    if (summary.schemaVersion !== 1) return { adapter: 'unsupported-version', rows };
    const meta = {
      ...summary.manifest,
      workloadProtocol: summary.manifest?.workloadId ?? manifest.workloadId,
      engine: summary.manifest?.engine ?? manifest.engine ?? 'shared',
      mode: summary.source?.mode,
    };
    const fields = {
      'headless.heapMiB': 'H3.heap',
      'headless.heapGrowthMiB': 'H4.heapGrowth',
      'ipc.local-db:messages:view.durationMs': 'F2.mainIpcMs',
    };
    if (meta.scenario === 'long-scroll') {
      fields['headless.operationMs'] = 'G1.operation';
      fields['headless.frameIntervalMs'] = 'G1.frame';
    }
    for (const p of PROCESS_TYPES) {
      fields['memory.' + p + '.MiB'] = 'H3.' + p;
      fields['memory.' + p + '.pidGrowthMiB'] = 'H4.' + p;
      if (/idle/i.test(meta.scenario)) fields['cpu.' + p + '.percent'] = 'H1.' + p;
      else if (
        manifest.activity === 'active' ||
        ['long-scroll', 'component-mount', 'stream-deltas', 'mount-cycles'].includes(meta.scenario)
      )
        fields['cpu.' + p + '.percent'] = 'H2.' + p;
    }
    for (const [key, id] of Object.entries(fields)) {
      const v = summary.metrics?.[key];
      if (/^H[1-4]\.other$/.test(id) && summary.otherRoleDefinitionVersion !== 2) continue;
      if (
        !v ||
        v.unavailable ||
        v.unit !== definitions.get(id).unit ||
        !Number.isSafeInteger(v.count) ||
        v.count < 1 ||
        ![v.median, v.p95, v.max].every(valid) ||
        v.median > v.p95 ||
        v.p95 > v.max
      )
        continue;
      add(
        id,
        { count: v.count, median: v.median, p95: v.p95, max: v.max },
        x === summary
          ? '/metrics/' + key
          : key.startsWith('ipc.')
            ? '/events'
            : x.headless
              ? ({
                  'headless.operationMs': '/operationDurationsMs',
                  'headless.frameIntervalMs': '/frameIntervalsMs',
                }[key] ?? '/heapSamples')
              : '/samples',
        meta,
        digest(summary.source?.sha256) ? summary.source.sha256 : sha,
        summary.quality?.eligible === true &&
          summary.quality?.reasons?.length === 0 &&
          digest(summary.source?.sha256),
      );
    }
  }
  let sourceAdapter = adapter;
  if (proof) {
    adapter = 'baseline-diagnostic';
    const previous = rows.length;
    projectScoped(x, sha, add, dist, proof);
    if(rows.length>previous && previous===0) sourceAdapter=adapter;
  }
  for (const [name, project] of receiptAdapters) {
    adapter = name;
    if (project(x, sha, add, diagnostic, proof) && sourceAdapter === 'unknown') sourceAdapter = name;
  }
  const count = rows.length;
  adapter = 'wait-stages';
  projectWaitStages(x, sha, proof, add, dist, hash);
  if (rows.length > count && sourceAdapter === 'unknown') sourceAdapter = adapter;
  return { adapter: sourceAdapter, rows };
}

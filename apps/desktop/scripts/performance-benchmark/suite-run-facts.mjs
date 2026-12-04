import { createHash } from 'node:crypto';
import { createReadStream } from 'node:fs';
import { createInterface } from 'node:readline';
import { readDeliveries } from './suite-deliveries.mjs';
import { readFile, realpath, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { pathToFileURL } from 'node:url';
import {
  inventoryRun,
  reconcile,
  indexIdentities,
  identity,
  derived,
} from './suite-facts-audit.mjs';

const slash = (s) => s.split(path.sep).join('/');
const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
const parse = (bytes) => JSON.parse(bytes.toString('utf8').replace(/^\uFEFF/, ''));
const within = (root, file) => {
  const rel = path.relative(root, file);
  return rel !== '..' && !rel.startsWith('..' + path.sep) && !path.isAbsolute(rel);
};
const fields = (data, keys) => Object.fromEntries(keys.map((k) => [k, data?.[k] ?? null]));

async function deliveryOwners(handoff, state, raw, out) {
  const owners = new Map(), calls = new Map(handoff.calls.map(c => [c.callId,c]));
  const group = digest(state.runId);
  // Cross-scene ownership is only established from registered, contained receipts.
  // Keep the producer's sceneId unchanged; a logical binding is a separate fact.
  async function receipt(call, name) {
    if(call.runId!==state.runId || call.registration!=='closed' || call.issues?.length)throw Error('Invalid registration');
    const artifacts=call.artifacts.filter(a=>a.name===name);
    if(artifacts.length!==1)throw Error('Missing unique receipt');
    const a=artifacts[0], file=path.resolve(out,a.file);
    const expected=path.join(raw,'delivery-calls',group,call.callId,'files',name);
    if(a.status!=='registered'||file!==expected||await realpath(file)!==expected)throw Error('Unregistered receipt path');
    const bytes=await readFile(file);
    if(digest(bytes)!==a.sha256||a.sha256!==a.expectedSha256)throw Error('Changed receipt');
    return parse(bytes);
  }
  function journalOwner(launch) {
    const seen=new Set();let current=launch;
    while(current&&!seen.has(current.callId)) {
      seen.add(current.callId);
      if(current.runId!==state.runId||current.registration!=='closed'||current.issues?.length||current.sceneId!==launch.sceneId)return null;
      const roots=state.scenarios.filter(s=>s.id===current.sceneId&&s.deliveryCalls?.includes(current.callId));
      if(roots.length===1)return roots[0].id;
      current=calls.get(current.parentId);
    }
    return null;
  }
  for(const call of handoff.calls) {
    if(state.scenarios.some(s=>s.id===call.sceneId)){owners.set(call.callId,{sceneId:call.sceneId});continue;}
    if(call.kind!=='runtime-freeze')continue;
    try {
      const origin=await receipt(call,'collection-origin.json');
      if(origin.runId!==state.runId||origin.scenarioId!==call.sceneId||origin.registrationCallId!==call.callId)continue;
      const launch=calls.get(origin.launchCallId);if(!launch)continue;
      const logicalSceneId=journalOwner(launch);if(!logicalSceneId)continue;
      const requestNames=['collection-request.json','collection-window-request.json'].filter(name=>launch.artifacts.some(a=>a.name===name));
      if(requestNames.length!==1)continue;
      const request=await receipt(launch,requestNames[0]), exported=await receipt(call,'collection/export-manifest.json');
      if(request.launchCallId!==launch.callId||request.required!==true||request.runId!==state.runId||request.scenarioId!==call.sceneId||
        typeof request.buildId!=='string'||!request.buildId||exported.schemaVersion!=='collection-export-v1'||
        exported.runId!==state.runId||exported.scenarioId!==call.sceneId||exported.buildId!==request.buildId)continue;
      owners.set(call.callId,{sceneId:logicalSceneId,binding:{kind:'registered-runtime-launch',launchCallId:launch.callId,logicalSceneId,
        producerSceneId:call.sceneId,buildId:request.buildId}});
    } catch { /* A missing, changed or foreign receipt cannot establish ownership. */ }
  }
  return owners;
}

function attemptFacts(data) {
  const result = data.result ?? {};
  const facts = {
    attempt: data.attemptId ?? data.attempt ?? result.attempt ?? null,
    sessionId: data.route?.sessionId ?? data.sid ?? data.sessionId ?? data.sdkSessionId ?? null,
    reportId: data.reportId ?? null,
    engine: data.engine ?? result.engine ?? data.observation?.engine ?? null,
    routeModel: data.route?.model ?? null,
    observedModel: data.observedModel ?? null,
    startedUtc: data.startedUtc ?? null,
    terminalAt: result.terminalAt ?? data.terminalAtMs ?? null,
    clickAt: result.click ?? data.observation?.start ?? null,
    clock: typeof data.clock === 'string' ? data.clock : null,
    requestId: data.requestId ?? null,
    requestWindow: data.windowAttemptId ?? null,
    requestStatus:
      data.kind === 'cindy-native-reconstruction-v1' ? null :
        typeof data.status === 'number' || typeof data.status === 'string' ? data.status : null,
    upstreamMatches: data.route?.upstreamMatches ?? null,
    intended: data.intended ?? data.mode ?? null,
    stopIssued: data.stop?.issued ?? (Number.isFinite(data.stopAt) ? true : null),
    stopSessionMatches: data.stop?.sessionMatches ?? null,
    stopRequestedAt: data.stop?.requestedAt ?? data.stopAt ?? null,
    stopReturnedAt: data.stop?.returnedAt ?? null,
    productTerminal:
      data.productTerminal ??
      data.terminal ??
      (result.signals?.length === 1 ? result.signals[0] : null),
    ...fields(data.bound, [
      'outcome',
      'traceId',
      'spanId',
      'intervalMs',
      'submitToProductTerminalMs',
    ]),
  };
  return Object.fromEntries(
    Object.entries(facts).map(([k, v]) => [
      k,
      k === 'intervalMs'
        ? Array.isArray(v) && v.length === 2 && v.every(Number.isFinite)
          ? v
          : null
        : ['string', 'number', 'boolean'].includes(typeof v)
          ? v
          : null,
    ]),
  );
}

export async function buildFacts({ state, manifest, raw, out, deliveryOnly=false, registry, receiptWorkers=1 }) {
  raw = await realpath(raw);
  const runId = state.runId;
  if (!runId || runId !== (manifest.selection?.runId ?? manifest.runId))
    throw Error('Run journal and manifest identities differ');
  const inventory = deliveryOnly ? {files:[],derivedFiles:[],skipped:[],issues:[],plan:null} : await inventoryRun(raw, state, manifest);
  const handoff = registry ?? await readDeliveries(raw,runId,out,{workers:receiptWorkers});
  const owners = await deliveryOwners(handoff,state,raw,out);
  inventory.issues.push(...handoff.issues);
  for(const c of handoff.calls) if(!owners.has(c.callId))
    inventory.issues.push({kind:'unbound-delivery-call',scene:c.sceneId,callId:c.callId});
  const issues = inventory.issues,
    expected = [],
    expectedFiles = new Set(),
    expectedAttempts = new Set();
  const relative = (f) => slash(path.relative(out, path.resolve(raw, f)));
  const sourceChecks = [];
  const plan = inventory.plan?.scenes ?? manifest.selection?.scenarios ?? [];
  for (const s of plan) {
    const journal = state.scenarios.find((j) => j.id === s.id);
    if (!journal) issues.push({ kind: 'planned-scene-not-in-journal', scene: s.id });
    if (journal?.executed)
      for (const name of s.receipts ?? []) {
        if (
          typeof name === 'string' &&
          !inventory.files.includes(s.id + '/' + name) &&
          !inventory.derivedFiles.includes(s.id + '/' + name)
        )
          issues.push({ kind: 'planned-receipt-not-seen', scene: s.id, file: name });
      }
    if (journal && s.sampling) {
      const names = [
        ...(s.sampling.warmup === 1 ? ['warmup'] : []),
        ...Array.from({ length: s.sampling.measured ?? 0 }, (_, i) => 'r' + (i + 1)),
      ];
      for (const name of names)
        if (!journal.windows?.some((w) => w.sampleName === name))
          issues.push({ kind: 'planned-window-not-in-journal', scene: s.id, window: name });
    }
  }
  for (const s of manifest.sources) {
    if (s.runId !== runId || !state.scenarios.some((j) => j.id === s.sceneId))
      issues.push({
        kind: 'unbound-manifest-source',
        scene: s.sceneId,
        owner: s.runId,
        file: s.file,
      });
  }
  const evidence = [],
    cache = new Map();
  async function source(name, expected) {
    const file = path.resolve(raw, name.replaceAll('\\', '/'));
    const key = JSON.stringify([file, expected ?? null]);
    if (cache.has(key)) return cache.get(key);
    const entry = {
      file: null,
      pointer: '',
      expectedSha256: expected ?? null,
      sha256: null,
      status: 'missing',
    };
    let data;
    if (within(raw, file)) {
      entry.file = slash(path.relative(out, file));
      try {
        if (!within(raw, await realpath(file))) throw Error('outside');
        let bytes;
        if (/\.(jsonl|ndjson|csv)$/i.test(file)) {
          const hash=createHash('sha256');
          for await (const chunk of createReadStream(file)) hash.update(chunk);
          entry.sha256=hash.digest('hex');
        } else { bytes=await readFile(file);entry.sha256=digest(bytes); }
        entry.status =
          expected && expected !== entry.sha256
            ? 'hash-mismatch'
            : expected
              ? 'verified'
              : 'hashed';
        if (entry.status !== 'hash-mismatch') {
          if (file.endsWith('.json')) data = parse(bytes);
          if (/\.(jsonl|ndjson)$/i.test(file)) {
            let records=0;
            const input=createReadStream(file),lines=createInterface({input,crlfDelay:Infinity});
            try {for await (const line of lines) if (line.trim()) {JSON.parse(line.replace(/^\uFEFF/,''));records++;}}
            finally {lines.close();input.destroy();}
            entry.contentProcessing={status:'full-jsonl-parse',records};
          }
          if(file.endsWith('.csv'))entry.contentProcessing={status:'pending-structured-survey',missingReason:'CSV content is processed by performance_survey.py; hash alone is not content review'};
        }
      } catch (e) {
        entry.status = e.code === 'ENOENT' ? 'missing' : 'unreadable';
      }
    } else entry.status = 'outside-run';
    const ref = { index: evidence.length, data };
    evidence.push(entry);
    cache.set(key, ref);
    return ref;
  }

  const scenarios = [];
  for (const scope of manifest.selection?.scenarios ?? []) {
    const slot = state.scenarios.find((s) => s.id === scope.id);
    if (!slot || slot.status !== scope.status)
      issues.push({
        kind: 'manifest-journal-scope-conflict',
        scene: scope.id,
        manifest: scope.status,
        journal: slot?.status ?? null,
      });
  }
  for (const [i, slot] of state.scenarios.entries()) {
    const scene = {
      id: slot.id,
      status: slot.status,
      verdict:slot.verdict??null,reason:slot.reason??slot.verdictReason??null,
      scope: slot.scope ?? slot.title ?? null,
      executed: slot.executed ?? null,
      metrics: slot.metrics ?? [],
      pointer: deliveryOnly ? null : '/scenarios/' + i,
      deliveries: handoff.calls.filter(c=>owners.get(c.callId)?.sceneId===slot.id)
        .map(c=>owners.get(c.callId).binding?{...c,logicalBinding:owners.get(c.callId).binding}:c),
      sources: [],
      attempts: [],
      windows: [],
    };
    const seen = new Map();
    for(const id of slot.deliveryCalls??[]) if(!scene.deliveries.some(c=>c.callId===id))
      issues.push({kind:'missing-delivery-call',scene:slot.id,callId:id});
    for(const c of scene.deliveries) {
      if(c.registration!=='closed')issues.push({kind:'unfinished-delivery-registration',scene:slot.id,callId:c.callId});
      for(const a of c.artifacts) if(['missing','hash-mismatch'].includes(a.status))
        issues.push({kind:'delivery-'+a.status,scene:slot.id,callId:c.callId,file:a.name});
    }
    expected.push(identity('scenario', slot.id, slot.status));
    scene.expectedEnvironment = plan.find((p) => p.id === slot.id)?.scope ?? scene.scope;
    scene.declaredDependencies = plan.find((p) => p.id === slot.id)?.dependencies ?? [];
    async function record(item, refs, window = null) {
      expectedFiles.add(identity('file', slot.id, relative(item.file)));
      const ref = await source(item.file, item.sha256);
      if (!refs.includes(ref.index)) refs.push(ref.index);
      const d = ref.data;
      if (!d || derived.test(path.basename(item.file))) return;
      const add = (obj, pointer, kind = 'operation') => {
        const facts = attemptFacts(obj);
        const key =
          typeof facts.attempt === 'string'
            ? facts.attempt
            : evidence[ref.index].file + '#' + pointer;
        const k = identity('attempt', slot.id, window, kind, key);
        expectedAttempts.add(k);
        const loc = { source: ref.index, pointer };
        let a = seen.get(k);
        if (!a) {
          a = {
            ...loc,
            window,
            attemptKey: key,
            kind,
            ...facts,
            locations: [loc],
            stages: { ui: [], engine: [], terminal: [] },
          };
          scene.attempts.push(a);
          seen.set(k, a);
        } else {
          if (!a.locations.some((v) => v.source === loc.source && v.pointer === pointer))
            a.locations.push(loc);
          for (const [field, value] of Object.entries(facts)) {
            if (value === null) continue;
            if (a[field] === null) a[field] = value;
            else if (JSON.stringify(a[field]) !== JSON.stringify(value))
              issues.push({ kind: 'attempt-fact-conflict', identity: k, field, location: loc });
          }
          if (obj.productTerminal) Object.assign(a, loc);
        }
        const stage = (name, suffix) => {
          const refs = a.stages[name],
            at = pointer + suffix;
          if (!refs.some((l) => l.source === ref.index && l.pointer === at))
            refs.push({ source: ref.index, pointer: at });
        };
        if (obj.stop) stage('ui', '/stop');
        if (obj.events) stage('ui', '/events');
        if (obj.observation) stage('ui', '/observation');
        if (Number.isFinite(obj.result?.click)) stage('ui', '/result/click');
        if (obj.dispatch) stage('ui', '/dispatch');
        if (obj.route) stage('engine', '/route');
        if (obj.result?.engine) stage('engine', '/result/engine');
        if (obj.productTerminal) stage('terminal', '/productTerminal');
        if (obj.result?.signals) stage('terminal', '/result/signals');
        if (obj.terminal) stage('terminal', '/terminal');
        if (obj.bound?.outcome) stage('terminal', '/bound');
        if (obj.terminalSignals) stage('terminal', '/terminalSignals');
      };
      if (
        typeof d.attempt === 'string' ||
        d.attemptId ||
        d.result?.attempt ||
        d.observation?.engine
      )
        add(d, '');
      else if (slot.status === 'incomplete' && d.startedUtc) add(d, '');
      for (const [i, a] of (Array.isArray(d.attempts) ? d.attempts : []).entries())
        if (a && typeof a === 'object') add(a, '/attempts/' + i);
      for (const [key, kind] of [
        ['requests', 'http-request'],
        ['sessions', 'session'],
        ['results', 'operation'],
      ]) {
        for (const [i, a] of (Array.isArray(d[key]) ? d[key] : []).entries()) {
          if (!a || typeof a !== 'object') continue;
          if (kind === 'operation' && !a.attemptId) continue;
          if (kind === 'session' && !a.sendAttempted) continue;
          if (kind === 'http-request' && !a.requestId && !a.status) continue;
          add(
            {
              ...a,
              attemptId: a.requestId ?? (kind === 'session' ? a.id : a.attemptId),
              engine: a.engine ?? d.engine,
            },
            '/' + key + '/' + i,
            kind,
          );
        }
      }
    }
    const usedReceipts = new Set();
    async function registerReceipt(receiptFile, refs, window) {
      usedReceipts.add(receiptFile);
      const directory = path.dirname(receiptFile),
        receipt = await source(receiptFile);
      expectedFiles.add(identity('file', slot.id, relative(receiptFile)));
      if (!refs.includes(receipt.index)) refs.push(receipt.index);
      if (receipt.data?.runId !== runId || !Array.isArray(receipt.data.sources)) {
        issues.push({
          kind: 'receipt-binding-unconfirmed',
          scene: slot.id,
          window,
          file: relative(receiptFile),
        });
        return;
      }
      for (const item of receipt.data.sources) {
        if (
          typeof item.file !== 'string' ||
          path.basename(item.file) !== item.file ||
          !item.file.endsWith('.json')
        ) {
          issues.push({
            kind: 'unsupported-receipt-reference',
            scene: slot.id,
            source: receipt.index,
          });
          continue;
        }
        await record({ ...item, file: path.join(directory, item.file) }, refs, window);
      }
    }
    for (const [j, w] of (slot.windows ?? []).entries()) {
      const win = {
        ...fields(w, ['sampleName', 'status', 'startedUtc', 'finishedUtc']),
        phase:
          w.sampleName === 'warmup'
            ? 'warmup'
            : /^r\d+$/.test(w.sampleName)
              ? 'measured'
              : 'unknown',
        pointer: scene.pointer + '/windows/' + j,
        sources: [],
      };
      scene.windows.push(win);
      expected.push(identity('window', slot.id, w.sampleName, w.status));
      for (const item of w.artifacts ?? []) await record(item, win.sources, w.sampleName);
      // A failed packaged driver may only register the diagnostic index in its journal.
      const name = /;\s*see ([^;\r\n]+[/\\]index\.json)$/i
        .exec(w.reason ?? '')?.[1]
        ?.replaceAll('\\', '/');
      const prefix = slot.id + '/' + w.sampleName + '/';
      const receipts = inventory.files.filter(
        (f) => f.startsWith(prefix) && f.endsWith('/receipt.json'),
      );
      if (name?.startsWith(prefix)) {
        const ref = path.posix.join(path.posix.dirname(name), 'receipt.json');
        if (!receipts.includes(ref)) receipts.push(ref);
      }
      for (const receiptFile of receipts) {
        await registerReceipt(receiptFile, win.sources, w.sampleName);
      }
    }
    for (const f of inventory.files.filter(
      (f) => f.startsWith(slot.id + '/') && f.endsWith('/receipt.json') && !usedReceipts.has(f),
    )) {
      await registerReceipt(f, scene.sources, null);
    }
    const items = [
      ...(slot.artifacts ?? []),
      ...manifest.sources.filter((s) => s.sceneId === slot.id && s.runId === runId),
    ];
    for (const item of items) {
      const w = scene.windows.find((w) =>
        item.file.replaceAll('\\', '/').startsWith(slot.id + '/' + w.sampleName + '/'),
      );
      await record(item, w?.sources ?? scene.sources, w?.sampleName ?? null);
    }
    for (const a of slot.attempts ?? []) {
      const id = typeof a === 'string' ? a : (a.attemptId ?? a.id);
      if (id && !scene.attempts.some((v) => v.attempt === id))
        issues.push({ kind: 'journal-attempt-not-seen', scene: slot.id, attempt: id });
    }
    for (const a of scene.attempts) {
      const wire = scene.attempts.filter(
        (b) =>
          b.kind === 'http-request' &&
          typeof a.attempt === 'string' &&
          b.requestWindow === a.attempt &&
          a.window === b.window,
      );
      for (const req of wire) a.stages.engine.push(...req.locations);
      a.stageStatus = Object.fromEntries(
        Object.entries(a.stages).map(([k, refs]) => [
          k,
          refs.length
            ? 'recorded'
            : a.kind === 'http-request' && k !== 'engine'
              ? 'not-applicable'
              : 'unknown',
        ]),
      );
    }
    scenarios.push(scene);
  }
  const counts = (list) =>
    Object.fromEntries([...new Set(list)].map((k) => [k, list.filter((v) => v === k).length]));
  const windows = scenarios.flatMap((s) => s.windows);
  const pack = {
    schema: 'cindy-run-facts-v1',
    runId,
    runStatus: state.status,
    collection: state.collection ?? {status:'unavailable',missingReason:'legacy run has no collection receipt'},
    units: {
      intervalMs: 'ms, lower and upper bounds from submit to product terminal',
      submitToProductTerminalMs: 'ms, exact only',
      stopRequestedAt: 'source clock, ms',
      stopReturnedAt: 'source clock, ms',
    },
    journal: deliveryOnly?null:slash(path.relative(out, path.join(raw, 'run.json'))),
    manifest: deliveryOnly?null:slash(path.relative(out, path.join(raw, 'inputs.json'))),
    deliveryRegistry:{calls:handoff.calls.length,unbound:handoff.calls.filter(c=>!owners.has(c.callId)),
      registration:counts(handoff.calls.map(c=>c.registration)),
      files:counts(handoff.calls.flatMap(c=>c.artifacts.map(a=>a.status)))},
    build: fields(state.candidateBuild, [
      'sourceRevision',
      'buildSourceDigest',
      'exeSha256',
      'asarSha256',
    ]),
    requested: state.requested ?? null,
    unselected: state.unselected ?? null,
    coverage: {
      scenarios: counts(scenarios.map((s) => s.status)),
      attemptRecords: scenarios.reduce((n, s) => n + s.attempts.length, 0),
      measuredWindows: counts(windows.filter((w) => w.phase === 'measured').map((w) => w.status)),
      warmupWindows: counts(windows.filter((w) => w.phase === 'warmup').map((w) => w.status)),
      evidence: counts(evidence.map((e) => e.status)),
    },
    scenarios,
    evidence,
  };
  const indexed = new Set(evidence.map((e) => e.file));
  for (const f of inventory.files) {
    const file = relative(f);
    if (!indexed.has(file)) {
      const ref = await source(f);
      const d = ref.data;
      const candidates = [];
      if (d) {
        if (typeof d.attempt === 'string' || d.attemptId || d.result?.attempt)
          candidates.push({ pointer: '', ...attemptFacts(d) });
        for (const key of ['attempts', 'requests', 'sessions', 'results'])
          if (Array.isArray(d[key]))
            d[key].forEach((v, i) => {
              if (v && typeof v === 'object' && (key !== 'results' || v.attemptId))
                candidates.push({ pointer: '/' + key + '/' + i, ...attemptFacts(v) });
            });
      }
      sourceChecks.push({
        kind: 'inventoried-without-register',
        source: ref.index,
        file,
        candidates,
      });
    }
  }
  for (const [i, e] of evidence.entries())
    if (!['verified', 'hashed'].includes(e.status))
      issues.push({ kind: e.status, source: i, file: e.file });
  const duplicates = new Set();
  for (const s of manifest.sources) {
    const key = identity('file', s.sceneId, relative(s.file));
    if (duplicates.has(key))
      issues.push({ kind: 'duplicate-manifest-entry', identity: JSON.parse(key) });
    duplicates.add(key);
  }
  for (const e of evidence)
    e.role = derived.test(path.basename(e.file ?? '')) ? 'derived' : 'source';
  pack.coverage.evidence = counts(evidence.filter((e) => e.role === 'source').map((e) => e.status));
  for (const s of manifest.sources) {
    const ref = evidence.find((e) => e.file === relative(s.file) && e.expectedSha256 === s.sha256);
    if (!ref) continue;
    ref.manifestRunId = s.runId;
    const filenameId = /^([0-9a-f]{8}(?:-[0-9a-f]{4}){3}-[0-9a-f]{12})-/i.exec(
      path.basename(s.file),
    );
    if (filenameId) ref.filenameRunId = filenameId[1];
    if (s.sampleId) ref.sampleId = s.sampleId;
  }
  const buildSources = evidence.flatMap((e, i) => {
    const item = cache.get(
      JSON.stringify([path.resolve(out, e.file ?? ''), e.expectedSha256]),
    )?.data;
    if (!item?.exeSha256 || !item?.asarSha256) return [];
    return [
      {
        source: i,
        originalRunId: item.id ?? item.runId ?? null,
        ...fields(item, ['exeSha256', 'asarSha256']),
      },
    ];
  });
  pack.buildSources = buildSources;
  const byFile = new Map();
  for (const e of evidence) {
    if (!e.file || !e.expectedSha256) continue;
    if (byFile.has(e.file) && byFile.get(e.file) !== e.expectedSha256)
      issues.push({ kind: 'conflicting-declared-sha256', file: e.file });
    byFile.set(e.file, e.expectedSha256);
  }
  pack.audit = {
    scope:
      'Per-run plan, journal, manifest and structured files in declared scene/receipts directories. Private/runtime trees, binary data and undeclared locations are outside discovery. Unregistered files are leads only.',
    planSource: inventory.plan
      ? 'preflight.json'
      : manifest.selection
        ? 'inputs.json#/selection'
        : null,
    expected: [...expected, ...expectedFiles, ...expectedAttempts],
    skipped: inventory.skipped,
    observationLimits: {
      plan: 'intended scenes, repetition and receipts',
      journal: 'recorded execution statuses and UTC windows',
      inputs: 'selected adapter sources only',
      directory: 'structured JSON/JSONL files; an unregistered file proves presence only',
      receipt: 'declared file digest; hashed alone has no independent expected digest',
      attempts:
        'explicit attempt/session/request records; other formats remain available by file and pointer; absent recording is unknown',
    },
    inventory: inventory.files.map(relative),
    derivedFiles: inventory.derivedFiles.map(relative),
    unattributed: sourceChecks,
    issues,
    notTested: state.scenarios
      .filter(
        (s) => s.executed === false || ['blocked', 'unmeasured', 'unselected'].includes(s.status),
      )
      .map((s) => s.id),
    notApplicable: state.scenarios
      .filter((s) => ['not-applicable', 'notApplicable'].includes(s.status))
      .map((s) => s.id),
  };
  pack.audit.differences = reconcile(pack.audit.expected, indexIdentities(pack));
  return pack;
}

const esc = (s) =>
  String(s ?? '未知').replace(
    /[&<>"']/g,
    (c) => ({ '&': '&amp;', '<': '&lt;', '>': '&gt;', '"': '&quot;', "'": '&#39;' })[c],
  );
export function factsPage(pack, suite) {
  const counts = (obj) =>
    Object.entries(obj)
      .map(([k, v]) => esc(k) + ' ' + v)
      .join(' · ') || '0';
  const link = (i) => {
    const e = pack.evidence[i];
    const label = esc(e.file?.split('/').pop()) + ' (' + esc(e.status) + ')';
    return e.file && ['verified', 'hashed'].includes(e.status)
      ? '<a href="' +
          esc(e.file.split('/').map(encodeURIComponent).join('/')) +
          '">' +
          label +
          '</a>'
      : label;
  };
  const rows = pack.scenarios
    .map(
      (s) =>
        '<details><summary>' +
        esc(s.id) +
        ' · ' +
        esc(s.verdict??s.status) +
        ' · ' +
        s.windows.length +
        ' 个登记窗口</summary><p>' +
        esc(s.scope) + (s.reason?' · '+esc(s.reason):'') +
        '</p>' +
        (s.deliveries.length?s.deliveries.map(c=>'<p>调用 '+esc(c.kind)+' · '+esc(c.callId)+' · '+esc(c.status)+' · 登记 '+esc(c.registration)+'<br>'+
          (c.artifacts.length?c.artifacts.map(a=>['registered','found-only'].includes(a.status)?'<a href="'+esc(a.file.split('/').map(encodeURIComponent).join('/'))+'">'+esc(a.name)+'</a> ('+esc(a.status)+')':esc(a.name)+' ('+esc(a.status)+')').join(' · '):'本次无交付文件记录')+'</p>').join(''):'<p>无通用调用登记记录</p>')+
        s.windows
          .map(
            (w) =>
              '<p><b>' +
              esc(w.sampleName) +
              '</b> ' +
              esc(w.status) +
              ' ' +
              esc(w.startedUtc) +
              ' — ' +
              esc(w.finishedUtc) +
              '<br>' +
              w.sources.map(link).join(' · ') +
              '</p>',
          )
          .join('') +
        s.attempts
          .map(
            (a) =>
              '<p>' +
              esc(a.window) +
              ' / ' +
              esc(a.engine) +
              ' / ' +
              esc(a.intended) +
              ' · 停止已发 ' +
              esc(a.stopIssued) +
              ' · 终态 ' +
              esc(a.productTerminal) +
              ' · ' +
              esc(a.reportId) +
              ' ' +
              link(a.source) +
              '</p>',
          )
          .join('') +
        '<p>' +
        (s.sources.map(link).join(' · ') || '场景级来源缺失，请查看窗口执行账。') +
        '</p></details>',
    )
    .join('');
  const failed = pack.scenarios.flatMap((s) =>
    s.windows.filter((w) => w.status === 'failed').map((w) => s.id + '/' + w.sampleName),
  );
  const observed = pack.scenarios.flatMap((s) =>
    s.attempts
      .filter((a) => a.kind === 'operation' && a.productTerminal)
      .map((a) => [a.engine ?? '未知引擎', a.productTerminal].join(' / ')),
  );
  const terminalCounts = Object.fromEntries(
    [...new Set(observed)].map((k) => [k, observed.filter((v) => v === k).length]),
  );
  return (
    '<!doctype html><html lang="zh-CN"><meta charset="utf-8"><meta name="viewport" content="width=device-width"><title>单次运行事实</title><style>body{font:16px/1.65 system-ui;color:#172e35;max-width:70rem;margin:3rem auto;padding:0 1rem}details{border-top:1px solid #bdcacc;padding:.6rem}a{color:#095a74}p{overflow-wrap:anywhere}</style><h1>单次运行事实</h1><p>' +
    esc(pack.runId) +
    ' · ' +
    esc(pack.runStatus) +
    '</p><p>本轮范围 ' +
    esc([...new Set(pack.scenarios.flatMap((s) => s.metrics))].join('、')) +
    '。已记录操作终态 ' +
    (Object.keys(terminalCounts).length ? counts(terminalCounts) : '无可核实终态') +
    '。失败或未完成场景 ' +
    (pack.scenarios
      .filter((s) => ['failed', 'incomplete', 'interrupted', 'unconfirmed'].includes(s.status))
      .map((s) => esc(s.id))
      .join('、') || '无登记') +
    '。失败窗口 ' +
    (failed.map(esc).join('、') || '无登记') +
    '</p><p>场景 ' +
    counts(pack.coverage.scenarios) +
    '；尝试记录 ' +
    pack.coverage.attemptRecords +
    '。正式窗口 ' +
    counts(pack.coverage.measuredWindows) +
    '；预热 ' +
    counts(pack.coverage.warmupWindows) +
    '。</p><p>原件覆盖 ' +
    counts(pack.coverage.evidence) +
    '。未知表示缺少可核实的读数。</p><nav><a href="run-facts.json">性能管家本地入口 · 全量事实与原件索引</a>' +
    (suite
      ? ' · <a href="fields.html">字段覆盖</a> · <a href="diagnosis/diagnosis.html">专项诊断</a> · <a href="report/comparison.html">旧报告入口</a>'
      : '') +
    '</nav><h2>脚本交付</h2><p>调用 '+pack.deliveryRegistry.calls+' · 文件 '+counts(pack.deliveryRegistry.files)+' · 登记 '+counts(pack.deliveryRegistry.registration)+
    '。registered 表示已登记且哈希相符，found-only 表示仅在专用交付目录查到。</p><h2>证据对账</h2><p>身份差异 ' +
    pack.audit.differences.length +
    ' · 登记或校验问题 ' +
    pack.audit.issues.length +
    ' · 盘到未归属 ' +
    pack.audit.unattributed.length +
    ' · 跳过目录 ' +
    pack.audit.skipped.length +
    '</p><p>未测或受阻 ' +
    (pack.audit.notTested.map(esc).join('、') || '无登记') +
    '；明确不适用 ' +
    (pack.audit.notApplicable.map(esc).join('、') || '无登记') +
    '。</p><p>按本轮计划、执行账、输入清单及场景目录对账。模型路由与实际服务分别取证。未记录的行为、私有目录及上游模型可能无法核验。</p><h2>场景与尝试</h2>' +
    rows +
    '</html>'
  );
}

export async function writeFacts(args, suite = false) {
  const pack = await buildFacts(args);
  await writeFile(path.join(args.out, 'run-facts.json'), JSON.stringify(pack, null, 2) + '\n', {
    flag: 'wx',
  });
  await writeFile(path.join(args.out, 'index.html'), factsPage(pack, suite), { flag: 'wx' });
  return pack;
}
export async function writeDeliveryReport(raw,runId,out) {
  await mkdir(out,{recursive:true});
  const registry=await readDeliveries(raw,runId,out);
  const scenes=[...new Set(registry.calls.map(c=>c.sceneId))];
  const status=calls=>calls.some(c=>c.status==='failed'||c.status==='timed-out')?'failed':
    calls.some(c=>c.registration!=='closed')?'incomplete':calls.some(c=>c.status==='blocked')?'blocked':calls.length?'completed':'no-record';
  const state={runId,status:status(registry.calls),scenarios:scenes.map(id=>({id,status:status(registry.calls.filter(c=>c.sceneId===id))}))};
  return writeFacts({state,manifest:{runId,sources:[]},raw,out,deliveryOnly:true,registry});
}
export async function verifyFacts(raw, out, {receiptWorkers=1}={}) {
  const state = parse(await readFile(path.join(raw, 'run.json')));
  const manifest = parse(await readFile(path.join(raw, 'inputs.json')));
  const saved = parse(await readFile(path.join(out, 'run-facts.json')));
  const fresh = await buildFacts({ state, manifest, raw, out, receiptWorkers });
  const differences = reconcile(fresh.audit.expected, indexIdentities(saved));
  const evidenceKeys = (p) =>
    p.evidence.map((e) => identity('source', e.file, e.expectedSha256, e.sha256, e.status));
  differences.push(...reconcile(evidenceKeys(fresh), evidenceKeys(saved)));
  const bindings = (p) =>
    p.scenarios.flatMap((s) => [
      ...s.windows.flatMap((w) =>
        w.sources.map((i) => identity('window-source', s.id, w.sampleName, p.evidence[i]?.file)),
      ),
      ...s.attempts.flatMap((a) =>
        a.locations.map((l) =>
          identity(
            'attempt-source',
            s.id,
            a.window,
            a.kind,
            a.attemptKey,
            p.evidence[l.source]?.file,
            l.pointer,
          ),
        ),
      ),
    ]);
  differences.push(...reconcile(bindings(fresh), bindings(saved)));
  const deliveries=p=>p.scenarios.flatMap(s=>(s.deliveries??[]).flatMap(c=>[
    identity('delivery-call',s.id,c.callId,c.status,c.registration,c.parentId,c.window),
    ...(c.logicalBinding?[identity('delivery-logical-binding',s.id,c.callId,c.sceneId,c.logicalBinding.kind,
      c.logicalBinding.launchCallId,c.logicalBinding.logicalSceneId,c.logicalBinding.producerSceneId,c.logicalBinding.buildId)]:[]),
    ...c.artifacts.map(a=>identity('delivery',s.id,c.callId,a.file,a.sha256,a.status))]));
  differences.push(...reconcile(deliveries(fresh),deliveries(saved)));
  if (saved.runId !== state.runId) differences.push({ kind: 'run-identity-mismatch' });
  return { differences, issues: fresh.audit.issues, unattributed: fresh.audit.unattributed.length };
}
if (process.argv[1] && import.meta.url === pathToFileURL(path.resolve(process.argv[1])).href) {
  const args = process.argv.slice(2);
  const verify = args[0] === '--verify';
  const [raw, out] = verify ? args.slice(1) : args;
  if (!raw || !out) throw Error('Usage: node suite-run-facts.mjs RUN_DIRECTORY NEW_DIRECTORY');
  if(args[0]==='--deliveries') {
    if(args.length!==4) throw Error('Use --deliveries RAW_DIRECTORY RUN_ID NEW_DIRECTORY');
    await writeDeliveryReport(args[1],args[2],args[3]);
  } else if (verify) {
    const result = await verifyFacts(raw, out);
    console.log(JSON.stringify(result, null, 2));
    if (result.differences.length) process.exitCode = 1;
  } else {
    const state = parse(await readFile(path.join(raw, 'run.json')));
    const manifest = parse(await readFile(path.join(raw, 'inputs.json')));
    await mkdir(out);
    await writeFacts({ state, manifest, raw, out });
  }
}

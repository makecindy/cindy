import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { createRequire } from 'node:module';
import { pathToFileURL } from 'node:url';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { mkdir, writeFile, readFile, stat } from 'node:fs/promises';
import { engineObservationRefs, nativeRecoveryEvidence } from './engine-workload-evidence.mjs';
import { createWorkloadProvider } from './fault-workload-provider.mjs';
import { createWorkloadProject, boundedInteger, workloadHash } from './engine-workload-project.mjs';

const output = [
  'Local workload complete.\n\n',
  'A bounded multi-part output exercises streaming.\n\n',
  '```js\nconst result = 42;\n```\n\n',
  '| item | value |\n|---|---|\n| local | 42 |\n\n',
  '```mermaid\ngraph LR\n A-->B\n```\n',
];
/** Exact pinned native Pi runtime. Synthetic only at provider; no Cindy account/UI/Worker claims. */
export async function runNativeEngineWorkload(
  { root, dest, ctx, workload, signal, record, registerCleanup },
  { faults = false } = {},
) {
  const variant = workload.window.variant;
  if (
    !variant ||
    !['pi', 'codex', 'claude-code'].includes(variant.engine) ||
    !['ordinary', 'buddy', 'worker'].includes(variant.mode) ||
    !['direct', 'proxy'].includes(variant.route)
  )
    return { blocked: 'Missing or invalid authoritative window.variant' };
  const engine = variant.engine;
  if (engine !== 'pi')
    return {
      blocked: `${engine}: local native workload adapter unavailable; product UI adapter remains separate`,
    };
  if (variant.mode !== 'ordinary')
    return {
      blocked: `${variant.mode}: native Pi process does not establish a Cindy buddy/Worker owner`,
    };
  if (variant.route !== 'direct')
    return {
      blocked: 'Native workload proxy route not wired yet; never silently substitute direct',
    };
  const cacheKey = `B-native|${variant.engine}|${variant.route}|${variant.mode}`;
  ctx.workloadSessions ??= new Map();
  const persistent = workload.config.parameters?.reuseMode === 'persistent';
  if (persistent && ctx.workloadSessions.has(cacheKey))
    return ctx.workloadSessions.get(cacheKey).run({ dest, workload, signal, record, faults });
  const binary =
    ctx.workloadPiBinary ??
    path.join(
      root,
      'apps/pi-bin',
      process.platform === 'win32' ? 'win32-x64' : `${process.platform}-${process.arch}`,
      process.platform === 'win32' ? 'pi.exe' : 'pi',
    );
  if (
    !(await stat(binary).then(
      (s) => s.isFile(),
      () => false,
    ))
  )
    return { blocked: 'Pinned native Pi binary unavailable on this platform' };
  const require = createRequire(path.join(root, 'package.json'));
  const { register } = await import(pathToFileURL(require.resolve('tsx/esm/api')).href);
  const loader = register({ namespace: `workload-${randomUUID()}` });
  const load = (file) =>
    loader.import(
      pathToFileURL(path.join(root, 'packages/maker-core/src', file)).href,
      import.meta.url,
    );
  const [observation, source, receiver, piEvents] = await Promise.all([
    load('observability.ts'),
    load('agents/pi/collection-source.ts'),
    load('agents/pi/collection-receipt.ts'),
    load('agents/pi/event-observation.ts'),
  ]);
  await mkdir(dest, { recursive: true });
  const runId = workload.identity.runId,
    observations = [],
    resources = [],
    files = [];
  let observationBudgetExceeded = false;
  const hostInstance = `workload-host:${randomUUID()}`;
  const driverClockDomain = `workload-driver:${hostInstance}`;
  const stop = observation.configureEngineObservation({
    sink: (e) => {
      if (observations.length >= 10000) {
        observationBudgetExceeded = true;
        return;
      }
      observations.push(e);
    },
    processInstanceId: hostInstance,
    runId,
    scenarioId: workload.identity.journeyId,
    windowId: workload.window.phase,
    tier: 'real-path',
    environment: {},
  });
  const save = async (name, value) => {
    const file = path.join(dest, name + '.json');
    const json = JSON.stringify(value, null, 2) + '\n';
    if (Buffer.byteLength(json) > 4 * 1024 * 1024)
      throw new Error('Native JSON evidence budget exceeded');
    await writeFile(file, json, { flag: 'wx' });
    files.push({ file });
    return {
      uri: path
        .relative(ctx.out ?? dest, file)
        .split(path.sep)
        .join('/'),
      sha256: workloadHash(await readFile(file)),
      locator: { kind: 'json', line: null, pointer: '' },
      runId,
      operationId: null,
      attemptId: null,
    };
  };
  const config = workload.config.parameters ?? workload.config.scale ?? {};
  const concurrency = boundedInteger(config.concurrency, 1, 1, 16, 'concurrency'),
    rounds = boundedInteger(config.turns, 4, 4, 1000, 'turns');
  const deadlineMs = boundedInteger(config.stepTimeoutMs, 15000, 100, 3600000, 'stepTimeoutMs');
  const dataset = workload.config.dataset?.engine ?? {};
  const configSignature = JSON.stringify({
    parameters: workload.config.parameters,
    dataset: workload.config.dataset ?? {},
  });
  const cleanup = [];
  let windowNumber = 0,
    closed = false,
    finalReceipt;
  const allRefs = [];
  let frozenObservations = 0;
  const freezeObservations = async (name) => {
    const rows = observations.splice(0);
    if (!rows.length) return null;
    const file = path.join(dest, name + '.jsonl');
    await writeFile(file, rows.map((e) => JSON.stringify(e)).join('\n') + '\n', { flag: 'wx' });
    files.push({ file });
    const ref = {
      uri: path
        .relative(ctx.out ?? dest, file)
        .split(path.sep)
        .join('/'),
      sha256: workloadHash(await readFile(file)),
      locator: { kind: 'jsonl', line: 1, pointer: '' },
      runId,
      operationId: null,
      attemptId: null,
    };
    allRefs.push(ref);
    frozenObservations += rows.length;
    return ref;
  };
  async function createOwner(index) {
    const ownerId = `native-owner:${randomUUID()}`,
      instance = `pi-runtime:${randomUUID()}`;
    const project = await createWorkloadProject(path.join(dest, 'scratch'), {
      seed: `${workload.window.seed}:${index}`,
      files: dataset.files,
      lines: dataset.lines,
    });
    const home = path.join(project.root, '.runtime');
    await mkdir(home);
    const receipts = [],
      native = [],
      lifecycle = [];
    let active = null,
      buffer = '',
      pending = null,
      exited = false,
      disposed = false;
    const provider = await createWorkloadProvider({
      ownerId,
      runId,
      processInstanceId: instance,
      clockDomain: driverClockDomain,
      onReceipt: (r) => receipts.push(r),
    });
    const resource = { ownerId, instance, project, provider };
    resources.push(resource);
    await writeFile(
      path.join(home, 'settings.json'),
      JSON.stringify({ packages: [], skills: [], extensions: [] }),
    );
    await writeFile(
      path.join(home, 'models.json'),
      JSON.stringify({
        providers: {
          'local-workload': {
            baseUrl: provider.url,
            api: 'openai-completions',
            apiKey: 'isolated-invalid-key',
            models: [
              {
                id: 'workload',
                name: 'Local workload',
                reasoning: false,
                input: ['text'],
                contextWindow: 32768,
                maxTokens: 4096,
                cost: { input: 0, output: 0, cacheRead: 0, cacheWrite: 0 },
              },
            ],
          },
        },
      }),
    );
    await writeFile(
      path.join(home, 'collector.ts'),
      `import {AsyncLocalStorage} from 'node:async_hooks';import {createHmac} from 'node:crypto';${source.PI_REQUEST_COLLECTION_SOURCE}\nexport default function(pi){installPiRequestCollection(pi,{AsyncLocalStorage,createHmac,images:serializedImageMeasurements,isEnabled:collectionEnabled,environment:process.env,surface:globalThis,prefix:'cindy:workload:'});}`,
    );
    const args = [
      '--mode',
      'rpc',
      '--provider',
      'local-workload',
      '--model',
      'workload',
      '--tools',
      'read,grep,find,ls,write,edit,bash',
      '--no-session',
      '--no-extensions',
      '--extension',
      path.join(home, 'collector.ts'),
      '--no-skills',
      '--no-prompt-templates',
      '--no-approve',
      '--offline',
      '--thinking',
      'off',
    ];
    const child = spawn(binary, args, {
      cwd: project.root,
      windowsHide: true,
      stdio: ['pipe', 'pipe', 'pipe'],
      env: {
        PATH: process.env.PATH,
        SystemRoot: process.env.SystemRoot,
        TEMP: process.env.TEMP,
        TMP: process.env.TMP,
        HOME: home,
        USERPROFILE: home,
        PI_CODING_AGENT_DIR: home,
        PI_OFFLINE: '1',
        ...observation.engineObservationChildEnvironment(),
      },
    });
    resource.child = child;
    child.once('spawn', () =>
      lifecycle.push({
        phase: 'spawn',
        ownerId,
        processInstanceId: instance,
        pid: child.pid,
        monotonicMs: performance.now(),
      }),
    );
    const finish = (error) => {
      const wait = pending;
      if (!wait) return;
      pending = null;
      clearTimeout(wait.timer);
      clearTimeout(wait.grace);
      signal?.removeEventListener('abort', wait.abort);
      error ? wait.reject(error) : wait.resolve();
    };
    child.once('error', () => finish(new Error('Native runtime spawn failed')));
    child.once('exit', (code, termSignal) => {
      exited = true;
      resource.exit = { code, signal: termSignal, pid: child.pid, processInstanceId: instance };
      lifecycle.push({ phase: 'os-exit', ...resource.exit, monotonicMs: performance.now() });
      finish(new Error('Native runtime exited before terminal'));
    });
    child.stdin.on('error', () => finish(new Error('Native input closed')));
    child.stderr.on('data', () => {}); // Do not persist native free-text diagnostics/paths.
    child.stdout.on('data', (part) => {
      buffer += part.toString();
      if (buffer.length > 8 * 1024 * 1024) {
        finish(new Error('Native output bound exceeded'));
        child.kill();
        return;
      }
      let end;
      while ((end = buffer.indexOf('\n')) >= 0) {
        const line = buffer.slice(0, end);
        buffer = buffer.slice(end + 1);
        let event;
        try {
          event = JSON.parse(line);
        } catch {
          continue;
        }
        if (!active) continue;
        if (native.length >= 10000 || receipts.length >= 10000) {
          finish(new Error('Native receipt budget exceeded'));
          child.kill();
          continue;
        }
        piEvents.observePiEvent(resource, event, active.id);
        if (event.type === 'extension_ui_request' && event.message?.startsWith('cindy:workload:')) {
          try {
            receiver.collectPiRequestReceipt(
              JSON.parse(event.message.slice('cindy:workload:'.length)),
              instance,
              { operationId: active.id, attemptId: active.rpcId },
            );
          } catch {}
        }
        const row = {
          ownerId,
          processInstanceId: instance,
          rpcId: active.rpcId,
          driverOperationId: active.id,
          type: event.type,
        };
        if (event.type === 'tool_execution_start') {
          row.callId = event.toolCallId;
          row.tool = event.toolName;
          active.toolStarts++;
        }
        if (event.type === 'tool_execution_end') {
          row.callId = event.toolCallId;
          row.isError = !!event.isError;
          active.toolEnds++;
          active.toolErrors += Number(!!event.isError);
          piEvents.observePiToolResult(
            resource,
            event.toolCallId,
            (event.result?.content ?? [])
              .filter((c) => c.type === 'text')
              .map((c) => c.text)
              .join('\n'),
            !!event.isError,
          );
        }
        if (event.type === 'message_update') {
          active.updates++;
          const delta = event.assistantMessageEvent?.delta;
          if (typeof delta === 'string') {
            const text = (active.outputTail ?? '') + delta;
            active.outputMarkers ??= {
              code: false,
              table: false,
              mermaid: false,
              paragraphs: false,
            };
            active.outputMarkers.code ||= text.includes('```');
            active.outputMarkers.mermaid ||= text.includes('```mermaid');
            active.outputMarkers.table ||= /\|[^\n]*\|/.test(text);
            active.outputMarkers.paragraphs ||= /\n\s*\n/.test(text);
            active.outputTail = text.slice(-2048);
          }
        }
        if (event.type === 'agent_settled') {
          active.terminalMonotonicMs = performance.now();
          active.settled = true;
          native.push(row);
          finish();
          continue;
        }
        if (
          [
            'agent_start',
            'message_start',
            'tool_execution_start',
            'tool_execution_end',
            'auto_retry_start',
            'auto_retry_end',
            'response',
          ].includes(event.type)
        )
          native.push(row);
        if (event.type === 'response' && event.id === active.rpcId && event.success === false)
          finish(new Error('Native prompt rejected'));
      }
    });
    resource.cleanup = async () => {
      if (disposed) return resource.cleanupReceipt;
      disposed = true;
      await provider.restore();
      lifecycle.push({
        phase: 'release-request',
        ownerId,
        processInstanceId: instance,
        monotonicMs: performance.now(),
      });
      if (!exited) {
        child.stdin.write(JSON.stringify({ id: randomUUID(), type: 'abort' }) + '\n');
        child.kill();
        await Promise.race([
          once(child, 'exit'),
          new Promise((resolve) => {
            const t = setTimeout(resolve, 3000);
            t.unref();
          }),
        ]);
      }
      await provider.close();
      lifecycle.push({
        phase: 'clear-request',
        ownerId,
        processInstanceId: instance,
        scope: 'owned-project-directory',
      });
      const removed = exited ? await project.cleanup() : { confirmed: false, released: false };
      if (removed.confirmed)
        lifecycle.push({
          phase: 'clear-confirm',
          ownerId,
          processInstanceId: instance,
          scope: 'owned-project-directory',
          confirmed: true,
        });
      const frozen = await save(`native-owner-${index}`, {
        runId,
        confirmed: exited && removed.confirmed,
        released: exited && removed.released,
        ownerId,
        processInstanceId: instance,
        pid: child.pid,
        datasetId: project.datasetId,
        entries: project.entries,
        receipts,
        native,
        lifecycle,
        exit: resource.exit ?? null,
        projectCleanup: removed,
      });
      resource.cleanupReceipt = {
        confirmed: exited && removed.confirmed,
        ownerId,
        processInstanceId: instance,
        released: exited && removed.released,
        residentReason: null,
        evidenceRefs: [
          { ...frozen, confirmation: { kind: 'owner-release', confirmedPointer: '/confirmed' } },
        ],
        missingReason: exited ? null : 'OS exit not confirmed; project retained',
      };
      cleanup.push(resource.cleanupReceipt);
      return resource.cleanupReceipt;
    };
    resource.idle = async () => {
      const ms = boundedInteger(workload.config.parameters.idleMs, 25, 0, 3600000, 'idleMs');
      const start = performance.now();
      await delay(ms, undefined, { signal });
      if (exited) throw new Error('Runtime exited during idle');
      lifecycle.push({
        phase: 'idle',
        ownerId,
        processInstanceId: instance,
        pid: child.pid,
        durationMs: performance.now() - start,
      });
      const idleIdentity = {
        runId,
        operationId: null,
        attemptId: null,
        processInstanceId: hostInstance,
        missingReason:
          'Idle has no product operation; collector host and child runtime separately recorded',
      };
      const ref = await save(`owner-${index}-idle-${windowNumber}`, {
        runId,
        identity: idleIdentity,
        ownerId,
        processInstanceId: instance,
        pid: child.pid,
        exited,
        lifecycle: lifecycle.at(-1),
      });
      await record({
        kind: 'native-idle',
        productOutcome: 'success',
        triggerObserved: true,
        activityCount: 0,
        tier: 'real-path-synthetic-provider',
        identity: idleIdentity,
        identityEvidence: [{ ...ref, locator: { kind: 'json', pointer: '/identity' } }],
        evidenceRefs: [ref],
        terminal: { confirmed: true, outcome: 'success', evidenceRefs: [ref] },
        observations: [],
        lifecycle: [{ phase: 'idle', ownerId, processInstanceId: instance, evidenceRefs: [ref] }],
      });
    };
    resource.turn = async (step, ordinal, { fault, timeoutMs = deadlineMs, stream } = {}) => {
      if (signal?.aborted) throw new Error('Workload aborted');
      if (observationBudgetExceeded)
        throw new Error('Driver SDK buffer budget exceeded; frozen partial data');
      if (pending) throw new Error('Owner already dispatching');
      active = {
        id: `${ownerId}:round:${ordinal}`,
        rpcId: randomUUID(),
        toolStarts: 0,
        toolEnds: 0,
        toolErrors: 0,
        updates: 0,
        settled: false,
        cancelled: false,
      };
      piEvents.bindPiObservationOwner(
        resource,
        { operationId: active.id, attemptId: active.rpcId, runId, windowId: workload.window.phase },
        instance,
      );
      provider.begin({
        id: active.id,
        actions: step.actions,
        output,
        fault,
        stream: stream ?? dataset.stream ?? { intervalMs: 10 },
      });
      const begin = native.length;
      const completed = new Promise((resolve, reject) => {
        const abort = () => {
          if (active.cancelled) return;
          active.cancelled = true;
          child.stdin.write(JSON.stringify({ id: randomUUID(), type: 'abort' }) + '\n');
          if (pending && !pending.grace) {
            pending.grace = setTimeout(
              () => finish(new Error('Cancellation terminal unavailable')),
              3000,
            );
            pending.grace.unref();
          }
        };
        const timer = setTimeout(abort, timeoutMs);
        pending = { resolve, reject, timer, abort };
        signal?.addEventListener('abort', abort, { once: true });
      });
      child.stdin.write(
        JSON.stringify({
          id: active.rpcId,
          type: 'prompt',
          message: `Execute the local ${step.kind} workload.`,
        }) + '\n',
      );
      let restoration;
      try {
        await completed;
      } finally {
        restoration = await provider.restore();
      }
      const outcome = active.cancelled ? 'cancelled' : active.toolErrors ? 'failure' : 'success';
      const identity = {
        runId,
        operationId: null,
        attemptId: null,
        processInstanceId: hostInstance,
        missingReason:
          'SDK emitting host identified; child runtimeInstance is separate; native driver operation/attempt are not product IDs',
      };
      const sdkEvents = observations.filter((e) => e.operationId === active.id);
      const sdkRef = await save(`owner-${index}-round-${ordinal}-sdk`, { events: sdkEvents });
      const projectVerification = step.kind === 'project-edit' ? await project.verify() : null;
      const calls = new Map(
        native
          .slice(begin)
          .filter((e) => e.type === 'tool_execution_start')
          .map((e) => [e.callId, e.tool]),
      );
      const completedTools = native
        .slice(begin)
        .filter((e) => e.type === 'tool_execution_end' && !e.isError)
        .map((e) => calls.get(e.callId))
        .filter(Boolean);
      const stepProof = {
        stepKind: step.kind,
        confirmed:
          step.kind === 'project-read'
            ? completedTools.includes('read')
            : step.kind === 'project-search'
              ? completedTools.includes('grep')
              : step.kind === 'project-edit'
                ? projectVerification?.confirmed === true
                : step.kind === 'structured-output'
                  ? Object.values(active.outputMarkers ?? {}).length === 4 &&
                    Object.values(active.outputMarkers).every(Boolean)
                  : false,
        completedTools,
        projectVerification,
        outputMarkers: active.outputMarkers ?? null,
      };
      const evidence = await save(`owner-${index}-round-${ordinal}`, {
        runId,
        identity,
        ownerId,
        processInstanceId: instance,
        driverOperationId: active.id,
        rpcId: active.rpcId,
        clockDomain: driverClockDomain,
        monotonicMs: active.terminalMonotonicMs ?? null,
        restoration,
        kind: step.kind,
        stepKind: step.kind,
        projectVerification,
        stepProof,
        activityCount: active.settled ? 1 : 0,
        outcome,
        terminal: active.settled,
        toolStarts: active.toolStarts,
        toolEnds: active.toolEnds,
        toolErrors: active.toolErrors,
        updates: active.updates,
        native: native.slice(begin),
        receipts: receipts.filter((r) => r.operationId === active.id),
      });
      await record({
        kind: step.kind,
        stepKind: step.kind,
        productOutcome: outcome,
        triggerObserved: active.settled,
        activityCount: active.settled ? 1 : 0,
        tier: 'real-path-synthetic-provider',
        identity,
        identityEvidence: [{ ...evidence, locator: { kind: 'json', pointer: '/identity' } }],
        evidenceRefs: [
          {
            ...evidence,
            confirmation: {
              kind: 'native-turn',
              confirmedPointer: '/terminal',
              countPointer: '/activityCount',
            },
          },
        ],
        terminal: {
          confirmed: active.settled,
          outcome,
          evidenceRefs: [
            {
              ...evidence,
              confirmation: {
                kind: 'native-terminal',
                confirmedPointer: '/terminal',
                outcomePointer: '/outcome',
              },
            },
          ],
        },
        observations: engineObservationRefs(sdkEvents, sdkRef, workload.journey.expectedSdk),
        lifecycle: [
          { phase: 'activity', ownerId, processInstanceId: instance, evidenceRefs: [evidence] },
        ],
      });
      if (!active.settled) throw new Error('Missing native terminal');
      if (!active.cancelled && step.actions.length && active.toolEnds < step.actions.length)
        throw new Error('Native tool chain incomplete');
      native.length = 0;
      receipts.length = 0;
      return {
        outcome,
        processInstanceId: instance,
        evidence,
        ...nativeRecoveryEvidence(evidence),
        toolErrors: active.toolErrors,
      };
    };
    return resource;
  }
  let recovery = null;
  const owners = [],
    creating = [];
  let finalizing;
  const finalize = () =>
    (finalizing ??= (async () => {
      if (closed) return finalReceipt;
      closed = true;
      await Promise.allSettled(creating);
      try {
        for (const resource of resources) {
          try {
            if (resource.cleanup) await resource.cleanup();
            else {
              await resource.provider?.close();
              await resource.project.cleanup();
            }
          } catch {
            cleanup.push({
              confirmed: false,
              ownerId: resource.ownerId,
              processInstanceId: resource.instance,
              released: false,
              evidenceRefs: [],
              missingReason: 'owner-cleanup-failed',
            });
          }
        }
      } finally {
        ctx.workloadSessions.delete(cacheKey);
        stop();
        await freezeObservations('engine-final-tail');
        await loader.unregister();
      }
      return (finalReceipt = {
        files: [...files],
        rawRefs: allRefs,
        confirmed: cleanup.every((r) => r.confirmed),
        ownerId: cacheKey,
        processInstanceId: null,
        released: cleanup.every((r) => r.released),
        residentReason: null,
        evidenceRefs: cleanup.flatMap((r) => r.evidenceRefs),
        owners: cleanup,
      });
    })());
  const run = async (next) => {
    if (closed) throw new Error('Native resource closed');
    if (windowNumber >= 1000) throw new Error('Native window evidence budget exceeded');
    if (
      JSON.stringify({
        parameters: next.workload.config.parameters,
        dataset: next.workload.config.dataset ?? {},
      }) !== configSignature
    )
      throw new Error('Persistent native configuration changed');
    ({ dest, workload, signal, record, faults } = next);
    await mkdir(dest, { recursive: true });
    const firstFile = files.length,
      baseRound = windowNumber++ * (rounds + 16);
    observation.updateEngineCollectionContext({
      runId,
      scenarioId: workload.identity.journeyId,
      windowId: `${workload.window.phase}:${workload.window.iteration ?? 0}`,
    });
    try {
      if (!owners.length)
        for (let i = 0; i < concurrency; i++) {
          if (closed) throw Error('Native cleanup requested');
          const opening = createOwner(i);
          creating.push(opening);
          owners.push(await opening);
        }
      if (closed) throw Error('Native cleanup requested');
      const batchAbort = new AbortController();
      signal = signal ? AbortSignal.any([signal, batchAbort.signal]) : batchAbort.signal;
      const results = await Promise.allSettled(
        owners
          .map(async (owner, index) => {
            for (let i = 0; i < rounds; i++)
              await owner.turn(owner.project.steps[i % 4], baseRound + i);
            if (!(await owner.project.verify()).confirmed)
              throw new Error('Native project edit result differs');
            await owner.idle();
            if (faults) {
              const cases = [
                { kind: 'delay', delayMs: 25 },
                { kind: 'http-error', status: 429 },
                { kind: 'disconnect' },
                { kind: 'hang' },
              ];
              for (let i = 0; i < cases.length; i++) {
                const prior = await owner.turn(
                  { kind: `fault-${cases[i].kind}`, actions: [] },
                  baseRound + rounds + i * 2,
                  { fault: cases[i], timeoutMs: cases[i].kind === 'hang' ? 100 : deadlineMs },
                );
                const restored = await owner.turn(
                  {
                    kind: 'recovery-success',
                    actions: [{ tool: 'read', args: { path: 'module-0.txt' } }],
                  },
                  baseRound + rounds + i * 2 + 1,
                );
                if (
                  restored.outcome !== 'success' ||
                  prior.processInstanceId !== restored.processInstanceId
                )
                  throw new Error('Same-runtime recovery unconfirmed');
                recovery = {
                  confirmed: true,
                  ownerId: owner.ownerId,
                  processInstanceId: owner.instance,
                  evidenceRefs: [prior.restorationEvidence, restored.terminalEvidence],
                };
              }
              const failed = await owner.turn(
                {
                  kind: 'tool-failure',
                  actions: [{ tool: 'read', args: { path: 'intentionally-absent.txt' } }],
                },
                baseRound + rounds + 8,
              );
              if (!failed.toolErrors) throw new Error('Controlled tool failure not triggered');
              await owner.turn(
                {
                  kind: 'tool-recovery',
                  actions: [{ tool: 'read', args: { path: 'module-0.txt' } }],
                },
                baseRound + rounds + 9,
              );
              const timed = await owner.turn(
                {
                  kind: 'tool-timeout',
                  actions: [
                    {
                      tool: 'bash',
                      args: { command: 'node -e \"setTimeout(()=>{},10000)\"', timeout: 1 },
                    },
                  ],
                },
                baseRound + rounds + 10,
              );
              if (!timed.toolErrors) throw new Error('Native bash tool timeout not observed');
              await owner.turn(
                {
                  kind: 'tool-timeout-recovery',
                  actions: [{ tool: 'read', args: { path: 'module-0.txt' } }],
                },
                baseRound + rounds + 11,
              );
            } else
              await owner.turn(
                {
                  kind: 'after-idle-success',
                  actions: [{ tool: 'read', args: { path: 'module-0.txt' } }],
                },
                baseRound + rounds,
              );
          })
          .map((p) =>
            p.catch((error) => {
              batchAbort.abort(error);
              throw error;
            }),
          ),
      );
      const failure = results.find((r) => r.status === 'rejected');
      if (failure) throw failure.reason;
      if (workload.journey.id === 'engine-concurrent') {
        if (owners.length < 2)
          throw new Error('Native concurrent journey requires at least two owners');
        const pair = await Promise.allSettled(
          owners.map((owner, index) =>
            owner.turn(
              { kind: index === 0 ? 'concurrent-cancel' : 'concurrent-survivor', actions: [] },
              baseRound + rounds + 13,
              {
                timeoutMs: index === 0 ? 150 : deadlineMs,
                stream: { chunks: 50, intervalMs: 10, chunkBytes: 128 },
              },
            ),
          ),
        );
        if (
          pair.some((r) => r.status === 'rejected') ||
          pair[0].value.outcome !== 'cancelled' ||
          pair.slice(1).some((r) => r.value.outcome !== 'success')
        )
          throw new Error('Target owner cancellation/survivor terminal unavailable');
        const recovered = await owners[0].turn(
          {
            kind: 'concurrent-recovery',
            actions: [{ tool: 'read', args: { path: 'module-0.txt' } }],
          },
          baseRound + rounds + 14,
        );
        if (recovered.outcome !== 'success') throw new Error('Cancelled owner recovery failed');
        recovery = {
          confirmed: true,
          ownerId: owners[0].ownerId,
          processInstanceId: owners[0].instance,
          evidenceRefs: [pair[0].value.restorationEvidence, recovered.terminalEvidence],
          scope: 'native-owner-pool-no-UI',
        };
      }
    } catch (error) {
      await finalize();
      throw error;
    } finally {
      const diagnostics = observation.engineObservationDiagnostics();
      if (!persistent) await finalize();
      await freezeObservations('engine-observations');
      await save('engine-summary', {
        tier: 'real-path-synthetic-provider',
        runId,
        hostInstance,
        diagnostics,
        driverBudget: {
          maxBufferedSdk: 10000,
          maxWindows: 1000,
          stopped: observationBudgetExceeded,
        },
        records: frozenObservations + observations.length,
        cleanup,
        recovery,
        support: {
          engine: 'pi',
          route: 'loopback-synthetic',
          ordinary: 'native-runtime-only',
          companion: 'unsupported-without-product-owner',
          background: 'unsupported-without-product-Worker',
        },
        limitation:
          'Driver scopes correlate native boundaries but do not prove Cindy product operation identity or UI coverage',
      });
    }
    const returnedFiles = files.splice(firstFile);
    return {
      files: returnedFiles,
      workload: {
        cleanup: persistent
          ? {
              confirmed: false,
              ownerId: cacheKey,
              released: false,
              residentReason: 'run-scoped persistent native owners; final cleanup registered',
              evidenceRefs: [],
              owners: owners.map((o) => ({ ownerId: o.ownerId, processInstanceId: o.instance })),
            }
          : { confirmed: cleanup.every((r) => r.confirmed), owners: cleanup },
        recovery,
        visibility: { kind: 'native-no-UI' },
        execution: {
          requestedVariant: variant,
          actualVariant: variant,
          adapter: 'isolated-native',
          providerBoundary: 'synthetic-loopback',
          parameters: { turns: rounds, stepTimeoutMs: deadlineMs, concurrency },
        },
      },
    };
  };
  if (persistent) {
    ctx.workloadSessions.set(cacheKey, { run });
    registerCleanup?.({
      ownerId: cacheKey,
      scope: 'run',
      freeze: async () => ({ ownerId: cacheKey, instances: owners.map((o) => o.instance) }),
      cleanup: finalize,
    });
  }
  return run({ dest, workload, signal, record, faults });
}

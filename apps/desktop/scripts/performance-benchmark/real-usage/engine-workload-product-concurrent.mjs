import {
  engineRendererEvidence,
  enqueueOwnedScoreInput,
  waitForInputReady,
} from './engine-score-capture.mjs';
import { captureJourneyPageEnvironment } from './journey-score-environment.mjs';
import {
  isLocalCandidate,
  assertLocalCandidatePage,
  createLocalProductProvider,
  localWorkloadFailure,
  concurrentOverlapFailure,
} from './engine-workload-local.mjs';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { runUi } from './candidate-ui.mjs';
import { withEngineCaptureWindows } from './engine-workload-windows.mjs';
import {
  createProductOwner,
  observeProductOwner,
  selectProductRoute,
  projectStepProof,
} from './engine-workload-product.mjs';
import { exerciseComposition } from './desktop-workload-input.mjs';
import { createWorkloadProject, boundedInteger, workloadHash } from './engine-workload-project.mjs';
import {
  readEngineWindow,
  readInputQueueCapture,
  waitForEngineProductTurn,
  productTerminalBaseline,
  engineObservationRefs,
  engineIdentityEvidence,
  readEngineQueueCapture,
  readEngineStreamCapture,
} from './engine-workload-evidence.mjs';
import {
  projectEngineStreamCapture,
  engineStreamCaptureDescriptor,
  waitForEngineStreamReceipts,
} from './engine-workload-stream.mjs';
import {
  projectEngineQueueCapture,
  engineQueueCaptureDescriptor,
} from './engine-workload-queue.mjs';

/** Failure-only observations, separate from the action/terminal ledger. An
 * unsuccessful diagnostic read must not replace the original overlap failure. */
export async function captureFailedConcurrentInteraction({error,identity,interactionRef,windowRef,readEvents,save}){
 try{
  const events=(await readEvents()).filter(e=>e.schemaVersion==='collection-v1'&&e.runId===identity.runId&&e.buildId===identity.buildId&&e.scenarioId===identity.scenarioId&&e.processRole==='main'&&e.attributes?.ownerSessionId===identity.ownerId&&(e.attributes.captureWindowId??e.attributes.windowId)===identity.captureWindowId&&(e.attributes.operationWindowId??e.attributes.windowId)===identity.captureWindowId);
  const instances=[...new Set(events.map(e=>e.processInstanceId).filter(p=>typeof p==='string'&&p))];
  const proofs=events.slice(0,64).map(e=>Object.fromEntries(['schemaVersion','eventName','runId','buildId','scenarioId','processRole','processInstanceId','operationId','attemptId','clockDomain','monotonicMs','sequence'].map(k=>[k,e[k]]).concat([['attributes',Object.fromEntries(['ownerSessionId','sessionInstanceId','turnGeneration','windowId','operationWindowId','captureWindowId'].map(k=>[k,e.attributes[k]]))]])));
  const sdkIdentityRef=await save('failed-interaction-sdk-'+identity.roundIndex,{events:proofs});
  const failure=localWorkloadFailure(error);
  const envelope={protocol:'concurrent-unproven-interaction-v1',...identity,processInstanceId:instances.length===1?instances[0]:null,phase:failure.phase,reason:failure.reason,checks:failure.checks,failedChecks:failure.failedChecks,cancelDispatched:false,interactionRef,windowRef,sdkIdentityRef};
  error.failedInteractionEvidenceRefs=[await save('failed-interaction-'+identity.roundIndex,envelope)];
 }catch{ /* No success or replacement failure is invented if observation retention fails. */ }
}

/** Product owner pool: actual IPC dispatch/cancel, native streaming overlap and UI input. */
export async function runConcurrentProductWorkload({
  scene,
  ctx,
  root,
  dest,
  workload,
  signal,
  record,
  registerCleanup,
}) {
  const local = isLocalCandidate(workload);
  const variant = workload.window.variant,
    p = workload.config.parameters,
    route = selectProductRoute(workload);
  const concurrency = boundedInteger(p.concurrency, 2, 2, 16, 'concurrency'),
    turns = boundedInteger(p.turns, 4, 4, 1000, 'turns');
  const files = [],
    owners = [];
  await mkdir(dest, { recursive: true });
  let capture, cleanupReceipt;
  const save = async (name, value) => {
    const file = path.join(dest, name + '.json'),
      bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
    if (bytes.length > 4 * 1024 * 1024) throw Error('Concurrent evidence budget exceeded');
    await writeFile(file, bytes, { flag: 'wx' });
    files.push({ file });
    return {
      uri: path.relative(ctx.out, file).split(path.sep).join('/'),
      sha256: workloadHash(bytes),
      locator: { kind: 'json', pointer: '' },
      runId: ctx.runId,
      operationId: null,
      attemptId: null,
    };
  };
  const launchFile = path.join(ctx.accountOptions.base, ctx.accountOptions.id + '-launch.json'),
    launch = JSON.parse(await readFile(launchFile, 'utf8'));
  return runUi({
    ...ctx.accountOptions,
    deliveryOwner: { root: ctx.out, runId: ctx.runId, sceneId: scene.id },
    repo: root,
    mode: 'status',
    onPage: async ({ page, editor }) =>
      withEngineCaptureWindows(
        {
          root: ctx.out,
          split: true,
          page,
          launchFile,
          sceneId: scene.id,
          runId: ctx.runId,
          buildId: ctx.candidateBuild.asarSha256,
          save: async (name, raw, phase) => {
            if (name === 'collection-window-start') capture = raw.request;
            return save(phase?.index ? `${name}-${phase.index}-${phase.label}` : name, raw);
          },
        },
        async (windows) => {
          const auth = await page.evaluate(() => window.electronAPI.authInitialize());
          if (local) await assertLocalCandidatePage(page);
          if (!local && (!auth.isAuthenticated || !auth.canEnterApp))
            return { blocked: 'Dedicated candidate account unavailable; no login performed' };
          if (!capture) return { blocked: 'Concurrent product requires enabled SDK window' };
          const source = () =>
            path.join(
              path.dirname(launch.collectionDeliveryDirectory),
              'windows',
              capture.windowId,
              'source',
            );
          const pendingWork = new Set();
          let cleaning = false;
          const track =
            (fn) =>
            (...args) => {
              if (cleaning) return Promise.reject(new Error('Owner cleanup already requested'));
              const pending = Promise.resolve().then(() => fn(...args));
              pendingWork.add(pending);
              pending.then(
                () => pendingWork.delete(pending),
                () => pendingWork.delete(pending),
              );
              return pending;
            };
          const createOwned = track(createProductOwner),
            dispatchOwned = track(page.evaluate.bind(page));
          let cleanupInFlight;
          const cleanup = () =>
            (cleanupInFlight ??= (async () => {
              cleaning = true;
              await Promise.allSettled([...pendingWork]);
              if (cleanupReceipt?.confirmed) return cleanupReceipt;
              const receipts = [];
              for (const entry of owners) {
                const raw = await page
                  .evaluate(async (key) => {
                    const s = window[key],
                      owner = s?.owner;
                    if (!owner) return { confirmed: true, owner: null };
                    const api = window.electronAPI,
                      errors = [];
                    const attempt = async (fn) => {
                      try {
                        await fn();
                      } catch {
                        errors.push('owned-release-failed');
                      }
                    };
                    if (owner.sessionId)
                      await attempt(() => api.maker.abortSession(owner.sessionId));
                    if (owner.leadSessionId)
                      await attempt(() => api.maker.disableOrca(owner.leadSessionId));
                    for (const sid of [owner.sessionId, owner.leadSessionId].filter(Boolean))
                      await attempt(() => api.maker.closeSession(sid));
                    if (owner.botId)
                      await attempt(() =>
                        api.localDb.bots.update({ id: owner.botId, enabled: false }),
                      );
                    const active = await api.maker.listActive();
                    s.off?.();
                    delete window[key];
                    return {
                      confirmed:
                        !errors.length &&
                        !active.some((a) =>
                          [owner.sessionId, owner.leadSessionId].includes(a.sessionId),
                        ),
                      owner,
                      errors,
                    };
                  }, entry.key)
                  .catch(() => ({ confirmed: false, error: 'owner-release-unconfirmed' }));
                const providerRelease = await entry.localProvider?.close().catch(() => ({
                  confirmed: false,
                  reason: 'owned-provider-release-unconfirmed',
                }));
                const project = raw.confirmed
                  ? await entry.project.cleanup()
                  : { confirmed: false };
                const result = {
                  runId: ctx.runId,
                  ownerId: entry.owner?.sessionId ?? entry.key,
                  processInstanceId: entry.identity?.processInstanceId ?? null,
                  confirmed:
                    raw.confirmed &&
                    project.confirmed &&
                    (!providerRelease || providerRelease.confirmed),
                  released:
                    raw.confirmed &&
                    project.confirmed &&
                    (!providerRelease || providerRelease.confirmed),
                  providerRelease,
                  owner: raw,
                  project,
                };
                const ref = await save('cleanup-' + entry.index + '-' + randomUUID(), result);
                receipts.push({
                  ...result,
                  residentReason: null,
                  evidenceRefs: [
                    {
                      ...ref,
                      confirmation: { kind: 'owner-release', confirmedPointer: '/confirmed' },
                    },
                  ],
                  missingReason: result.processInstanceId
                    ? null
                    : 'Exact SDK process identity unavailable',
                });
              }
              cleanupReceipt = { confirmed: receipts.every((r) => r.confirmed), owners: receipts };
              return cleanupReceipt;
            })());
          registerCleanup?.({ ownerId: 'product-pool:' + randomUUID(), cleanup });
          const cancelAll = () => {
            for (const entry of owners)
              if (entry.owner)
                void page
                  .evaluate(
                    (sid) => window.electronAPI.maker.abortSession(sid),
                    entry.owner.sessionId,
                  )
                  .catch(() => {});
          };
          signal?.addEventListener('abort', cancelAll, { once: true });
          let recovery,
            failureStage = 'concurrent-driver';
          try {
            for (let i = 0; i < concurrency; i++) {
              signal?.throwIfAborted();
              if (cleaning) throw Error('Owner cleanup already requested');
              const entry = {
                index: i,
                key: 'workload-' + randomUUID(),
                project: await track(createWorkloadProject)(path.join(dest, 'scratch'), {
                  seed: `${workload.window.seed}:${i}`,
                }),
              };
              owners.push(entry);
              if (local)
                entry.localProvider = await track(createLocalProductProvider)({
                  page,
                  ownerId: entry.key,
                  runId: ctx.runId,
                });
              entry.route = entry.localProvider?.route ?? route;
              failureStage = 'session-create';
              entry.owner = await createOwned(page, {
                mode: variant.mode,
                route: entry.route,
                botId: 'workload_' + randomUUID().replaceAll('-', ''),
                workingDir: entry.project.root,
                title: `Workload ${ctx.runId} ${i}`,
                key: entry.key,
              });
              failureStage = 'concurrent-driver';
              await observeProductOwner(page, {
                key: entry.key,
                sid: entry.owner.sessionId,
                engine: variant.engine,
              });
              await save('owner-' + i, {
                owner: entry.owner,
                project: entry.project.entries,
                datasetId: entry.project.datasetId,
              });
            }
            let pairIdle = true;
            const runRound = async (round, { cancel = false, recover = false } = {}) => {
              await windows.rotate(`round-${round}`, { confirmedIdle: pairIdle });
              await page.evaluate(
                (keys) => {
                  for (const key of keys) {
                    const s = window[key];
                    s.minGeneration = s.nativeOwner?.turnGeneration ?? s.minGeneration ?? -1;
                    Object.assign(s, {
                      armed: true,
                      terminal: null,
                      events: [],
                      nativeOwner: null,
                      streamFirst: null,
                      streamLast: null,
                      streamChunks: 0,
                      outputTail: '',
                      outputMarkers: {
                        code: false,
                        table: false,
                        mermaid: false,
                        paragraphs: false,
                      },
                    });
                  }
                },
                owners.map((e) => e.key),
              );
              const baseline = productTerminalBaseline(
                await readEngineWindow(source(), {
                  runId: ctx.runId,
                  windowId: capture.windowId,
                }),
                ctx.runId,
              );
              failureStage = 'session-send';
              pairIdle = false;
              const dispatch = await Promise.allSettled(
                owners.map(async (entry) => {
                  const project = entry.project,
                    kind = recover ? 'recovery-read' : project.steps[round % 4].kind;
                  const prompt = recover
                    ? `Read ${path.join(project.root, 'result.txt')} with a tool.`
                    : kind === 'project-read'
                      ? `Read ${path.join(project.root, 'src/index.js')} and ${path.join(project.root, 'README.md')} with tools.`
                      : kind === 'project-search'
                        ? `Search ${project.root} for state=before using tools and read a matching file.`
                        : kind === 'project-edit'
                          ? `Write exactly ${JSON.stringify(project.changed)} to ${path.join(project.root, 'result.txt')} and read it back.`
                          : 'Write a detailed multi-section explanation with code, tables and Mermaid. Stream at least 200 numbered paragraphs.';
                  entry.localProvider?.begin(
                    recover
                      ? { actions: [{ tool: 'read', args: { path: 'result.txt' } }] }
                      : project.steps[round % 4],
                    {
                      id: randomUUID(),
                      stream: cancel
                        ? {
                            chunks: 200,
                            intervalMs: 30,
                            ...workload.config.dataset?.engine?.stream,
                          }
                        : workload.config.dataset?.engine?.stream,
                    },
                  );
                  const accepted = await dispatchOwned(
                    async ({ key, owner, prompt, route }) => {
                      const s = window[key];
                      s.startScoreProbe();
                      s.dispatchAt = performance.now();
                      const api = window.electronAPI;
                      return owner.mode === 'worker'
                        ? api.maker.dispatchOrcaUiAssignment(
                            owner.leadSessionId,
                            owner.sessionId,
                            prompt,
                            Date.now(),
                            false,
                          )
                        : api.maker.send(owner.sessionId, prompt, {
                            agentKind: route.harness,
                            model: route.model,
                            workingDir: owner.workingDir,
                            ...(route.permissionMode
                              ? { permissionMode: route.permissionMode }
                              : {}),
                            vendorOptions: { providerId: route.providerId },
                          });
                    },
                    { key: entry.key, owner: entry.owner, prompt, route: entry.route },
                  );
                  if (accepted?.accepted !== true && accepted?.ok !== true)
                    throw Error('Product did not accept owner dispatch');
                  return { entry, kind, accepted: true };
                }),
              );
              if (dispatch.some((r) => r.status === 'rejected')) {
                cancelAll();
                throw Error('One or more owner dispatches failed');
              }
              failureStage = 'concurrent-driver';
              let interaction = null;
              for (const entry of owners) entry.scoreQueueInput = null;
              if (cancel) {
                await page.waitForFunction(
                  (keys) =>
                    keys.every((key) => window[key].streamChunks > 0 && !window[key].terminal),
                  owners.map((e) => e.key),
                  { timeout: p.stepTimeoutMs },
                );
                const target = owners[0],
                  other = owners.at(-1);
                other.scoreQueueInput = await enqueueOwnedScoreInput(page, {
                  owner: other.owner,
                  route: other.route,
                  clientId: 'queue-score-' + randomUUID(),
                });
                if (!other.scoreQueueInput.pendingConfirmed)
                  throw Error('Second owned input was not observed pending');
                await page.evaluate((o) => {
                  location.hash =
                    o.mode === 'buddy'
                      ? '/bots/' + o.botId + '/session/' + o.sessionId
                      : '/cc-agent/' + o.sessionId;
                }, target.owner);
                await waitOwnerVisible(page, target, p.stepTimeoutMs);
                const input = await exerciseComposition({
                  page,
                  editor: editor.first(),
                  signal,
                  streamSessionId: target.owner.sessionId,
                  streamOverlapWaitMs: Math.min(1000, p.stepTimeoutMs),
                });
                await page.waitForFunction(
                  () =>
                    [...document.querySelectorAll('[data-scroll-container]')].some(
                      (e) =>
                        e.scrollHeight > e.clientHeight && e.getBoundingClientRect().height > 0,
                    ),
                  null,
                  { timeout: p.stepTimeoutMs },
                );
                const before = await ownerViewport(page, target, owners);
                const pane = page.locator('[data-scroll-container]:visible').first();
                await pane.hover();
                await page.mouse.wheel(0, before.scroll.top > 0 ? -800 : 800);
                await page.evaluate(
                  () =>
                    new Promise((resolve) =>
                      requestAnimationFrame(() => requestAnimationFrame(resolve)),
                    ),
                );
                const after = await ownerViewport(page, target, owners);
                const scrollChanged =
                  after.scroll.top !== before.scroll.top ||
                  JSON.stringify(after.visibleIds) !== JSON.stringify(before.visibleIds);
                await page.evaluate((o) => {
                  location.hash =
                    o.mode === 'buddy'
                      ? '/bots/' + o.botId + '/session/' + o.sessionId
                      : '/cc-agent/' + o.sessionId;
                }, other.owner);
                await waitOwnerVisible(page, other, p.stepTimeoutMs);
                const switched = await ownerViewport(page, other, owners);
                const ui = {
                  before,
                  after,
                  switched,
                  scrollChanged,
                  switchConfirmed: switched.routeMatches && switched.visibleIds.length > 0,
                };
                input.ownerId = target.owner.sessionId;
                interaction = {
                  input,
                  ui,
                  overlapConfirmed:
                    input.overlapsStream &&
                    scrollChanged &&
                    ui.switchConfirmed &&
                    [before, after, switched].every((v) => v.active.every((e) => e.active)),
                };
                const interactionRef=await save('interaction-' + round, interaction);
                if (!interaction.overlapConfirmed){
                  const error=concurrentOverlapFailure(round,{streamOverlap:input.overlapsStream,scrollChanged,switchConfirmed:ui.switchConfirmed,ownersActive:[before,after,switched].every(v=>v.active.every(e=>e.active))});
                  await captureFailedConcurrentInteraction({error,identity:{runId:ctx.runId,buildId:ctx.candidateBuild.asarSha256,scenarioId:scene.id,captureWindowId:capture.windowId,ownerId:target.owner.sessionId,roundIndex:round},interactionRef,windowRef:windows.current.startEvidence,readEvents:()=>readEngineWindow(source(),{runId:ctx.runId,windowId:capture.windowId}),save});
                  throw error;
                }
                // Cancel exact owners while leaving the final owner as a success/control stream.
                for (const entry of owners.slice(0, -1))
                  await page.evaluate(
                    async ({ sid, key }) => {
                      window[key].cancelAt = performance.now();
                      await window.electronAPI.maker.abortSession(sid);
                    },
                    { sid: entry.owner.sessionId, key: entry.key },
                  );
              }
              const settled = await Promise.allSettled(
                owners.map(async (entry) => {
                  await page.waitForFunction((key) => window[key]?.terminal !== null, entry.key, {
                    timeout: p.stepTimeoutMs,
                  });
                  const native = await page.evaluate((key) => {
                    const s = window[key];
                    s.armed = false;
                    s.stopScoreProbe?.();
                    return {
                      rendererOwnerToken: s.rendererOwnerToken,
                      timeOrigin: s.timeOrigin,
                      clockDomain: s.clockDomain,
                      firstVisibleDomAt: s.firstVisibleDomAt,
                      visibleMessageId: s.visibleMessageId,
                      feedbackProbeDiagnostics: s.feedbackProbeDiagnostics,
                      terminalAt: s.terminalAt,
                      terminal: s.terminal,
                      events: s.events,
                      nativeOwner: s.nativeOwner,
                      outputMarkers: s.outputMarkers,
                      streamFirst: s.streamFirst,
                      streamLast: s.streamLast,
                      streamChunks: s.streamChunks,
                      dispatchAt: s.dispatchAt,
                      cancelAt: s.cancelAt ?? null,
                    };
                  }, entry.key);
                  const outcome = native.terminal.cancelled
                    ? 'cancelled'
                    : native.terminal.type === 'error'
                      ? 'failure'
                      : 'success';
                  const expected =
                    cancel && entry.index < owners.length - 1 ? 'cancelled' : 'success';
                  const { joined, receipt: sdkReceiptWait } = await waitForEngineProductTurn(
                    () =>
                      readEngineWindow(source(), {
                        runId: ctx.runId,
                        windowId: capture.windowId,
                      }),
                    {
                      runId: ctx.runId,
                      windowId: capture.windowId,
                      ownerSessionId: entry.owner.sessionId,
                      baseline,
                      rendererTurnToken: native.rendererOwnerToken,
                      signal,
                    },
                  );
                  if (!joined.identity.operationId) {
                    await save(`sdk-wait-${round}-${entry.index}`, {
                      sdkReceiptWait,
                      identity: joined.identity,
                      collectionWindow: windows.current,
                    });
                    throw Error('Exact SDK owner terminal unavailable before window rotation');
                  }
                  if (entry.scoreQueueInput) {
                    const ready = await waitForInputReady(page, entry.owner.sessionId, {
                      signal,
                      timeoutMs: p.stepTimeoutMs,
                    });
                    if (!ready.confirmed)
                      throw Error('Queued same-owner workload did not settle ready');
                    let queueRows = [];
                    const until = performance.now() + 3000;
                    do {
                      queueRows = (
                        await readInputQueueCapture(source(), {
                          runId: ctx.runId,
                          windowId: capture.windowId,
                        })
                      ).filter(
                        (r) =>
                          r.attributes?.ownerSessionId === entry.owner.sessionId &&
                          r.attributes.clientId === entry.scoreQueueInput.clientId,
                      );
                      if (queueRows.some((r) => r.attributes.phase === 'dequeued')) break;
                      await delay(50, undefined, { signal });
                    } while (performance.now() < until);
                    entry.scoreQueueInput.sdkEvents = queueRows;
                    entry.scoreQueueInput.settledReady = ready;
                  }
                  entry.identity = joined.identity;
                  const sdk = await save(`sdk-${round}-${entry.index}`, { events: joined.events });
                  const stepKind = recover ? 'recovery-read' : entry.project.steps[round % 4].kind;
                  const verification =
                    stepKind === 'project-edit' ? await entry.project.verify() : null;
                  const raw = {
                    ...joined.identity,
                    sdkReceiptWait,
                    collectionWindow: windows.current,
                    stepKind,
                    stepProof: projectStepProof(
                      stepKind,
                      native.events,
                      verification,
                      native.outputMarkers,
                    ),
                    ownerId: entry.owner.sessionId,
                    kind: recover
                      ? 'owner-recovery'
                      : cancel
                        ? 'owner-cancel-control'
                        : 'owner-project',
                    accepted: true,
                    confirmed: true,
                    activityCount: 1,
                    outcome,
                    expected,
                    native,
                    environment: await captureJourneyPageEnvironment(page),
                    modelEvidence: entry.localProvider
                      ? {
                          source: 'owned-loopback',
                          modelId: entry.route.model,
                          definition: 'deterministic-workload-v1',
                          providerDefinitionSha256: workloadHash(
                            await readFile(
                              new URL('./fault-workload-provider.mjs', import.meta.url),
                            ),
                          ),
                        }
                      : { source: 'product-route', modelId: entry.route.model },
                    scoreEvidence: {
                      schemaVersion: 1,
                      sdkEvents: joined.events,
                      sdkSource: sdk,
                      renderer: engineRendererEvidence(native, entry.owner.sessionId),
                      queueInput: entry.scoreQueueInput,
                    },
                    interaction,
                  };
                  const restoration = await entry.localProvider?.restore();
                  raw.providerReceipts = entry.localProvider?.drain() ?? [];
                  raw.restoration = restoration ?? null;
                  const ref = await save(`round-${round}-${entry.index}`, raw);
                  const action = {
                    kind: raw.kind,
                    stepKind: raw.stepKind,
                    productOutcome: outcome,
                    triggerObserved: true,
                    activityCount: 1,
                    identity: joined.identity,
                    identityEvidence: engineIdentityEvidence(joined.events, sdk, joined.identity),
                    evidenceRefs: [
                      {
                        ...ref,
                        confirmation: {
                          kind: 'input-accepted',
                          confirmedPointer: '/accepted',
                          countPointer: '/activityCount',
                        },
                      },
                    ],
                    terminal: {
                      confirmed: true,
                      outcome,
                      evidenceRefs: [
                        {
                          ...ref,
                          confirmation: {
                            kind: 'product-terminal',
                            confirmedPointer: '/confirmed',
                            outcomePointer: '/outcome',
                          },
                        },
                      ],
                    },
                    observations: engineObservationRefs(
                      joined.events,
                      sdk,
                      workload.journey.expectedSdk.filter(
                        (point) =>
                          !['engine-queue-batch', 'desktop-stream.terminal'].includes(
                            point.pointId,
                          ),
                      ),
                    ),
                    tier: 'real-client',
                  };
                  return {
                    ref,
                    action,
                    ownerSessionId: entry.owner.sessionId,
                    outcomeMatches: outcome === expected,
                  };
                }),
              );
              if (settled.some((r) => r.status === 'rejected')) {
                cancelAll();
                for (const item of settled)
                  if (item.status === 'fulfilled') await record(item.value.action);
                throw Error('Owner terminal or evidence unavailable');
              }
              const completed = settled.map((r) => r.value);
              const queueExpectation = workload.journey.expectedSdk.find(
                (point) => point.pointId === 'engine-queue-batch',
              );
              if (queueExpectation) {
                const target = completed.at(-1);
                if (queueExpectation.associationScope !== 'process-capture-window')
                  target.action.observations.push({
                    pointId: 'engine-queue-batch',
                    status: 'missing',
                    reason: 'Queue requires explicitly authorized process-capture-window scope',
                    evidenceRefs: [],
                  });
                else {
                  const projection = projectEngineQueueCapture(
                    await readEngineQueueCapture(source(), {
                      runId: ctx.runId,
                      windowId: capture.windowId,
                    }),
                    {
                      identity: target.action.identity,
                      ownerSessionId: target.ownerSessionId,
                      buildId: ctx.candidateBuild.asarSha256,
                      captureWindowId: capture.windowId,
                      scenarioId: scene.id,
                    },
                  );
                  const queueRef = await save(`queue-capture-${round}`, projection);
                  const descriptor = engineQueueCaptureDescriptor(projection, queueRef);
                  target.action.observations.push(descriptor);
                  // Exact owner terminal is an identity proof, not a process-only inference.
                  if (descriptor.association)
                    target.action.identityEvidence.push(descriptor.association.evidenceRefs[1]);
                }
              }
              const streamExpectation = workload.journey.expectedSdk.find(
                (point) => point.pointId === 'desktop-stream.terminal',
              );
              if (streamExpectation) {
                const { projections, receipt: receiptWait } = await waitForEngineStreamReceipts(
                  async () => {
                    const streamRows = await readEngineStreamCapture(source(), {
                      runId: ctx.runId,
                      windowId: capture.windowId,
                    });
                    return completed.map((item) =>
                      projectEngineStreamCapture(streamRows, {
                        identity: item.action.identity,
                        ownerSessionId: item.ownerSessionId,
                        buildId: ctx.candidateBuild.asarSha256,
                        captureWindowId: capture.windowId,
                        scenarioId: scene.id,
                      }),
                    );
                  },
                  { signal },
                );
                for (const [index, item] of completed.entries()) {
                  if (streamExpectation.associationScope !== 'engine-message-stream') {
                    item.action.observations.push({
                      pointId: 'desktop-stream.terminal',
                      status: 'missing',
                      reason: 'Stream requires exact persisted-message bridge scope',
                      evidenceRefs: [],
                    });
                    continue;
                  }
                  const projection = projections[index],
                    streamRef = await save(`stream-capture-${round}-${index}`, {
                      ...projection,
                      receiptWait,
                    });
                  item.action.observations.push(
                    engineStreamCaptureDescriptor(projection, streamRef),
                  );
                  item.action.identityEvidence.push(
                    ...engineIdentityEvidence(projection.events, streamRef, item.action.identity),
                  );
                }
              }
              for (const item of completed) await record(item.action);
              if (completed.some((item) => !item.outcomeMatches))
                throw Error('Owner terminal differs from intended cancellation/control');
              pairIdle = true;
              return completed.map((item) => item.ref);
            };
            for (let i = 0; i < turns; i++)
              await runRound(i, {
                cancel: workload.journey.id === 'engine-concurrent' && i === turns - 1,
              });
            const refs = await runRound(turns, { recover: true });
            recovery = {
              confirmed: true,
              evidenceRefs: refs,
              reason:
                'Same product owner sessions recovered after targeted cancel; final control owner succeeded',
            };
            for (const entry of owners)
              if (!(await entry.project.verify()).confirmed)
                throw Error('Concurrent project edit unverified');
          } catch (error) {
            await save('concurrent-driver-failure', localWorkloadFailure(error, failureStage));
            throw error;
          } finally {
            signal?.removeEventListener('abort', cancelAll);
            await cleanup();
            if (cleanupReceipt?.confirmed)
              await windows.rotate('cleanup-gap', { confirmedIdle: true });
          }
          return {
            files,
            workload: {
              cleanup: cleanupReceipt,
              recovery,
              visibility: { kind: 'product-owner-pool-with-UI-overlap' },
              execution: {
                requestedVariant: variant,
                actualVariant: variant,
                adapter: 'candidate',
                providerBoundary: local ? 'synthetic-loopback' : 'real-provider',
                parameters: {
                  turns,
                  stepTimeoutMs: p.stepTimeoutMs,
                  concurrency,
                  additionalRecoveryTurns: 1,
                },
              },
            },
          };
        },
      ),
  });
}

async function waitOwnerVisible(page, entry, timeout) {
  await page.waitForFunction(
    ({ key, sid }) =>
      location.hash.includes(sid) &&
      [...document.querySelectorAll('[data-message-client-id]')].some(
        (e) =>
          window[key]?.messageIds?.includes(e.dataset.messageClientId) &&
          e.getBoundingClientRect().height > 0,
      ),
    { key: entry.key, sid: entry.owner.sessionId },
    { timeout },
  );
}
export async function ownerViewport(page, entry, owners) {
  return page.evaluate(
    ({ key, sid, keys }) => {
      const ids = window[key]?.messageIds ?? [],
        rows = [...document.querySelectorAll('[data-message-client-id]')].filter((e) =>
          ids.includes(e.dataset.messageClientId),
        );
      const pane = rows[0]?.closest('[data-scroll-container]'),
        box = pane?.getBoundingClientRect();
      const visible = rows.filter((e) => {
        const b = e.getBoundingClientRect();
        return (
          b.height > 0 &&
          b.width > 0 &&
          b.bottom > Math.max(0, box?.top ?? 0) &&
          b.top < Math.min(innerHeight, box?.bottom ?? innerHeight)
        );
      });
      return {
        sessionId: sid,
        routeMatches: location.hash.includes(sid),
        at: performance.now(),
        timeOrigin: performance.timeOrigin,
        clock: 'renderer-performance',
        visibility: document.visibilityState,
        scroll: {
          top: pane?.scrollTop ?? null,
          height: pane?.scrollHeight ?? null,
          clientHeight: pane?.clientHeight ?? null,
        },
        visibleIds: visible.map((e) => e.dataset.messageClientId),
        geometry: visible.map((e) => {
          const b = e.getBoundingClientRect();
          return { id: e.dataset.messageClientId, top: b.top, bottom: b.bottom };
        }),
        active: keys.map((k) => ({
          key: k,
          active: !window[k]?.terminal,
          first: window[k]?.streamFirst ?? null,
          last: window[k]?.streamLast ?? null,
        })),
      };
    },
    { key: entry.key, sid: entry.owner.sessionId, keys: owners.map((e) => e.key) },
  );
}

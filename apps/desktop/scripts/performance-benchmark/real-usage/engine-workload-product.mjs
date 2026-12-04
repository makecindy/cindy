import {
  installEngineScoreProbe,
  engineRendererEvidence,
  captureInputReadiness,
  inputProjectionReady,
  waitForInputReady,
  waitForOwnedEngineView,
} from './engine-score-capture.mjs';
import { captureJourneyPageEnvironment } from './journey-score-environment.mjs';
import {
  isLocalCandidate,
  localCandidatePreflight,
  assertLocalCandidatePage,
  createLocalProductProvider,
  localProductSteps,
  localWorkloadFailure,
} from './engine-workload-local.mjs';
import { randomUUID } from 'node:crypto';
import path from 'node:path';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { setTimeout as delay } from 'node:timers/promises';
import { runUi } from './candidate-ui.mjs';
import { withEngineCaptureWindows } from './engine-workload-windows.mjs';
import { createWorkloadProject, boundedInteger, workloadHash } from './engine-workload-project.mjs';
import {
  readEngineWindow,
  waitForEngineProductTurn,
  retainProductCleanupOwner,
  productTerminalBaseline,
  sameProductRecoveryOwner,
  engineObservationRefs,
  engineIdentityEvidence,
} from './engine-workload-evidence.mjs';

/** Concrete preload/IPC adapter. Existing dedicated profile only; no automatic login. */
export async function runProductOwnerWorkload({
  scene,
  ctx,
  root,
  dest,
  workload,
  signal,
  record,
  registerCleanup,
}) {
  const variant = workload.window.variant,
    local = isLocalCandidate(workload);
  const effectiveConcurrency = workload.config.parameters.concurrency;
  let route = selectProductRoute(workload);
  if (local && localCandidatePreflight(workload))
    return { blocked: localCandidatePreflight(workload) };
  if (!ctx.accountOptions || !ctx.workloadIsolatedClient)
    return { blocked: 'Requires validated isolated candidate launch' };
  if (
    !local &&
    (!route ||
      route.harness !== variant.engine ||
      route.route !== variant.route ||
      typeof route.model !== 'string' ||
      !route.providerId)
  )
    return { blocked: 'Exact preconfigured productRoute required; no route substitution' };
  if (variant.mode === 'worker' && variant.engine === 'pi')
    return { blocked: 'maker.enableOrca.workerAgent supports claude-code|codex only (preload.ts)' };
  if (workload.journey.id === 'engine-concurrent' || effectiveConcurrency > 1) {
    const { runConcurrentProductWorkload } =
      await import('./engine-workload-product-concurrent.mjs');
    return runConcurrentProductWorkload({
      scene,
      ctx,
      root,
      dest,
      workload,
      signal,
      record,
      registerCleanup,
    });
  }
  if (effectiveConcurrency !== 1)
    return {
      blocked:
        'Candidate owner concurrency requires concurrent window ownership; isolated-native supports owner concurrency',
    };
  const turns = boundedInteger(workload.config.parameters.turns, 4, 4, 1000, 'turns'),
    files = [];
  await mkdir(dest, { recursive: true });
  const save = async (name, value) => {
    const file = path.join(dest, name + '.json'),
      bytes = Buffer.from(JSON.stringify(value, null, 2) + '\n');
    if (bytes.length > 4 * 1024 * 1024) throw Error('Product evidence JSON budget exceeded');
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
  const launchFile = path.join(ctx.accountOptions.base, ctx.accountOptions.id + '-launch.json');
  const launch = JSON.parse(await readFile(launchFile, 'utf8'));
  let capture;
  return runUi({
    ...ctx.accountOptions,
    deliveryOwner: { root: ctx.out, runId: ctx.runId, sceneId: scene.id },
    repo: root,
    mode: 'status',
    onPage: async ({ page }) =>
      withEngineCaptureWindows(
        {
          root: ctx.out,
          split: local && workload.journey.id === 'fault-recovery',
          page,
          launchFile,
          sceneId: scene.id,
          runId: ctx.runId,
          buildId: ctx.candidateBuild.asarSha256,
          save: async (name, value, phase) => {
            if (name === 'collection-window-start') capture = value.request;
            return save(phase?.index ? `${name}-${phase.index}-${phase.label}` : name, value);
          },
        },
        async (windows) => {
          if (local) await assertLocalCandidatePage(page);
          const authenticated =
            local ||
            (await page.evaluate(async () => {
              const s = await window.electronAPI.authInitialize();
              return s.isAuthenticated === true && s.canEnterApp === true;
            }));
          if (!authenticated)
            return { blocked: 'Candidate has no usable account; adapter does not authenticate' };
          if (!capture)
            return { blocked: 'Engine product association requires enabled SDK window' };
          const sourceDirectory = () =>
            path.join(
              path.dirname(launch.collectionDeliveryDirectory),
              'windows',
              capture.windowId,
              'source',
            );
          const ownerKey = 'workload-' + randomUUID(),
            botId = 'workload_' + randomUUID().replaceAll('-', '');
          const project = await createWorkloadProject(path.join(dest, 'scratch'), {
            seed: workload.window.seed,
          });
          let localProvider,
            failureStage = 'product-driver',
            recovery = null,
            priorFault = null;
          let owner = null,
            cleanupReceipt,
            cleanupOwner = null;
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
              const released = await page
                .evaluate(async (key) => {
                  const api = window.electronAPI,
                    s = window[key],
                    o = s?.owner;
                  if (!o) return { confirmed: true, owner: null };
                  const errors = [];
                  const attempt = async (fn) => {
                    try {
                      await fn();
                    } catch {
                      errors.push('owned-release-failed');
                    }
                  };
                  if (o.sessionId) await attempt(() => api.maker.abortSession(o.sessionId));
                  if (o.leadSessionId) await attempt(() => api.maker.disableOrca(o.leadSessionId));
                  for (const sid of [o.sessionId, o.leadSessionId].filter(Boolean))
                    await attempt(() => api.maker.closeSession(sid));
                  if (o.botId)
                    await attempt(() => api.localDb.bots.update({ id: o.botId, enabled: false }));
                  const active = await api.maker.listActive();
                  s.off?.();
                  delete window[key];
                  return {
                    confirmed:
                      !errors.length &&
                      !active.some((r) => [o.sessionId, o.leadSessionId].includes(r.sessionId)),
                    owner: o,
                    errors,
                    retainedProfile: o.botId
                      ? 'owned synthetic buddy paused in dedicated profile for audit'
                      : null,
                  };
                }, ownerKey)
                .catch(() => ({
                  confirmed: false,
                  owner: null,
                  errors: ['owner-release-unconfirmed'],
                }));
              const providerRelease = await localProvider
                ?.close()
                .catch(() => ({ confirmed: false, reason: 'owned-provider-release-unconfirmed' }));
              const removed = released.confirmed ? await project.cleanup() : { confirmed: false };
              const raw = {
                runId: ctx.runId,
                ownerId: released.owner?.sessionId ?? ownerKey,
                processInstanceId: cleanupOwner?.identity.processInstanceId ?? null,
                lastProvenOwner: cleanupOwner,
                confirmed:
                  released.confirmed &&
                  removed.confirmed &&
                  (!providerRelease || providerRelease.confirmed),
                released:
                  released.confirmed &&
                  removed.confirmed &&
                  (!providerRelease || providerRelease.confirmed),
                providerRelease,
                release: released,
                project: removed,
              };
              const ref = await save('product-cleanup-' + randomUUID(), raw);
              cleanupReceipt = {
                ...raw,
                residentReason: null,
                evidenceRefs: [
                  {
                    ...ref,
                    confirmation: { kind: 'owner-release', confirmedPointer: '/confirmed' },
                  },
                ],
                missingReason: raw.processInstanceId
                  ? null
                  : 'No exact SDK process identity before owner release',
              };
              return cleanupReceipt;
            })());
          registerCleanup?.({ ownerId: ownerKey, cleanup });
          try {
            if (local) {
              localProvider = await track(createLocalProductProvider)({
                page,
                ownerId: ownerKey,
                runId: ctx.runId,
              });
              route = localProvider.route;
            }
            failureStage = 'session-create';
            owner = await createOwned(page, {
              mode: variant.mode,
              route,
              botId,
              workingDir: project.root,
              title: `Workload ${workload.identity.runId}`,
              key: ownerKey,
            });
            failureStage = 'product-driver';
            await save('product-owner', {
              owner,
              variant,
              datasetId: project.datasetId,
              projectRoot: project.root,
              projectAccess: 'absolute tool paths; actual workingDir retained independently',
            });
            await observeProductOwner(page, {
              key: ownerKey,
              sid: owner.sessionId,
              engine: variant.engine,
            });
            const abort = () => {
              void page
                .evaluate((sid) => window.electronAPI.maker.abortSession(sid), owner.sessionId)
                .catch(() => {});
            };
            signal?.addEventListener('abort', abort, { once: true });
            try {
              const steps = localProductSteps(
                project,
                turns,
                local && workload.journey.id === 'fault-recovery',
              );
              let pairIdle = true;
              for (let i = 0; i < steps.length; i++) {
                signal?.throwIfAborted();
                if (cleaning) throw Error('Owner cleanup already requested');
                if (windows.split && (i === 0 || (i >= turns && (i - turns) % 2 === 0)))
                  await windows.rotate(i === 0 ? 'project' : `fault-pair-${(i - turns) / 2}`, {
                    confirmedIdle: pairIdle,
                  });
                const step = steps[i];
                const commands = {
                  'project-read': `Read ${path.join(project.root, 'src/index.js')} and ${path.join(project.root, 'README.md')} with tools.`,
                  'project-search': `Search the files in ${project.root} for state=before and read one matching record.`,
                  'project-edit': `Write exactly ${JSON.stringify(project.changed)} to ${path.join(project.root, 'result.txt')} and read it back.`,
                  'structured-output':
                    'Produce multiple paragraphs, code, a table and a Mermaid graph.',
                };
                await page.evaluate((key) => {
                  const s = window[key];
                  s.minGeneration = s.nativeOwner?.turnGeneration ?? s.minGeneration ?? -1;
                  s.armed = true;
                  s.terminal = null;
                  s.events = [];
                  s.nativeOwner = null;
                  s.outputTail = '';
                  s.outputMarkers = {
                    code: false,
                    table: false,
                    mermaid: false,
                    paragraphs: false,
                  };
                }, ownerKey);
                const baseline = productTerminalBaseline(
                  await readEngineWindow(sourceDirectory(), {
                    runId: ctx.runId,
                    windowId: capture.windowId,
                  }),
                  ctx.runId,
                );
                localProvider?.begin(step, {
                  id: randomUUID(),
                  fault: step.fault,
                  stream: workload.config.dataset?.engine?.stream,
                });
                failureStage = 'session-send';
                const viewPreparation =
                  workload.journey.id === 'engine-project'
                    ? await waitForOwnedEngineView(page, {
                        key: ownerKey,
                        ownerId: owner.sessionId,
                        timeoutMs: workload.config.parameters.stepTimeoutMs,
                        signal,
                      })
                    : null;
                if (viewPreparation) {
                  await save(`product-view-preparation-${i}`, viewPreparation);
                  if (!viewPreparation.confirmed)
                    throw Error(
                      'Exact owned project view did not become interactive before dispatch',
                    );
                }
                pairIdle = false;
                const dispatched = await dispatchOwned(
                  async ({ key, owner, prompt, route }) => {
                    const s = window[key];
                    s.startScoreProbe();
                    s.dispatchAt = performance.now();
                    const api = window.electronAPI;
                    if (owner.mode === 'worker')
                      return api.maker.dispatchOrcaUiAssignment(
                        owner.leadSessionId,
                        owner.sessionId,
                        prompt,
                        Date.now(),
                        false,
                      );
                    return api.maker.send(owner.sessionId, prompt, {
                      agentKind: route.harness,
                      model: route.model,
                      workingDir: owner.workingDir,
                      ...(route.permissionMode ? { permissionMode: route.permissionMode } : {}),
                      vendorOptions: { providerId: route.providerId },
                    });
                  },
                  {
                    key: ownerKey,
                    owner,
                    prompt:
                      commands[step.kind] ??
                      'Continue the owned local synthetic workload with tools.',
                    route,
                  },
                );
                if (dispatched?.accepted !== true)
                  throw Error('Product rejected workload dispatch');
                failureStage = 'product-driver';
                let readinessBefore = null,
                  restoration = null,
                  recoveryStart = null;
                if (step.cancelAfterFault) {
                  const until = performance.now() + workload.config.parameters.stepTimeoutMs;
                  while (!localProvider.hasFault()) {
                    signal?.throwIfAborted();
                    if (performance.now() >= until) throw Error('Controlled fault was not reached');
                    await delay(10, undefined, { signal });
                  }
                  readinessBefore = await captureInputReadiness(page, owner.sessionId);
                  recoveryStart = performance.now();
                  restoration = await localProvider.restore();
                  await page.evaluate(
                    ({ sid, key }) => {
                      window[key].cancelAt = performance.now();
                      return window.electronAPI.maker.abortSession(sid);
                    },
                    { sid: owner.sessionId, key: ownerKey },
                  );
                }
                await page.waitForFunction((key) => window[key]?.terminal !== null, ownerKey, {
                  timeout: workload.config.parameters.stepTimeoutMs,
                });
                if (workload.journey.id === 'engine-project')
                  await page
                    .waitForFunction((key) => window[key]?.firstVisibleDomAt !== null, ownerKey, {
                      timeout: 1000,
                    })
                    .catch(() => {});
                const terminal = await page.evaluate((key) => {
                  const s = window[key];
                  s.armed = false;
                  s.stopScoreProbe?.();
                  return {
                    rendererOwnerToken: s.rendererOwnerToken,
                    timeOrigin: s.timeOrigin,
                    clockDomain: s.clockDomain,
                    dispatchAt: s.dispatchAt,
                    firstVisibleDomAt: s.firstVisibleDomAt,
                    visibleMessageId: s.visibleMessageId,
                    feedbackProbeDiagnostics: s.feedbackProbeDiagnostics,
                    terminalAt: s.terminalAt,
                    cancelAt: s.cancelAt,
                    terminal: s.terminal,
                    events: s.events,
                    nativeOwner: s.nativeOwner,
                    outputMarkers: s.outputMarkers,
                  };
                }, ownerKey);
                const terminalObservedAt = performance.now();
                if (!restoration) {
                  readinessBefore = step.fault
                    ? await captureInputReadiness(page, owner.sessionId)
                    : null;
                  recoveryStart = performance.now();
                  restoration = await localProvider?.restore();
                }
                // Explicit existing error acknowledgement is part of recovery, not
                // a subsequent full model turn. Already-ready faults are inapplicable.
                if (
                  step.fault &&
                  readinessBefore &&
                  !inputProjectionReady(readinessBefore, owner.sessionId)
                )
                  await page.evaluate(
                    (sid) => window.electronAPI.maker.input.clearError(sid),
                    owner.sessionId,
                  );
                const readyReceipt = step.fault
                  ? await waitForInputReady(page, owner.sessionId, { signal })
                  : null;
                const readinessAfter = readyReceipt?.projection ?? null;
                const providerReceipts = localProvider?.drain() ?? [];
                const outcome = terminal.terminal.cancelled
                  ? 'cancelled'
                  : terminal.terminal.type === 'error' || terminal.events.some((e) => e.isError)
                    ? 'failure'
                    : 'success';
                const { joined, receipt: sdkReceiptWait } = await waitForEngineProductTurn(
                  () =>
                    readEngineWindow(sourceDirectory(), {
                      runId: ctx.runId,
                      windowId: capture.windowId,
                    }),
                  {
                    runId: ctx.runId,
                    windowId: capture.windowId,
                    ownerSessionId: owner.sessionId,
                    baseline,
                    rendererTurnToken: terminal.rendererOwnerToken,
                    signal,
                  },
                );
                if (windows.split && !joined.identity.operationId) {
                  await save(`product-sdk-wait-${i}`, {
                    sdkReceiptWait,
                    identity: joined.identity,
                    collectionWindow: windows.current,
                  });
                  throw Error('Exact SDK owner terminal unavailable before window rotation');
                }
                pairIdle = true;
                const sdk = await save(`product-sdk-${i}`, { events: joined.events });
                cleanupOwner = retainProductCleanupOwner(
                  cleanupOwner,
                  joined,
                  { runId: ctx.runId, ownerSessionId: owner.sessionId },
                  sdk,
                );
                const sdkRefs = engineObservationRefs(
                  joined.events,
                  sdk,
                  workload.journey.expectedSdk,
                );
                const verification = step.kind === 'project-edit' ? await project.verify() : null;
                const raw = {
                  ...joined.identity,
                  sdkReceiptWait,
                  viewPreparation,
                  collectionWindow: windows.current ?? { windowId: capture.windowId },
                  sdkOwner: joined.sdkOwner ?? null,
                  sdkOwnerEvidence: joined.sdkOwner
                    ? {
                        ...sdk,
                        locator: { kind: 'json', pointer: '/events/' + joined.sdkOwnerIndex },
                      }
                    : null,
                  ownerId: owner.sessionId,
                  clockDomain: localProvider?.clockDomain ?? null,
                  monotonicMs: terminalObservedAt,
                  terminalTimingBoundary: 'driver-observed-native-terminal',
                  restoration: restoration
                    ? {
                        ...restoration,
                        ownerId: owner.sessionId,
                        processInstanceId: joined.identity.processInstanceId,
                      }
                    : null,
                  providerReceipts,
                  toolFaultInjection: ['tool-failure', 'tool-timeout'].includes(step.kind)
                    ? {
                        scope: 'native-tool',
                        kind: step.kind,
                        definition: step.kind + '-owned-fixture-v1',
                        actionSha256: workloadHash(Buffer.from(JSON.stringify(step.actions[0]))),
                        issued: providerReceipts.filter((r) => r.boundary === 'native-tool-issued'),
                        results: terminal.events.filter((r) =>
                          ['tool_result', 'tool_result_full'].includes(r.type),
                        ),
                        expected: 'failure',
                      }
                    : null,
                  environment: await captureJourneyPageEnvironment(page),
                  modelEvidence: localProvider
                    ? {
                        source: 'owned-loopback',
                        modelId: route.model,
                        definition: 'deterministic-workload-v1',
                        providerDefinitionSha256: workloadHash(
                          await readFile(new URL('./fault-workload-provider.mjs', import.meta.url)),
                        ),
                      }
                    : { source: 'product-route', modelId: route.model },
                  scoreEvidence: {
                    schemaVersion: 1,
                    sdkEvents: joined.events,
                    sdkSource: sdk,
                    renderer: engineRendererEvidence(terminal, owner.sessionId),
                    recoveryReady:
                      restoration && readinessBefore
                        ? {
                            ownerId: owner.sessionId,
                            clockDomain: restoration.clockDomain,
                            start: recoveryStart,
                            end: readyReceipt.at,
                            before: readinessBefore,
                            after: readinessAfter,
                            boundary: 'restore-clear-error-to-owned-input-ready-v1',
                            confirmed:
                              !inputProjectionReady(readinessBefore, owner.sessionId) &&
                              !!inputProjectionReady(readinessAfter, owner.sessionId),
                          }
                        : null,
                  },
                  stepKind: step.kind,
                  stepProof: projectStepProof(
                    step.kind,
                    terminal.events,
                    verification,
                    terminal.outputMarkers,
                  ),
                  owner,
                  kind: step.kind,
                  expected: step.cancelAfterFault ? 'cancelled' : (step.expected ?? 'success'),
                  accepted: dispatched?.accepted === true || dispatched?.ok === true,
                  activityCount: 1,
                  confirmed: true,
                  outcome,
                  terminal,
                };
                const ref = await save(`product-round-${i}`, raw);
                if (step.fault || step.expected === 'failure') priorFault = { ref, raw };
                if (step.recovery && priorFault) {
                  failureStage = 'recovery-owner';
                  recovery = {
                    confirmed: sameProductRecoveryOwner(priorFault.raw, raw),
                    ownerId: owner.sessionId,
                    processInstanceId: joined.identity.processInstanceId,
                    evidenceRefs: [
                      {
                        ...priorFault.ref,
                        locator: { kind: 'json', pointer: '/restoration' },
                        confirmation: {
                          kind: 'fault-restored',
                          confirmedPointer: '/restoration/confirmed',
                        },
                      },
                      {
                        ...ref,
                        confirmation: {
                          kind: 'product-terminal',
                          confirmedPointer: '/confirmed',
                          outcomePointer: '/outcome',
                        },
                      },
                    ],
                  };
                  if (!recovery.confirmed)
                    throw Error('Same candidate session recovery unconfirmed');
                  failureStage = 'product-driver';
                }
                const identityEvidence = engineIdentityEvidence(
                  joined.events,
                  sdk,
                  joined.identity,
                );
                await record({
                  kind: step.kind,
                  stepKind: step.kind,
                  productOutcome: outcome,
                  triggerObserved: raw.accepted,
                  activityCount: raw.accepted ? 1 : 0,
                  tier: 'real-client',
                  identity: joined.identity,
                  identityEvidence,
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
                  observations: sdkRefs,
                });
                const expected = step.cancelAfterFault ? 'cancelled' : (step.expected ?? 'success');
                if (outcome !== expected)
                  throw Error('Product turn did not reach expected outcome');
                if (step.fault && !providerReceipts.some((r) => r.boundary === 'fault-applied'))
                  throw Error('Controlled fault not applied');
                if (
                  step.actions.length &&
                  !terminal.events.some((e) => e.type.startsWith('tool_result'))
                )
                  throw Error('No product tool result receipt');
              }
            } finally {
              signal?.removeEventListener('abort', abort);
            }
            if (!(await project.verify()).confirmed)
              throw Error('Product project edit not verified');
          } catch (error) {
            await save('product-driver-failure', localWorkloadFailure(error, failureStage));
            throw error;
          } finally {
            await cleanup();
            if (windows.split && cleanupReceipt?.confirmed)
              await windows.rotate('cleanup-gap', { confirmedIdle: true });
          }
          return {
            files,
            workload: {
              cleanup: cleanupReceipt,
              recovery: recovery ?? {
                confirmed: false,
                reason: 'No controlled fault requested in product project journey',
              },
              visibility: { kind: variant.mode + '-production-API', renderingNotAsserted: true },
              execution: {
                requestedVariant: variant,
                actualVariant: variant,
                adapter: 'candidate',
                providerBoundary: local ? 'synthetic-loopback' : 'real-provider',
                parameters: {
                  turns,
                  stepTimeoutMs: workload.config.parameters.stepTimeoutMs,
                  concurrency: effectiveConcurrency,
                  additionalFaultRecoveryTurns:
                    local && workload.journey.id === 'fault-recovery' ? 12 : 0,
                },
              },
            },
          };
        },
      ),
  });
}

export async function createProductOwner(page, { mode, route, botId, workingDir, title, key }) {
  return page.evaluate(
    async ({ mode, route, botId, workingDir, title, key }) => {
      const api = window.electronAPI,
        s = (window[key] = {
          owner: { mode },
          armed: false,
          terminal: null,
          events: [],
          nativeOwner: null,
          off: null,
        });
      if (mode === 'buddy') {
        const bot = await api.localDb.bots.create({
          id: botId,
          name: title,
          prepareInvitation: false,
          skills: [],
          capabilities: {
            harness: route.harness,
            model: route.model,
            modelChainOverride: [
              { harness: route.harness, model: route.model, providerId: route.providerId },
            ],
            permissions: 'trusted',
          },
        });
        s.owner.botId = botId;
        const canonical = bot.canonicalSessionId
          ? { session: await api.localDb.sessions.get(bot.canonicalSessionId) }
          : await api.localDb.bots.createCanonicalSession({
              botId,
              expectedCanonicalSessionId: null,
              expectedProfileVersion: bot.currentVersion,
            });
        s.owner.sessionId = canonical.session.id;
        s.owner.workingDir = canonical.session.workingDir;
        location.hash = '/bots/' + botId + '/session/' + canonical.session.id;
      } else {
        const row = await api.localDb.sessions.create({
          title,
          agentKind: route.harness,
          model: route.model,
          providerId: route.providerId,
          workingDir,
          workspaceKind: 'project',
          ...(route.permissionMode ? { permissionMode: route.permissionMode } : {}),
        });
        s.owner.sessionId = row.id;
        s.owner.workingDir = workingDir;
        if (mode === 'worker') {
          s.owner.leadSessionId = row.id;
          const worker = await api.maker.enableOrca(row.id, {
            workerAgent: route.harness,
            model: route.model,
            providerId: route.providerId,
            workingDir,
            projectPath: workingDir,
            label: title,
            deferDelegateTask: true,
          });
          s.owner.sessionId = worker.workerSessionId;
          s.owner.workerId = worker.workerId;
        } else location.hash = '/cc-agent/' + row.id;
      }
      if (typeof s.owner.workingDir !== 'string' || !s.owner.workingDir)
        throw Error('Product working directory missing');
      return s.owner;
    },
    { mode, route, botId, workingDir, title, key },
  );
}

export async function observeProductOwner(page, { key, sid, engine }) {
  await installEngineScoreProbe(page, { key, sid });
  return page.evaluate(
    ({ key, sid, engine }) => {
      const s = window[key];
      s.off = window.electronAPI.maker.onEvent(
        ({ sessionId, persistId, event, performanceOwner }) => {
          if (
            !s.armed ||
            sessionId !== sid ||
            event.source !== engine ||
            event.hostProjection ||
            event.runtimeRecovery
          )
            return;
          if (s.events.length >= 10000) {
            s.terminal = { type: 'error', status: 'driver-event-budget', cancelled: false };
            void window.electronAPI.maker.abortSession(sid);
            return;
          }
          if (
            Number.isSafeInteger(event.sessionTurnGeneration) &&
            event.sessionTurnGeneration <= (s.minGeneration ?? -1)
          )
            return;
          const rendererTurnToken =
            performanceOwner?.boundary === 'native-runtime-turn-v1' &&
            /^[a-f0-9]{64}$/.test(performanceOwner.turnToken ?? '')
              ? performanceOwner.turnToken
              : null;
          if (rendererTurnToken && rendererTurnToken === s.previousRendererOwnerToken) return;
          if (rendererTurnToken) {
            if (s.rendererOwnerToken && s.rendererOwnerToken !== rendererTurnToken) return;
            s.rendererOwnerToken = rendererTurnToken;
          }
          const nativeOwner = {
            sessionInstanceId: event.sessionInstanceId ?? null,
            turnGeneration: event.sessionTurnGeneration ?? null,
          };
          if (nativeOwner.sessionInstanceId && Number.isSafeInteger(nativeOwner.turnGeneration))
            s.nativeOwner = nativeOwner;
          if (event.type === 'text' && typeof event.data?.text === 'string') {
            const d = s.feedbackProbeDiagnostics;
            if (d) {
              d.textEvents = Math.min(d.textEvents + 1, 1000000);
              if (rendererTurnToken) {
                d.ownedTextEvents = Math.min(d.ownedTextEvents + 1, 1000000);
                if (typeof persistId === 'string')
                  d.ownedTextWithPersistId = Math.min(d.ownedTextWithPersistId + 1, 1000000);
              }
            }
            if (rendererTurnToken && !s.feedbackPrefix && event.data.text.trim())
              // Coalesced text may contain Markdown blocks after the first line.
              // Match actual first-line text, never literal later fence syntax.
              s.feedbackPrefix = event.data.text
                .trim()
                .split(/\r?\n/, 1)[0]
                .replace(/\s+/g, ' ')
                .slice(0, 48);
            const text = (s.outputTail ?? '') + event.data.text;
            s.outputMarkers ??= { code: false, table: false, mermaid: false, paragraphs: false };
            s.outputMarkers.code ||= text.includes('```');
            s.outputMarkers.mermaid ||= text.includes('```mermaid');
            s.outputMarkers.table ||= /\|[^\n]*\|/.test(text);
            s.outputMarkers.paragraphs ||= /\n\s*\n/.test(text);
            s.outputTail = text.slice(-2048);
          }
          if (rendererTurnToken && event.type === 'text' && typeof persistId === 'string') {
            s.messageIds ??= [];
            if (!s.messageIds.includes(persistId)) {
              if (s.messageIds.length >= 128) {
                s.terminal = {
                  type: 'error',
                  status: 'driver-message-id-budget',
                  cancelled: false,
                };
                void window.electronAPI.maker.abortSession(sid);
                return;
              }
              s.messageIds.push(persistId);
            }
          }
          if (event.type === 'text' && !event.data?.isFinal) {
            s.streamFirst ??= performance.now();
            s.streamLast = performance.now();
            s.streamChunks = (s.streamChunks ?? 0) + 1;
          }
          if (['tool_use', 'tool_result', 'tool_result_full'].includes(event.type))
            s.events.push({
              type: event.type,
              callId: event.data?.toolUseId ?? null,
              toolKind: (() => {
                const name = String(event.data?.toolName ?? '').toLowerCase();
                if (['read', 'read_file'].includes(name)) return 'read';
                if (['grep', 'search', 'search_files'].includes(name)) return 'search';
                if (['write', 'edit', 'write_file', 'apply_patch'].includes(name)) return 'edit';
                const command = event.data?.input?.command ?? event.data?.input?.cmd;
                if (typeof command === 'string') {
                  if (/(?:^|[\s;|])(?:rg|grep|Select-String)\s/i.test(command)) return 'search';
                  if (/(?:^|[\s;|])(?:cat|Get-Content|type)\s/i.test(command)) return 'read';
                }
                return 'unknown';
              })(),
              isError: !!event.data?.isError,
            });
          if (event.type === 'done' || (event.type === 'error' && event.data?.isTerminal)) {
            s.terminalAt = performance.now();
            s.checkScoreProbe?.();
            s.terminal = {
              rendererOwnerToken: rendererTurnToken,
              type: event.type,
              status: event.data?.status ?? null,
              cancelled: !!(
                event.data?.cancelled ||
                event.data?.interrupted ||
                event.data?.stopped ||
                ['cancelled', 'interrupted'].includes(event.data?.status)
              ),
              nativeOwner,
            };
          }
        },
      );
      const off = s.off;
      s.off = () => {
        s.stopScoreProbe?.();
        off();
      };
    },
    { key, sid, engine },
  );
}

/** Unique explicit route per planned variant; no first/default route substitution. */
export function selectProductRoute(workload) {
  const variant = workload.window.variant,
    dataset = workload.config.dataset ?? {};
  const routes = dataset.productRoutes ?? (dataset.productRoute ? [dataset.productRoute] : []);
  if (!Array.isArray(routes)) return null;
  const matches = routes.filter(
    (r) =>
      r &&
      r.harness === variant.engine &&
      r.route === variant.route &&
      (!r.mode || r.mode === variant.mode),
  );
  return matches.length === 1 ? matches[0] : null;
}

/** Specific completed tool kind or exact bytes, not an arbitrary tool_result label. */
export function projectStepProof(stepKind, events, verification, outputMarkers) {
  const starts = new Map(
    events.filter((e) => e.type === 'tool_use' && e.callId).map((e) => [e.callId, e.toolKind]),
  );
  const completed = events
    .filter((e) => ['tool_result', 'tool_result_full'].includes(e.type) && !e.isError)
    .map((e) => starts.get(e.callId))
    .filter(Boolean);
  const confirmed = ['project-read', 'recovery-read', 'recovery-success'].includes(stepKind)
    ? completed.includes('read')
    : stepKind === 'project-search'
      ? completed.includes('search')
      : stepKind === 'project-edit'
        ? verification?.confirmed === true
        : stepKind === 'structured-output'
          ? Object.values(outputMarkers ?? {}).length === 4 &&
            Object.values(outputMarkers).every(Boolean)
          : false;
  return {
    confirmed,
    stepKind,
    completedToolKinds: [...new Set(completed)],
    verification: verification ?? null,
    outputMarkers: outputMarkers ?? null,
    limitation: 'Bounded tool-name/command classification and output markers; unknown is not proof',
  };
}

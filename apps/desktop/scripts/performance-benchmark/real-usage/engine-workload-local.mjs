import assert from 'node:assert/strict';
import path from 'node:path';
import { randomUUID } from 'node:crypto';
import { mkdir, readFile, writeFile } from 'node:fs/promises';
import { runUi } from './candidate-ui.mjs';
import { installPinnedRuntime } from '../suite-package.mjs';
import { createWorkloadProvider } from './fault-workload-provider.mjs';
import { workloadHash } from './engine-workload-project.mjs';

export const isLocalCandidate = (workload) =>
  workload.config.adapter === 'candidate' &&
  workload.config.dataset?.engine?.providerBoundary === 'synthetic-loopback';

/** Explicit support, never silently replace an engine, route, profile or owner mode. */
export function localCandidatePreflight(workload) {
  const v = workload.window?.variant;
  if (!isLocalCandidate(workload) || workload.config.clientProfile !== 'anonymous')
    return 'Local provider requires explicit candidate/anonymous/synthetic-loopback configuration';
  if (v?.engine !== 'pi' || v.route !== 'direct' || v.mode !== 'ordinary')
    return 'Anonymous loopback currently supports pi/direct/ordinary only; other matrix entries remain unsupported';
  if (workload.journey.id === 'fault-recovery' && workload.config.parameters.concurrency !== 1)
    return 'Controlled candidate faults require effective journeyParameters concurrency=1; global concurrency remains unchanged';
  return null;
}

/** Real anonymous candidate restore/launcher; no authentication result is overwritten. */
export async function ensureLocalWorkloadCandidate(input) {
  const { ctx, workload, root } = input;
  if (!isLocalCandidate(workload)) throw Error('Explicit synthetic-loopback candidate required');
  if (
    !ctx.workloadIsolatedClient ||
    !ctx['test-profile'] ||
    !ctx['package-build'] ||
    ctx.workloadProfileProvenance?.kind !== 'anonymous' ||
    !ctx.workloadProfileProvenance.validated ||
    ctx.workloadProfileProvenance.candidateBuildHash !== ctx.candidateBuild?.asarSha256
  )
    throw Error('Suite-validated anonymous profile and matching candidate build required');
  if (!ctx.workloadLocalCandidate) {
    const id = randomUUID(),
      base = path.join(ctx.out, 'local-engine-launch');
    await mkdir(base, { recursive: true });
    const options = {
      id,
      base,
      repo: root,
      manifest: ctx['package-build'],
      source: ctx['test-profile'],
      ownedHome: path.join(ctx.out, 'work', 'local-engine', id),
      deliveryOwner: { root: ctx.out, runId: ctx.runId, sceneId: input.scene.id },
    };
    const state = (ctx.workloadLocalCandidate = { options, launched: false, closing: null });
    // C calls this after owner resources and A afterOwnerRelease. Install before
    // spawn so partial launch failure still has one scoped cleanup path.
    ctx.closeAccount = () =>
      (state.closing ??= (async () => {
        await state.opening?.catch(() => {});
        // Product owner cleanup must finish before its hosting app is closed.
        await Promise.allSettled((state.ownerCleanups ?? []).map((cleanup) => cleanup()));
        await state.active?.catch(() => {});
        const current = state.options;
        const launch = await readFile(path.join(current.base, current.id + '-launch.json'), 'utf8')
          .then(JSON.parse)
          .catch((error) => {
            if (error.code === 'ENOENT' && state.preparationFailed) return null;
            throw error;
          });
        // A rejected awaited pre-spawn hook cannot own an OS process. Preserve
        // the partial profile and report that boundary without inventing an exit.
        const closed = launch
          ? await runUi({ ...current, mode: 'close' })
          : {
              started: false,
              exited: false,
              disposition: 'not-started',
              pid: null,
            };
        const file = path.join(current.base, current.id + '-local-cleanup.json');
        const raw = {
          runId: ctx.runId,
          ownerId: id,
          processInstanceId: launch?.processIdentity?.processInstanceId ?? null,
          confirmed: closed.exited === true || !launch,
          released: closed.exited === true || !launch,
          requestOnly: false,
          processIdentityBoundary: 'OS-launch-identity-not-SDK-identity',
          native: closed,
        };
        const bytes = Buffer.from(JSON.stringify(raw, null, 2));
        await writeFile(file, bytes, { flag: 'wx' });
        return {
          ...closed,
          ...raw,
          files: [{ file }],
          evidenceRefs: [
            {
              uri: path.relative(ctx.out, file).split(path.sep).join('/'),
              sha256: workloadHash(bytes),
              runId: ctx.runId,
              operationId: null,
              attemptId: null,
              locator: { kind: 'json', pointer: '' },
              confirmation: {
                kind: launch ? 'os-exit' : 'owner-release',
                confirmedPointer: '/confirmed',
              },
            },
          ],
        };
      })());
    ctx.replaceWorkloadCandidate = async ({signal,sceneId}) => {
      if ((state.ownerCleanups?.length ?? 0) > 0 || state.active) throw Error('Warm restart requires no active engine owners');
      const closed = await ctx.closeAccount();
      assert(closed.exited === true, 'Warm restart requires observed native exit');
      const next = {...state.options,id:randomUUID(),deliveryOwner:{...state.options.deliveryOwner,sceneId}};
      state.options = next;state.closing = null;state.launched = false;
      state.opening = runUi({...next,signal,mode:'open'}).then(screen => {
        state.launched = true;ctx.accountOptions = next;return screen;
      });
      return {closed,screen:await state.opening,options:next};
    };
    state.opening = runUi({
      ...options,
      signal: input.signal,
      mode: 'open-local',
      prepareOwnedServices: true,
      prepareProfile: async ({ profile }) => {
        await writeFile(
          path.join(base, id + '-runtime-prepare-start.json'),
          JSON.stringify({
            stage: 'runtime-prepare',
            engine: 'pi',
            started: true,
            beforeSpawn: true,
          }),
          { flag: 'wx' },
        );
        try {
          const runtime = await installPinnedRuntime(profile, 'pi');
          await writeFile(
            path.join(base, id + '-runtime.json'),
            JSON.stringify({
              ...runtime,
              stage: 'runtime-prepare',
              confirmed: true,
              beforeSpawn: true,
            }),
            { flag: 'wx' },
          );
        } catch (error) {
          state.preparationFailed = true;
          await writeFile(
            path.join(base, id + '-runtime-prepare-failure.json'),
            JSON.stringify(localWorkloadFailure(error, 'runtime-prepare')),
            { flag: 'wx' },
          );
          throw error;
        }
      },
      onPage: async ({ page }) => {
        try {
          await page.evaluate(async () => {
            const capabilities = await window.electronAPI.maker.getCapabilities('pi');
            if (
              !capabilities ||
              typeof capabilities !== 'object' ||
              !Array.isArray(capabilities.availableModels)
            )
              throw Error('Pi capability response invalid');
          });
          await writeFile(
            path.join(base, id + '-runtime-capabilities.json'),
            JSON.stringify({
              stage: 'runtime-capabilities',
              engine: 'pi',
              confirmed: true,
              boundary: 'production-maker-get-capabilities',
            }),
            { flag: 'wx' },
          );
        } catch (error) {
          await writeFile(
            path.join(base, id + '-runtime-capabilities-failure.json'),
            JSON.stringify(localWorkloadFailure(error, 'runtime-capabilities')),
            { flag: 'wx' },
          );
          throw error;
        }
      },
    }).then(() => {
      state.launched = true;
      ctx.accountOptions = options;
    });
  }
  const state = ctx.workloadLocalCandidate;
  await state.opening;
  if (state.closing) throw Error('Owned candidate is already closing');
  return ctx.accountOptions;
}

export async function runLocalCandidateWorkload(input) {
  const { ctx, workload, registerCleanup } = input;
  const blocked = localCandidatePreflight(workload);
  if (blocked) return { blocked };
  await ensureLocalWorkloadCandidate(input);
  const state = ctx.workloadLocalCandidate;
  const { runProductOwnerWorkload } = await import('./engine-workload-product.mjs');
  // Existing product adapter uses this option name for its real launch receipt. The
  // authentication policy is explicitly selected by isLocalCandidate, never this alias.
  state.ownerCleanups = [];
  state.active = runProductOwnerWorkload({
    ...input,
    registerCleanup: (resource) => {
      state.ownerCleanups.push(resource.cleanup);
      registerCleanup(resource);
    },
    ctx,
  });
  return state.active;
}

export async function assertLocalCandidatePage(page) {
  const auth = await page.evaluate(() => window.electronAPI.authInitialize());
  assert(
    auth.isAuthenticated === false && auth.canEnterApp === true,
    'Expected actual anonymous app access; no account or fabricated authentication',
  );
}

const localFailures = new WeakMap();
/** This metadata is created at our fixed pre-cancel branch, never copied from
 * arbitrary error attributes or a provider response. */
export function concurrentOverlapFailure(roundIndex,checks){
 if(!Number.isSafeInteger(roundIndex)||roundIndex<0||roundIndex>1000)throw Error('Invalid concurrent failure round');
 const keys=['streamOverlap','scrollChanged','switchConfirmed','ownersActive'];
 if(!checks||!keys.every(k=>typeof checks[k]==='boolean')||keys.every(k=>checks[k]))throw Error('Invalid concurrent prerequisite checks');
 const actual=Object.fromEntries(keys.map(k=>[k,checks[k]]));
 const error=Error('No observed streaming overlap with product UI interaction');
 localFailures.set(error,{...localWorkloadFailure(error,'concurrent-driver'),reason:actual.streamOverlap?'concurrent-interaction-unproven':'stream-overlap-unproven',phase:'before-cancel',roundIndex,checks:actual,failedChecks:keys.filter(k=>!actual[k])});
 return error;
}
/** Only locally created fixed codes and a fingerprint, never arbitrary error properties. */
export function localWorkloadFailure(error, stage = 'product-driver') {
  if (error && typeof error === 'object' && localFailures.has(error))
    return localFailures.get(error);
  const message = String(error?.message ?? error);
  const reasons = [
    ['No observed streaming overlap with product UI interaction', 'concurrent-interaction-unproven'],
    ["Agent 'pi' is not registered", 'pi-agent-unregistered'],
    ['Pi capability response invalid', 'pi-capabilities-invalid'],
    ['Same candidate session recovery unconfirmed', 'recovery-owner-unconfirmed'],
    ['Expected anonymous provider owner scope', 'owner-scope-mismatch'],
    ['Owned provider collision', 'provider-collision'],
    ['Local provider create unconfirmed', 'provider-create-unconfirmed'],
    ['Local provider route readback failed', 'provider-readback-unconfirmed'],
    ['Local provider owner changed', 'owner-generation-changed'],
    ['Local provider configuration changed', 'provider-config-changed'],
    ['Local provider delete unconfirmed', 'provider-delete-unconfirmed'],
  ];
  return {
    schema: 'cindy-engine-driver-failure-v1',
    stage: [
      'provider-acquire',
      'provider-readback',
      'product-driver',
      'concurrent-driver',
      'runtime-prepare',
      'runtime-capabilities',
      'session-create',
      'session-send',
      'recovery-owner',
    ].includes(stage)
      ? stage
      : 'product-driver',
    reason:
      reasons.find(([text]) => message.includes(text))?.[1] ??
      (stage === 'runtime-prepare'
        ? 'runtime-prepare-failed'
        : stage === 'runtime-capabilities'
          ? 'runtime-capabilities-failed'
          : 'unclassified'),
    messageSha256: workloadHash(message),
    rawTextRetained: false,
  };
}

/** Each owner gets a distinct actual custom provider, preventing concurrent relabeling. */
export async function createLocalProductProvider({ page, ownerId, runId }) {
  const key = workloadHash(ownerId).slice(0, 24),
    clockDomain = 'workload-candidate:' + randomUUID();
  const receipts = [];
  let budgetExceeded = false,
    ownedScope,
    closing,
    serverClosed = false,
    stage = 'provider-acquire';
  const provider = await createWorkloadProvider({
    ownerId,
    runId,
    clockDomain,
    onReceipt: (r) => {
      if (receipts.length >= 4096) {
        budgetExceeded = true;
        return;
      }
      receipts.push({ ...r, clockDomain, monotonicMs: r.monotonicMs ?? performance.now() });
    },
  });
  const route = {
    providerId: 'local-engine-' + key,
    model: 'workload-' + key,
    harness: 'pi',
    route: 'direct',
    mode: 'ordinary',
    upstream: provider.url,
    permissionMode: 'bypassPermissions',
  };
  const close = () =>
    (closing ??= (async () => {
      const restoration = await provider.restore();
      await provider.close();
      serverClosed = true;
      const released = ownedScope
        ? await releaseLocalProductRoute(page, route, ownedScope)
        : { confirmed: true };
      return {
        confirmed: restoration.confirmed && released.confirmed,
        restoration,
        released,
        providerBoundary: 'synthetic-loopback',
        receipts: receipts.splice(0),
        budgetExceeded,
      };
    })());
  try {
    ownedScope = await page.evaluate(async (route) => {
      const auth = await window.electronAPI.authInitialize();
      const api = window.electronAPI.maker,
        snapshot = await api.listProviders();
      if (snapshot.providers.some((p) => p.id === route.providerId))
        throw Error('Owned provider collision');
      const scope = {
        dataOwnerId: snapshot.dataOwnerId,
        ownerGeneration: snapshot.ownerGeneration,
      };
      // Local mode is a real data owner (currently local-v1), not signed-out null.
      // Compare independent production snapshots so account/generation changes fail closed.
      if (
        auth.mode !== 'local' ||
        auth.isAuthenticated !== false ||
        auth.canEnterApp !== true ||
        typeof auth.dataOwnerId !== 'string' ||
        !auth.dataOwnerId ||
        scope.dataOwnerId !== auth.dataOwnerId ||
        scope.ownerGeneration !== auth.ownerGeneration ||
        !Number.isSafeInteger(scope.ownerGeneration)
      )
        throw Error('Expected anonymous provider owner scope');
      const result = await api.createCustomProvider(
        {
          id: route.providerId,
          name: 'Owned engine workload',
          auth: { method: 'none' },
          runtimes: {
            pi: {
              baseUrl: route.upstream,
              wireProtocol: 'openai-chat',
              models: [
                {
                  id: route.model,
                  name: 'Local synthetic workload',
                  contextWindow: 131072,
                },
              ],
            },
          },
        },
        {},
      );
      if (result?.ok !== true) throw Error('Local provider create unconfirmed');
      return scope;
    }, route);
    stage = 'provider-readback';
    await page.evaluate(
      async ({ route, scope }) => {
        const snapshot = await window.electronAPI.maker.listProviders();
        const p = snapshot.providers.find((p) => p.id === route.providerId),
          r = p?.routing?.pi;
        if (
          snapshot.dataOwnerId !== scope.dataOwnerId ||
          snapshot.ownerGeneration !== scope.ownerGeneration ||
          !p?.connected ||
          p.suspended ||
          r?.disabled ||
          r?.upstream !== route.upstream ||
          r?.authStrategy !== 'none' ||
          !p.models?.pi?.some((m) => m.id === route.model && !m.disabled)
        )
          throw Error('Local provider route readback failed');
      },
      { route, scope: ownedScope },
    );
    return {
      route,
      clockDomain,
      close,
      begin(step, { id, stream, fault = null } = {}) {
        if (budgetExceeded) throw Error('Local provider receipt budget exceeded');
        provider.begin({
          id,
          actions: step.actions,
          fault,
          stream,
          output: [
            'Synthetic project result.\n\nParagraph two.\n',
            '```js\nconst ok = true;\n```\n',
            '| field | value |\n| --- | --- |\n| state | ready |\n',
            '```mermaid\ngraph LR\nA-->B\n```\n',
          ],
        });
      },
      restore: provider.restore,
      drain() {
        if (budgetExceeded) throw Error('Local provider receipt budget exceeded');
        return receipts.splice(0);
      },
      hasFault() {
        return receipts.some((r) => r.boundary === 'fault-applied');
      },
    };
  } catch (error) {
    const cleanup = await close().catch(() => ({ confirmed: false }));
    const localFailure = {
      ...localWorkloadFailure(error, stage),
      providerCleanup: {
        confirmed: cleanup.confirmed === true,
        serverClosed,
        routeAcquired: !!ownedScope,
        ownerId,
        runId,
      },
    };
    const failure = new Error('Local workload provider failed: ' + localFailure.reason);
    localFailures.set(failure, localFailure);
    throw failure;
  }
}

async function releaseLocalProductRoute(page, route, scope) {
  return page.evaluate(
    async ({ route, scope }) => {
      const api = window.electronAPI.maker,
        snapshot = await api.listProviders();
      if (
        snapshot.dataOwnerId !== scope.dataOwnerId ||
        snapshot.ownerGeneration !== scope.ownerGeneration
      )
        throw Error('Local provider owner changed; refusing deletion');
      const p = snapshot.providers.find((p) => p.id === route.providerId);
      if (!p) return { confirmed: true, alreadyAbsent: true };
      if (
        p.name !== 'Owned engine workload' ||
        p.routing?.pi?.upstream !== route.upstream ||
        p.routing?.pi?.authStrategy !== 'none' ||
        p.models?.pi?.length !== 1 ||
        p.models.pi[0].id !== route.model
      )
        throw Error('Local provider configuration changed; refusing deletion');
      if (
        (await api.deleteCustomProvider(route.providerId, scope))?.ok !== true ||
        (await api.listProviders()).providers.some((p) => p.id === route.providerId)
      )
        throw Error('Local provider delete unconfirmed');
      return { confirmed: true };
    },
    { route, scope },
  );
}

export function localProductSteps(project, turns, faults) {
  const steps = Array.from({ length: turns }, (_, i) => ({ ...project.steps[i % 4] }));
  if (!faults) return steps;
  for (const fault of [
    { kind: 'delay', delayMs: 80 },
    { kind: 'http-error', status: 429 },
    { kind: 'disconnect' },
    { kind: 'hang' },
  ]) {
    steps.push({
      kind: 'fault-' + fault.kind,
      actions: [],
      fault,
      cancelAfterFault: fault.kind === 'hang',
    });
    steps.push({ kind: 'recovery-success', actions: project.steps[0].actions, recovery: true });
  }
  steps.push({
    kind: 'tool-failure',
    actions: [{ tool: 'read', args: { path: 'missing-owned-fixture.txt' } }],
    expected: 'failure',
  });
  steps.push({ kind: 'recovery-success', actions: project.steps[0].actions, recovery: true });
  steps.push({
    kind: 'tool-timeout',
    expected: 'failure',
    actions: [
      { tool: 'bash', args: { command: 'node -e "setTimeout(()=>{},10000)"', timeout: 1 } },
    ],
  });
  steps.push({ kind: 'recovery-success', actions: project.steps[0].actions, recovery: true });
  return steps;
}

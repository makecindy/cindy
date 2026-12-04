import assert from 'node:assert/strict';
import fs from 'node:fs';
import { mkdir, readFile, readdir, stat, copyFile } from 'node:fs/promises';
import path from 'node:path';
import { randomUUID, createHash } from 'node:crypto';
import { setTimeout as delay } from 'node:timers/promises';
import { runUi } from './candidate-ui.mjs';
import { readAccountProfile } from './account-profile.mjs';
import { currentDelivery, publishFile, saveDeliveredJson } from '../suite-deliveries.mjs';
import { run as liveTurn, summarizeClaudeInput } from './live-turn.mjs';
import { createOwnedCancelChallenge, createSdkAcceptedCancelChallenge, selectCancelChallenge } from './cancel-challenge.mjs';
import { installPinnedRuntime } from '../suite-package.mjs';
import { recordTurn, closeTaskReport } from './task-trace.mjs';
import { resourceWindow } from './resource-window.mjs';
import { chooseAccountRoute, beginFreshAccountTask } from './account-route.mjs';
import { runExperience } from './experience-task.mjs';
import { concurrentTurns } from './experience-concurrent.mjs';
import { nativeAccountReceipt } from './native-account-receipt.mjs';
import { withCollectionWindow } from '../collection-window.mjs';
import { captureNativeOwnerReply, selectClaudeDispatchEvidence } from './native-observation.mjs';
import { readEngineWindow, waitForEngineReceipt } from './engine-workload-evidence.mjs';

const digest = (bytes) => createHash('sha256').update(bytes).digest('hex');
async function start(ctx, root) {
  const id = randomUUID(),
    base = path.join(ctx.out, 'account-launch', ...(ctx.accountSceneId?[ctx.accountSceneId]:[]));
  const home = (await readAccountProfile(ctx)) ?? ctx.freshAccountHome ??
    path.join(process.env.LOCALAPPDATA, 'CindyPerformance', 'account-profiles', id);
  {
    const installed = [];
    for (const engine of ctx.accountEngines)
      installed.push(
        await installPinnedRuntime(path.join(home, 'profile'), engine, ctx.candidateBuild),
      );
    ctx.claudeVersion = installed.find((r) => r.kind === 'claude-code')?.version;
    await mkdir(base, { recursive: true });
    fs.writeFileSync(path.join(base, 'runtime.json'), JSON.stringify(installed), { flag: 'wx' });
  }
  const {installProbe,checkPriorProbe}=await import('./lookup-probe.mjs');
  if(ctx.accountSceneId)await checkPriorProbe(home,ctx.accountEngines[0]);
  if (ctx.probeCodex || ctx.probeClaude || ctx.probePi) {
    await installProbe(home, ctx);
  }
  const owner = currentDelivery();
  const options = {
    repo: root,
    manifest: ctx['package-build'],
    base,
    id,
    ownedHome: home,
    deliveryOwner: { root: ctx.out, runId: ctx.runId, sceneId: owner.sceneId },
  };
  await runUi({ ...options, mode: 'open', onSpawn:child=>{
    ctx.closeAccount=async()=>{
      const {stopOwnedDesktopChild}=await import('./desktop-workload-lifetime.mjs');
      return stopOwnedDesktopChild(child);
    };
  } });
  ctx.closeAccount = () => runUi({ ...options, mode: 'close' });
  return options;
}
/** CLI workload binding: validate and reopen only an explicitly dedicated existing profile. */
export async function ensureWorkloadCandidate(ctx, root) {
  if (ctx.accountOptions && ctx.workloadIsolatedClient === true) return;
  if (!ctx['package-build'] || !ctx['account-profile'] || ctx['account-profile'] === 'fresh')
    throw new Error(
      'Workload candidate requires package-build and dedicated account-profile launch receipt',
    );
  ctx.candidateBuild ??= JSON.parse(await readFile(ctx['package-build'], 'utf8'));
  ctx.workloadCandidateOpening ??= start(ctx, root).then((options) => {
    ctx.accountOptions = options;
    ctx.workloadIsolatedClient = true;
    return options;
  });
  await ctx.workloadCandidateOpening;
}
async function nativeReceipt(profile, marker) {
  const dir = path.join(profile, 'pi-agent-home', 'sessions');
  for (let retry = 0; retry < 12; retry++) {
    const found = [];
    for (const name of await readdir(dir)) {
      if (!name.endsWith('.jsonl')) continue;
      const file = path.join(dir, name);
      if ((await stat(file)).mtimeMs < Date.now() - 5 * 60000) continue;
      const lines = (await readFile(file, 'utf8')).split(/\r?\n/);
      for (const [i, line] of lines.entries()) {
        if (!line.includes(marker)) continue;
        const m = JSON.parse(line).message;
        if (
          m?.role === 'assistant' &&
          Array.isArray(m.content) &&
          m.content.some((c) => c.type === 'text' && c.text?.includes(marker))
        )
          found.push({
            source: file,
            line: i + 1,
            sha256: digest(line),
            provider: m.provider,
            model: m.model,
            stop: m.stopReason,
          });
      }
    }
    if (found.length) {
      assert.equal(found.length, 1, 'Ambiguous native model receipt');
      return found[0];
    }
    await delay(250);
  }
  throw Error('Native model receipt absent');
}
export async function collectAccountTurn({ scene, ctx, slot, root, dest }) {
  await mkdir(dest);
  if (ctx.accountBlock) return { blocked: ctx.accountBlock };
  if (ctx['account-profile'] === 'fresh' && (!ctx['sso-org'] || ctx['sso-flow'] !== 'unattended'))
    return {
      blocked:
        'Fresh SSO requires an explicitly authorized unattended SSO identity and organization',
    };
  if (ctx.accountOptions && ctx.lastAccountEngine !== scene.accountVariant.engine) {
    await ctx.closeAccount();
    const next = {
      ...ctx.accountOptions,
      id: randomUUID(),
      deliveryOwner: { root: ctx.out, runId: ctx.runId, sceneId: scene.id },
    };
    await runUi({ ...next, mode: 'open' });
    ctx.accountOptions = next;
    ctx.closeAccount = () => runUi({ ...next, mode: 'close' });
    ctx.currentEngine = null;
    ctx.currentRoute = null;
    ctx.accountReady = false;
  }
  if (ctx.closedOptions) {
    const next = {
      ...ctx.closedOptions,
      id: randomUUID(),
      deliveryOwner: { root: ctx.out, runId: ctx.runId, sceneId: scene.id },
    };
    await runUi({ ...next, mode: 'open' });
    ctx.accountOptions = next;
    ctx.closeAccount = () => runUi({ ...next, mode: 'close' });
    ctx.closedOptions = null;
  }
  ctx.accountOptions ??= await start(ctx, root);
  ctx.lastAccountEngine = scene.accountVariant.engine;
  const options = ctx.accountOptions;
  const save = (name, data) => saveDeliveredJson(dest, name + '.json', data);
  const contract = scene.accountVariant;
  try {
    return await runUi({
      ...options,
      deliveryOwner: { root: ctx.out, runId: ctx.runId, sceneId: scene.id },
      mode: 'status',
      onPage: async ({ page, browser, editor, profile }) => {
        return withCollectionWindow(
          {
            page,
            launchFile: path.join(options.base, options.id + '-launch.json'),
            sceneId: scene.id,
            runId: ctx.runId,
            buildId: ctx.candidateBuild.asarSha256,
            save,
          },
          async ({ beforeClose }) => {
            const authenticated = () =>
              page.evaluate(async () => {
                const state = await window.electronAPI.authInitialize();
                return state.isAuthenticated === true && state.canEnterApp === true;
              });
            let ready = await authenticated(),
              steps = [],
              challenge = null;
            let mode = ctx.accountReady ? 'same-run-session' : 'retained-session';
            if (
              !ready &&
              ctx['sso-org'] &&
              (ctx['sso-flow'] === 'unattended' ||
                (ctx['sso-flow'] === 'retained' && ctx['account-profile'] !== 'fresh'))
            ) {
              const { beginSso } = await import('./login-sso.mjs');
              mode =
                ctx['account-profile'] === 'fresh'
                  ? 'unattended-sso'
                  : 'new-sso-on-retained-profile';
              ({ steps, challenge } = await beginSso(page, ctx['sso-org']));
              if (!steps.includes('org')) mode = 'session-restored-by-app';
              ready = await authenticated();
              if (ready) {
                await page.reload({ waitUntil: 'domcontentloaded' });
                await page.waitForFunction(() => !location.hash.startsWith('#/login'), null, {
                  timeout: 30000,
                });
                ready = await authenticated();
                steps.push('authenticated-ui-reloaded');
              }
            }
            if (!ready && !challenge) {
              const { visibleChallenge } = await import('./login-sso.mjs');
              const deadline = Date.now() + 1000 * Math.min(20, Number(ctx['login-timeout'] ?? 5));
              while (Date.now() < deadline && !ready && !challenge) {
                await delay(400);
                ready = await authenticated();
                if (!ready) challenge = await visibleChallenge(page);
              }
              if (ready && mode === 'retained-session') mode = 'session-restored-by-app';
            }
            slot.login = {
              mode: ready ? mode : 'authentication-unavailable',
              authenticated: ready,
              session: options.id,
              challenge,
            };
            save('login', { runId: ctx.runId, sceneId: scene.id, ...slot.login, steps });
            if (!ready) {
              ctx.accountBlock = challenge
                ? 'Candidate requires verification (' + challenge + '); no model dispatch'
                : 'Account unavailable without interactive authentication; no model dispatch';
              await beforeClose();
              await ctx.closeAccount();
              ctx.closeAccount = null;
              return { blocked: ctx.accountBlock };
            }
            const welcome = page.getByRole('dialog').filter({ hasText: '欢迎使用 Cindy' });
            if (!contract.task && !(await page.evaluate(() => /^#\/cc-agent\//.test(location.hash)))) {
              await page.evaluate(() => {
                location.hash = '/cc-agent/new';
              });
            }
            if (!contract.task && !(await editor.first().isVisible())) {
              const newTask = page
                .getByRole('button', { name: '新任务', exact: true })
                .or(
                  page.locator(
                    'button[title="新任务"]:visible,button[aria-label="新任务"]:visible',
                  ),
                )
                .first();
              if (await newTask.isVisible()) await newTask.click({ timeout: 8000 });
            }
            // Physical tasks own their navigation. A restored task may have
            // a recovery prompt or no editor; beginFreshAccountTask handles it.
            if (!contract.task) await editor.first().waitFor({ timeout: 20000 });
            if (!ctx.accountReady && ctx['account-profile'] === 'fresh') {
              await welcome.waitFor({ state: 'visible', timeout: 30000 }).catch((error) => {
                if (error.name !== 'TimeoutError') throw error;
              });
            }
            if (await welcome.isVisible()) {
              for (let step = 0; step < 5 && (await welcome.isVisible()); step++) {
                await welcome
                  .getByRole('button', { name: /^(开始|下一步|完成|开始使用|开始第一个任务)$/ })
                  .click();
              }
              await welcome.waitFor({ state: 'hidden' });
              await editor.first().waitFor();
            }
            ctx.accountReady = true;
            const isChat = () =>
              page.evaluate(() => /\/cc-agent\/[a-f\d-]{36}/.test(location.hash));
            const reportClose = page.getByRole('button', { name: '关闭', exact: true });
            if (
              (await page.getByText('性能报告', { exact: true }).isVisible()) &&
              (await reportClose.count()) === 1
            )
              await reportClose.click();
            const bench = page
              .locator('[data-message-client-id]')
              .filter({ hasText: /请直接把大写字母 OK|分段写(80|8)句关于四季/ });
            const freshTask = contract.task
              ? await beginFreshAccountTask(page, {
                  onDiagnostic: (receipt) => save('physical-task-entry', receipt),
                  onMenuDiagnostic: (attempt, receipt) => save('physical-task-model-menu-' + attempt, receipt),
                })
              : null;
            if (freshTask) {
              ctx.currentEngine = null;
              ctx.currentRoute = null;
              save('physical-task-start', {
                sceneId: scene.id, previousSid: freshTask.previousSid,
                newDraftConfirmed: freshTask.newDraftConfirmed, entry: freshTask.entry,
              });
            }
            const retainedPi =
              !contract.task &&
              contract.engine === 'pi' &&
              !ctx.currentEngine &&
              (await bench.count()) &&
              (await page.locator('[data-chat-input-root] button[aria-label*="Pi"]').count());
            const existingSid = await page.evaluate(
              () => location.hash.match(/\/cc-agent\/([a-f\d-]{36})/)?.[1],
            );
            const owned = ctx.experienceSessions?.has(existingSid);
            if (
              !freshTask &&
              (await isChat()) &&
              !retainedPi &&
              (ctx.currentEngine !== contract.engine || (contract.task && !owned))
            ) {
              const create = page
                .getByRole('button', { name: '新任务', exact: true })
                .or(page.locator('button[title="新任务"]:visible'));
              if (await create.count()) {
                await create.first().click({ timeout: 10000 });
                await page.waitForFunction(() => location.hash.includes('/cc-agent/new'), null, {
                  timeout: 10000,
                });
              } else if (!(await bench.count()))
                return {
                  blocked:
                    'No new-task control and active conversation does not belong to benchmark',
                };
            }
            if (!(await isChat()) || (!retainedPi && ctx.currentEngine !== contract.engine)) {
              const route = await chooseAccountRoute(page, contract.engine, undefined, freshTask?.openModelMenu);
              save('selected-route', route);
              if (!route.offered)
                return {
                  blocked:
                    'No selectable Cindy account model for ' +
                    contract.engine +
                    ' in the candidate model menu (' +
                    route.visibleAccountRows +
                    ' Cindy options inspected)',
                };
              ctx.currentRoute = route;
              try {
                await runUi({ ...options, mode: 'turn' });
              } catch (error) {
                const dialogs = page.locator(
                  '[role="dialog"]:visible,[role="alertdialog"]:visible',
                );
                save('setup-controls', {
                  headings: await dialogs.locator('h1,h2,h3,[role="heading"]').allTextContents(),
                  buttons: await dialogs.getByRole('button').allTextContents(),
                  taskControls: await page
                    .locator('button:visible')
                    .evaluateAll((bs) =>
                      bs
                        .map((b) => b.ariaLabel ?? b.title)
                        .filter((v) => /^(?:新建|新任务|开始任务|New task)/i.test(v)),
                    ),
                });
                throw error;
              }
              await page.waitForFunction(
                () => /\/cc-agent\/[a-f\d-]{36}/.test(location.hash),
                null,
                {
                  timeout: 30000,
                },
              );
            }
            const sid = await page.evaluate(
              () => location.hash.match(/\/cc-agent\/([a-f\d-]{36})/)?.[1],
            );
            assert(sid);
            if (freshTask) {
              assert(
                sid !== freshTask.previousSid && !ctx.experienceSessions?.has(sid),
                'Physical task reused an existing session',
              );
              assert(await bench.count(), 'New task setup marker unavailable');
              save('physical-task-owner', {
                sceneId: scene.id,
                previousSid: freshTask.previousSid,
                sid,
                proof: 'confirmed-new-route-then-owned-setup-marker',
              });
            }
            // Only operate in the isolated benchmark conversation. The short setup prompt
            // is also present after a benchmark profile restarts.
            if (!ctx.experienceSessions?.has(sid) && !(await bench.count()))
              return { blocked: 'Active conversation is not a benchmark chat' };
            const label = { pi: 'Pi', codex: 'Codex', 'claude-code': 'Claude Code' }[
              contract.engine
            ];
            const model = page.locator(
              '[data-chat-input-root] button[aria-label*="' + label + '"]',
            );
            if (!(await model.count()))
              return {
                blocked:
                  'Selected benchmark chat does not expose the required ' + label + ' engine',
              };
            (ctx.experienceSessions ??= new Set()).add(sid);
            ctx.currentEngine = contract.engine;
            await page
              .locator('[data-chat-input-root] button[aria-label="发送消息"]:visible')
              .waitFor({ timeout: 45000 });
            const previousNative = new Map();
            async function measure(challenge = null, prefix = '') {
              const sid = await page.evaluate(
                () =>
                  location.hash.match(/\/(?:cc-agent|bots\/[^/]+\/session)\/([a-f\d-]{36})/)?.[1],
              );
              assert(sid);
              if (!ctx.experienceSessions?.has(sid))
                assert(challenge, 'Unexpected chat transition');
              const store = (name, data) => save(prefix + name, data);
              slot.executed = true;
              slot.attemptId = randomUUID();
              const selection = selectCancelChallenge(scene.id, contract, ctx['cancel-challenge']);
              const supplementaryScope = selection?.kind === 'sdk-input-accepted-active-v1' ? selection.kind : null;
              store('intent', {
                runId: ctx.runId,
                sceneId: scene.id,
                attemptId: slot.attemptId,
                sid,
                intended: contract.outcome,
                ...(challenge?.stage ? { workloadStage: challenge.stage } : {}),
                ...(selection ? { workload: selection.kind, workloadSource: selection.source } : {}),
                ...(supplementaryScope ? { supplementaryScope } : {}),
              });
              (slot.attempts ??= []).push(slot.attemptId);
              await ctx.saveState();
              let ownedCancel, cleanup;
              if (selection) {
                assert.equal(challenge, null, 'Only the dedicated cancel task may select its workload');
                if (supplementaryScope) {
                  const call = currentDelivery();
                  const launch = JSON.parse(await readFile(path.join(options.base, options.id + '-launch.json'), 'utf8'));
                  const directory = path.join(path.dirname(launch.collectionDeliveryDirectory), 'windows', call.id, 'source');
                  const manifest = JSON.parse(await readFile(path.join(directory, 'collector-manifest.json'), 'utf8'));
                  assert(manifest.runId === ctx.runId && manifest.buildId === ctx.candidateBuild.asarSha256
                    && manifest.scenarioId === scene.id
                    && manifest.windowId === call.id && typeof manifest.processInstanceId === 'string' && manifest.processInstanceId);
                  challenge = createSdkAcceptedCancelChallenge({ directory, save: store, source: selection.source,
                    query: { runId: ctx.runId, buildId: ctx.candidateBuild.asarSha256, scenarioId: scene.id, windowId: call.id, sid,
                      processInstanceId: manifest.processInstanceId } });
                } else {
                  ownedCancel = await createOwnedCancelChallenge({ directory: path.join(dest, 'cancel-fixtures'),
                    sid, attemptId: slot.attemptId, save: store, source: selection.source });
                  challenge = ownedCancel;
                }
              }
              let attempt, savedAttempt, actionError;
              try {
                if (ownedCancel)
                  for (const file of ownedCancel.files) await publishFile(currentDelivery(), dest, file);
                await recordTurn({ page, profile, save: store, closeOwnedReport: true }, async () => {
                  const perform = () =>
                    liveTurn({
                      page,
                      repo: root,
                      engine: contract.engine,
                      mode: contract.outcome === 'cancel' ? 'cancel' : 'stream',
                      challenge,
                      save: (n, d) => {
                        store(n, { ...d, intended: contract.outcome, attemptId: slot.attemptId });
                        savedAttempt = n;
                      },
                      editor,
                    });
                  attempt = contract.resources
                    ? await resourceWindow({ page, browser, save: store }, perform)
                    : await perform();
                  return attempt;
                });
              } catch (e) {
                actionError = e;
                const controls = await page.locator('[data-chat-input-root] button:visible')
                  .evaluateAll(bs => ({
                    buttonCount: bs.length,
                    stopEnabled: bs.some(b => /^(停止生成|停止|Stop generating)$/i.test(b.ariaLabel ?? '') && !b.disabled),
                    sendEnabled: bs.some(b => /^(发送消息|Send message)$/i.test(b.ariaLabel ?? '') && !b.disabled),
                  })).catch(() => null);
                store('dispatch-diagnostic', {
                  attemptId: slot.attemptId,
                  controls,
                  visibleDialogs: await page.locator('[role=dialog]:visible,[role=alertdialog]:visible').count().catch(() => null),
                });
                if (!savedAttempt) throw e;
                attempt = savedAttempt;
              } finally {
                if (ownedCancel) {
                  try { cleanup = await ownedCancel.finalize({ call: currentDelivery(), root: dest }); }
                  catch { store('cancel-challenge-cleanup', { released: false, reason: 'owned-helper-cleanup-failed' }); }
                }
              }
              const ui = JSON.parse(
                await readFile(path.join(dest, prefix + attempt + '.json'), 'utf8'),
              );
              let dispatchEvidence, dispatchObservation, timeoutInput;
              if (contract.engine === 'claude-code' && ui.promptSha256) {
                // Inspect only this authorized runtime/window. A final product
                // owner anchor plus exact source hash must corroborate the SDK
                // transformation; old candidates remain explicitly missing.
                try {
                  const call = currentDelivery();
                  const launch = JSON.parse(await readFile(path.join(options.base, options.id + '-launch.json'), 'utf8'));
                  const query = {runId:ctx.runId,buildId:ctx.candidateBuild.asarSha256,scenarioId:scene.id,windowId:call.id,sid:ui.sid,promptSha256:ui.promptSha256};
                  const directory = path.join(path.dirname(launch.collectionDeliveryDirectory), 'windows', call.id, 'source');
                  const observed = await waitForEngineReceipt(async () => {
                    const rows = await readEngineWindow(directory,query);
                    return {pair:selectClaudeDispatchEvidence(rows,query),input:summarizeClaudeInput(rows,query)};
                  }, {complete: value => Boolean(value.pair || (actionError && value.input.status === 'accepted'))});
                  dispatchEvidence = observed.value.pair ?? undefined;
                  if (ui.status === 'timed-out' && !dispatchEvidence && observed.value.input.status === 'accepted')
                    timeoutInput = observed.value.input;
                  store('native-input-dispatch', {status:dispatchEvidence?'bound':'missing',input:observed.value.input,poll:observed.receipt,evidence:dispatchEvidence??null});
                } catch {
                  store('native-input-dispatch', {status:'unavailable',reason:'authorized-sdk-evidence-unavailable',evidence:null});
                }
                if (dispatchEvidence) {
                  dispatchObservation = await captureNativeOwnerReply({page,profile,engine:contract.engine,sid:ui.sid,
                    promptSha256:ui.promptSha256,marker:ui.marker,startedUtc:ui.startedUtc,finishedUtc:ui.finishedUtc,dispatchEvidence,
                    claudeFork:challenge?.stage === 'claude-fork-recall'});
                  store('native-dispatch-observation', dispatchObservation);
                } else if (timeoutInput) {
                  const diagnostic = await captureNativeOwnerReply({page,profile,engine:contract.engine,sid:ui.sid,
                    promptSha256:ui.promptSha256,marker:ui.marker,startedUtc:ui.startedUtc,finishedUtc:ui.finishedUtc,timeoutInput});
                  store('native-timeout-observation', { ...diagnostic, waitStage: ui.waitStage,
                    workloadStage: challenge?.stage ?? null, uiFirstMarkerObserved: Number.isFinite(ui.result?.submitToMarkerDomMs),
                    uiTerminalObserved: Number.isFinite(ui.result?.terminalAt) });
                }
              }
              if (actionError) throw actionError;
              const note = (await readdir(dest)).find((n) => n.startsWith(prefix + 'task-trace-'));
              const ref = JSON.parse(await readFile(path.join(dest, note), 'utf8'));
              const raw = path.join(dest, prefix + 'task-otel.json');
              await copyFile(ref.source, raw);
              await publishFile(currentDelivery(), dest, raw);
              const bytes = await readFile(raw);
              assert.equal(digest(bytes), ref.sha256);
              const expected = contract.outcome === 'cancel' ? 'cancelled' : 'success';
              if (
                !Array.isArray(ui.result.signals) ||
                ui.result.signals.length !== 1 ||
                ui.result.signals[0] !== expected
              ) {
                if (contract.engine !== 'pi') {
                  try {
                    store(
                      'native-outcome',
                      await nativeAccountReceipt(
                        profile,
                        contract.engine,
                        ui.marker,
                        contract.outcome,
                        ui,
                      ),
                    );
                  } catch {
                    store('native-outcome', { matched: false });
                  }
                }
                store('outcome-mismatch', {
                  runId: ctx.runId,
                  sceneId: scene.id,
                  attemptId: slot.attemptId,
                  intended: contract.outcome,
                  expected,
                  observed: ui.result.signals,
                  stopIssued: Number.isFinite(ui.stopAt),
                  ui: prefix + attempt + '.json',
                  traceSha256: ref.sha256,
                });
                throw Error(
                  'Expected ' + expected + '; Cindy recorded ' + JSON.stringify(ui.result.signals),
                );
              }
              const pi = contract.engine === 'pi';
              let native;
              try {
                native = pi
                  ? await nativeReceipt(profile, ui.marker)
                  : await nativeAccountReceipt(
                      profile,
                      contract.engine,
                      ui.marker,
                      contract.outcome,
                      ui,
                    );
              } catch (error) {
                // Missing expected content is not the same as missing native output.
                // This diagnostic cannot accept a turn or replace the original gate.
                if (
                  (challenge?.prompt && ['pi', 'codex'].includes(contract.engine)) ||
                  (contract.engine === 'claude-code' && (challenge?.prompt || ui.promptSha256))
                ) {
                  const observed = await captureNativeOwnerReply({
                    page,
                    profile,
                    engine: contract.engine,
                    sid,
                    prompt: challenge?.prompt,
                    promptSha256: ui.promptSha256,
                    marker: ui.marker,
                    startedUtc: ui.startedUtc,
                    finishedUtc: ui.finishedUtc,
                    dispatchEvidence,
                  });
                  store('native-owner-observation', {
                    runId: ctx.runId,
                    sceneId: scene.id,
                    attemptId: slot.attemptId,
                    sid,
                    ...observed,
                  });
                  if (observed.observed)
                    throw Error(
                      observed.expectedMarkerMatched
                        ? 'Native expected marker observed but original receipt gate failed; diagnostic retained'
                        : 'Expected answer marker absent; actual owner-bound native reply retained',
                    );
                }
                const previous = previousNative.get(sid);
                if (pi && previous && challenge?.prompt) {
                  let observed;
                  try {
                    const { subsequentPiObservation } = await import('./native-observation.mjs');
                    observed = await subsequentPiObservation({
                      profile,
                      previous: previous.native,
                      prompt: challenge.prompt,
                    });
                  } catch {
                    /* Keep the original missing-receipt result if exact binding cannot be established. */
                  }
                  if (observed) {
                    const text = JSON.parse(observed.native.jsonl)
                      .message.content.filter((c) => c.type === 'text')
                      .map((c) => c.text)
                      .join('\n');
                    store('native-observation', {
                      kind: 'cindy-native-observation-v1',
                      runId: ctx.runId,
                      sceneId: scene.id,
                      attemptId: slot.attemptId,
                      sid,
                      engine: contract.engine,
                      ui: prefix + attempt + '.json',
                      priorAccepted: previous.acceptedName,
                      previous: previous.native,
                      expectedMarkerMatched: text.includes(ui.marker),
                      traceSha256: ref.sha256,
                      ...observed,
                    });
                    if (!text.includes(ui.marker))
                      throw Error(
                        'Expected answer marker absent; actual request-bound native reply retained',
                      );
                  }
                }
                throw error;
              }
              const claudeFork = contract.engine === 'claude-code' && challenge?.stage === 'claude-fork-recall';
              if (claudeFork || (contract.engine === 'codex' && challenge?.stage === 'codex-fork-recall')) {
                const owned = claudeFork ? dispatchObservation : await captureNativeOwnerReply({ page, profile, engine: 'codex', sid,
                  prompt: challenge.prompt, promptSha256: ui.promptSha256, marker: ui.marker,
                  startedUtc: ui.startedUtc, finishedUtc: ui.finishedUtc });
                assert(owned && (!claudeFork || (owned.uniqueBinding && owned.exactFirstParagraph && owned.ownerSessionId === sid)),
                  'Missing exact native fork child reply');
                store('native-fork-owner', owned);
                assert(owned.observed && owned.expectedMarkerMatched &&
                  owned.request.forkParentId === challenge.forkParentSid &&
                  owned.native.line === native.line && owned.native.sha256 === native.sha256 &&
                  owned.native.sourceId === digest(native.source),
                  'Fork reply lacks matching child owner, fork origin, request and native final line');
              }
              store('native-receipt', native);
              const r = ui.result;
              const paragraph = contract.outcome === 'cancel' ? r.beforeStop : !r.ambiguous && r;
              assert(
                paragraph &&
                  paragraph.inViewport &&
                  paragraph.visibleAtDom &&
                  paragraph.engine === contract.engine &&
                  ui.sid === sid,
                'Unbound response or hidden paragraph',
              );
              assert.deepEqual(r.signals, [
                contract.outcome === 'cancel' ? 'cancelled' : 'success',
              ]);
              if (pi)
                assert(
                  native.provider === 'cindy' &&
                    native.stop === (contract.outcome === 'cancel' ? 'aborted' : 'stop'),
                  'Native route or terminal mismatch',
                );
              else
                assert(
                  ctx.currentRoute?.engine === contract.engine &&
                    ctx.currentRoute.provider === 'xd' &&
                    native.engine === r.engine,
                  'Candidate model route does not match the native response',
                );
              assert(
                ref.receipt === attempt &&
                  !ref.partial &&
                  !ref.incomplete &&
                  !ref.dropped &&
                  !ref.droppedSpans,
              );
              const events = JSON.parse(bytes).otel.resourceSpans.flatMap((r) =>
                r.scopeSpans.flatMap((b) => b.spans),
              );
              const turns = events.filter((s) => s.name === 'task.turn');
              assert.equal(turns.length, 1, 'Expected a single measured task turn');
              const attrs = Object.fromEntries(
                turns[0].attributes.map((a) => [a.key, a.value.doubleValue]),
              );
              assert.equal(attrs['task.terminal_event_observed'], 1);
              assert.equal(attrs['task.cancelled'], Number(contract.outcome === 'cancel'));
              const first = paragraph.submitToMarkerDomMs,
                terminal = r.terminalAt - r.click;
              assert(
                Number.isFinite(r.click) &&
                  Number.isFinite(r.terminalAt) &&
                  Number.isFinite(first) &&
                  first >= 0 &&
                  terminal >= 0,
              );
              if (contract.outcome === 'cancel')
                assert(ui.stopAt >= r.click + first - 1 && ui.stopAt <= r.terminalAt);
              if (ownedCancel)
                assert(cleanup?.activeToolUseId && cleanup.ownerSessionId === sid && cleanup.attemptId === slot.attemptId
                  && cleanup.released === true && cleanup.exited === true, 'Owned Claude cancel workload or helper exit unconfirmed');
              const acceptance = {
                kind: 'cindy-account-turn-v1',
                runId: ctx.runId,
                sceneId: scene.id,
                attemptId: slot.attemptId,
                sid,
                engine: contract.engine,
                provider: pi ? native.provider : 'cindy',
                model: native.model ?? ctx.currentRoute?.model,
                terminal: r.signals[0],
                ...(selection ? { workload: selection.kind, workloadSource: selection.source } : {}),
                ...(ownedCancel ? { triggerReceipt: prefix + 'cancel-challenge-trigger.json',
                  cleanupReceipt: prefix + 'cancel-challenge-cleanup.json' } : {}),
                providerEvidence: pi
                  ? 'native assistant record'
                  : 'selected Cindy model menu option',
                selectedRoute: ctx.currentRoute,
                firstDomMs: first,
                submitToTerminalMs: terminal,
                uiReceipt: prefix + attempt + '.json',
                nativeReceipt: prefix + 'native-receipt.json',
                traceSha256: ref.sha256,
                reportId: ref.reportId,
              };
              const files = [
                { file: path.join(dest, prefix + 'accepted.json') },
                { file: raw, sha256: ref.sha256 },
              ];
              if (contract.resources) {
                const receipts = (await readdir(dest)).filter(
                  (n) => n.startsWith(prefix + 'resources-') && n.endsWith('.json'),
                );
                assert.equal(receipts.length, 1);
                const resource = JSON.parse(await readFile(path.join(dest, receipts[0]), 'utf8'));
                assert.equal(resource.receipt, attempt);
                assert(
                  resource.last.before > resource.first.after &&
                    resource.first.rows.length &&
                    resource.last.rows.length,
                );
                acceptance.resourceReceipt = receipts[0];
                acceptance.resourceSha256 = digest(await readFile(path.join(dest, receipts[0])));
                acceptance.memory = sampleMemory(resource);
              }
              acceptance.visibleDomHz = r.streamCadence?.domIntervalsPerSecond ?? null;
              acceptance.layoutWindow = r.layoutWindow ?? null;
              acceptance.stopToTerminalMs =
                contract.outcome === 'cancel' ? r.terminalAt - ui.stopAt : null;
              store('accepted', acceptance);
              previousNative.set(sid, { native, acceptedName: prefix + 'accepted.json' });
              if (challenge) await closeTaskReport(page);
              return {
                files,
                acceptance,
                ui,
                native,
                nativeBytes: (await stat(native.source)).size,
                acceptedName: prefix + 'accepted.json',
              };
            }
            if (contract.task && !['success', 'cancel'].includes(contract.task))
              return runExperience({
                task: contract.task,
                sceneDest: dest,
                page,
                profile,
                engine: contract.engine,
                measure,
                save,
                ctx,
                sid,
                persistEvidence: async (name, source, expected) => {
                  const bytes = await readFile(source);
                  assert.equal(digest(bytes), expected);
                  const file = path.join(dest, name + '.json');
                  await copyFile(source, file);
                  await publishFile(currentDelivery(), dest, file);
                },
                beforeClose,
                concurrent: (args) =>
                  concurrentTurns({
                    ...args,
                    browser,
                    profile,
                    save,
                    route: ctx.currentRoute,
                    nativeReceipt,
                    runId: ctx.runId,
                    slot,
                    saveState: ctx.saveState,
                  }),
              });
            const { files, acceptance } = await measure();
            return { files, acceptance };
          },
        );
      },
    });
  } finally {
    const sources = [];
    for (const name of await readdir(dest)) {
      if (name.endsWith('.json') && name !== 'receipt.json')
        sources.push({ file: name, sha256: digest(await readFile(path.join(dest, name))) });
    }
    save('receipt', { runId: ctx.runId, sceneId: scene.id, sources });
  }
}

// Compare the same process instances across both ends of the measured turn.
function sampleMemory({ first, last }) {
  function group(rows, role) {
    return rows
      .filter((p) => p.role === role || (role === 'utility' && p.role.includes('.mojom.')))
      .sort((a, b) => a.id - b.id);
  }
  const memory = {};
  for (const [name, role] of Object.entries({
    main: 'browser',
    renderer: 'renderer',
    gpu: 'GPU',
    utility: 'utility',
  })) {
    const a = group(first.rows, role),
      b = group(last.rows, role);
    if (
      !a.length ||
      a.length !== b.length ||
      !a.every((p, i) => p.id === b[i].id && p.started === b[i].started)
    )
      continue;
    const mib = (rows) => rows.reduce((sum, p) => sum + p.rss, 0) / 2 ** 20;
    memory[name] = [mib(a), mib(b)];
  }
  memory.heap = [first.heap / 2 ** 20, last.heap / 2 ** 20];
  assert(Object.values(memory).every((pair) => pair.every((n) => Number.isFinite(n) && n >= 0)));
  return memory;
}

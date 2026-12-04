import assert from 'node:assert/strict';
import { test } from 'node:test';
import { scenes } from '../suite-scenes.mjs';
import { plan } from '../suite.mjs';
import { planExperience, experienceIds, hasAccountTask } from './experience-plan.mjs';
import { readChain } from './experience-task.mjs';
import { accountExperience } from './experience-report.mjs';
import { mkdtemp, writeFile, readFile, rm, mkdir, link } from 'node:fs/promises';
import { writeFileSync, existsSync } from 'node:fs';
import { runInNewContext } from 'node:vm';
import { createHash } from 'node:crypto';
import { fileURLToPath } from 'node:url';
import path from 'node:path';
import os from 'node:os';
import { chooseAccountRoute } from './account-route.mjs';
import * as accountRoute from './account-route.mjs';
import * as experienceTask from './experience-task.mjs';
import * as liveTurn from './live-turn.mjs';
import { JSDOM } from 'jsdom';
import { recordTurn } from './task-trace.mjs';
import { createOwnedCancelChallenge, createSdkAcceptedCancelChallenge, runOwnedWait, matchingCancelTool, selectCancelChallenge } from './cancel-challenge.mjs';
import { withDelivery } from '../suite-deliveries.mjs';

// Unit: actual live JSONL reader + SDK supplement gate. A terminal-dependent
// reader cannot trigger Stop; wrong owner/scope/ambiguous/terminal rows cannot
// replace the newly accepted input. Fake clock avoids real waits/processes.
test('SDK accepted supplement uses only a new exact live input and accounts read cost', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-cancel-sdk-'));
  try {
    const query = { runId: 'run', buildId: 'build', scenarioId: 'scene', windowId: 'window', processInstanceId: 'main', sid: 'owner' };
    const promptSha256 = 'a'.repeat(64);
    for (const variant of ['ready', 'delayed', 'missing', 'baseline', 'owner', 'process', 'clock', 'window', 'producer', 'source-hash', 'multiple', 'terminal', 'foreign-terminal', 'inactive', 'owner-changed', 'expired']) {
      let clock = 0, sleeps = 0; const saved = {};
      const event = { schemaVersion: 'collection-v1', eventName: 'request.input-dispatch', source: 'claude.sdk-input',
        runId: 'run', buildId: 'build', scenarioId: 'scene', processRole: 'main', processInstanceId: 'main',
        clockDomain: 'monotonic:main', sequence: 10, monotonicMs: 20, operationId: 'operation', attemptId: 'send',
        message: 'PRIVATE_SENTINEL', attributes: { engine: 'claude-code', boundary: 'sdk-accepted-user-input-not-http',
          ownerSessionId: 'owner', sourceInputSha256: promptSha256, sourceInputMissingReason: null,
          dispatchedTextSha256: promptSha256, nativeInputIdSha256: 'b'.repeat(64), nativeSessionIdSha256: 'c'.repeat(64),
          producerId: 'engine:main', operationWindowId: 'window', captureWindowId: 'window' } };
      if (variant === 'owner') event.attributes.ownerSessionId = 'other';
      if (variant === 'process') event.processInstanceId = 'other';
      if (variant === 'clock') event.clockDomain = 'other';
      if (variant === 'window') event.attributes.captureWindowId = 'other';
      if (variant === 'producer') event.attributes.producerId = 'other';
      if (variant === 'source-hash') event.attributes.sourceInputSha256 = 'd'.repeat(64);
      const file = path.join(root, 'window-1.jsonl');
      const wire = JSON.stringify(event) + '\n';
      await writeFile(file, variant === 'baseline' ? wire : '');
      const helper = createSdkAcceptedCancelChallenge({ directory: root, query, save: (n,d) => { saved[n] = d; },
        timing: { now: () => clock, wait: async ms => { clock += ms; sleeps++; if (variant === 'delayed') await writeFile(file, wire); } } });
      assert.equal(await helper.beforeDispatch({ sid: query.sid, promptSha256 }), true);
      if (!['delayed','missing','baseline'].includes(variant)) await writeFile(file, wire
        + (variant === 'multiple' ? JSON.stringify({ ...event, sequence: 11, attemptId: 'another-send' }) + '\n' : '')
        + (['terminal','foreign-terminal'].includes(variant) ? JSON.stringify({ ...event, eventName: 'turn.product-terminal', sequence: 11,
          operationId: variant === 'foreign-terminal' ? 'other' : event.operationId }) + '\n' : ''));
      const page = { evaluate: async () => ({ sameOwner: variant !== 'owner-changed', terminal: false }),
        locator: () => ({ getByRole: () => ({ count: async () => 1, isVisible: async () => true, isEnabled: async () => variant !== 'inactive' }) }) };
      assert.equal(await helper.waitForActive({ page, sid: query.sid, deadline: variant === 'expired' ? 0 : 90000 }), ['ready','delayed','foreign-terminal'].includes(variant), variant);
      const receipt = saved['cancel-sdk-trigger'];
      assert.equal(receipt.supplementaryScope, 'sdk-input-accepted-active-v1');
      assert(receipt.poll.polls <= 31); assert(clock <= 3000);
      assert(receipt.observer.reads <= 32);
      if (variant === 'ready') assert.equal(receipt.observer.bytesRead, Buffer.byteLength(wire));
      if (variant === 'delayed') assert(sleeps > 0);
      assert(!JSON.stringify(receipt).includes(root)); assert(!JSON.stringify(receipt).includes('PRIVATE_SENTINEL'));
      if (receipt.ready) assert.equal(receipt.dispatch.attemptId, 'send');
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Unit: actual challenge finally -> public delivery registry. accounts02 left
// revoked.json unattributed; existing lifecycle tests never read call artifacts.
// Missing, foreign or private/invalid receipts must not be published as evidence.
test('owned cancel finally registers only validated existing helper receipts', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-cancel-delivery-'));
  try {
    for (const variant of ['missing', 'complete', 'wrong-owner', 'extra-field', 'oversize', 'bad-closed', 'linked', 'wrong-root']) {
      const dest = path.join(root, variant); await mkdir(dest);
      let callDir; const saved = {};
      await withDelivery({ root, runId: 'fixture', sceneId: variant }, async call => {
        callDir = call.dir;
        const challenge = await createOwnedCancelChallenge({ directory: path.join(dest, 'cancel-fixtures'),
          sid: 'owner', attemptId: variant, save: (n, d) => { saved[n] = d; },
          alive: () => false, readProcess: async () => { throw Error('not started by test'); } });
        const directory = path.dirname(challenge.files[0]);
        const identity = { ownerSessionId: 'owner', attemptId: variant, nonceSha256: saved['cancel-challenge'].nonceSha256 };
        if (variant !== 'missing') {
          const start = { ...identity, pid: 10, startedUnixMs: 1790000000000, durationMs: 15000 };
          if (variant === 'wrong-owner') start.ownerSessionId = 'foreign';
          if (variant === 'extra-field') start.privateText = 'PRIVATE_PROFILE_SENTINEL';
          await writeFile(path.join(directory, 'started.json'), variant === 'oversize' ? 'x'.repeat(2049) : JSON.stringify(start));
          if (variant === 'linked') await link(path.join(directory, 'started.json'), path.join(dest, 'unregistered-link.json'));
          if (variant === 'complete' || variant === 'bad-closed') await writeFile(path.join(directory, 'closed.json'),
            JSON.stringify({ ...identity, pid: 10, reason: variant === 'complete' ? 'completed' : 'PRIVATE_PROFILE_SENTINEL', finishedUnixMs: 1790000015000 }));
        }
        const publicationRoot = variant === 'wrong-root' ? path.join(root, 'foreign') : dest;
        if (variant === 'wrong-root') await mkdir(publicationRoot);
        await challenge.finalize({ call, root: publicationRoot });
      });
      const receipt = JSON.parse(await readFile(path.join(path.dirname(callDir), 'call.json'), 'utf8'));
      const names = receipt.artifacts.map(x => path.basename(x.file)).sort();
      assert.deepEqual(names, variant === 'wrong-root' ? [] : variant === 'complete' ? ['closed.json', 'revoked.json', 'started.json']
        : variant === 'bad-closed' ? ['revoked.json', 'started.json'] : ['revoked.json']);
      for (const artifact of receipt.artifacts) {
        const raw = await readFile(path.join(callDir, artifact.file));
        assert.equal(createHash('sha256').update(raw).digest('hex'), artifact.sha256);
        assert(!raw.toString().includes('PRIVATE_PROFILE_SENTINEL'));
      }
      assert(!JSON.stringify(saved).includes('PRIVATE_PROFILE_SENTINEL'));
      assert(!JSON.stringify(saved).includes(root));
    }
  } finally { await rm(root, { recursive: true, force: true }); }
});

// Unit, same helper function emitted to the model and actual challenge reader.
// Long text can arrive only at end_turn; only proved active owned work may Stop.
test('owned cancel helper is bounded and refuses revoked late starts', async () => {
  let at=0, tick, exits=0, revoke=false;
  const writes=[];
  const opts={identity:{ownerSessionId:'owner',attemptId:'attempt',nonceSha256:'hash'},pid:10,
    write:(name,row)=>writes.push({name,row}),revoked:()=>revoke,schedule:fn=>{tick=fn;},now:()=>-at,monotonic:()=>at,exit:()=>exits++};
  runOwnedWait(opts); assert.equal(writes[0].name,'started.json');
  at=14999; tick(); assert.equal(exits,0);
  at=15000; tick(); assert.equal(exits,1); assert.equal(writes[1].row.reason,'completed');
  revoke=true; runOwnedWait(opts); assert.equal(writes.length,2); assert.equal(exits,2);
  revoke=false; runOwnedWait(opts); revoke=true; tick(); assert.equal(writes.at(-1).row.reason,'driver-cleanup');
});

test('registered Claude cancel alone defaults to owned wait and records explicit overrides', () => {
  const scene = 'terminal-claude-code-cancel', contract = {engine:'claude-code', outcome:'cancel'};
  assert.deepEqual(selectCancelChallenge(scene, contract), {kind:'owned-tool-wait-v1', source:'registered-claude-cancel-default'});
  for (const kind of ['owned-tool-wait-v1','sdk-input-accepted-active-v1'])
    assert.deepEqual(selectCancelChallenge(scene, contract, kind), {kind, source:'explicit-cancel-challenge'});
  assert.throws(() => selectCancelChallenge(scene, contract, 'unknown'));
  for (const engine of ['pi','codex'])
    assert.equal(selectCancelChallenge('terminal-' + engine + '-cancel', {engine, outcome:'cancel'}), null);
  assert.equal(selectCancelChallenge('other', contract, 'owned-tool-wait-v1'), null);
  assert.equal(selectCancelChallenge(scene, {...contract, outcome:'success'}), null);
});

test('owned cancel challenge requires exact owner tool and live helper receipt, with bounded cleanup', async () => {
  const root=await mkdtemp(path.join(os.tmpdir(),'cindy-cancel-fixture-'));
  try {
    for (const variant of ['ready','wrong-owner','duplicate-tool','completed','no-marker','inactive-button','wrong-process','tool-finished','owner-switched','ended-at-stop','process-exited-at-stop','exit-unconfirmed']) {
      let clock=0, running=true; const saved={};
      let challenge;
      challenge=await createOwnedCancelChallenge({directory:root,sid:'owner',attemptId:variant,save:(n,d)=>{saved[n]=d;},
        now:()=>clock,sleep:async ms=>{clock+=ms;},alive:()=>running && (variant!=='process-exited-at-stop' || snapshots < 2),
        readProcess:async()=>({exe:variant==='wrong-process'?'/foreign/node':process.execPath,created:'2026-01-01T00:00:00.000Z',commandLine:challenge.command})});
      const meta=saved['cancel-challenge'];
      const identity={ownerSessionId:variant==='wrong-owner'?'foreign':'owner',attemptId:variant,nonceSha256:meta.nonceSha256};
      const dir=path.dirname(challenge.files[0]);
      if(variant==='ready') {
        // Execute the actual emitted fixture bundle with inert clock/process ports;
        // this verifies its launch/receipt contract without a real child or sleep.
        runInNewContext(await readFile(challenge.files[0],'utf8'),{
          require:name=>name==='node:fs'?{writeFileSync:(target,data,opts)=>{
            assert.equal(path.dirname(target),dir);writeFileSync(target,data,opts);
          },existsSync}:path,
          __dirname:dir,process:{pid:10,argv:['node',challenge.files[0],challenge.command.split(' ').at(-1)],exit:()=>{}},
          Date:{now:()=>1790000000000},performance:{now:()=>0},setTimeout:()=>{},
        });
      } else await writeFile(path.join(dir,'started.json'),JSON.stringify({...identity,pid:10,startedUnixMs:1790000000000,durationMs:15000}));
      if(variant==='completed')await writeFile(path.join(dir,'closed.json'),JSON.stringify(identity));
      const tools=[{id:'tool',type:'tool_use',ownedChallengeMatch:true}];
      if(variant==='duplicate-tool')tools.push({id:'other',type:'tool_use',ownedChallengeMatch:true});
      if(variant==='tool-finished')tools.push({id:'tool',type:'tool_result_full'});
      let snapshots=0;
      const page={evaluate:async()=>{
        snapshots++;
        return {sid:variant==='owner-switched' && snapshots===2?'foreign':'owner',terminal:variant==='ended-at-stop' && snapshots===2,
          markerVisible:variant!=='no-marker',tools};
      },
        locator:()=>({getByRole:()=>({count:async()=>1,isVisible:async()=>true,isEnabled:async()=>variant!=='inactive-button'})})};
      const ready=variant==='ready' || variant==='exit-unconfirmed';
      assert.equal(await challenge.waitForActive({page,deadline:200}),ready);
      running=variant==='exit-unconfirmed';
      const a=challenge.finalize(),b=challenge.finalize();assert.equal(a,b);
      const cleanup=await a; assert.equal(cleanup.noProcessKill,true);
      if(variant==='ready')assert.equal(cleanup.released,true);
      assert.equal(cleanup.activeToolUseId,ready?'tool':null);
      if(variant==='exit-unconfirmed')assert(!cleanup.released && cleanup.exited===false);
      assert(!JSON.stringify(saved).includes(root));
    }
    assert.equal(matchingCancelTool([{id:'x',type:'tool_use',ownedChallengeMatch:false}]),null);
  } finally { await rm(root,{recursive:true,force:true}); }
});

// Unit, actual recordTurn callback + disk trace + DOM selection. A rejected
// account outcome used to skip report closure. No client/account/model launch.
test('account trace finally closes only its proved report and preserves primary failures', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'cindy-owned-report-'));
  const originalWindow = globalThis.window;
  try {
    const dir = path.join(profile, 'owners', 'fixture', 'diagnostics/performance-traces', 'owned');
    await mkdir(dir, { recursive: true });
    await writeFile(path.join(dir, 'report.json'), JSON.stringify({ otel: {} }));
    for (const variant of [
      'normal',
      'action-error',
      'mismatch',
      'state-wrong',
      'stop-wrong',
      'duplicate',
      'foreign',
      'hidden-fails',
      'both-fail',
      'default',
    ]) {
      const dom = new JSDOM('<main></main>');
      const saved = {},
        order = [];
      let clicks = 0,
        hidden = false;
      const primary = Error('original business failure');
      globalThis.window = {
        electronAPI: {
          performanceTrace: {
            command: async (op) => {
              order.push(op);
              if (op === 'start-task-chain') return { phase: 'recording', reportId: 'owned' };
              if (op === 'stop') {
                const title = variant === 'foreign' ? '其它确认' : '性能报告';
                dom.window.document.body.innerHTML = `<div role="alertdialog" aria-label="${title}"><button>关闭</button></div>`;
                if (variant === 'duplicate')
                  dom.window.document.body.innerHTML += dom.window.document.body.innerHTML;
              }
              return {
                phase: 'ready',
                reportId:
                  (op === 'state' && variant === 'state-wrong') ||
                  (op === 'stop' && variant === 'stop-wrong')
                    ? 'foreign'
                    : 'owned',
              };
            },
          },
        },
      };
      const locator = (nodes) => ({
        count: async () => nodes().length,
        getByRole: (role, { name, exact }) => {
          assert.equal(role, 'button');
          assert.equal(exact, true);
          return locator(() =>
            nodes()
              .flatMap((n) => [...n.querySelectorAll('button')])
              .filter((n) => n.textContent === name),
          );
        },
        click: async () => {
          assert.equal(nodes().length, 1);
          clicks++;
          order.push('click');
        },
        waitFor: async ({ state }) => {
          order.push(state);
          if (state === 'visible') assert.equal(nodes().length, 1);
          else {
            assert.equal(clicks, 1);
            // Model Radix close presence: click alone does not hide the dialog.
            await Promise.resolve();
            if (['hidden-fails', 'both-fail'].includes(variant))
              throw Error('private path must not be persisted');
            nodes().forEach((n) => n.remove());
            hidden = true;
          }
        },
        filter() {
          return this;
        },
      });
      const page = {
        evaluate: async (fn, arg) => fn(arg),
        getByText: () => ({ isVisible: async () => false }),
        locator: () => locator(() => []),
        getByRole: (role, { name, exact }) => {
          assert.equal(role, 'alertdialog');
          assert.equal(exact, true);
          return locator(() =>
            [...dom.window.document.querySelectorAll('[role="alertdialog"]')].filter(
              (n) => n.getAttribute('aria-label') === name,
            ),
          );
        },
      };
      const run = async () => {
        await recordTurn(
          {
            page,
            profile,
            save: (key, value) => {
              saved[key] = value;
            },
            closeOwnedReport: variant !== 'default',
          },
          async () => {
            if (['action-error', 'both-fail'].includes(variant)) throw primary;
            return { observed: variant === 'mismatch' ? 'failed' : 'success' };
          },
        );
        if (variant === 'mismatch') {
          assert(hidden);
          throw primary;
        }
      };
      if (['action-error', 'both-fail', 'mismatch'].includes(variant))
        await assert.rejects(run, (e) => e === primary);
      else if (
        ['state-wrong', 'stop-wrong', 'duplicate', 'foreign', 'hidden-fails'].includes(variant)
      )
        await assert.rejects(run);
      else await run();
      const cleanup = saved['task-report-cleanup-owned'];
      if (['normal', 'action-error', 'mismatch'].includes(variant)) {
        assert(hidden);
        assert.equal(clicks, 1);
        assert.equal(cleanup.status, 'closed');
        assert(order.indexOf('state') > order.indexOf('stop'));
      } else if (variant === 'default') {
        assert.equal(clicks, 0);
        assert.equal(cleanup, undefined);
      } else {
        assert.equal(cleanup.status, 'failed');
        assert.equal(clicks, ['hidden-fails', 'both-fail'].includes(variant) ? 1 : 0);
      }
      assert(!JSON.stringify(cleanup ?? {}).includes('private path'));
      dom.window.close();
    }
  } finally {
    globalThis.window = originalWindow;
    await rm(profile, { recursive: true, force: true });
  }
});

// accounts01: rejected child recall skipped normal parent navigation, poisoning
// the next scene. Exercise actual runExperience/fork/finally; preserve its error.
for (const recovery of ['restore', 'unknown-owner', 'navigation-failed'])
  test('failed fork retains its failure and restores only proved parent: ' + recovery, async () => {
    const previous = { location: globalThis.location, window: globalThis.window };
    const parent = '11111111-1111-4111-8111-111111111111';
    const child = '22222222-2222-4222-8222-222222222222';
    globalThis.location = { hash: '#/cc-agent/' + parent };
    globalThis.window = {};
    let steps = 0,
      navigations = 0,
      saved,
      forkClick;
    const owned = new Set([parent]);
    const page = {
      evaluate: async (fn, arg) => fn(arg),
      waitForFunction: async (fn, arg) => assert(fn(arg)),
      locator: (selector) => {
        const control = {
          first() {
            return this;
          },
          hover: async () => {},
          waitFor: async () => {},
          filter() {
            return this;
          },
          count: async () => 0,
          getByRole() {
            return this;
          },
          evaluate: async (fn) =>
            fn({
              addEventListener: (_name, cb) => {
                forkClick = cb;
              },
            }),
          click: async () => {
            if (selector.startsWith('[data-sidebar-session-row]')) {
              navigations++;
              assert(selector.includes(parent));
              if (recovery === 'navigation-failed') throw Error('navigation unavailable');
              location.hash = '#/cc-agent/' + parent;
            } else if (selector.startsWith('[role=dialog]')) {
              forkClick();
              location.hash = '#/cc-agent/' + child;
            }
          },
        };
        return control;
      },
    };
    try {
      await assert.rejects(
        experienceTask.runExperience({
          task: 'fork',
          page,
          engine: 'claude-code',
          sid: parent,
          ctx: { experienceSessions: owned },
          save: (name, value) => {
            if (name === 'experience') saved = value;
          },
          measure: async () => {
            if (++steps === 3) {
              if (recovery === 'unknown-owner')
                location.hash = '#/cc-agent/33333333-3333-4333-8333-333333333333';
              throw Error('actual-answer-mismatch');
            }
            return {
              files: [],
              acceptance: { sid: parent, attemptId: String(steps) },
              ui: { result: { persistId: 'msg-' + steps } },
              acceptedName: 'accepted-' + steps,
            };
          },
        }),
        /actual-answer-mismatch/,
      );
      assert.equal(steps, 3);
      assert.equal(saved.facts.fork.recovery.restored, recovery === 'restore');
      assert.equal(navigations, recovery === 'unknown-owner' ? 0 : 1);
      assert.deepEqual([...owned], [parent], 'never claim the failed child');
      if (recovery === 'restore') assert.equal(location.hash, '#/cc-agent/' + parent);
    } finally {
      Object.assign(globalThis, previous);
    }
  });

// Unit: E3 logical alias must dispatch one physical Pi compaction task, gated by
// the dedicated observed candidate, while ordinary account work remains unchanged.
test('E3 selects one candidate-gated compaction task without duplicate logical dispatch', () => {
  assert(hasAccountTask('native-reconstruction'));
  const optional=planExperience(plan({scenes:'native-reconstruction'}),scenes);
  assert.equal(optional.scenes[0].required,false);
  assert(optional.scenes[0].dependencies.includes('native-pi-reconstruction'));
  const request = plan({ scenes: 'native-reconstruction,native-compaction' });
  for (const order of [request.scenes, [...request.scenes].reverse()]) {
    const selected = planExperience({ ...request, scenes: order }, scenes);
    assert.equal(selected.scenes.length, 1);
    const physical = selected.scenes[0];
    assert.equal(physical.required,true);
    assert.equal(physical.id, 'native-compaction');
    assert.equal(physical.accountVariant.engine, 'pi');
    assert.deepEqual([...physical.experienceIds].sort(), [
      'native-compaction',
      'native-reconstruction',
    ]);
    assert(physical.metrics.includes('E3'));
    assert(!physical.dependencies.includes('native-pi-reconstruction'));
    assert.deepEqual(physical.optionalDependencies,['native-pi-reconstruction']);
    const legacy=planExperience({...request,acceptancePolicy:'legacy-all-selected-v1',scenes:order},scenes);
    assert(legacy.scenes[0].dependencies.includes('native-pi-reconstruction'));
  }
  for (const id of ['package-reply', 'native-compaction', 'sdk-summary-http']) {
    const ordinary = planExperience(plan({ scenes: id }), scenes);
    assert(!ordinary.scenes[0].dependencies.includes('native-pi-reconstruction'), id);
  }
});

// Unit seam: actual runExperience compaction -> C reconstructionFor reader ->
// saved raw files. Tiny synthetic native lineage/endpoints only; no Pi process,
// no model request, no claim that an uninstrumented candidate emitted endpoints.
test('compaction driver registers exact reconstruction or explicit missing endpoints', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-reconstruction-driver-'));
  try {
    for (const endpoints of [false, true]) {
      const nativeFile = path.join(root, 'history-' + endpoints + '.jsonl');
      const lines = [JSON.stringify({ type: 'session', id: 'native' })],
        saved = {};
      let n = 0;
      const result = await experienceTask.runExperience({
        task: 'compaction',
        engine: 'pi',
        sid: 'owner',
        profile: root,
        sceneDest: root,
        ctx: { out: root },
        save: (name, value) => {
          saved[name] = value;
        },
        measure: async ({ prompt, marker }) => {
          n++;
          const user = 'user-' + n,
            assistant = 'assistant-' + n;
          lines.push(
            JSON.stringify({
              type: 'message',
              id: user,
              parentId: n > 1 ? 'assistant-' + (n - 1) : null,
              message: { role: 'user', content: [{ type: 'text', text: prompt }] },
            }),
          );
          const response = JSON.stringify({
            type: 'message',
            id: assistant,
            parentId: user,
            message: { role: 'assistant', content: [{ type: 'text', text: marker }] },
          });
          lines.push(response);
          const nativeLine = lines.length;
          if (n === 4) {
            lines.push(
              JSON.stringify({
                type: 'compaction',
                id: 'compact',
                parentId: assistant,
                tokensBefore: 100,
                summary: 'fixture',
              }),
            );
            if (endpoints)
              await writeFile(
                nativeFile + '.reconstruct.ndjson',
                JSON.stringify({
                  schema: 'pi-reconstruct-v1',
                  pid: 1,
                  session: 'native',
                  entry: 'compact',
                  trigger: 'threshold',
                  turnIndex: 4,
                  startNs: '1000000',
                  endNs: '3000000',
                  status: 'completed',
                }) + '\n',
              );
          }
          await writeFile(nativeFile, lines.join('\n') + '\n');
          return {
            files: [],
            acceptedName: 'accepted-' + n,
            acceptance: { sid: 'owner', attemptId: 'attempt-' + n },
            native: {
              source: nativeFile,
              line: nativeLine,
              sha256: createHash('sha256').update(response).digest('hex'),
            },
            nativeBytes: Buffer.byteLength(lines.join('\n') + '\n'),
          };
        },
      });
      assert.equal(n, 5);
      assert.equal(saved.reconstruction.kind, 'cindy-native-reconstruction-v1');
      assert.equal(saved.reconstruction.status, endpoints ? 'completed' : 'missing-endpoints');
      assert.equal(saved.reconstruction.durationMs, endpoints ? 2 : null);
      if (endpoints) assert.equal(saved.reconstruction.attemptId, 'attempt-4');
      assert(result.files.some((r) => r.file === path.join(root, 'reconstruction.json')));
    }
  } finally {
    assert(path.basename(root).startsWith('cindy-reconstruction-driver-'));
    await rm(root, { recursive: true });
  }
});

// Unit regression for full-20261130-01: the capsule rerenders a model row;
// clicking its moving index timed out before dispatch. Exercise the real driver
// using a minimal UI state seam, with real keyboard activation and label readback
// represented separately. No candidate/model success is claimed by this fixture.
test('account route binds the anchor after capsule update and confirms selected engine', async () => {
  // build07 UnifiedModelRow/agentOptions: row brand is Claude, while the
  // selected-chat trigger is Claude Code. Match the real selector against DOM.
  const dom = new JSDOM('<span data-unified-triple title="Claude · 高"></span>');
  let configured = false,
    selected = false,
    open = false,
    flyout = false,
    verified = false;
  const title = {
    waitFor: async () => {
      assert(configured);
      verified = true;
    },
  };
  const row = {
    count: async () => 1,
    first() {
      return this;
    },
    nth() {
      return this;
    },
    waitFor: async () => {},
    getAttribute: async (k) => (k === 'aria-keyshortcuts' ? 'ArrowLeft' : 'model::xd::auto'),
    focus: async () => {},
    hover: async () => {},
    locator: (selector) => ({
      waitFor: async () => {
        assert(
          dom.window.document.querySelector(selector),
          'requested row brand must match actual DOM',
        );
        await title.waitFor();
      },
    }),
    press: async (key) => {
      if (key === 'ArrowLeft') flyout = true;
      else if (key === 'Enter') {
        assert(configured);
        selected = true;
        open = false;
      }
    },
    click: async () => {
      throw Error('moving index detached');
    },
    filter: () => ({ count: async () => (configured ? 1 : 0), first: () => row }),
  };
  const trigger = {
    click: async () => {
      open = true;
    },
    getAttribute: async () => (selected ? '选择模型 Claude Code' : '选择模型 Pi'),
  };
  const page = {
    locator: () => row,
    getByRole: () => ({ isVisible: async () => false }),
    getByTestId: () => ({
      waitFor: async () => {},
      isVisible: async () => flyout,
      locator: () => ({
        count: async () => 1,
        isEnabled: async () => true,
        click: async () => {
          configured = true;
        },
      }),
    }),
    keyboard: {
      press: async () => {
        flyout = false;
      },
    },
    waitForFunction: async (fn, args) => {
      const before = globalThis.document;
      globalThis.document = {
        querySelector: () => ({
          getAttribute: () => (selected ? '选择模型 Claude Code' : '选择模型 Pi'),
        }),
      };
      try {
        assert(fn(args));
      } finally {
        globalThis.document = before;
      }
    },
  };
  const result = await chooseAccountRoute(page, 'claude-code', trigger);
  assert.equal(result.offered, true);
  assert.equal(result.model, 'auto');
  assert(selected);
  assert(!open);
  assert(verified, 'actual row must expose requested engine after capsule update');
  selected = false;
  dom.window.document.querySelector('span').setAttribute('title', 'Pi · 高');
  await assert.rejects(chooseAccountRoute(page, 'claude-code', trigger), /actual DOM/);
  assert(!selected, 'wrong engine must not activate the row');
  dom.window.close();
});

// Unit: growth's prior close preceded the collection boundary. Call actual
// runExperience with tiny native fixtures and an explicit beforeClose seam.
// No account/SQLite database/client is opened; failed mark cannot claim closure.
test('growth marks the capture before owned shutdown and preserves a rejected mark', async () => {
  const profile = await mkdtemp(path.join(os.tmpdir(), 'cindy-growth-close-'));
  try {
    for (const fail of [false, true]) {
      const order = [],
        lines = [],
        saved = {};
      let n = 0;
      const file = path.join(profile, 'native.jsonl');
      const ctx = {
        'growth-turns': 3,
        accountOptions: { id: 'owned' },
        closeAccount: async () => {
          order.push('close');
          return { exited: true, id: 'owned', pid: 1 };
        },
      };
      const run = experienceTask.runExperience({
        task: 'growth',
        profile,
        engine: 'pi',
        sid: 'owned',
        ctx,
        beforeClose: async () => {
          order.push('mark');
          if (fail) throw Error('boundary rejected');
        },
        save: (name, value) => {
          saved[name] = value;
        },
        measure: async ({ prompt, marker }) => {
          n++;
          const line = JSON.stringify({
            message: { role: 'assistant', content: [{ type: 'text', text: marker }] },
          });
          lines.push(
            JSON.stringify({
              message: { role: 'user', content: [{ type: 'text', text: prompt }] },
            }),
            line,
          );
          await writeFile(file, lines.join('\n') + '\n');
          return {
            files: [],
            acceptedName: 'accepted-' + n,
            acceptance: { sid: 'owned', attemptId: String(n) },
            native: {
              source: file,
              line: lines.length,
              sha256: createHash('sha256').update(line).digest('hex'),
            },
            nativeBytes: Buffer.byteLength(lines.join('\n') + '\n'),
          };
        },
      });
      if (fail) {
        await assert.rejects(run, /boundary rejected/);
        assert.deepEqual(order, ['mark']);
        assert(ctx.closeAccount);
      } else {
        assert((await run).acceptance);
        assert.deepEqual(order, ['mark', 'close']);
        assert(saved.experience.facts.nativeClose);
        assert.equal(ctx.closeAccount, null);
      }
    }
  } finally {
    assert(path.basename(profile).startsWith('cindy-growth-close-'));
    await rm(profile, { recursive: true });
  }
});

// Unit: Codex already returned success without the requested paragraph; the old
// wait ignored terminal and spent90s. Terminal is an unmet cancellation trigger,
// never evidence that a stop was issued or acknowledged.
for (const variant of ['complete', 'active', 'owned-ready', 'owned-not-ready', 'sdk-ready', 'sdk-not-ready']) {
  const sdk = variant.startsWith('sdk-');
  const active = variant !== 'complete', owned = variant.startsWith('owned-'), stopped = active && !variant.endsWith('not-ready');
  const engine = owned || sdk ? 'claude-code' : 'codex';
  test(
    'live cancellation literal challenge and ' +
      variant,
    async () => {
      const previous = {
        window: globalThis.window,
        document: globalThis.document,
        location: globalThis.location,
      };
      const sid = '11111111-1111-4111-8111-111111111111',
        listeners = [],
        clicks = [];
      let stopCalls = 0,
        prompt,
        marker,
        saved;
      globalThis.location = { hash: '#/cc-agent/' + sid };
      globalThis.document = {
        querySelector: () => ({ addEventListener: (_type, fn) => clicks.push(fn) }),
      };
      globalThis.window = {
        electronAPI: {
          maker: {
            onEvent: (fn) => {
              listeners.push(fn);
              return () => {};
            },
          },
        },
      };
      const foreground = {
        start: () => {},
        domSeen: () => active && !sdk,
        firstParagraph: () => sdk ? null : ({ inViewport: true, visibleAtDom: true, engine }),
        finish: () => ({ persistId: null, submitted: true }),
      };
      const page = {
        bringToFront: async () => {},
        evaluate: async (fn, args) => {
          if (fn.name === 'installForegroundTurnReply') {
            marker = args.marker;
            window.__foregroundTurnReply = foreground;
            return;
          }
          return fn(args);
        },
        getByRole: (role) =>
          role === 'dialog' || role === 'alertdialog'
            ? { filter: () => ({ count: async () => 0 }) }
            : {
                click: async () => {
                  clicks.forEach((fn) => fn());
                  if (owned) listeners.forEach(fn => {
                    fn({sessionId:'foreign',event:{source:engine,type:'tool_use',data:{toolUseId:'foreign',toolName:'Bash',input:{command:'fixture command'}}}});
                    fn({sessionId:sid,event:{source:engine,type:'tool_use',data:{toolUseId:'owned',toolName:'Bash',input:{command:variant==='owned-ready'?'fixture command':'different command'}}}});
                  });
                  if (!active)
                    listeners.forEach((fn) =>
                      fn({ sessionId: sid, event: { source: engine, type: 'done', data: {} } }),
                    );
                },
              },
        waitForFunction: async (fn) => assert(fn()),
        locator: () => {
          stopCalls++;
          assert(active, 'must not stop after terminal');
          return {
            getByRole: () => ({
              evaluate: async (fn) =>
                fn({
                  addEventListener: (_type, cb) => {
                    window.stopClick = cb;
                  },
                }),
              click: async () => {
                assert.deepEqual(
                  window.__s2Live.signals,
                  [],
                  'Stop only while current turn is active',
                );
                window.stopClick();
                listeners.forEach((fn) =>
                  fn({
                    sessionId: sid,
                    event: { source: engine, type: 'done', data: { cancelled: true } },
                  }),
                );
              },
            }),
          };
        },
      };
      try {
        await liveTurn.run({
          page,
          repo: fileURLToPath(new URL('../../../../../', import.meta.url)),
          engine,
          mode: 'cancel',
          ...(owned ? {challenge:{kind:'owned-tool-wait-v1',marker:'literal-owned-marker',prompt:'literal-owned-marker owned fixture',
            command:'fixture command',waitForActive:async()=>matchingCancelTool(window.__usageToolEvents)==='owned'}} : {}),
          ...(sdk ? {challenge:{kind:'sdk-input-accepted-active-v1',
            beforeDispatch:async ({promptSha256})=>{assert.equal(promptSha256,createHash('sha256').update(prompt).digest('hex'));return true;},
            waitForActive:async()=>variant==='sdk-ready'}} : {}),
          editor: {
            innerText: async () => '',
            fill: async (value) => {
              prompt = value;
            },
          },
          save: (_name, value) => {
            saved = value;
          },
        });
        assert(
          prompt.includes(marker),
          'cancel request must contain the complete literal marker, not a concatenation task',
        );
        if(!owned)assert(prompt.includes('1至120'), 'default cancel output request remains bounded');
        assert.equal(saved.promptSha256, createHash('sha256').update(prompt).digest('hex'));
        assert.equal(stopCalls, stopped ? 1 : 0);
        assert.equal(saved.status, stopped ? 'terminal-observed' : 'cancel-condition-not-reached');
        if (stopped) {
          assert(Number.isFinite(saved.stopAt));
          assert(saved.stopAt <= saved.result.terminalAt);
          if (sdk) {
            assert.equal(saved.result.beforeStop, null);
            assert.equal(saved.supplementaryScope, 'sdk-input-accepted-active-v1');
            assert.equal(saved.result.terminalEnvelopes[0].afterStop, true);
          } else assert(saved.result.beforeStop.inViewport);
        } else assert.equal(saved.stopAt, null);
        assert.deepEqual(saved.result.signals, stopped ? ['cancelled'] : active ? [] : ['success']);
      } finally {
        Object.assign(globalThis, previous);
      }
    },
  );
}

test('35 logical requirements map onto real tasks without dispatching duplicate baselines', () => {
  assert.equal(new Set(experienceIds).size, 35);
  const all = planExperience(plan({ scenes: experienceIds.join(',') }), scenes);
  assert.deepEqual(new Set(all.scenes.flatMap((x) => x.experienceIds)), new Set(experienceIds));
  assert.equal(
    all.scenes.filter((s) => ['success', 'cancel'].includes(s.accountVariant.task)).length,
    6,
  );
  assert(
    all.scenes.every(
      (s) => s.accountRun && !s.receipts.length && s.dependencies.includes('candidate-build'),
    ),
  );
  const pi = planExperience(
    plan({ scenes: 'package-reply-pi,terminal-pi-success,package-reply' }),
    scenes,
  );
  assert.equal(pi.scenes.length, 1);
  assert.equal(pi.scenes[0].id, 'package-reply');
  const conditional = planExperience(plan({ scenes: 'sqlite-write' }), scenes);
  assert.equal(conditional.scenes.length, 3);
  assert(conditional.scenes.every((s) => s.accountVariant.task === 'growth'));
});
test('native read chain requires the current question, matching call/result ID and blinded value', () => {
  const question = { message: { role: 'user', content: '查唯一的 handoff.txt' } };
  const call = {
    message: {
      role: 'assistant',
      content: [{ type: 'toolCall', id: 'x', name: 'read', arguments: { path: 'handoff.txt' } }],
    },
  };
  const result = {
    message: { role: 'toolResult', toolCallId: 'x', content: [{ type: 'text', text: 'secret' }] },
  };
  const parse = (arr) =>
    readChain(
      arr.map((x) => JSON.stringify(x)),
      'pi',
      'handoff.txt',
      'secret',
    );
  assert.equal(parse([question, call, result])[0].call.id, 'x');
  assert.deepEqual(parse([call, result]), []);
  assert.deepEqual(
    parse([question, call, { message: { ...result.message, toolCallId: 'y' } }]),
    [],
  );
  assert.deepEqual(parse([question, call, { message: { ...result.message, isError: true } }]), []);
  assert.deepEqual(parse([question, call, question, result]), []);
});
test('Codex and Claude call and return formats', () => {
  const file = 'abc.txt',
    value = 'blind';
  const claude = [
    { message: { role: 'user', content: file } },
    {
      message: {
        role: 'assistant',
        content: [{ type: 'tool_use', id: 'id', name: 'Read', input: { file_path: file } }],
      },
    },
    {
      message: {
        role: 'user',
        content: [{ type: 'tool_result', tool_use_id: 'id', content: value }],
      },
    },
  ];
  assert.equal(readChain(claude.map(JSON.stringify), 'claude-code', file, value).length, 1);
  const codex = [
    {
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: file }] },
    },
    {
      type: 'response_item',
      payload: {
        type: 'function_call',
        call_id: 'id',
        name: 'exec_command',
        arguments: JSON.stringify({ cmd: 'cat ' + file }),
      },
    },
    {
      type: 'response_item',
      payload: { type: 'function_call_output', call_id: 'id', output: value },
    },
  ];
  assert.equal(readChain(codex.map(JSON.stringify), 'codex', file, value).length, 1);
});
test('blocked and unverified deliveries cannot produce a real model observation', async () => {
  const root = await mkdtemp(path.join(os.tmpdir(), 'cindy-account-report-'));
  try {
    const run = { runId: 'r', scenarios: [{ id: 'x', status: 'blocked', reason: 'auth' }] };
    const plan = {
      scenes: [
        {
          id: 'x',
          accountRun: true,
          accountVariant: { engine: 'pi' },
          experienceIds: ['package-reply'],
        },
      ],
    };
    const facts = { scenarios: [{ id: 'x', deliveries: [] }] };
    const x = await accountExperience(root, run, plan, facts);
    assert.equal(x.planned[0].observed, 'missing');
    assert.equal(x.attempts.length, 0);
    await writeFile(path.join(root, 'accepted.json'), '{}');
    facts.scenarios[0].deliveries = [
      {
        artifacts: [
          {
            name: 'accepted.json',
            file: 'accepted.json',
            status: 'registered',
            sha256: 'wrong',
            expectedSha256: 'wrong',
          },
        ],
      },
    ];
    await assert.rejects(
      () => accountExperience(root, run, plan, facts),
      /Changed registered evidence/,
    );
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// Offline DOM selector contract from SidebarTopNav + ChromeActions + Sidebar.
// This executes real driver selectors against DOM, not a count() stub. It is
// not a real candidate run and cannot resolve the old batch's missing DOM count.
for (const kind of [
  'expanded',
  'collapsed',
  'english',
  'unrelated-new',
  'duplicate',
  'missing',
  'wrong-toggle',
  'duplicate-toggle',
  'draft',
  'unchanged',
  'already-new',
  'three-new',
  'three-duplicate-active',
  'menu-only',
  'inactive-only',
])
  test('physical task New selector and failure receipt: ' + kind, async () => {
    const previous = globalThis.location;
    const parent = '11111111-1111-4111-8111-111111111111';
    const english = kind === 'english';
    const collapsed = ['collapsed', 'english', 'wrong-toggle', 'duplicate-toggle'].includes(kind);
    const label = english ? 'New' : '新建';
    const expandLabel = english ? 'Expand Sidebar' : '展开侧边栏';
    const collapseLabel = english ? 'Collapse Sidebar' : '收起侧边栏';
    const dom =
      new JSDOM(`<div data-plugin-ui-element="header"><button aria-label="${collapsed ? expandLabel : collapseLabel}" aria-expanded="${collapsed ? 'false' : 'true'}"></button></div>
      <div data-plugin-ui-element="sidebar"><aside aria-hidden="${collapsed}"><button aria-label="${label}" data-create><svg class="lucide-circle-plus"></svg><span class="leading-none">${label}</span></button></aside></div>
      <main><button aria-label="${label}" data-unrelated hidden></button><div data-chat-input-root><div contenteditable="true"></div></div><p>PRIVATE_BODY_SENTINEL</p></main>`);
    const doc = dom.window.document;
    const aside = doc.querySelector('aside'),
      create = doc.querySelector('[data-create]'),
      toggle = doc.querySelector('[aria-expanded]');
    const draft = doc.querySelector('[contenteditable]');
    if (kind === 'duplicate') aside.append(create.cloneNode(true));
    if (kind === 'missing') create.remove();
    if (kind === 'wrong-toggle') toggle.setAttribute('aria-expanded', 'true');
    if (kind === 'duplicate-toggle') toggle.parentElement.append(toggle.cloneNode(true));
    if (kind === 'unrelated-new') doc.querySelector('[data-unrelated]').hidden = false;
    if (kind === 'draft') draft.textContent = 'PRIVATE_DRAFT_SENTINEL';
    if (['three-new', 'three-duplicate-active', 'menu-only', 'inactive-only'].includes(kind)) {
      aside.insertAdjacentHTML(
        'beforeend',
        `<div data-sidebar-section="teammates"><button aria-label="${label}" aria-haspopup="menu"><svg class="lucide-plus"></svg></button></div><div class="opacity-0 pointer-events-none"><button aria-label="${label}"><svg class="lucide-circle-plus"></svg></button></div>`,
      );
      if (kind === 'three-duplicate-active') aside.append(create.cloneNode(true));
      if (kind === 'menu-only' || kind === 'inactive-only') create.remove();
      if (kind === 'menu-only') aside.querySelector('.opacity-0').remove();
      if (kind === 'inactive-only') aside.querySelector('[data-sidebar-section]').remove();
    }
    globalThis.location = { hash: '#/cc-agent/' + (kind === 'already-new' ? 'new' : parent) };
    const clicks = [];
    toggle.addEventListener('click', () => {
      clicks.push('expand');
      toggle.setAttribute('aria-expanded', 'true');
      toggle.setAttribute('aria-label', collapseLabel);
      aside.setAttribute('aria-hidden', 'false');
    });
    create.addEventListener('click', () => {
      clicks.push('new');
      if (kind !== 'unchanged') location.hash = '#/cc-agent/new';
    });
    const visible = (el) => !el.closest('[hidden],[aria-hidden="true"]');
    class Locator {
      constructor(resolve) {
        this.resolve = resolve;
      }
      locator(selector) {
        const needsVisible = selector.includes(':visible');
        return new Locator(() =>
          this.resolve()
            .flatMap((el) => [...el.querySelectorAll(selector.replaceAll(':visible', ''))])
            .filter((el) => !needsVisible || visible(el)),
        );
      }
      getByRole(role, { name } = {}) {
        assert.equal(role, 'button');
        return new Locator(() =>
          this.resolve()
            .flatMap((el) => [...el.querySelectorAll('button')])
            .filter(
              (el) =>
                visible(el) &&
                (!name || (name instanceof RegExp
                  ? name.test(el.getAttribute('aria-label') ?? el.textContent)
                  : name === (el.getAttribute('aria-label') ?? el.textContent))),
            ),
        );
      }
      filter({ visible: required }) {
        return new Locator(() => this.resolve().filter((el) => !required || visible(el)));
      }
      and(other) {
        return new Locator(() => this.resolve().filter((el) => other.resolve().includes(el)));
      }
      or(other) {
        return new Locator(() => [...new Set([...this.resolve(), ...other.resolve()])]);
      }
      first() {
        return new Locator(() => this.resolve().slice(0, 1));
      }
      async evaluateAll(fn) {
        return fn(this.resolve());
      }
      async elementHandles() {
        return this.resolve().map(el => {
          let clicked = false;
          return {
            // jsdom creates untrusted clicks. This Playwright adapter reports
            // a dispatch only after activating the exact bound DOM element.
            evaluateHandle: async () => ({
              evaluate: async fn => fn({seen:() => clicked, close:() => {}}),
              dispose: async () => {},
            }),
            click: async () => { el.click(); clicked = true; },
            dispose: async () => {},
          };
        });
      }
      async count() {
        return this.resolve().length;
      }
      async waitFor() {
        assert.equal(await this.count(), 1, 'actual DOM target missing or ambiguous');
      }
      async click(options) {
        assert(!options?.force);
        await this.waitFor();
        this.resolve()[0].click();
      }
      async getAttribute(name) {
        await this.waitFor();
        return this.resolve()[0].getAttribute(name);
      }
      async innerText() {
        await this.waitFor();
        return this.resolve()[0].textContent;
      }
    }
    const page = new Locator(() => [doc]);
    page.evaluate = async (fn) => fn();
    page.waitForFunction = async (fn) => assert(fn(), 'route did not change');
    let receipt;
    try {
      const run = () =>
        accountRoute.beginFreshAccountTask(page, {
          timeoutMs: 500,
          onDiagnostic: (value) => {
            receipt = value;
          },
        });
      const success = [
        'expanded',
        'collapsed',
        'english',
        'unrelated-new',
        'already-new',
        'three-new',
      ].includes(kind);
      if (success) {
        const result = await run();
        assert.equal(result.previousSid, kind === 'already-new' ? null : parent);
        assert.equal(result.newDraftConfirmed, true);
        assert.deepEqual(
          clicks,
          kind === 'already-new' ? [] : collapsed ? ['expand', 'new'] : ['new'],
        );
      } else {
        await assert.rejects(run());
        if (
          [
            'duplicate',
            'missing',
            'wrong-toggle',
            'duplicate-toggle',
            'three-duplicate-active',
            'menu-only',
            'inactive-only',
          ].includes(kind)
        )
          assert.deepEqual(clicks, []);
      }
      assert.equal(receipt.completed, success);
      assert.equal(
        receipt.snapshots[0].sidebarNewCount,
        kind === 'three-new'
          ? 3
          : kind === 'three-duplicate-active'
            ? 4
            : kind === 'duplicate'
              ? 2
              : collapsed || kind === 'missing'
                ? 0
                : 1,
      );
      if (kind === 'three-new') {
        assert.equal(receipt.snapshots[0].taskNewCount, 1);
        assert.equal(
          receipt.snapshots[0].candidates.filter((c) => c.popup === 'menu' && c.teammateSection)
            .length,
          1,
        );
        assert.equal(
          receipt.snapshots[0].candidates.filter(
            (c) => c.inactivePointerAncestor && c.zeroOpacityAncestor,
          ).length,
          1,
        );
      }
      if (kind === 'unrelated-new') assert.equal(receipt.snapshots[0].visibleNewCount, 2);
      assert(!JSON.stringify(receipt).includes(parent));
      assert(!JSON.stringify(receipt).includes('PRIVATE'));
      assert(!JSON.stringify(receipt).includes('file:'));
    } finally {
      globalThis.location = previous;
      dom.window.close();
    }
  });

// Invoke the actual staged liveTurn callback and the unchanged production s2
// callback. This is a local observation fixture, never a real business pass.
for (const cap of [false, true])
  test(
    'terminal envelope callback ' +
      (cap
        ? 'caps evidence and reports dropped records'
        : 'keeps safe facts separate from s2 classification'),
    async () => {
      const previous = {
        window: globalThis.window,
        location: globalThis.location,
        document: globalThis.document,
      };
      const sid = '11111111-1111-4111-8111-111111111111',
        secret = 'PRIVATE_ERROR_AND_TOKEN_SENTINEL';
      const listeners = [],
        clicks = [];
      let saved;
      const event = {
        source: 'claude-code',
        type: 'done',
        data: {
          is_error: true,
          ...(!cap ? { nativeIsError: true } : {}),
          cancelled: true,
          isTerminal: secret,
          status: 'cancelled',
          subtype: 'error_during_execution',
          message: secret,
          error: secret,
          text: secret,
          [secret]: secret,
        },
      };
      globalThis.location = { hash: '#/cc-agent/' + sid };
      globalThis.document = {
        querySelector: () => ({ addEventListener: (_name, fn) => clicks.push(fn) }),
      };
      globalThis.window = {
        electronAPI: {
          maker: {
            onEvent: (fn) => {
              listeners.push(fn);
              if (listeners.length === 1) fn({ sessionId: sid, event });
              return () => {};
            },
          },
        },
      };
      const emit = (envelope) => listeners.forEach((fn) => fn(envelope));
      const page = {
        bringToFront: async () => {},
        evaluate: async (fn, args) => {
          if (fn.name === 'installForegroundTurnReply') {
            window.__foregroundTurnReply = {
              start: () => {},
              domSeen: () => false,
              finish: () => ({ persistId: null, submitted: true }),
            };
            return;
          }
          return fn(args);
        },
        getByRole: (role) =>
          role === 'dialog' || role === 'alertdialog'
            ? { filter: () => ({ count: async () => 0 }) }
            : {
                click: async () => {
                  clicks.forEach((fn) => fn());
                  for (const ignored of [
                    { sessionId: 'other', event },
                    { sessionId: sid, event: { ...event, source: 'pi' } },
                    { sessionId: sid, event: { ...event, turnScope: 'background' } },
                    { sessionId: sid, event: { ...event, runtimeRecovery: true } },
                    { sessionId: sid, event: { ...event, hostProjection: true } },
                  ])
                    emit(ignored);
                  for (let i = 0; i < (cap ? 19 : 1); i++) emit({ sessionId: sid, event });
                  if (!cap)
                    emit({
                      sessionId: sid,
                      event: {
                        type: 'error',
                        source: 'claude-code',
                        data: {
                          isTerminal: true,
                          nativeIsError: secret,
                          status: secret,
                          subtype: secret,
                          message: secret,
                        },
                      },
                    });
                },
              },
        waitForFunction: async (fn) => assert(fn()),
      };
      try {
        await liveTurn.run({
          page,
          repo: fileURLToPath(new URL('../../../../../', import.meta.url)),
          mode: 'stream',
          engine: 'claude-code',
          editor: { innerText: async () => '', fill: async () => {} },
          save: (_name, value) => {
            saved = value;
          },
        });
        const result = saved.result;
        assert.equal(result.terminalEnvelopeCount, cap ? 19 : 2);
        assert.equal(result.terminalEnvelopes.length, cap ? 16 : 2);
        assert.equal(result.terminalEnvelopeDropped, cap ? 3 : 0);
        const row = result.terminalEnvelopes[0];
        assert.deepEqual(row.flags.cancelled, { present: true, valid: true, value: true });
        assert.deepEqual(row.flags.is_error, { present: true, valid: true, value: true });
        assert.deepEqual(row.flags.nativeIsError, cap
          ? { present: false, valid: false, value: null }
          : { present: true, valid: true, value: true });
        assert.deepEqual(row.flags.isTerminal, { present: true, valid: false, value: null });
        assert.deepEqual(row.flags.stopped, { present: false, valid: false, value: null });
        assert.equal(row.status.value, 'cancelled');
        assert.equal(row.subtype.value, 'error_during_execution');
        assert.equal(row.source, 'claude-code');
        assert(row.at >= result.click);
        assert.equal(row.afterStop, false);
        assert(
          result.signals.every((x) => x === 'failed'),
          's2 result must remain failed despite cancellation flags',
        );
        assert(
          !JSON.stringify(saved).includes(secret),
          'no sensitive string or unknown field name is retained',
        );
        if (!cap) {
          const error = result.terminalEnvelopes[1];
          assert.equal(error.type, 'error');
          assert.deepEqual(error.flags.nativeIsError, { present: true, valid: false, value: null });
          assert.deepEqual(error.status, { present: true, recognized: false, value: null });
          assert.deepEqual(error.subtype, { present: true, recognized: false, value: null });
        }
      } finally {
        Object.assign(globalThis, previous);
      }
    },
  );

// Same 128-bit blind answer as before: a one-transposition final answer cannot pass.
test('Codex reopened handoff reversal keeps the blind oracle, including a leading zero',()=>{
  const fact='e6e48c294b10443fa2f4713a8040d1c0';
  const recall=experienceTask.codexReopenedHandoff(fact);
  assert.equal(recall.marker,'0c1d0408a3174f2af34401b492c84e6e');
  assert.notEqual(recall.marker,'c01d0408a3174f2af34401b492c84e6e');
  assert(!recall.prompt.includes(fact));assert(!recall.prompt.includes(recall.marker));
  assert.equal(experienceTask.codexReopenedHandoff('11'.repeat(16)).prompt,recall.prompt);
  assert.throws(()=>experienceTask.codexReopenedHandoff(fact.slice(1)));
});

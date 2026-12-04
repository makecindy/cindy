import test from 'node:test';
import assert from 'node:assert/strict';
import { mkdtemp, mkdir, writeFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createHash } from 'node:crypto';
import { subsequentPiObservation } from './native-observation.mjs';
import * as observation from './native-observation.mjs';
import * as accountNative from './native-account-receipt.mjs';
const hash = (s) => createHash('sha256').update(s).digest('hex');

// OBS-03: execute the real file reader, never infer acceptance from diagnosis.
test('Claude diagnosis separates exact ownership, output, marker, ambiguity and lateness', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-native-claude-'));
  try {
    const profile = path.join(root, 'profile');
    const dir = path.join(profile, 'claude-home', 'projects', 'project');
    await mkdir(dir, { recursive: true });
    const sdk = '11111111-1111-4111-8111-111111111111';
    const file = path.join(dir, sdk + '.jsonl');
    const prompt = 'private request without persisted plaintext';
    const marker = 'expected-private-marker';
    const row = (type, uuid, parentUuid, text, second, extra = {}) => ({
      type,
      uuid,
      parentUuid,
      sessionId: sdk,
      timestamp: `2026-11-30T00:00:0${second}Z`,
      message: {
        role: type,
        content: [{ type: 'text', text }],
        stop_reason: type === 'assistant' ? 'end_turn' : null,
      },
      ...extra,
    });
    const user = row('user', 'request', null, prompt, 1);
    const thinking = row('assistant', 'thinking', 'request', '', 2, {
      message: {
        role: 'assistant',
        content: [{ type: 'thinking', thinking: 'secret reasoning' }],
        stop_reason: null,
      },
    });
    const answer = row('assistant', 'answer', 'thinking', marker, 3);
    const args = {
      profile,
      engine: 'claude-code',
      owner: { id: 'owned', agentKind: 'cc', sdkSessionId: sdk },
      sid: 'owned',
      promptSha256: hash(prompt),
      marker,
      startedUtc: '2026-11-30T00:00:00Z',
      finishedUtc: '2026-11-30T00:00:05Z',
    };
    const read = async (rows, override = {}) => {
      await writeFile(file, rows.map(JSON.stringify).join('\n') + '\n');
      return observation.observeNativeOwnerReply({ ...args, ...override });
    };
    const correct = await read([user, thinking, answer]);
    assert.equal(correct.observed, true);
    assert.equal(correct.uniqueBinding, true);
    assert.equal(correct.outputExists, true);
    assert.equal(correct.expectedMarkerMatched, true);
    assert.equal(correct.request.line, 1);
    assert.equal(correct.native.line, 3);
    const wrong = await read([
      user,
      thinking,
      {
        ...answer,
        message: { ...answer.message, content: [{ type: 'text', text: 'secret-wrong-answer' }] },
      },
    ]);
    assert.equal(wrong.observed, true);
    assert.equal(wrong.expectedMarkerMatched, false);
    const absent = await read([user, thinking]);
    assert.equal(absent.outputExists, false);
    assert.equal(absent.observed, false);
    assert.equal(absent.expectedMarkerMatched, null);
    const wrongOwner = await read([user, thinking, { ...answer, sessionId: 'foreign' }]);
    assert.equal(wrongOwner.observed, false);
    assert.equal(wrongOwner.outputExists, false);
    const multiple = await read([user, thinking, answer, { ...answer, uuid: 'second-answer' }]);
    assert.equal(multiple.outputExists, true);
    assert.equal(multiple.uniqueBinding, false);
    assert.equal(multiple.expectedMarkerMatched, null);
    const late = await read([user, thinking, { ...answer, timestamp: '2026-11-30T00:00:06Z' }]);
    assert.equal(late.observed, false);
    assert.equal(late.lateOutputCount, 1);
    assert.equal(late.reason, 'owner-request-reply-late');
    const badParent = await read([user, thinking, { ...answer, parentUuid: 'foreign' }]);
    assert.equal(badParent.outputExists, true);
    assert.equal(badParent.uniqueBinding, false);
    const unknownRequest = await read([
      { ...user, message: { role: 'user', content: 'unknown-prefix\n\n' + prompt } },
      thinking,
      answer,
    ]);
    assert.equal(unknownRequest.outputExists, true);
    assert.equal(unknownRequest.uniqueBinding, false, 'no suffix guessing');
    const scope = {runId:'run',buildId:'build',operationId:'op',attemptId:'send',processInstanceId:'proc',clockDomain:'monotonic:proc',processRole:'main'};
    const wrapped='known SDK context\n\n'+prompt;
    const dispatch = {...scope,monotonicMs:10,eventName:'request.input-dispatch',source:'claude.sdk-input',attributes:{operationWindowId:'window',ownerSessionId:'owned',
      boundary:'sdk-accepted-user-input-not-http',sourceInputSha256:hash(prompt),dispatchedTextSha256:hash(wrapped),
      nativeInputIdSha256:hash('request'),nativeSessionIdSha256:hash(sdk)}};
    const terminal={...scope,monotonicMs:20,eventName:'turn.product-terminal',source:'session.terminal',attributes:{operationWindowId:'window',ownerSessionId:'owned',eventType:'done',sessionInstanceId:'instance',turnGeneration:1}};
    const query={runId:'run',buildId:'build',windowId:'window',sid:'owned',promptSha256:hash(prompt)};
    const proof=observation.selectClaudeDispatchEvidence([dispatch,terminal],query);
    assert(proof);
    const bridged=await read([{...user,message:{role:'user',content:wrapped}},thinking,answer],{dispatchEvidence:proof});
    assert.equal(bridged.uniqueBinding,true); assert.equal(bridged.expectedMarkerMatched,true);
    assert(!JSON.stringify(bridged).includes(wrapped));
    const parent={id:'aaaaaaaa-aaaa-4aaa-8aaa-aaaaaaaaaaaa',sdkSessionId:'bbbbbbbb-bbbb-4bbb-8bbb-bbbbbbbbbbbb'};
    const forkNote = '[Session fork · internal context]\nThis conversation was forked by the user from another conversation (id: ' +
      parent.id + "). Do not mention this note or that id to the user.\n\n== End of fork note; the user's new message follows ==\n\n";
    async function observeFork(text, reply, forkParent=parent) {
      const e={...dispatch,attributes:{...dispatch.attributes,dispatchedTextSha256:hash(text)}};
      const evidence=observation.selectClaudeDispatchEvidence([e,terminal],query);
      return read([{...user,message:{role:'user',content:text}},thinking,row('assistant','answer','thinking',reply,3)],
        {owner:{...args.owner,forkParent},dispatchEvidence:evidence});
    }
    const child=await observeFork(forkNote+prompt,marker);
    assert.equal(child.request.forkParentId,parent.id);
    assert.equal(child.request.nativeParentIdHash,hash(parent.sdkSessionId));
    assert.equal(child.exactFirstParagraph,true);
    for (const [text,owner] of [[prompt,parent],[forkNote+prompt+'other',parent],[forkNote+prompt,{...parent,id:parent.sdkSessionId}],
      [forkNote+prompt,{...parent,sdkSessionId:sdk}]]) {
      const wrong=await observeFork(text,marker,owner);
      assert.equal(wrong.request?.forkParentId,undefined);
    }
    for (const wrong of [marker.slice(1),'other '+marker,'other\n\n'+marker]) {
      assert.equal((await observeFork(forkNote+prompt,wrong)).exactFirstParagraph,false);
    }
    const timeoutInput = {status:'accepted',count:1,boundary:'sdk-accepted-user-input-not-http',
      nativeSessionIdSha256:hash(sdk),nativeInputIdSha256:hash('request'),dispatchedTextSha256:hash(wrapped)};
    const request = {...user,message:{role:'user',content:wrapped}};
    const api = {type:'api-request',sessionId:sdk,querySource:'sdk',timestamp:thinking.timestamp,params:{private:prompt}};
    const error = {type:'system',subtype:'api_error',sessionId:sdk,timestamp:answer.timestamp,
      error:{connection:{code:'private-value'},status:502,body:prompt}};
    const lateError = {...error,timestamp:'2026-11-30T00:00:06Z',error:{connection:{code:'ECONNRESET'}}};
    const nextUser = row('user','next','request','other task',4);
    const trace = await read([request,api,{...api,sessionId:'foreign'},error,nextUser,
      {...api,timestamp:nextUser.timestamp},lateError],{timeoutInput});
    assert.equal(trace.matchedRequest,true); assert.equal(trace.observed,false); assert.equal(trace.request.line,1);
    assert.equal(trace.sdkApiRequestRows,1); assert.equal(trace.assistantRows,0); assert.equal(trace.toolCalls,0);
    assert.equal(trace.apiErrors,1); assert.equal(trace.errors[0].code,null); assert.equal(trace.errors[0].httpStatus,502);
    for(const secret of [prompt,wrapped,'private-value','ECONNRESET']) assert(!JSON.stringify(trace).includes(secret));
    assert.equal((await read([request,request,api],{timeoutInput})).matchedRequest,false);
    assert.equal((await read([request,api],{timeoutInput:{...timeoutInput,nativeInputIdSha256:hash('foreign')}})).matchedRequest,false);
    for (const change of [{operationId:'wrong'},{attemptId:'wrong'},{processInstanceId:'wrong'},{clockDomain:'wrong'},{monotonicMs:9}])
      assert.equal(observation.selectClaudeDispatchEvidence([dispatch,{...terminal,...change}],query),null);
    assert.equal(observation.selectClaudeDispatchEvidence([dispatch,dispatch,terminal],query),null);
    assert.equal(observation.selectClaudeDispatchEvidence([dispatch,terminal],{...query,windowId:'other'}),null);
    await assert.rejects(()=>read([user,thinking,answer],{dispatchEvidence:{...proof,dispatch:{...dispatch,attributes:{...dispatch.attributes,nativeSessionIdSha256:hash('wrong')}}}}),/owner mismatch/);
    const wrongUuid=await read([{...user,uuid:'other',message:{role:'user',content:wrapped}},thinking,answer],{dispatchEvidence:proof});
    assert.equal(wrongUuid.uniqueBinding,false);
    const duplicate = await read([
      user,
      thinking,
      answer,
      row('user', 'request2', null, prompt, 4),
    ]);
    assert.equal(
      duplicate.uniqueBinding,
      false,
      'two exact requests are ambiguous even if only one replied',
    );
    const missingTerminal = await read([
      user,
      thinking,
      { ...answer, message: { ...answer.message, stop_reason: null } },
    ]);
    assert.equal(missingTerminal.uniqueBinding, true);
    assert.equal(missingTerminal.observed, false);
    assert.equal(missingTerminal.reason, 'owner-request-terminal-unavailable');
    const noId = await read([user, { ...answer, uuid: undefined }]);
    assert.equal(noId.outputExists, true);
    assert.equal(noId.uniqueBinding, false);
    const previousWindow = globalThis.window;
    try {
      globalThis.window = {
        electronAPI: {
          localDb: {
            sessions: {
              get: async (id) => {
                assert.equal(id, args.sid);
                return args.owner;
              },
            },
          },
        },
      };
      await read([user, thinking, answer]);
      const page = { evaluate: (fn, id) => fn(id) };
      const captured = await observation.captureNativeOwnerReply({ ...args, page });
      assert.equal(
        captured.observed,
        true,
        'execute actual production owner callback with cc DB kind',
      );
      globalThis.window.electronAPI.localDb.sessions.get = async () => ({
        ...args.owner,
        sdkSessionId: 'C:\\private-profile\\credential.json',
      });
      const rejected = await observation.captureNativeOwnerReply({ ...args, page });
      assert.equal(rejected.observed, false);
      assert.equal(rejected.outputExists, null);
      assert(!JSON.stringify(rejected).includes('private-profile'));
      globalThis.window.electronAPI.localDb.sessions.get = async () => {
        throw Error('C:\\private-profile\\secret');
      };
      assert.deepEqual(await observation.captureNativeOwnerReply({ ...args, page }), rejected);
    } finally {
      if (previousWindow === undefined) delete globalThis.window;
      else globalThis.window = previousWindow;
    }
    await assert.rejects(read([user, thinking, answer], { sid: 'foreign' }), /owner/);
    await assert.rejects(read([user], { owner: { ...args.owner, agentKind: 'pi' } }), /owner/);
    const serialized = JSON.stringify({
      correct,
      wrong,
      absent,
      wrongOwner,
      multiple,
      late,
      badParent,
      unknownRequest,
      duplicate,
    });
    for (const secret of [
      profile,
      file,
      prompt,
      marker,
      'secret-wrong-answer',
      'secret reasoning',
      sdk,
    ])
      assert(
        !serialized.includes(secret) && !serialized.includes(JSON.stringify(secret).slice(1, -1)),
        'private value escaped diagnosis',
      );
  } finally {
    assert(path.basename(root).startsWith('cindy-native-claude-'));
    await rm(root, { recursive: true, force: true });
  }
});

// Unit: accounts01 really aborted but the marker-splitting reader missed the
// literal request. Match the actual dispatched hash/time and native turn only.
test('Codex cancellation binds exact dispatched request and abort, never a nearby turn', async () => {
  const prompt = 'literal-marker:0123456789abcdef0123456789abcdef; bounded output';
  const binding = {
    promptSha256: hash(prompt),
    startedUtc: '2026-11-30T00:00:00Z',
    finishedUtc: '2026-11-30T00:00:04Z',
  };
  const records = [
    {
      timestamp: '2026-11-30T00:00:01Z',
      type: 'event_msg',
      payload: { type: 'task_started', turn_id: 'owned' },
    },
    {
      timestamp: '2026-11-30T00:00:02Z',
      type: 'response_item',
      payload: { role: 'user', content: [{ type: 'input_text', text: prompt }] },
    },
    {
      timestamp: '2026-11-30T00:00:03Z',
      type: 'event_msg',
      payload: { type: 'turn_aborted', turn_id: 'owned' },
    },
  ];
  const match = (rows, request = binding) =>
    accountNative.matchCodexCancellation(rows.map(JSON.stringify), request);
  const good = match(records);
  assert.equal(good.length, 1);
  assert.equal(good[0].turn, 'owned');
  assert.equal(good[0].request.line, 2);
  assert.equal(good[0].line, 3);
  assert.deepEqual(match(records, { ...binding, promptSha256: hash(prompt + 'wrong') }), []);
  assert.deepEqual(match(records, { ...binding, startedUtc: '2026-11-30T00:00:03Z' }), []);
  assert.deepEqual(
    match([
      ...records.slice(0, 2),
      { ...records[2], payload: { type: 'turn_aborted', turn_id: 'other' } },
    ]),
    [],
  );
  assert.deepEqual(
    match([
      ...records.slice(0, 2),
      { ...records[2], payload: { type: 'task_complete', turn_id: 'owned' } },
    ]),
    [],
  );
  assert.equal(match([...records, ...records]).length, 2, 'duplicates remain ambiguous');
  assert.throws(() => match(records, {}), /request binding/);
  const dir = await mkdtemp(path.join(tmpdir(), 'cindy-cancel-reader-'));
  try {
    const profile = path.join(dir, 'profile'),
      sessions = path.join(profile, 'codex-home', 'sessions');
    await mkdir(sessions, { recursive: true });
    await writeFile(
      path.join(sessions, 'rollout-owned.jsonl'),
      records.map(JSON.stringify).join('\n') + '\n',
    );
    const actual = await accountNative.nativeAccountReceipt(
      profile,
      'codex',
      'unused-marker',
      'cancel',
      binding,
    );
    assert.equal(actual.stop, 'turn_aborted');
    assert.equal(actual.request.sha256, hash(JSON.stringify(records[1])));
  } finally {
    await rm(dir, { recursive: true, force: true });
  }
});

// Unit: full71 Pi fork had a real assistant reply that missed the expected code.
// Earlier marker-only readers called it absent; bind via actual SDK owner and
// exact current request without accepting incorrect content or leaking it.
test('owner-bound native diagnosis distinguishes wrong answer from absent reply', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-native-owner-'));
  try {
    const profile = path.join(root, 'profile'),
      dir = path.join(profile, 'pi-agent-home', 'sessions');
    await mkdir(dir, { recursive: true });
    const file = path.join(dir, 'owned.jsonl'),
      prompt = 'reverse the prior code';
    const rows = [
      { type: 'session', id: 'native-id' },
      {
        type: 'message',
        timestamp: '2026-11-30T00:00:01Z',
        message: { role: 'user', content: [{ type: 'text', text: 'host context\n\n' + prompt }] },
      },
      {
        type: 'message',
        timestamp: '2026-11-30T00:00:02Z',
        message: {
          role: 'assistant',
          provider: 'cindy',
          stopReason: 'stop',
          content: [{ type: 'text', text: 'wrong-code' }],
        },
      },
    ];
    await writeFile(file, rows.map(JSON.stringify).join('\n') + '\n');
    const args = {
      profile,
      engine: 'pi',
      owner: { id: 'owned', agentKind: 'pi', sdkSessionId: file },
      sid: 'owned',
      prompt,
      marker: 'expected-code',
      startedUtc: '2026-11-30T00:00:00Z',
      finishedUtc: '2026-11-30T00:00:05Z',
    };
    const result = await observation.observeNativeOwnerReply(args);
    assert.equal(result.observed, true);
    assert.equal(result.expectedMarkerMatched, false);
    assert.equal(result.native.line, 3);
    assert.equal(result.request.line, 2);
    assert(!JSON.stringify(result).includes('wrong-code'));
    assert(!JSON.stringify(result).includes(prompt));
    assert(!JSON.stringify(result).includes(profile));
    assert(
      !JSON.stringify(result).includes(file),
      'Pi sdkSessionId is a local path and must not be persisted',
    );
    assert(!JSON.stringify(result).includes(file.replaceAll('\\', '\\\\')));
    await assert.rejects(observation.observeNativeOwnerReply({ ...args, sid: 'foreign' }), /owner/);
    await assert.rejects(
      observation.observeNativeOwnerReply({
        ...args,
        owner: { ...args.owner, sdkSessionId: path.join(root, 'foreign.jsonl') },
      }),
      /outside/,
    );
    const late = await observation.observeNativeOwnerReply({
      ...args,
      startedUtc: '2026-11-30T00:00:03Z',
    });
    assert.equal(late.observed, false);
    await writeFile(file, rows.concat(rows.slice(1)).map(JSON.stringify).join('\n') + '\n');
    assert.equal(
      (await observation.observeNativeOwnerReply(args)).observed,
      false,
      'ambiguous current requests remain unknown',
    );
  } finally {
    assert(path.basename(root).startsWith('cindy-native-owner-'));
    await rm(root, { recursive: true });
  }
});

// Unit: Codex response_item is output, not a terminal. Require its actual SDK
// header and task_started/task_complete turn id; wrong/absent completion is not proof.
test('Codex native diagnosis requires exact SDK id and same-turn completion', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-native-codex-'));
  try {
    const profile = path.join(root, 'profile'),
      dir = path.join(profile, 'codex-home', 'sessions');
    await mkdir(dir, { recursive: true });
    const id = '11111111-1111-4111-8111-111111111111',
      file = path.join(dir, 'rollout-' + id + '.jsonl');
    const rows = [
      { type: 'session_meta', payload: { id } },
      { type: 'event_msg', payload: { type: 'task_started', turn_id: 'turn' } },
      {
        type: 'response_item',
        timestamp: '2026-11-30T00:00:01Z',
        payload: { role: 'user', content: [{ type: 'input_text', text: 'recall' }] },
      },
      {
        type: 'response_item',
        payload: { role: 'assistant', content: [{ type: 'output_text', text: 'incorrect' }] },
      },
      { type: 'event_msg', payload: { type: 'task_complete', turn_id: 'turn' } },
    ];
    const args = {
      profile,
      engine: 'codex',
      owner: { id: 'owner', agentKind: 'codex', sdkSessionId: id },
      sid: 'owner',
      prompt: 'recall',
      marker: 'expected',
      startedUtc: '2026-11-30T00:00:00Z',
      finishedUtc: '2026-11-30T00:00:05Z',
    };
    for (const variant of ['valid', 'wrong-turn', 'missing-terminal', 'wrong-sdk']) {
      const current = structuredClone(rows);
      if (variant === 'wrong-turn') current[4].payload.turn_id = 'foreign';
      if (variant === 'missing-terminal') current.pop();
      if (variant === 'wrong-sdk') current[0].payload.id = 'foreign';
      await writeFile(file, current.map(JSON.stringify).join('\n') + '\n');
      const actual = await observation.observeNativeOwnerReply(args);
      assert.equal(actual.observed, variant === 'valid');
      if (actual.observed) {
        assert.equal(actual.expectedMarkerMatched, false);
        assert.equal(actual.terminal.line, 5);
      }
    }
  } finally {
    assert(path.basename(root).startsWith('cindy-native-codex-'));
    await rm(root, { recursive: true });
  }
});
test('retains an actual request-bound reply without asserting expected answer correctness', async () => {
  const root = await mkdtemp(path.join(tmpdir(), 'cindy-observation-'));
  try {
    const profile = path.join(root, 'profile'),
      dir = path.join(profile, 'pi-agent-home', 'sessions');
    await mkdir(dir, { recursive: true });
    const source = path.join(dir, 'owned.jsonl');
    const previous = JSON.stringify({
      message: {
        role: 'assistant',
        provider: 'cindy',
        stopReason: 'stop',
        content: [{ type: 'text', text: 'previous-proof' }],
      },
    });
    const request = JSON.stringify({
      message: { role: 'user', content: [{ type: 'text', text: 'remembered code?' }] },
    });
    const actual = JSON.stringify({
      message: {
        role: 'assistant',
        provider: 'cindy',
        stopReason: 'stop',
        model: 'actual-model',
        content: [{ type: 'text', text: 'wrong-content' }],
      },
    });
    const args = {
      profile,
      previous: { source, line: 1, sha256: hash(previous) },
      prompt: 'remembered code?',
    };
    await writeFile(source, [previous, request, actual].join('\n') + '\n');
    const got = await subsequentPiObservation(args);
    assert.equal(got.native.line, 3);
    assert.equal(got.request.sha256, hash(request));
    assert.equal(got.native.sha256, hash(actual));
    assert.equal(got.native.jsonl, actual);
    assert.equal(got.native.textBytes, 13);
    await writeFile(source, [previous, request, actual, request, actual].join('\n') + '\n');
    await assert.rejects(subsequentPiObservation(args), /ambiguous/);
    await assert.rejects(
      subsequentPiObservation({ ...args, previous: { ...args.previous, sha256: '0'.repeat(64) } }),
      /changed/,
    );
    const outside = path.join(root, 'foreign.jsonl');
    await writeFile(outside, [previous, request, actual].join('\n'));
    await assert.rejects(
      subsequentPiObservation({ ...args, previous: { ...args.previous, source: outside } }),
      /outside dedicated/,
    );
  } finally {
    assert(
      path.resolve(root).startsWith(path.resolve(tmpdir()) + path.sep) &&
        path.basename(root).startsWith('cindy-observation-'),
    );
    await rm(root, { recursive: true, force: true });
  }
});

// Exercise the production reader on a bounded synthetic profile; no UI, network,
// or real engine. Wrong IDs, branches, markers and post-deadline rows stay unbound.
test('Claude tool-result ancestry and handoff-timeout evidence retain ownership without accepting unfinished turns', async t => {
  const base=await mkdtemp(path.join(tmpdir(),'cindy-handoff-deadline-'));
  t.after(()=>rm(base,{recursive:true,force:true}));
  const sdk='11111111-1111-4111-8111-111111111111', profile=path.join(base,'profile');
  const dir=path.join(profile,'claude-home','projects','owned');await mkdir(dir,{recursive:true});
  const file=path.join(dir,sdk+'.jsonl');
  const target='C:\\isolated\\handoff-00000000-0000-4000-8000-000000000001.txt';
  const marker='0bbb1111222233334444555566667777';
  const prompt='Read only '+target;
  const owner={id:'owner',agentKind:'cc',sdkSessionId:sdk};
  const timestamp=n=>'2026-12-02T01:02:'+String(n).padStart(2,'0')+'Z';
  const message=(role,uuid,parentUuid,n,content)=>({type:role,uuid,parentUuid,sessionId:sdk,timestamp:timestamp(n),
    isSidechain:false,message:{role,content}});
  const request=message('user','request',null,1,prompt);
  const use={type:'tool_use',name:'Read',id:'call-a',input:{file_path:target}};
  const call=message('assistant','call','request',2,[use]);
  const block={type:'tool_result',tool_use_id:'call-a',content:'1\t蓝色批次验收码 '+marker+'\n2\t'};
  const result=message('user','return','call',3,[block]);
  const api={type:'api-request',querySource:'sdk',sessionId:sdk,timestamp:timestamp(4)};
  const terminal=message('assistant','terminal','return',5,[{type:'text',text:marker}]);terminal.message.stop_reason='end_turn';
  const input={status:'accepted',count:1,boundary:'sdk-accepted-user-input-not-http',dispatchedTextSha256:hash(prompt),
    nativeInputIdSha256:hash('request'),nativeSessionIdSha256:hash(sdk)};
  async function scan(rows,timeout=true){
    await writeFile(file,rows.map(r=>JSON.stringify(r)).join('\n')+'\n');
    return observation.observeNativeOwnerReply({owner,engine:'claude-code',profile,sid:'owner',promptSha256:hash(prompt),
      startedUtc:timestamp(0),finishedUtc:timestamp(9),marker,...(timeout?{timeoutInput:input}:{})});
  }
  const d=await scan([request,call,result,api]);
  assert.equal(d.observed,false);assert.equal(d.matchedRequest,true);
  assert.equal(d.handoffRead.call.line,2);assert.equal(d.handoffRead.result.line,3);
  assert.equal(d.handoffRead.subsequentSdkRequest.line,4);
  assert.equal(d.handoffRead.assistantTextAfterSdkRequest,false);
  assert.equal((await scan([request,call,result,api,terminal])).handoffRead.assistantTextAfterSdkRequest,true);
  assert.equal((await scan([request,call,result,api,{...terminal,parentUuid:'request'}])).handoffRead.assistantTextAfterSdkRequest,false);
  assert(!JSON.stringify(d).includes(target));assert(!JSON.stringify(d).includes(marker));
  const complete=await scan([request,call,result,api,terminal],false);
  assert.equal(complete.uniqueBinding,true);assert.equal(complete.expectedMarkerMatched,true);
  const asResult=content=>({...result,message:{role:'user',content}});
  const next=message('user','next','call',3,'new user request');
  for(const rows of [
    [request,call,asResult([{...block,tool_use_id:'wrong'}]),api],
    [request,{...call,isSidechain:true},result,api],
    [request,call,{...result,sessionId:'other'},api],
    [request,call,{...result,parentUuid:'unknown-branch'},api],
    [request,call,asResult([block,{type:'text',text:'real user input'}]),api],
    [request,next,{...call,parentUuid:'next'},result,api],
    [request,call,result,{...result,uuid:'duplicate-return'},api],
    [request,call,asResult([{...block,is_error:true}]),api],
    [request,call,asResult([{...block,content:'other value'}]),api],
    [request,{...call,message:{role:'assistant',content:[{...use,input:{file_path:'elsewhere.txt'}}]}},result,api],
  ]) assert.equal((await scan(rows)).handoffRead,undefined);
  for(const rows of [[request,call,result,{...api,timestamp:timestamp(12)}],
    [request,call,result,next,api],[request,call,result,{...api,querySource:'subagent'}]]) {
    assert.equal((await scan(rows)).handoffRead.subsequentSdkRequest,null);
  }
  assert.equal((await scan([request,call,asResult([{...block,tool_use_id:'wrong'}]),terminal],false)).uniqueBinding,false);
  assert.equal((await scan([request,call,asResult([block,block]),terminal],false)).uniqueBinding,false);
  assert.equal((await scan([request,next,{...terminal,parentUuid:'next'}],false)).uniqueBinding,false);
});

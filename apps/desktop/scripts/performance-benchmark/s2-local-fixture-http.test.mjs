import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { once } from 'node:events';
import { writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import test from 'node:test';
import {
  claudeRequestHeaderEvidence,
  fixturePrompt,
  fixtureRequestEvidence,
  heldPrimary,
  layoutObservation,
  makeFixtureHandler,
  matchesFixtureRequest,
  packagedClaudeEvidence,
  b3ClaudeFailureEvidence,
} from './s2-local-fixture-http.mjs';

test('isolated Claude failure binds one real user block independent of tool inventory and system envelopes', () => {
  const prompt = 'B3 probe ' + randomUUID(), part=text=>({type:'text',text});
  const user={role:'user',content:[part(prompt)]}, system={role:'system',content:[part('environment')]};
  const matches=messages=>b3ClaudeFailureEvidence({messages},prompt).reason==='matched';
  for (const messages of [[user],[user,system],[system,user,system],
    [{role:'user',content:prompt},{role:'developer',content:'context'}]]) assert(matches(messages));
  for (const messages of [[{role:'user',content:'quote '+prompt}], [user,{...user,content:'next'}],
    [user,{role:'assistant',content:'prefill'}], [user,{...system,content:prompt}],
    [{...user,content:[part(prompt),part(prompt)]}], [{...user,content:[{type:'tool_result',content:prompt}]}],
    [system], [{...user,content:[part(prompt),part('other')]}]]) assert(!matches(messages));
});

test('packaged Claude binds only the enrolled final text part before its trailing system message', () => {
  const prompt='B3 probe '+randomUUID();
  const part=text=>({type:'text',text});
  const user={role:'user',content:[part('fixture context'),part(prompt)]};
  const system={role:'system',content:[part('fixture system context')]};
  const tools=[{name:'Bash'}];
  const match=(messages,enabled=tools)=>packagedClaudeEvidence({messages,tools:enabled},prompt).reason==='matched';
  assert(match([user,system]));
  assert(!match([user,system],[]));
  assert(!match([{role:'user',content:[part('<session>'+prompt+'</session>')]}]));
  assert(!match([user,{role:'assistant',content:[part('prefill')]}]));
  assert(!match([user,{role:'system',content:[part(prompt)]}]));
  assert(!match([{role:'user',content:[part(prompt),part(prompt)]},system]));
});

test('opt-in Claude header receipt separates opaque request keys without exposing credentials', () => {
  const base = { authorization: 'Bearer private-secret', 'x-api-key': 'private-key',
    'x-claude-code-session-id': 'same-session', 'x-client-request-id': 'request-a',
    'x-stainless-retry-count': '1' };
  const a = claudeRequestHeaderEvidence(base);
  const b = claudeRequestHeaderEvidence({ ...base, 'x-client-request-id': 'request-b' });
  assert.equal(a.sdkSessionHash, b.sdkSessionHash);
  assert.notEqual(a.clientRequestHash, b.clientRequestHash);
  assert.equal(a.retryCount, 1);
  assert.doesNotMatch(JSON.stringify(a), /private-secret|private-key|same-session|request-a|authorization|x-api-key/);
});

test('request attribution rejects quotes, tool blocks, stale turns and repeated prompts', () => {
  const prompt = fixturePrompt(randomUUID());
  const text = { type: 'text', text: prompt };
  const user = (content) => ({ role: 'user', content });
  for (const messages of [
    [user('quoted: ' + prompt)],
    [user(prompt), user('other')],
    [user([text, text])],
    [user([text, { type: 'tool_result', content: prompt }])],
    [{ role: 'system', content: prompt }],
  ])
    assert.equal(matchesFixtureRequest({ messages }, prompt), false);
  assert.ok(
    matchesFixtureRequest(
      {
        messages: [
          user([{ type: 'text', text: '<system-reminder>local</system-reminder>' }, text]),
        ],
      },
      prompt,
    ),
  );
});

test('loopback separates concurrent helper traffic from the held Claude stream and local 400', async (t) => {
  const model = 'private-model',
    marker = 'private-marker',
    attemptId = randomUUID();
  const prompt = fixturePrompt(attemptId);
  const slot = {
    attemptId,
    prompt,
    marker,
    row: { engine: 'claude-code', intended: 'cancel', requests: 0 },
    receipts: [],
  };
  const journal = [];
  const handler = makeFixtureHandler(model, () => slot, journal);
  const closes = [];
  const server = createServer((req, res) => {
    closes.push(once(res, 'close'));
    void handler(req, res);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(async () => {
    const closed = once(server, 'close');
    server.close();
    server.closeAllConnections();
    await closed;
  });
  const base = 'http://127.0.0.1:' + server.address().port;
  const message = (content, path = '/claude-code/v1/messages', signal) =>
    fetch(base + path, {
      method: 'POST',
      signal,
      headers: { authorization: 'Bearer private-secret' },
      body: JSON.stringify({ model, messages: [{ role: 'user', content }] }),
    });
  const abort = new AbortController();
  const primary = await message(prompt, undefined, abort.signal);
  assert.match(
    new TextDecoder().decode((await primary.body.getReader().read()).value),
    /private-marker/,
  );
  assert.match(await (await message('summarize ' + prompt)).text(), /"OK"/);
  assert.match(await (await message(prompt, '/pi/v1/chat/completions')).text(), /"OK"/);
  const selected = heldPrimary(slot);
  assert.ok(selected);
  assert.equal(selected.attemptId, attemptId);
  assert.equal(slot.row.requests, 1);
  const secondAbort = new AbortController();
  const second = await message(prompt, undefined, secondAbort.signal);
  await second.body.getReader().read();
  assert.equal(heldPrimary(slot), null);
  // Synchronize with the actual response close, independent of pooled sockets.
  abort.abort();
  secondAbort.abort();
  await Promise.all(closes);
  assert.equal(selected.closedBeforeFinish, true);
  assert.equal(selected.finishedAtMs, null);
  assert.ok(selected.closedAtMs >= selected.firstTextAtMs);
  slot.row.intended = 'failure';
  assert.equal((await message(prompt)).status, 400);
  assert.equal((await message('summarize ' + prompt)).status, 200);
  assert.equal(slot.row.requests, 3);
  assert.equal(new Set(journal.map((r) => r.requestId)).size, journal.length);
  assert.equal(journal.filter((r) => r.scope === 'other').length, 3);
  assert.equal(journal.filter((r) => r.scope === 'primary' && r.status === 400).length, 1);
  await Promise.all(closes);
  for (const record of journal) {
    assert.ok(record.receivedAtMs <= record.responseAtMs);
    assert.equal(record.attemptId, record.scope === 'primary' ? attemptId : null);
  }
  assert.doesNotMatch(
    JSON.stringify(journal),
    /private-marker|private-model|private-secret|summarize|Reply with/,
  );
  if (process.env.S2_FIXTURE_EVIDENCE)
    await writeFile(
      process.env.S2_FIXTURE_EVIDENCE,
      JSON.stringify({ timeOriginMs: performance.timeOrigin, journal }, null, 2),
      { flag: 'wx' },
    );
});

test('missing layout stages report only observed anonymous markers', () => {
  const stages = (...names) => names.map((stage) => ({ name: 'agent.ui.final_' + stage }));
  assert.equal(layoutObservation([], null, 'success').reason, 'missing-broadcast');
  assert.equal(layoutObservation(stages('ambiguous'), null, 'success').reason, 'ambiguous-marker');
  assert.equal(
    layoutObservation(stages('broadcast'), null, 'success').reason,
    'missing-ingress-receipt',
  );
  assert.equal(layoutObservation([], { upperMs: 2 }, 'success').reason, 'bounded');
  assert.equal(layoutObservation([], null, 'cancelled').reason, 'not-a-confirmed-success');
});

test('fresh mock host note admits only the full enrolled user text', async () => {
  const { require: tsRequire } = await import('tsx/cjs/api');
  const { buildUiLanguageErrorNote } = tsRequire(
    '../../src/main/maker-ipc/uiLanguageErrorNote.ts',
    import.meta.url,
  );
  const prompt = fixturePrompt(randomUUID());
  const note = buildUiLanguageErrorNote('zh-CN');
  const prefix = note ? note + '\n\n' : '';
  const wire = prefix + prompt;
  const match = (content) =>
    matchesFixtureRequest({ messages: [{ role: 'user', content }] }, prompt);
  assert.ok(match(wire));
  assert.ok(match([{ type: 'text', text: wire }]));
  for (const value of [
    prefix + 'quoted: ' + prompt,
    'summarize ' + wire,
    wire + '\ngenerate title',
    ...(note ? [wire.replace(note, 'Other note')] : ['\n\n' + prompt]),
    prefix + fixturePrompt(randomUUID()),
    [
      { type: 'text', text: wire },
      { type: 'text', text: '<system-reminder>' + prompt + '</system-reminder>' },
    ],
  ]) {
    assert.equal(match(value), false);
  }
});

test('anonymous diagnostics explain rejection without recording request values', () => {
  const prompt = fixturePrompt(randomUUID());
  const user = (content) => ({ role: 'user', content });
  const block = (text) => ({ type: 'text', text });
  for (const [messages, reason] of [
    [[user(prompt), { role: 'assistant', content: 'private' }], 'last-message-not-user'],
    [[user([block(prompt), { type: 'tool_result', content: 'private' }])], 'non-text-block'],
    [[user([block(prompt), block('private')])], 'additional-text'],
    [[user([block(prompt), block(prompt)])], 'duplicate-prompt'],
    [[user('private ' + prompt)], 'embedded-prompt'],
    [[user(prompt), user('private')], 'no-exact-prompt'],
    [[user([block(prompt), block('<system-reminder>private</system-reminder>')])], 'matched'],
  ]) {
    const saved = fixtureRequestEvidence({ messages }, prompt);
    assert.equal(saved.reason, reason);
    assert.equal(saved.earlierUserContainsPrompt, messages.length > 1);
    assert.ok(
      !JSON.stringify(saved).includes(prompt) && !JSON.stringify(saved).includes('private'),
    );
  }
});

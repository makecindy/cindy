import { createHash, randomUUID } from 'node:crypto';

import { writeCadence } from './s2-cadence-probe.mjs';

// Opt-in test receipt. Values remain out of the evidence file; hashes are only
// useful for comparing repeated requests inside one isolated fixture run.
export function claudeRequestHeaderEvidence(headers) {
  const lower = Object.fromEntries(Object.entries(headers).map(([k, v]) => [k.toLowerCase(), v]));
  const fingerprint = (name) => {
    const value = lower[name];
    return typeof value === 'string' && value.length
      ? createHash('sha256').update(value).digest('hex')
      : null;
  };
  return {
    names: Object.keys(lower).filter(name => !['authorization', 'x-api-key', 'cookie', 'proxy-authorization'].includes(name)).sort(),
    sdkSessionHash: fingerprint('x-claude-code-session-id'),
    clientRequestHash: fingerprint('x-client-request-id'),
    anthropicRequestHash: fingerprint('x-anthropic-client-request-id'),
    idempotencyHash: fingerprint('x-stainless-idempotency-key'),
    retryCount: /^\d{1,3}$/.test(lower['x-stainless-retry-count'] ?? '')
      ? Number(lower['x-stainless-retry-count']) : null,
  };
}

export function fixturePrompt(attemptId) {
  return (
    'S2 fixture attempt ' + attemptId + '. Reply with the fixed local response. Do not use tools.'
  );
}

// Match only an exact user text part in the last message, never a quoted
// conversation, tool input, system instruction, or another attempt.
export function fixtureRequestEvidence(payload, prompt) {
  const messages = Array.isArray(payload?.messages) ? payload.messages : [];
  const last = messages.at(-1);
  const evidence = {
    reason: 'no-enrolled-prompt',
    lastUser: last?.role === 'user',
    shape:
      typeof last?.content === 'string'
        ? 'string'
        : Array.isArray(last?.content)
          ? 'parts'
          : 'other',
    exact: 0,
    hostPrefixed: 0,
    embedded: 0,
    reminders: 0,
    otherText: 0,
    nonText: 0,
    earlierUserContainsPrompt: false,
  };
  if (!prompt) return evidence;
  const hasPrompt = (value) => typeof value === 'string' && value.includes(prompt);
  evidence.earlierUserContainsPrompt = messages
    .slice(0, -1)
    .some(
      (m) =>
        m?.role === 'user' &&
        (hasPrompt(m.content) ||
          (Array.isArray(m.content) &&
            m.content.some((p) => p?.type === 'text' && hasPrompt(p.text)))),
    );
  if (!evidence.lastUser) {
    evidence.reason = 'last-message-not-user';
    return evidence;
  }
  const parts =
    evidence.shape === 'string'
      ? [{ type: 'text', text: last.content }]
      : evidence.shape === 'parts'
        ? last.content
        : [];
  for (const part of parts) {
    if (part?.type !== 'text' || typeof part.text !== 'string') {
      evidence.nonText++;
      continue;
    }
    const text = part.text;
    if (text === prompt) evidence.exact++;
    else if (
      text.endsWith(prompt) &&
      createHash('sha256').update(text.slice(0, -prompt.length)).digest('hex') ===
        '62707e56c0dd0fbe447b0c1ae0d10019ae34f24e1714333639f65b8dae2ef15e'
    )
      evidence.hostPrefixed++;
    else if (hasPrompt(text)) evidence.embedded++;
    else if (/^<system-reminder>[\s\S]*<\/system-reminder>$/.test(text)) evidence.reminders++;
    else evidence.otherText++;
  }
  const hits = evidence.exact + evidence.hostPrefixed;
  if (evidence.shape === 'other') evidence.reason = 'unsupported-content';
  else if (evidence.nonText) evidence.reason = 'non-text-block';
  else if (evidence.embedded) evidence.reason = 'embedded-prompt';
  else if (hits > 1) evidence.reason = 'duplicate-prompt';
  else if (hits === 0) evidence.reason = 'no-exact-prompt';
  else if (evidence.otherText) evidence.reason = 'additional-text';
  else evidence.reason = 'matched';
  return evidence;
}

export function matchesFixtureRequest(payload, prompt) {
  return fixtureRequestEvidence(payload, prompt).reason === 'matched';
}

// The packaged Claude client appends a system-only message after its enrolled user turn.
// Its separate session-summary call wraps the prompt in quoted text and has no tools.
export function packagedClaudeEvidence(body, prompt) {
  const direct = fixtureRequestEvidence(body,prompt);
  if (direct.reason === 'matched' || !(/^(B3 probe [a-f0-9-]{36}|S2 fixture attempt [a-f0-9-]{36}\. Reply with the fixed local response\. Do not use tools\.)$/.test(prompt)) ||
      body.messages?.length !== 2 || body.messages[0]?.role !== 'user' ||
      body.messages[1]?.role !== 'system' || !body.tools?.some(t=>t.name==='Bash')) return direct;
  const trailing = body.messages[1].content;
  if (!Array.isArray(trailing) || !trailing.length ||
      !trailing.every(p=>p.type==='text' && typeof p.text==='string' && !p.text.includes(prompt))) return direct;
  const parts = body.messages[0].content;
  if (!Array.isArray(parts) || !parts.length ||
      !parts.every(p=>p.type==='text' && typeof p.text==='string') ||
      parts.slice(0,-1).some(p=>p.text.includes(prompt))) return direct;
  const user = fixtureRequestEvidence({messages:[{role:'user',content:parts.at(-1).text}]},prompt);
  return {...user, envelope:'tool-enabled-user-followed-by-system',contextParts:parts.length-1};
}

// B3 uses an isolated model, route and exact random user prompt for one attempt.
// Product versions may add system messages or change tool inventories. Neither
// a quoted prompt nor a previous user turn can own an injected failure.
export function b3ClaudeFailureEvidence(body, prompt) {
  const messages = Array.isArray(body.messages) ? body.messages : [];
  const users = messages.filter(m => m?.role === 'user');
  const context = messages.filter(m => m?.role !== 'user');
  const parts = m => typeof m?.content === 'string' ? [{type:'text', text:m.content}] : m?.content;
  const meta = {roles: messages.slice(0, 8).map(m => ['user','system','developer','assistant'].includes(m?.role) ? m.role : 'other'),
    messageCount: messages.length, toolCount: Array.isArray(body.tools) ? body.tools.length : null};
  const rejected = reason => ({reason, ...meta});
  if (users.length !== 1) return rejected('missing-or-ambiguous-user');
  if (!context.every(m => ['system','developer'].includes(m?.role)))
    return rejected('prior-or-prefilled-conversation');
  if (!context.every(m => Array.isArray(parts(m)) && parts(m).every(p =>
    p?.type === 'text' && typeof p.text === 'string' && !p.text.includes(prompt))))
    return rejected('ambiguous-system-context');
  const userParts = parts(users[0]);
  if (!Array.isArray(userParts) || !userParts.length || !userParts.every(p => p?.type === 'text' && typeof p.text === 'string'))
    return rejected('non-text-user');
  const enrolled = userParts.filter(p => p.text.includes(prompt));
  if (enrolled.length !== 1 || enrolled[0] !== userParts.at(-1))
    return rejected('missing-duplicate-or-historical-prompt');
  const binding = fixtureRequestEvidence({messages:[{role:'user',content:enrolled[0].text}]},prompt);
  return {...binding, ...meta, envelope:'isolated-b3-claude-failure', contextParts:userParts.length - 1};
}

export function layoutObservation(children, bounds, terminal) {
  const counts = {};
  for (const stage of [
    'ambiguous',
    'broadcast',
    'ingress_receipt',
    'settled_row',
    'product_terminal',
    'layout_receipt',
    'layout_epoch',
  ]) {
    counts[stage] = children.filter((s) => s.name === 'agent.ui.final_' + stage).length;
  }
  const reason =
    terminal !== 'success'
      ? 'not-a-confirmed-success'
      : bounds
        ? 'bounded'
        : counts.ambiguous
          ? 'ambiguous-marker'
          : !counts.broadcast
            ? 'missing-broadcast'
            : !counts.ingress_receipt
              ? 'missing-ingress-receipt'
              : !counts.settled_row
                ? 'missing-settled-row'
                : !counts.product_terminal
                  ? 'missing-product-terminal-marker'
                  : !counts.layout_receipt
                    ? 'missing-layout-receipt'
                    : 'invalid-or-duplicate-bounds';
  const diagnostics = {};
  for (const stage of ['block_only','invalid_attempt','duplicate_row','cross_turn_row','settlement_mismatch','terminal_mismatch']) {
    const count = children.filter(span => span.name === 'agent.ui.final_diagnostic_' + stage).length;
    if (count) diagnostics[stage] = count;
  }
  return { reason, counts, diagnostics };
}

export function heldPrimary(slot) {
  const matches = slot.receipts.filter((r) => r.scope === 'primary');
  return matches.length === 1 && matches[0].firstTextAtMs !== null && matches[0].closedAtMs === null
    ? matches[0]
    : null;
}

export function makeFixtureHandler(model, getActive, journal) {
  return async (req, res) => {
    const at = performance.now();
    const url = new URL(req.url, 'http://localhost');
    const route = /^\/(pi|codex|claude-code)\/v1\/(messages|chat\/completions)$/.exec(url.pathname);
    if (
      req.method !== 'POST' ||
      !route ||
      (route[1] === 'claude-code') !== (route[2] === 'messages')
    ) {
      res.writeHead(404).end();
      return;
    }
    const engine = route[1],
      slot = getActive();
    const rec = {
      requestId: randomUUID(),
      engine,
      windowAttemptId: slot?.attemptId ?? null,
      attemptId: null,
      scope: 'unclassified',
      receivedAtMs: at,
      responseAtMs: null,
      status: null,
      firstTextAtMs: null,
      closedAtMs: null,
      finishedAtMs: null,
      closedBeforeFinish: null,
      requestAbortedAtMs: null,
      ...(engine === 'claude-code' && process.env.CINDY_CLAUDE_ID_AUDIT === '1'
        ? { headerEvidence: claudeRequestHeaderEvidence(req.headers) } : {}),
    };
    journal.push(rec);
    req.on('aborted', () => {
      rec.requestAbortedAtMs = performance.now();
    });
    res.on('close', () => {
      rec.closedAtMs = performance.now();
      rec.closedBeforeFinish = !res.writableFinished;
    });
    res.on('finish', () => {
      rec.finishedAtMs = performance.now();
    });
    function respond(status, type) {
      rec.responseAtMs = performance.now();
      rec.status = status;
      res.writeHead(status, { 'content-type': type });
    }
    function error(status, injectedB3 = false) {
      if (injectedB3) res.setHeader('request-id', rec.requestId);
      respond(status, 'application/json');
      res.end(
        JSON.stringify({
          type: 'error',
          error: { type: 'invalid_request_error', message: injectedB3 ? 'B3 controlled input rejection ' + rec.requestId : 'S2 local fixture error' },
        }),
      );
    }
    let size = 0;
    const chunks = [];
    try {
      for await (const chunk of req) {
        size += chunk.length;
        if (size > 4_000_000) {
          error(413);
          return;
        }
        chunks.push(chunk);
      }
      const body = JSON.parse(Buffer.concat(chunks).toString());
      if (body.model !== model) {
        error(400);
        return;
      }
      const b3Failure = engine === 'claude-code' && slot?.row.engine === engine &&
        slot.row.intended === 'failure' && /^b3-local-[a-f0-9]{10}$/.test(model) &&
        /^[a-f0-9-]{36}$/.test(slot.attemptId) && slot.prompt === 'B3 probe ' + slot.attemptId;
      rec.matchEvidence = b3Failure ? b3ClaudeFailureEvidence(body, slot.prompt) :
        engine === 'claude-code' ? packagedClaudeEvidence(body,slot?.prompt) : fixtureRequestEvidence(body, slot?.prompt);
      const primary = slot?.row.engine === engine && rec.matchEvidence.reason === 'matched';
      rec.scope = primary ? 'primary' : 'other';
      if (slot) slot.receipts.push(rec);
      if (primary) {
        rec.attemptId = slot.attemptId;
        slot.row.requests++;
      }
      if (primary && slot.row.intended === 'failure') {
        error(400, b3Failure);
        return;
      }
      const claude = engine === 'claude-code';
      // Unscoped helper traffic never sees another turn's marker, error or held stream.
      const text = primary ? slot.marker : 'OK';
      respond(200, 'text/event-stream');
      function send(data) {
        res.write(
          (claude ? 'event: ' + data.type + '\n' : '') + 'data: ' + JSON.stringify(data) + '\n\n',
        );
      }
      if (claude) {
        send({
          type: 'message_start',
          message: {
            id: 'msg_' + rec.requestId,
            type: 'message',
            role: 'assistant',
            model,
            content: [],
            usage: { input_tokens: 1, output_tokens: 0 },
          },
        });
        send({ type: 'content_block_start', index: 0, content_block: { type: 'text', text: '' } });
      }
      const emit=(part)=>claude ? send({type:'content_block_delta',index:0,delta:{type:'text_delta',text:part}}) :
        send({id:'chatcmpl-'+rec.requestId,object:'chat.completion.chunk',created:1,model,
          choices:[{index:0,delta:{role:'assistant',content:part},finish_reason:null}]});
      if(slot?.cadenceOnly && slot.row.engine===engine){
        await writeCadence(slot,rec,emit,()=>res.destroyed);
        if(res.destroyed)return;
      }else{
        emit(text);rec.firstTextAtMs=performance.now();
      }
      if (primary && slot.row.intended === 'cancel') return;
      if (claude) {
        send({ type: 'content_block_stop', index: 0 });
        send({
          type: 'message_delta',
          delta: { stop_reason: 'end_turn' },
          usage: { output_tokens: 1 },
        });
        send({ type: 'message_stop' });
      } else {
        send({
          id: 'chatcmpl-' + rec.requestId,
          object: 'chat.completion.chunk',
          created: 1,
          model,
          choices: [{ index: 0, delta: {}, finish_reason: 'stop' }],
        });
        res.write('data: [DONE]\n\n');
      }
      res.end();
    } catch {
      if (!res.headersSent && !res.destroyed) error(400);
      else if (!res.destroyed) res.end();
    }
  };
}

import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { addAbortListener } from 'node:events';
import { setTimeout as delay } from 'node:timers/promises';
import { HOST_INSTANCE_HEADER } from '@cindy/maker-shared/host-ipc-registry';

import { verifyReplacement, type Replacement, type HandoffPorts } from './handoff.ts';

export type Subscription = { baseUrl: string; instance: string; owner: string; generation: number };
type StreamEvent = {
  type: string; seq: number; sessionId?: string; requestId?: string; reason?: string;
  request?: { requestId: string; kind: string }; decision?: unknown; patch?: { title?: string };
};
type Cursor = { type: 'host_stream'; phase: 'start' | 'ready'; runtime: string; seq: number; reason: string | null };

async function* frames(response: Response) {
  assert.ok(response.body);
  const decoder = new TextDecoder();
  let pending = '';
  for await (const bytes of response.body) {
    pending += decoder.decode(bytes, { stream: true });
    let end;
    while ((end = pending.indexOf('\n\n')) !== -1) {
      const block = pending.slice(0, end);
      pending = pending.slice(end + 2);
      if (block.startsWith(':')) continue;
      const data = /^data: (.+)$/m.exec(block);
      assert.ok(data, 'missing Host event');
      const event = JSON.parse(data[1]) as StreamEvent | Cursor;
      if (event.type !== 'host_stream') {
        const id = /^id: (\d+)$/m.exec(block);
        assert.ok(id && Number(id[1]) === event.seq, 'invalid event ID');
      }
      yield event;
    }
    assert.ok(pending.length <= 4 * 1024 * 1024, 'incomplete Host event too large');
  }
}

export async function* upgradeEvents(scope: Subscription, token: string, deadline: AbortSignal) {
  const signal = AbortSignal.any([deadline, AbortSignal.timeout(20 * 60_000)]);
  const url = new URL('/events?protocol=2', scope.baseUrl);
  assert.ok(url.protocol === 'http:' && ['127.0.0.1', '[::1]'].includes(url.hostname), 'local Host required');
  assert.ok(scope.owner && scope.instance && Number.isSafeInteger(scope.generation) && scope.generation >= 0);
  const headers = { authorization: 'Bearer ' + token, [HOST_INSTANCE_HEADER]: scope.instance,
    'x-cindy-host-owner': scope.owner, 'x-cindy-host-owner-generation': String(scope.generation) };
  let runtime = '';
  let seq = 0;
  let backoffMs = 25;
  for (;;) {
    signal.throwIfAborted();
    const previousSeq = seq;
    if (runtime) {
      url.searchParams.set('runtime', runtime);
      url.searchParams.set('since', String(seq));
    }
    let response: Response;
    try {
      response = await fetch(url, { headers, signal, redirect: 'error' });
    } catch (error) {
      const code = error instanceof TypeError ? (error.cause as NodeJS.ErrnoException | undefined)?.code : undefined;
      if (!runtime || !code || !['UND_ERR_SOCKET', 'ECONNRESET', 'ECONNREFUSED', 'ETIMEDOUT', 'UND_ERR_CONNECT_TIMEOUT'].includes(code)) throw error;
      backoffMs = Math.min(500, backoffMs * 2);
      await delay(backoffMs, undefined, { signal });
      continue;
    }
    assert.equal(response.status, 200, 'versioned subscription refused');
    assert.equal(response.headers.get('x-cindy-event-protocol'), '2');
    let start: Cursor | undefined;
    let live = false;
    const replay: StreamEvent[] = [];
    const stream = frames(response);
    try {
      for (;;) {
        let next;
        try { next = await stream.next(); } catch (error) {
          if (error instanceof TypeError && (live || runtime) && !signal.aborted) break;
          throw error;
        }
        if (next.done) break;
        const event = next.value;
        if (event.type === 'host_stream') {
          const cursor = event as Cursor;
          assert.ok(!live && cursor.runtime && Number.isSafeInteger(cursor.seq) && cursor.seq >= seq);
          if (cursor.phase === 'start') {
            assert.ok(!start);
            assert.equal(cursor.reason, runtime ? null : 'initial', 'Host reset replay cursor');
            assert.equal(cursor.runtime, runtime || cursor.runtime, 'Host runtime changed');
            start = cursor;
            if (!runtime) seq = cursor.seq;
          } else {
            assert.ok(start && cursor.phase === 'ready');
            assert.deepEqual(cursor, { ...start, phase: 'ready' });
            assert.equal(seq, cursor.seq, 'replay incomplete');
            live = true;
            if (!runtime) yield cursor;
            runtime = cursor.runtime;
            for (const item of replay) {
              signal.throwIfAborted();
              yield item;
            }
          }
        } else {
          assert.ok(start, 'missing start frame');
          if (!live && runtime && event.seq <= Number(url.searchParams.get('since'))) continue;
          assert.equal(event.seq, seq + 1, 'Host event sequence gap');
          seq = event.seq;
          if (live) yield event as StreamEvent;
          else replay.push(event as StreamEvent);
        }
      }
    } finally { await stream.return(); }
    assert.ok(runtime, 'subscription ended before initial ready');
    if (!live) seq = previousSeq;
    backoffMs = seq > previousSeq ? 25 : Math.min(500, 2 * backoffMs);
    await delay(backoffMs, undefined, { signal });
  }
}

export type Interaction = { sessionId: string; requestId: string; kind: string };
type Invocation = { result: Promise<unknown>; effects(): number | Promise<number> };
export interface InteractionProbe {
  start(): Invocation;
  pending(window: 'old' | 'new'): Promise<Interaction>;
  replacement: Replacement;
  handoff: HandoffPorts;
  confirmUpgrade(clickId: string): Promise<{ clickId: string; confirmationClickId: string; choice: 'continue' | 'later'; applyCount: number }>;
  publishMarker(sessionId: string, title: string): Promise<void>;
  respond(decision: { kind: string; behavior: 'allow' }): Promise<boolean>;
}

export async function verifyOriginalInteraction(scope: Subscription, token: string, interaction: Interaction,
  probe: InteractionProbe, signal: AbortSignal) {
  signal.throwIfAborted();
  const stream = upgradeEvents(scope, token, signal);
  const decision = { kind: interaction.kind, behavior: 'allow' as const };
  let requests = 0, dismissed = 0, firstSeq = 0, resolvedSeq = 0;
  async function through(matches: (event: StreamEvent) => boolean) {
    for (;;) {
      const next = await stream.next();
      assert.ok(!next.done && next.value.type !== 'host_stream');
      const e = next.value as StreamEvent;
      if (e.sessionId === interaction.sessionId) {
        if (e.type === 'interaction_request' && e.request?.requestId === interaction.requestId) {
          requests++;
          assert.equal(e.request.kind, interaction.kind);
          if (requests === 1) firstSeq = e.seq;
        }
        if (e.type === 'interaction_dismissed' && e.requestId === interaction.requestId) {
          dismissed++;
          resolvedSeq = e.seq;
          lastDismissal = e;
        }
      }
      if (matches(e)) return e.seq;
    }
  }
  let lastDismissal: StreamEvent | undefined;
  async function barrier() {
    const title = randomUUID();
    await probe.publishMarker(interaction.sessionId, title);
    return through(e => e.type === 'session_changed' && e.sessionId === interaction.sessionId && e.patch?.title === title);
  }
  try {
    const first = await stream.next();
    assert.ok(!first.done && first.value.type === 'host_stream');
    const ready = first.value as Cursor;
    const original = probe.start();
    let settled = false;
    void original.result.then(() => { settled = true; }, () => { settled = true; });
    await through(() => requests === 1);
    assert.deepEqual(await probe.pending('old'), interaction);
    const replacement = probe.replacement;
    assert.ok(interaction.sessionId !== replacement.session, 'interaction needs its own session');
    for (const key of ['baseUrl','instance','owner','generation'] as const) assert.equal(replacement.host[key], scope[key]);
    const clickId = randomUUID();
    let beforeAnswer = 0;
    const handoff = await verifyReplacement(replacement, probe.handoff, async () => {
      const confirmation = await probe.confirmUpgrade(clickId);
      assert.deepEqual(confirmation, { clickId, confirmationClickId: clickId, choice: 'continue', applyCount: 1 }, 'explicit confirmation required');
    }, async () => {
      assert.deepEqual(await probe.pending('new'), interaction);
      beforeAnswer = await barrier();
      assert.deepEqual([requests, dismissed], [1, 0], 'original request replaced or dismissed before first answer');
      assert.ok(!settled && await original.effects() === 0);
      assert.equal(await probe.respond(decision), true);
      await through(() => dismissed > 0);
      assert.equal(lastDismissal?.reason, 'resolved');
      assert.deepEqual(lastDismissal?.decision, decision);
      let onAbort!: ReturnType<typeof addAbortListener>;
      const deadline = new Promise<never>((_, reject) => {
        onAbort = addAbortListener(signal, () => reject(signal.reason));
      });
      try { assert.deepEqual(await Promise.race([original.result, deadline]), decision); }
      finally { onAbort[Symbol.dispose](); }
      assert.equal(await probe.respond(decision), false, 'duplicate answer accepted');
    });
    const end = await barrier();
    assert.deepEqual([requests, dismissed, await original.effects()], [1, 1, 1]);
    return { handoff, runtime: ready.runtime, readySeq: ready.seq, firstSeq, beforeAnswer, resolvedSeq, end, requests, dismissed, effects: 1 };
  } finally { await stream.return(); }
}

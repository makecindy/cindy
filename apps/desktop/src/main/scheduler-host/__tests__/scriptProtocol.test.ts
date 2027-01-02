import { PassThrough } from 'node:stream';
import readline from 'node:readline';
import { describe, expect, it } from 'vitest';

import {
  SCRIPT_FRAME_CAP,
  SCRIPT_PROTOCOL,
  SCRIPT_PROTOCOL_LEGACY,
  parseScriptFrame,
  serializeScriptFrame,
  createScriptFrameSession,
  type EventResultFrame,
  type HeartbeatFrame,
  type ReadyFrame,
  type StartFrame,
} from '../script-protocol.js';

const PINNED_INVALID_TYPE_MESSAGE =
  'script stdout frame has an invalid or missing type; expected "call" or "complete"';

const completeFrame = {
  protocol: SCRIPT_PROTOCOL,
  type: 'complete',
  resultText: 'done',
} as const;

const callFrame = {
  protocol: SCRIPT_PROTOCOL,
  type: 'call',
  id: 'call-1',
  method: 'settings.read',
  params: { key: 'a' },
} as const;

async function roundtrip(
  frames: Array<Record<string, unknown> | { protocol: string; type: string }>,
  mode: 'one-shot' | 'resident',
): Promise<Array<ReturnType<typeof parseScriptFrame>>> {
  const scriptToHost = new PassThrough();
  const results: Array<ReturnType<typeof parseScriptFrame>> = [];
  const reader = readline.createInterface({ input: scriptToHost });
  reader.on('line', (line: string) => {
    results.push(parseScriptFrame(line, SCRIPT_PROTOCOL, mode));
  });
  const flushed = new Promise<void>((resolve, reject) => {
    scriptToHost.on('error', reject);
    reader.on('close', resolve);
  });
  for (const frame of frames) {
    if (!scriptToHost.write(serializeScriptFrame(frame, SCRIPT_PROTOCOL))) {
      await new Promise<void>((resolve) => scriptToHost.once('drain', resolve));
    }
  }
  scriptToHost.end();
  await flushed;
  return results;
}

describe('script wire codec (one-shot mode keeps pre-resident behavior)', () => {
  it('accepts call and complete frames and preserves their fields', async () => {
    const results = await roundtrip([completeFrame, callFrame], 'one-shot');
    expect(results).toHaveLength(2);
    expect(results[0]).toMatchObject({ ok: true, protocol: SCRIPT_PROTOCOL });
    expect(results[1]).toMatchObject({ ok: true, protocol: SCRIPT_PROTOCOL });
    if (results[1].ok) {
      expect(results[1].frame).toEqual(callFrame);
    }
  });

  it('rejects resident-only frames with the pinned invalid-type message', async () => {
    const results = await roundtrip(
      [
        { type: 'ready', lifecycle: 'resident' },
        { type: 'event_result', seq: 1, ok: true },
        { type: 'heartbeat' },
      ],
      'one-shot',
    );
    expect(results).toHaveLength(3);
    for (const result of results) {
      expect(result.ok).toBe(false);
      if (!result.ok) {
        expect(result.error.message).toBe(PINNED_INVALID_TYPE_MESSAGE);
      }
    }
  });
});

describe('script wire codec (resident mode roundtrip over fake streams)', () => {
  const ready: ReadyFrame = {
    protocol: SCRIPT_PROTOCOL,
    type: 'ready',
    lifecycle: 'resident',
    heartbeatIntervalMs: 15000,
  };

  const eventResultFull: EventResultFrame = {
    protocol: SCRIPT_PROTOCOL,
    type: 'event_result',
    seq: 3,
    ok: false,
    summary: 'post failed',
    error: { code: 'post_failed', message: 'network unreachable' },
    quiet: false,
  };

  const eventResultQuiet: EventResultFrame = {
    protocol: SCRIPT_PROTOCOL,
    type: 'event_result',
    seq: 4,
    ok: true,
    quiet: true,
  };

  const heartbeat: HeartbeatFrame = {
    protocol: SCRIPT_PROTOCOL,
    type: 'heartbeat',
    memoryBytes: 48 * 1024 * 1024,
  };

  it('roundtrips ready, event_result and heartbeat frames field-for-field', async () => {
    const results = await roundtrip([ready, eventResultFull, eventResultQuiet, heartbeat], 'resident');
    expect(results).toHaveLength(4);
    expect(results.every((result) => result.ok)).toBe(true);
    if (results.every((result) => result.ok)) {
      expect(results[0].frame).toEqual(ready);
      expect(results[1].frame).toEqual(eventResultFull);
      expect(results[2].frame).toEqual(eventResultQuiet);
      expect(results[3].frame).toEqual(heartbeat);
    }
  });

  it('rejects a ready frame without the heartbeat interval echo (spec §heartbeat MUST)', async () => {
    const bare = { ...ready };
    delete (bare as { heartbeatIntervalMs?: number }).heartbeatIntervalMs;
    const results = await roundtrip([bare], 'resident');
    expect(results[0]).toMatchObject({ ok: false, fatal: true });
    if (!results[0].ok) {
      expect(results[0].error.message).toBe(
        'script "ready" frame must echo the negotiated heartbeatIntervalMs',
      );
    }
  });

  it('keeps accepting call and complete frames in resident mode', async () => {
    const results = await roundtrip([completeFrame, callFrame], 'resident');
    expect(results.every((result) => result.ok)).toBe(true);
  });

  it('rejects the legacy protocol name after a newer frame locked the peer', () => {
    const legacy = parseScriptFrame(
      JSON.stringify({ protocol: SCRIPT_PROTOCOL_LEGACY, type: 'heartbeat' }),
      SCRIPT_PROTOCOL,
      'resident',
    );
    expect(legacy.ok).toBe(false);
    if (!legacy.ok) {
      expect(legacy.error.message).toBe('script changed protocol versions within one run');
    }
  });
});

describe('script wire codec (resident mode strict validation)', () => {
  function parse(line: string) {
    return parseScriptFrame(line, null, 'resident');
  }

  it('rejects a ready frame whose lifecycle is not resident', () => {
    const result = parse(
      JSON.stringify({ protocol: SCRIPT_PROTOCOL, type: 'ready', lifecycle: 'one-shot' }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        message: 'script "ready" frame must carry lifecycle "resident"',
      }),
    });
  });

  it('rejects a ready frame that omits the resident lifecycle', () => {
    const result = parse(
      JSON.stringify({
        protocol: SCRIPT_PROTOCOL,
        type: 'ready',
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        message: 'script "ready" frame must carry lifecycle "resident"',
      }),
    });
  });

  it('rejects a ready frame with a non-numeric heartbeat interval', () => {
    const result = parse(
      JSON.stringify({
        protocol: SCRIPT_PROTOCOL,
        type: 'ready',
        lifecycle: 'resident',
        heartbeatIntervalMs: 'fast',
      }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        message: 'script "ready" frame must echo the negotiated heartbeatIntervalMs',
      }),
    });
  });

  it.each([
    ['missing seq', { ok: true }, 'must carry a non-negative integer seq'],
    ['float seq', { seq: 1.5, ok: true }, 'must carry a non-negative integer seq'],
    ['negative seq', { seq: -1, ok: true }, 'must carry a non-negative integer seq'],
    ['missing ok', { seq: 1 }, 'must carry a boolean ok'],
    ['string summary', { seq: 1, ok: true, summary: 5 }, 'summary must be a string'],
    ['error without message', { seq: 1, ok: false, error: { code: 'x' } }, 'error must carry string code and message'],
    ['non-boolean quiet', { seq: 1, ok: true, quiet: 'yes' }, 'quiet must be a boolean'],
  ])('rejects an event_result frame with %s', (_name, fields, message) => {
    const result = parse(
      JSON.stringify({ protocol: SCRIPT_PROTOCOL, type: 'event_result', ...fields }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        message: `script "event_result" frame ${message}`,
      }),
    });
  });

  it('rejects a heartbeat frame with a negative memoryBytes', () => {
    const result = parse(
      JSON.stringify({ protocol: SCRIPT_PROTOCOL, type: 'heartbeat', memoryBytes: -1 }),
    );
    expect(result).toMatchObject({
      ok: false,
      error: expect.objectContaining({
        message: 'script "heartbeat" frame has an invalid memoryBytes',
      }),
    });
  });

  it('rejects lines beyond the frame cap', () => {
    const result = parse('x'.repeat(SCRIPT_FRAME_CAP + 1));
    expect(result).toMatchObject({
      ok: false,
      error: expect.objectContaining({ message: 'script protocol frame too large' }),
    });
  });
});

describe('script wire codec (host → script serialization)', () => {
  it('keeps a one-shot start frame byte-compatible: protocol first, no lifecycle keys', () => {
    const context = {
      scheduleId: 'sch',
      scheduleName: 'n',
      runId: 'r',
      firedAt: 't',
      workingDir: 'w',
    };
    const line = serializeScriptFrame({ type: 'start', context }, SCRIPT_PROTOCOL);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(Object.keys(parsed)).toEqual(['protocol', 'type', 'context']);
    expect(parsed.protocol).toBe(SCRIPT_PROTOCOL);
    expect('lifecycle' in parsed).toBe(false);
    expect('heartbeatIntervalMs' in parsed).toBe(false);
  });

  it('serializes a resident start frame with lifecycle and heartbeat echo fields', () => {
    const start: StartFrame = {
      type: 'start',
      context: {
        scheduleId: 'sch',
        scheduleName: 'n',
        runId: 'r',
        firedAt: 't',
        workingDir: 'w',
      },
      lifecycle: 'resident',
      heartbeatIntervalMs: 30000,
    };
    const line = serializeScriptFrame(start as unknown as Record<string, unknown>, SCRIPT_PROTOCOL);
    const parsed = JSON.parse(line) as Record<string, unknown>;
    expect(parsed.type).toBe('start');
    expect(parsed.lifecycle).toBe('resident');
    expect(parsed.heartbeatIntervalMs).toBe(30000);
  });

  it('serializes event, cancel and stop frames on one JSONL line each', () => {
    for (const frame of [
      { type: 'event', seq: 1, runId: 'r', trigger: 'schedule', firedAt: 't' },
      { type: 'cancel', seq: 1, reason: 'superseded' },
      { type: 'stop', reason: 'retired' },
    ]) {
      const line = serializeScriptFrame(frame, SCRIPT_PROTOCOL);
      expect(line.endsWith('\n')).toBe(true);
      expect(line.split('\n')).toHaveLength(2);
    }
  });
});

describe('script frame session (resident sequencing rules)', () => {
  it.each(['one-shot', 'resident'] as const)('keeps the negotiated protocol for %s', mode => {
    const session = createScriptFrameSession({ mode });
    const first = mode === 'resident'
      ? { type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 }
      : { type: 'complete', resultText: 'done' };
    expect(session.peerProtocol).toBeNull();
    expect(session.parse(serializeScriptFrame(first, SCRIPT_PROTOCOL_LEGACY))).toMatchObject({ ok: true });
    expect(session.peerProtocol).toBe(SCRIPT_PROTOCOL_LEGACY);
    expect(session.parse(serializeScriptFrame({ type: 'complete' }, SCRIPT_PROTOCOL))).toMatchObject({
      ok: false, fatal: true,
    });
    expect(session.peerProtocol).toBe(SCRIPT_PROTOCOL_LEGACY);
  });

  it('rejects a complete frame before ready with a fatal, reason-carrying failure', () => {
    const session = createScriptFrameSession({ mode: 'resident' });
    session.expectEvent(1);
    const complete = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'complete', summary: 'done' } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    const result = session.parse(complete);
    expect(result.ok).toBe(false);
    if (!result.ok) {
      expect(result.fatal).toBe(true);
      expect(result.error.message).toBe(
        'resident script must declare itself with a "ready" frame before completing',
      );
    }
    const ready = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(ready)).toMatchObject({ ok: true });
    expect(session.parse(complete)).toMatchObject({ ok: true });
  });

  it('drops event_result frames whose seq has no in-flight event, without fatality', () => {
    const session = createScriptFrameSession({ mode: 'resident' });
    const handshake = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(handshake)).toMatchObject({ ok: true });
    session.expectEvent(1);
    const reply = (seq: number) =>
      serializeScriptFrame(
        { protocol: SCRIPT_PROTOCOL, type: 'event_result', seq, ok: true } as unknown as Record<string, unknown>,
        SCRIPT_PROTOCOL,
      ).trim();
    expect(session.parse(reply(1))).toMatchObject({ ok: true });
    const stale = session.parse(reply(1));
    expect(stale.ok).toBe(false);
    if (!stale.ok) {
      expect(stale.fatal).toBe(false);
      expect(stale.error.message).toBe(
        'dropping "event_result" frame with seq 1: no matching in-flight event',
      );
    }
    const unknown = session.parse(reply(2));
    expect(unknown.ok).toBe(false);
    if (!unknown.ok) {
      expect(unknown.fatal).toBe(false);
    }
  });

  it('keeps one-shot mode free of resident sequencing rules', () => {
    const session = createScriptFrameSession({ mode: 'one-shot' });
    const complete = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'complete', summary: 'done' } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(complete)).toMatchObject({ ok: true });
  });

  it('accepts event_result with a registered seq and consumes the registration', () => {
    const session = createScriptFrameSession({ mode: 'resident' });
    const handshake = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 1000 } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(handshake)).toMatchObject({ ok: true });
    session.expectEvent(7);
    const late = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'event_result', seq: 7, ok: false, error: { code: 'x', message: 'y' } } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(late)).toMatchObject({ ok: true });
    expect(session.parse(late)).toMatchObject({ ok: false, fatal: false });
  });

  it('drops heartbeat frames arriving before ready without killing the reader', () => {
    const session = createScriptFrameSession({ mode: 'resident' });
    const early = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'heartbeat', memoryBytes: 1024 } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(early)).toMatchObject({ ok: false, fatal: false });
    expect(session.peerProtocol).toBeNull();
  });

  it('rejects host calls before ready as fatal (spec §ready: first frame)', () => {
    const session = createScriptFrameSession({ mode: 'resident' });
    const call = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'call', id: 'c1', method: 'settings.read' } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(call)).toMatchObject({ ok: false, fatal: true });
  });

  it('drops duplicate ready frames non-fatally', () => {
    const session = createScriptFrameSession({ mode: 'resident' });
    const readyLine = serializeScriptFrame(
      { protocol: SCRIPT_PROTOCOL, type: 'ready', lifecycle: 'resident', heartbeatIntervalMs: 15000 } as unknown as Record<string, unknown>,
      SCRIPT_PROTOCOL,
    ).trim();
    expect(session.parse(readyLine)).toMatchObject({ ok: true });
    expect(session.parse(readyLine)).toMatchObject({ ok: false, fatal: false });
  });
});

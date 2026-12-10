const TERMINAL_EVENTS = [
  'response.completed', 'response.done', 'response.failed', 'response.incomplete', 'response.cancelled', 'error',
];

const REPLAY_REPLY = Buffer.from(JSON.stringify({
  type: 'error',
  status: 400,
  error: {
    type: 'invalid_request_error',
    code: 'previous_response_not_found',
    message: 'Replay the full input without previous_response_id.',
    param: 'previous_response_id',
  },
}));

function isResponseCreate(value: unknown): value is Record<string, unknown> {
  return !!value && typeof value === 'object' && 'type' in value && value.type === 'response.create';
}

export function createCodexWebSocketInputReplay() {
  let active = false;
  let awaitingFullInput = false;
  let rewrittenCheckpoint = false;
  let pendingCheckpointRewrite: boolean | undefined;
  let supportsReplay = true;

  return {
    offer(body: unknown): { restoreOriginal: boolean } | undefined {
      if (supportsReplay && !active && !awaitingFullInput && isResponseCreate(body)
        && body.generate !== false && body.stream_id == null && body.conversation == null
        && typeof body.previous_response_id === 'string' && body.previous_response_id.length > 0
        && Array.isArray(body.input)) {
        return { restoreOriginal: rewrittenCheckpoint };
      }
    },
    requestReplay(): { reply: Buffer } {
      awaitingFullInput = true;
      return { reply: REPLAY_REPLY };
    },
    forwarded(body: unknown, transformedByPlugin: boolean): void {
      if (!isResponseCreate(body)) return;
      if (active || body.stream_id != null) supportsReplay = false;
      active = true;
      if (body.generate !== false && body.previous_response_id == null && body.conversation == null) {
        pendingCheckpointRewrite = transformedByPlugin && (awaitingFullInput || rewrittenCheckpoint);
        awaitingFullInput = false;
      }
    },
    observe(message: Buffer): void {
      if (!active || !supportsReplay || !TERMINAL_EVENTS.some(event => message.includes(`"${event}"`))) return;
      try {
        const event = JSON.parse(message.toString('utf8'));
        if (!TERMINAL_EVENTS.includes(event?.type)) return;
        active = false;
        if (pendingCheckpointRewrite !== undefined && typeof event.response?.id === 'string') {
          const completed = event.type === 'response.completed' || event.type === 'response.done';
          if (completed || (pendingCheckpointRewrite && event.type === 'response.incomplete')) {
            rewrittenCheckpoint = pendingCheckpointRewrite;
          }
        }
        pendingCheckpointRewrite = undefined;
      } catch { }
    },
  };
}

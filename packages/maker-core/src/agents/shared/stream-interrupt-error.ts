export const UPSTREAM_STREAM_INTERRUPTED_REASON = 'upstream-stream-interrupted';

const STREAM_INTERRUPTED_RE =
  /Response API in-stream error|^\s*(?:stream disconnected before completion:\s*stream closed before response\.completed|The request failed during streaming\.?)\s*$/i;

export function isStreamInterruptedErrorMessage(message: string): boolean {
  return STREAM_INTERRUPTED_RE.test(message);
}

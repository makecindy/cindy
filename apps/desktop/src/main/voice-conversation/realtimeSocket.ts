import WebSocket from 'ws';
import { createOutboundHttpAgent } from '../maker-host/outbound-fetch.desktop.js';
import { OPENAI_LIVE_MAX_FRAME_BYTES, OPENAI_LIVE_TIMEOUT_MS } from './openaiLive.js';
import type { RealtimeConnection } from './realtimeModels.js';

export async function connectRealtimeSocket(
  binding: RealtimeConnection,
  assertCurrent: () => void,
) {
  const agent = await createOutboundHttpAgent(binding.url);
  assertCurrent();
  return new WebSocket(binding.url, {
    agent,
    headers: binding.headers,
    followRedirects: false,
    maxPayload: binding.protocol === 'openai-live' ? OPENAI_LIVE_MAX_FRAME_BYTES : 2 * 1024 * 1024,
    handshakeTimeout: binding.protocol === 'openai-live' ? OPENAI_LIVE_TIMEOUT_MS : 15_000,
  });
}

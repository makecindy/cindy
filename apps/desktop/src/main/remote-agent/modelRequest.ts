import { promisify } from 'node:util';
import { gunzip, gzip } from 'node:zlib';

import {
  REMOTE_AGENT_MODEL_REQUEST_MAX_BYTES,
  REMOTE_AGENT_MODEL_REQUEST_MAX_ENCODED_BYTES,
  type RemoteAgentEngineKind,
  type RemoteAgentModelRequestBody,
} from '@cindy/device-link';

import type {
  RemoteModelRequestAgentKind,
  RemoteModelRequestEnvelope,
  RemoteModelRequestFailureAction,
  RemoteModelRequestTurn,
  RemoteModelRequestVerdict,
} from '../../shared/remoteModelRequest.js';

const gzipAsync = promisify(gzip);
const gunzipAsync = promisify(gunzip);

export interface RemoteModelRequestChannel {
  trust: 'owner' | 'guest';
  guestDeliveryAllowed(): boolean;
  isCurrent(): boolean;
  turn(): RemoteModelRequestTurn | null;
  lapsedFailureAction(): RemoteModelRequestFailureAction | null;
  exchange(envelope: RemoteModelRequestEnvelope, signal: AbortSignal): Promise<unknown>;
}

export interface RemoteModelRequestHostPort {
  bind(hostSessionId: string, channel: RemoteModelRequestChannel): { release(): void };
  supportsRoute(route: {
    hostSessionId: string;
    kind: RemoteAgentEngineKind;
    providerId: string | null;
    model: string;
  }): boolean;
  guestAllowed?(input: { controller: string; sessionId?: string; relayed: boolean }): boolean;
}

export type RemoteModelRequestUnsupportedReason = 'peer-too-old' | 'not-permitted' | 'route';

export interface RemoteModelRequestSessionPort {
  failurePolicy(sessionId: string, signal?: AbortSignal, managed?: boolean):
    RemoteModelRequestFailureAction | null | Promise<RemoteModelRequestFailureAction | null>;
  run(input: {
    sessionId: string;
    providerId: string | null;
    envelope: RemoteModelRequestEnvelope;
    signal: AbortSignal;
  }): Promise<RemoteModelRequestVerdict>;
  sharedAllowed?(deviceId: string): boolean;
  onUnsupported?(sessionId: string, reason: RemoteModelRequestUnsupportedReason): void;
}

export class ModelRequestExchangeError extends Error {
  constructor(readonly code: string) {
    super(code);
    this.name = 'ModelRequestExchangeError';
  }
}

export function modelRequestAgentKind(kind: RemoteAgentEngineKind): RemoteModelRequestAgentKind {
  return kind === 'claude-code' ? 'cc' : kind;
}

export async function encodeModelRequestBody(value: Record<string, unknown>): Promise<RemoteAgentModelRequestBody> {
  const raw = Buffer.from(JSON.stringify(value), 'utf8');
  if (raw.length > REMOTE_AGENT_MODEL_REQUEST_MAX_BYTES) throw new ModelRequestExchangeError('TOO_LARGE');
  const encoded = await gzipAsync(raw, { level: 1 });
  if (encoded.length > REMOTE_AGENT_MODEL_REQUEST_MAX_ENCODED_BYTES) throw new ModelRequestExchangeError('TOO_LARGE');
  return { encoding: 'gzip-base64', bytes: raw.length, data: encoded.toString('base64') };
}

export async function decodeModelRequestBody(body: RemoteAgentModelRequestBody): Promise<Record<string, unknown>> {
  let value: unknown;
  try {
    const raw = await gunzipAsync(Buffer.from(body.data, 'base64'), { maxOutputLength: REMOTE_AGENT_MODEL_REQUEST_MAX_BYTES });
    if (raw.length === body.bytes) value = JSON.parse(raw.toString('utf8'));
  } catch {
    throw new ModelRequestExchangeError('INVALID_BODY');
  }
  if (!value || typeof value !== 'object' || Array.isArray(value)) throw new ModelRequestExchangeError('INVALID_BODY');
  return value as Record<string, unknown>;
}

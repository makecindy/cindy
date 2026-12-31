import type { RequestTransformCtx, RequestTransform, RecoveryRule as ModelRecoveryRule } from '@cindy/model-compat';
export type { RequestTransformCtx, RequestTransform } from '@cindy/model-compat';

export interface RecoveryRule extends ModelRecoveryRule {
  statusCodes?: readonly number[];
  boundedErrorBody?: true;
  followUpRule?: Omit<RecoveryRule, 'followUpRule'>;
  strip: (body: Buffer, decodedErrorText?: string) => Buffer | null;
}

import type { Buffer } from "node:buffer";
import type { ServerResponse } from "node:http";
import type { Transform } from "node:stream";

import type { OutboundProxyResolver } from "./outbound-proxy.js";
import type { OversizedBody } from './oversized-attachments.js';
import type { ImageRouteInfo, InlineImagePreprocessor, RequestSizeResult, WireFormat } from './request-size-control.js';
import type { RequestSizeError } from './request-size-errors.js';

export type OversizedRequestRecovery = (ctx: RequestTransformCtx) =>
  ((body: OversizedBody, targetBytes: number) => Promise<Buffer | null>) | null;

export interface OversizedRequestCompactor {
  (
    body: unknown,
    ctx: RequestTransformCtx,
    targetBytes: number,
  ): unknown | null | Promise<unknown | null>;
}

export interface RequestSizeController {
  enabled?: () => boolean;
  format?: (ctx: RequestTransformCtx, body: unknown) => WireFormat | null;
  route?: (ctx: RequestTransformCtx, body: unknown) => ImageRouteInfo;
  preprocessor?: InlineImagePreprocessor;
  retry?: (body: Buffer, error: RequestSizeError, ctx: RequestTransformCtx, signal: AbortSignal) => Promise<Buffer | null>;
  control: (body: Buffer, format: WireFormat, policy: {
    route: ImageRouteInfo;
    signal: AbortSignal;
    reason?: string;
    context?: RequestTransformCtx & { propagateControlErrors?: boolean };
    singleImageMaxBytes?: number;
    triggerBytes?: number;
    targetBytes?: number;
    triggerImages?: number;
    targetImages?: number;
    allowRemoval?: boolean;
  }) => Promise<RequestSizeResult | null>;
}

export type LocalRequestHandler = (args: {
  rawBody: Buffer;
  parsedBody: unknown;
  ctx: RequestTransformCtx;
  res: ServerResponse;
}) => Promise<void>;

export interface RoutingDecision {
  compatibilityProfiles?: readonly string[];
  upstreamOverride?: string;
  pathOverride?: string;
  headerOverride?: Record<string, string>;
  headerDelete?: string[];
  localHandler?: LocalRequestHandler;
  dispatchGenerationValid?: () => boolean;
  forwardLifecycle?: ForwardLifecycleObserver;
  transformRequestBody?: (
    body: Buffer,
    ctx: RequestTransformCtx,
  ) => { body: Buffer; contentType?: string } | Promise<{ body: Buffer; contentType?: string }>;
}

export type RoutingTransform = (
  body: unknown,
  ctx: RequestTransformCtx,
) => RoutingDecision | null | Promise<RoutingDecision | null>;

export type ForwardLifecycleFailure =
  | 'client-aborted'
  | 'request-error'
  | 'request-timeout'
  | 'response-error'
  | 'response-aborted'
  | 'response-closed'
  | 'retry-rejected'
  | 'retry-error';

export interface ForwardLifecycleObserver {
  onStart?(): void;
  onComplete?(status: number): void;
  onFailure?(failure: ForwardLifecycleFailure, status?: number): void;
}

export interface ResponseObserverCtx {
  readonly reqId: number;
  readonly method: string;
  readonly url: string;
  readonly upstreamBase: string;
  readonly status: number;
  readonly requestHeaders: Readonly<Record<string, string>>;
  readonly outboundHeaders?: Readonly<Record<string, string>>;
  readonly responseHeaders: Readonly<Record<string, string>>;
  readonly requestBody: Buffer;
  readonly requestMeta?: { readonly model?: string; readonly requestServiceTier?: string };
}

export interface ResponseObserverSink {
  onData?: (chunk: Buffer) => void;
  onEnd?: () => void;
  onError?: (err: Error) => void;
}

export type ResponseObserver = (
  ctx: ResponseObserverCtx,
) => ResponseObserverSink | null | undefined | void;

export type ResponseTransform = (ctx: ResponseObserverCtx) => Transform | null | undefined;

export interface ProxyLogger {
  debug?: (msg: string, ctx?: Record<string, unknown>) => void;
  info?: (msg: string, ctx?: Record<string, unknown>) => void;
  warn?: (msg: string, ctx?: Record<string, unknown>) => void;
  error?: (msg: string, ctx?: Record<string, unknown>) => void;
  isDebugEnabled?: () => boolean;
}

export interface InboundAdmissionCtx {
  method: string;
  url: string;
  authority?: string;
  authorizationCount?: number;
  apiKeyCount?: number;
  connection?: string;
  headers: Record<string, string>;
}

export interface InboundRejection {
  status: 401 | 403;
  code: string;
  message: string;
}

export interface OutboundDeltaContext {
  readonly request: RequestTransformCtx;
  readonly route: RoutingDecision | null;
  readonly upstreamBase: string;
  readonly headers: Readonly<Record<string, string>>;
}

export interface ManagedDeltaContext {
  readonly providerId?: string;
  readonly gateway: string;
  readonly endpoint: string;
  readonly credential: string;
  readonly identity: string;
}

type WebSocketTransformCtx = Pick<RequestTransformCtx, 'url' | 'headers' | 'upstreamBase'>;

export interface ProxyOptions {
  isRequestDeltaEnabled?: () => boolean;
  resolveDeltaContext?: (ctx: OutboundDeltaContext) => ManagedDeltaContext | null;
  upstream: string | null | undefined | (() => string | null | undefined);
  transformRequest?: RequestTransform[];
  authorizeInbound?: (ctx: InboundAdmissionCtx) => InboundRejection | null;
  anthropicRequestErrors?: boolean;
  requestGuard?: (ctx: RequestTransformCtx) => {
    transformBody: (body: Buffer, ctx?: RequestTransformCtx) => Buffer;
    response: (headers: Readonly<Record<string, number | string | string[] | undefined>>) => Transform;
  } | null;
  webSocketTransforms?: (ctx: WebSocketTransformCtx) => {
    outbound: Transform;
    inbound: Transform;
  };

  bypassRequestTransforms?: (body: unknown, ctx: RequestTransformCtx) => boolean;
  routeOpaqueRequestBody?: (ctx: RequestTransformCtx) => boolean;
  routingTransform?: RoutingTransform;
  revalidateBeforeDispatch?: (
    decision: RoutingDecision | null,
    ctx?: RequestTransformCtx,
  ) => RoutingDecision | null;
  responseObserver?: ResponseObserver;
  localResponseObserver?: ResponseObserver;
  transformResponse?: ResponseTransform;
  rewriteErrorResponse?: (ctx: ResponseObserverCtx) => ((body: Buffer) => Buffer | null) | null;
  logger?: ProxyLogger;
  recoveryRules?: RecoveryRule[];
  host?: string;
  maxRequestBodyBytes?: number;
  attestLocalRequestBodyLimit?: (
    request: Pick<RequestTransformCtx, 'method' | 'url' | 'headers'>,
    limit: { observedBytes: number; limitBytes: number; measurement: 'exact' | 'lower-bound' },
  ) => string | undefined;
  oversizedRequestRecovery?: OversizedRequestRecovery;
  oversizedRequestCompactor?: OversizedRequestCompactor;
  requestSizeController?: RequestSizeController;
  requestSizeRetry?: (body: Buffer, error: RequestSizeError, signal: AbortSignal) => Promise<Buffer | null>;
  oversizedRequestIngressBytes?: number;
  resolveOutboundProxy?: OutboundProxyResolver;
  resolveWebSocketUpstream?: (ctx: {
    readonly url: string;
    readonly headers: Readonly<Record<string, string>>;
  }) => string | null;
  prepareWebSocketRequest?: (ctx: WebSocketTransformCtx) => Promise<{
    headers: Record<string, string>;
    signal: AbortSignal;
    authorize?: () => boolean;
    onUpgradeFailure?: (status: number, body: string) => Promise<void>;
    transforms?: () => { outbound: Transform; inbound: Transform };
  }>;
  retryProvenWebSocketUpgrades?: boolean;
  debugDumpRequestBody?: boolean;
}

export interface ProxyHandle {
  readonly url: string;
  disconnectWebSocketsForThread?(threadId: string): number;
  forgetWebSocketStateForThread?(threadId: string): number;
  hasProvenWebSocketForThread?(threadId: string): boolean;
  dispose(): Promise<void>;
}

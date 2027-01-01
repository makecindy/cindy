import type { Buffer } from "node:buffer";

export interface RequestTransformCtx {
  readonly reqId: number;
  readonly method: string;
  readonly url: string;
  readonly headers: Readonly<Record<string, string>>;
  readonly upstreamBase?: string;
}



export interface RequestTransform {
  (
    body: unknown,
    ctx: RequestTransformCtx,
  ): unknown | null | Promise<unknown | null>;
  errorMode?: 'reject-request';
  onRequestSettled?: (requestId: number) => void;
}



export interface RecoveryRule {
  id: string;
  enabled: () => boolean;
  statusCodes?: readonly number[];
  boundedErrorBody?: true;
  matches: (decodedErrorBodyText: string) => boolean;
  strip: (body: Buffer) => Buffer | null;
  unrecoverableCode?: (body: Buffer) => string | null;
  onRetry?: (threadId: string, model: string, upstreamBase?: string) => void;
  useUpstreamModel?: boolean;
  threadIdHeaders?: readonly string[];
  applyOnUnmatchedRetry?: boolean;
  allowExtraRules?: boolean;
}

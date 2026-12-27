import type { CindyEvaluateToolRequest } from 'cindy-tools';

import type { CindySlotDeps } from '../../../desktop/src/main/cindy-brain/cindySlot.js';
import type { EvaluationContext } from '../../../desktop/src/main/cindy-evaluate/decisionInput.js';
import { EvaluationError } from '../../../desktop/src/main/cindy-evaluate/errors.js';
import {
  createEvaluationService,
  readEvaluationImageFile,
  type EvaluationServicePorts,
} from '../../../desktop/src/main/cindy-evaluate/evaluationServiceCore.js';
import { resolveGatewayConnectionWith } from '../../../desktop/src/main/model-access/gatewayConnectionCore.js';

export const HOST_CINDY_EVALUATE_KINDS: ReadonlySet<string> = new Set(['decisions', 'rerank', 'list_models']);

export const HOST_EVALUATION_UNSUPPORTED = {
  remote: 'Host 暂不支持调用其他设备上的决策模型；请改用 Cindy AI 或本机的模型。本次没有发出请求，也没有扣费。',
  native: 'Host 暂不支持 OpenAI 原生决策（订阅或自带 OpenAI 密钥）；请改用 Cindy AI 或其他模型。本次没有发出请求，也没有扣费。',
} as const;

export interface HostEvaluationLease {
  endpoint: string;
  credential: string;
  reportRejected(usedKey: string): void;
}

export interface HostPluginEvaluationPorts extends Pick<EvaluationServicePorts,
  'ownerGeneration' | 'listModels' | 'ownModels' | 'requestUtilityText' | 'priceQuote' | 'fetch' | 'systemOne'> {
  prepareBilling(input: Parameters<EvaluationServicePorts['prepareBilling']>[0], assertWritable: () => void):
    ReturnType<EvaluationServicePorts['prepareBilling']>;
  canUseCindyGateway(): boolean;
  gateway(): HostEvaluationLease | null;
  assertWritable(): void;
  captureWriter(): () => void;
}

export interface HostPluginEvaluation {
  callEvaluate(request: CindyEvaluateToolRequest, context: EvaluationContext): Promise<Record<string, unknown>>;
  readEvaluationImageFile(path: string): Promise<Buffer>;
}

function asEvaluationError(error: unknown): EvaluationError {
  if (error instanceof EvaluationError) return error;
  const code = (error as { code?: unknown } | null)?.code;
  return new EvaluationError(typeof code === 'string' && code ? code : 'PROFILE_HELD',
    error instanceof Error ? error.message : '本机资料当前不可写入');
}

export function createHostPluginEvaluation(ports: HostPluginEvaluationPorts): HostPluginEvaluation {
  const serviceFor = (assertWritable: () => void) => createEvaluationService({
    ...ports,
    unsupportedMessage: HOST_EVALUATION_UNSUPPORTED,
    prepareBilling: async input => {
      try {
        return await ports.prepareBilling(input, assertWritable);
      } catch (error) {
        try { assertWritable(); } catch (held) { throw asEvaluationError(held); }
        throw error;
      }
    },
    gatewayConnection: () => {
      const lease = ports.gateway();
      return resolveGatewayConnectionWith({
        canUseCindyGateway: () => ports.canUseCindyGateway(),
        baseUrl: () => lease?.endpoint ?? '',
        apiKey: () => lease?.credential ?? '',
        reportRejectedKey: apiKey => lease?.reportRejected(apiKey),
      }, 'xd');
    },
    refreshGatewayModels: async () => {},
  });
  const listing = serviceFor(() => ports.assertWritable());
  return {
    async callEvaluate(request, context) {
      if (request.action === 'list_models') return listing.callEvaluate(request, context);
      let writer: () => void;
      try {
        ports.assertWritable();
        writer = ports.captureWriter();
      } catch (error) {
        const refused = asEvaluationError(error);
        return { ok: false, errorCode: refused.code, message: refused.message, retryable: false, outcomeKnown: true };
      }
      const assertWritable = () => {
        ports.assertWritable();
        writer();
      };
      return serviceFor(assertWritable).callEvaluate(request, {
        ...context,
        assertCurrent: () => {
          context.assertCurrent();
          try { writer(); } catch (error) { throw asEvaluationError(error); }
        },
      });
    },
    readEvaluationImageFile,
  };
}

export function hostPluginEvaluationDeps(
  evaluation: HostPluginEvaluation,
  inflightLimit: (ghostId: string) => number | null,
  call: () => { isLive(): boolean; signal?: AbortSignal } | undefined,
): Required<Pick<CindySlotDeps, 'evaluate' | 'readEvaluationImage' | 'getInflightLimit'>> {
  return {
    evaluate: (request, context) => {
      const scope = call();
      const isLive = scope?.isLive ?? (() => false);
      const signal = context.signal && scope?.signal ? AbortSignal.any([context.signal, scope.signal]) : context.signal ?? scope?.signal;
      return evaluation.callEvaluate(request, {
        ...context,
        ...(signal ? { signal } : {}),
        assertCurrent: () => {
          context.assertCurrent();
          if (!isLive()) throw new EvaluationError('PAGE_UNAVAILABLE', '插件页面已不可用,本次结果已丢弃');
        },
      });
    },
    readEvaluationImage: path => evaluation.readEvaluationImageFile(path),
    getInflightLimit: ghostId => inflightLimit(ghostId),
  };
}

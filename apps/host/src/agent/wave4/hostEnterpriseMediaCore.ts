import { isByokProviderId, type MediaCapability } from '@cindy/model-providers';
import type { CindyMediaToolRequest } from 'cindy-tools';
import type { ResolveLocalMediaPathOptions } from '../../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import { MediaDownloadError, type MediaDownloadContext } from '../../../../desktop/src/main/cindy-media/mediaDownloadCore.js';
import { resolveProviderMediaModel } from '../../../../desktop/src/main/cindy-media/providerMediaRuntime.js';
import type { MediaInvocationBinding } from '../../../../desktop/src/shared/mediaInvocation.js';
import type { HostEnterpriseMedia } from '../byok-media.js';

export type HostEnterpriseMediaInvoke = (
  request: CindyMediaToolRequest,
  context: MediaDownloadContext,
  sessionId?: string,
  resolveOptions?: ResolveLocalMediaPathOptions,
) => Promise<Record<string, unknown>>;

export interface HostEnterpriseMediaGatePorts {
  invoke: HostEnterpriseMediaInvoke;
  readBinding(invocationId: string, context: MediaDownloadContext): Promise<MediaInvocationBinding | null>;
  enterprise(): HostEnterpriseMedia | null;
  unsupportedSource(providerId: string): string | null;
  unsupportedNote(capability?: MediaCapability): string | null;
  captureWriter(): () => void;
  assertWritable(): void;
}

function refuse(code: string, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, errorCode: code, message, retryable: false, outcomeKnown: true, ...extra };
}

const CHOOSE_ANOTHER = { allowedActions: ['choose_another_model', 'use_another_tool'] };

function isEnterpriseBinding(binding: MediaInvocationBinding | null): boolean {
  return binding?.executor === 'provider-http' && binding.guideProtocol !== undefined && isByokProviderId(binding.providerId);
}

export function createHostEnterpriseMediaGate(ports: HostEnterpriseMediaGatePorts) {
  const bindContext = (incoming?: MediaDownloadContext): MediaDownloadContext => {
    ports.assertWritable();
    const assertWriter = ports.captureWriter();
    const assertCurrent = () => {
      ports.assertWritable();
      assertWriter();
    };
    return {
      ...(incoming?.signal ? { signal: incoming.signal } : {}),
      ...(incoming?.approvals ? { approvals: incoming.approvals } : {}),
      assertActive: () => {
        incoming?.assertActive();
        assertCurrent();
      },
      assertProfileWritable: () => {
        incoming?.assertProfileWritable?.();
        assertCurrent();
      },
      confirm: incoming ? input => incoming.confirm(input) : async () => {
        throw new MediaDownloadError('MEDIA_DOWNLOAD_CONFIRMATION_REQUIRED',
          '该结果地址不在调用说明允许的范围内，当前调用没有可以确认的任务，本次不下载');
      },
    };
  };

  async function call(
    request: CindyMediaToolRequest,
    incoming?: MediaDownloadContext,
    sessionId?: string,
    _observeResponse?: (response: unknown) => void,
    _settlementObserver?: unknown,
    resolveOptions?: ResolveLocalMediaPathOptions,
  ): Promise<Record<string, unknown>> {
    try {
      const context = bindContext(incoming);
      const media = ports.enterprise();
      if (request.action === 'list_models' || request.action === 'prepare') {
        await media?.waitForDirectory();
        context.assertActive();
      }
      if (request.action === 'prepare') {
        const providerId = request.providerId ?? request.modelId.slice(0, Math.max(request.modelId.indexOf('/'), 0));
        const unsupported = ports.unsupportedSource(providerId);
        if (unsupported) return refuse('UNSUPPORTED_CAPABILITY', unsupported, CHOOSE_ANOTHER);
        const published = media?.findModel(request.providerId, request.modelId);
        const paused = !published && media?.paused(request.providerId, request.modelId) === true;
        if (paused && !request.sourceInvocationId) {
          return refuse('MODEL_PAUSED', '企业管理员已暂停这个型号接收新任务；暂停前提交的任务仍可按原调用查询和取回结果。请换用其他型号', CHOOSE_ANOTHER);
        }
        if (!published && !paused && isByokProviderId(providerId) && !resolveProviderMediaModel(providerId, request.modelId, request.capability)) {
          return refuse('MODEL_NOT_AVAILABLE', '这个模型不在当前账号可用的企业媒体模型中', CHOOSE_ANOTHER);
        }
        if ((published || paused) && request.sourceInvocationId !== undefined &&
            !isEnterpriseBinding(await ports.readBinding(request.sourceInvocationId, context))) {
          return refuse('INVOCATION_NOT_FOUND', '原调用不存在，或不是企业媒体模型的调用');
        }
      }
      if (request.action === 'request' || request.action === 'poll') {
        const binding = await ports.readBinding(request.invocationId, context);
        if (!binding) return refuse('INVOCATION_NOT_FOUND', '调用已过期或不存在，请重新 prepare');
        const unsupported = ports.unsupportedSource(binding.providerId);
        if (unsupported) return refuse('UNSUPPORTED_CAPABILITY', unsupported);
      }
      const result = await ports.invoke(request, context, sessionId, resolveOptions);
      if (request.action !== 'list_models' && request.action !== 'resolve_local_path') return result;
      context.assertActive();
      if (request.action === 'resolve_local_path') return result;
      const note = ports.unsupportedNote(request.capability);
      return note ? { ...result, host_note: note } : result;
    } catch (error) {
      const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code : 'INTERNAL';
      return refuse(code, error instanceof Error ? error.message : '媒体调用失败');
    }
  }

  return call;
}

export type HostEnterpriseMediaCall = ReturnType<typeof createHostEnterpriseMediaGate>;

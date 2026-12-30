import { isByokProviderId } from '@cindy/model-providers';
import type { CindyMediaToolRequest } from 'cindy-tools';
import type { ResolveLocalMediaPathOptions } from '../../../../desktop/src/main/cindy-media/invocationServiceCore.js';
import { MediaDownloadError, type MediaDownloadContext } from '../../../../desktop/src/main/cindy-media/mediaDownloadCore.js';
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
  captureWriter(): () => void;
  assertWritable(): void;
}

const HOST_SCOPE = 'Host 的 media 工具目前只提供企业管理员发布的媒体模型';

function refuse(code: string, message: string, extra: Record<string, unknown> = {}): Record<string, unknown> {
  return { ok: false, errorCode: code, message, retryable: false, outcomeKnown: true, ...extra };
}

function isEnterpriseBinding(binding: MediaInvocationBinding | null): boolean {
  return binding?.executor === 'provider-http' && binding.guideProtocol !== undefined && isByokProviderId(binding.providerId);
}

function listedModel(value: unknown): { id: string; providerId: string } | null {
  if (!value || typeof value !== 'object') return null;
  const { id, provider_id: providerId } = value as { id?: unknown; provider_id?: unknown };
  return typeof id === 'string' && typeof providerId === 'string' ? { id, providerId } : null;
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
          '该结果地址不在调用说明允许的范围内，Host 没有下载审批通道，本次不下载');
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
    if (request.action === 'import_image') {
      return refuse('UNSUPPORTED_CAPABILITY', `${HOST_SCOPE}，不支持导入本机图片`);
    }
    if (request.action === 'resolve_local_path') {
      try {
        const context = bindContext(incoming);
        const result = await ports.invoke(request, context, sessionId, resolveOptions);
        context.assertActive();
        return result;
      } catch (error) {
        const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
          ? (error as { code: string }).code : 'INTERNAL';
        return refuse(code, error instanceof Error ? error.message : '本机媒体路径解析失败');
      }
    }
    const media = ports.enterprise();
    if (!media) return refuse('UNSUPPORTED_CAPABILITY', `${HOST_SCOPE}，当前 Host 尚未加载企业媒体目录`);
    try {
      const context = bindContext(incoming);
      if (request.action === 'list_models' || request.action === 'prepare') {
        await media.waitForDirectory();
        context.assertActive();
      }
      switch (request.action) {
        case 'list_models': {
          if (!media.models(request.capability ? [request.capability] : []).length) {
            return refuse('CAPABILITY_NOT_SUPPORTED', `${HOST_SCOPE}，当前账号没有支持该能力的企业媒体模型`, {
              allowedActions: ['use_another_tool'],
            });
          }
          const result = await ports.invoke(request, context, sessionId);
          context.assertActive();
          if (result.ok !== true) return result;
          const models = Array.isArray(result.models) ? result.models.filter(item => {
            const model = listedModel(item);
            return model !== null && media.findModel(model.providerId, model.id) !== undefined;
          }) : [];
          const unavailable = Array.isArray(result.unavailable) ? result.unavailable.filter(item => {
            const modelId = item && typeof item === 'object' ? (item as { modelId?: unknown }).modelId : undefined;
            return typeof modelId === 'string' && media.findModel(undefined, modelId) !== undefined;
          }) : [];
          const { unavailable: _unavailable, unavailable_model_count: _count, guidance, ...rest } = result;
          return {
            ...rest,
            models,
            ...(unavailable.length ? { unavailable, unavailable_model_count: unavailable.length, guidance } : {}),
          };
        }
        case 'prepare': {
          const model = media.findModel(request.providerId, request.modelId);
          const paused = !model && media.paused(request.providerId, request.modelId);
          if (!model && !(paused && request.sourceInvocationId)) {
            if (paused) {
              return refuse('MODEL_PAUSED', '企业管理员已暂停这个型号接收新任务；暂停前提交的任务仍可按原调用查询和取回结果。请换用其他型号', {
                allowedActions: ['choose_another_model', 'use_another_tool'],
              });
            }
            return refuse('MODEL_NOT_AVAILABLE', `${HOST_SCOPE}，这个模型不在当前账号可用的企业媒体模型中`, {
              allowedActions: ['choose_another_model', 'use_another_tool'],
            });
          }
          if (request.sourceInvocationId !== undefined &&
              !isEnterpriseBinding(await ports.readBinding(request.sourceInvocationId, context))) {
            return refuse('INVOCATION_NOT_FOUND', '原调用不存在，或不是企业媒体模型的调用');
          }
          return await ports.invoke(request, context, sessionId);
        }
        case 'request':
        case 'poll': {
          const binding = await ports.readBinding(request.invocationId, context);
          if (!binding) return refuse('INVOCATION_NOT_FOUND', '调用已过期或不存在，请重新 prepare');
          if (!isEnterpriseBinding(binding)) {
            return refuse('UNSUPPORTED_CAPABILITY', `${HOST_SCOPE}，不执行其他来源准备的调用`);
          }
          return await ports.invoke(request, context, sessionId);
        }
      }
    } catch (error) {
      const code = error && typeof error === 'object' && typeof (error as { code?: unknown }).code === 'string'
        ? (error as { code: string }).code : 'INTERNAL';
      return refuse(code, error instanceof Error ? error.message : '企业媒体调用失败');
    }
  }

  return call;
}

export type HostEnterpriseMediaCall = ReturnType<typeof createHostEnterpriseMediaGate>;

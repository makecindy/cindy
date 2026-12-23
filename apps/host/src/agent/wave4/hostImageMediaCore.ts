import type { CindyMediaToolRequest } from 'cindy-tools';
import { MediaDownloadError, type MediaDownloadContext } from '../../../../desktop/src/main/cindy-media/mediaDownloadCore.js';

export type HostMediaInvoke = (request: CindyMediaToolRequest, context: MediaDownloadContext) => Promise<Record<string, unknown>>;
export type HostImageMediaResult = Record<string, unknown> & { ok: boolean };
export type HostImageMediaCall = (request: Record<string, unknown>) => Promise<HostImageMediaResult>;

const IMAGE_CAPABILITY = 'image.generate';
const GATEWAY_PROVIDER_ID = 'xd';
const MAX_TRACKED_INVOCATIONS = 128;
const TRACKED_INVOCATION_TTL_MS = 6 * 60 * 60 * 1_000;
const LOCAL_REFERENCE = /^(?:cindy-media|xdt-image|xdt-video|file|data):/i;
const LOCAL_PATH = /^(?:\/|~|\\\\|[A-Za-z]:[\\/])/;

function refuse(code: string, message: string): HostImageMediaResult {
  return { ok: false, errorCode: code, message, retryable: false, outcomeKnown: true };
}

function isScalarRequestBody(body: unknown): body is Record<string, string | number | boolean> {
  if (!body || typeof body !== 'object' || Array.isArray(body)) return false;
  if (Object.getPrototypeOf(body) !== Object.prototype) return false;
  return Object.values(body).every(value => {
    if (typeof value === 'number') return Number.isFinite(value);
    if (typeof value === 'boolean') return true;
    if (typeof value !== 'string') return false;
    const trimmed = value.trim();
    return !LOCAL_REFERENCE.test(trimmed) && !LOCAL_PATH.test(trimmed);
  });
}

export function createHostImageMediaGate(ports: {
  invoke: HostMediaInvoke;
  captureWriter(): () => void;
  now?: () => number;
}) {
  const now = ports.now ?? Date.now;
  const prepared = new Map<string, number>();

  const prune = () => {
    const cutoff = now() - TRACKED_INVOCATION_TTL_MS;
    for (const [id, at] of prepared) if (at < cutoff) prepared.delete(id);
    while (prepared.size > MAX_TRACKED_INVOCATIONS) prepared.delete(prepared.keys().next().value as string);
  };
  const isTracked = (id: unknown): id is string => {
    prune();
    return typeof id === 'string' && prepared.has(id);
  };

  async function call(request: Record<string, unknown>, assertWritable: () => void): Promise<HostImageMediaResult> {
    assertWritable();
    const assertWriter = ports.captureWriter();
    const assertCurrent = () => {
      assertWritable();
      assertWriter();
    };
    const context: MediaDownloadContext = {
      assertActive: assertCurrent,
      assertProfileWritable: assertCurrent,
      confirm: async () => {
        throw new MediaDownloadError('MEDIA_DOWNLOAD_CONFIRMATION_REQUIRED', '本次下载需要用户确认，Host 图片生成没有审批通道');
      },
    };
    const invoke = async (next: CindyMediaToolRequest): Promise<HostImageMediaResult> => {
      assertCurrent();
      const result = await ports.invoke(next, context);
      assertCurrent();
      return { ...result, ok: result.ok === true };
    };
    switch (request.action) {
      case 'list_models': {
        if (request.capability !== IMAGE_CAPABILITY) {
          return refuse('UNSUPPORTED_CAPABILITY', 'Host 仅支持伙伴头像所需的图片生成');
        }
        const result = await invoke({ action: 'list_models', capability: IMAGE_CAPABILITY });
        if (!result.ok || !Array.isArray(result.models)) return result;
        const models = result.models.filter(model =>
          !!model && typeof model === 'object' && (model as { provider_id?: unknown }).provider_id === GATEWAY_PROVIDER_ID);
        return { ...result, models };
      }
      case 'prepare': {
        if (request.capability !== IMAGE_CAPABILITY || request.providerId !== GATEWAY_PROVIDER_ID
          || typeof request.modelId !== 'string' || !request.modelId
          || request.sourceAgent !== undefined || request.sourceInvocationId !== undefined
          || (request.guideSource !== undefined && request.guideSource !== 'official' && request.guideSource !== 'auto')) {
          return refuse('UNSUPPORTED_CAPABILITY', 'Host 仅支持 Cindy AI 的图片生成模型');
        }
        const result = await invoke({
          action: 'prepare',
          capability: IMAGE_CAPABILITY,
          providerId: GATEWAY_PROVIDER_ID,
          modelId: request.modelId,
          ...(request.guideSource ? { guideSource: request.guideSource as 'official' | 'auto' } : {}),
        });
        if (result.ok && typeof result.invocation_id === 'string') {
          prepared.delete(result.invocation_id);
          prepared.set(result.invocation_id, now());
          prune();
        }
        return result;
      }
      case 'request': {
        if (!isTracked(request.invocationId)) {
          return refuse('INVOCATION_NOT_FOUND', '该调用不是由 Host 图片生成准备的');
        }
        if (!isScalarRequestBody(request.body)) {
          return refuse('UNSUPPORTED_CAPABILITY', 'Host 图片生成不读取本机媒体或嵌套参数');
        }
        return invoke({ action: 'request', invocationId: request.invocationId, body: { ...request.body } });
      }
      case 'poll': {
        if (!isTracked(request.invocationId)) {
          return refuse('INVOCATION_NOT_FOUND', '该调用不是由 Host 图片生成准备的');
        }
        return invoke({ action: 'poll', invocationId: request.invocationId });
      }
      default:
        return refuse('UNSUPPORTED_CAPABILITY', 'Host 仅支持伙伴头像所需的图片生成');
    }
  }

  return {
    bind(assertWritable: () => void): HostImageMediaCall {
      return request => call(request, assertWritable);
    },
  };
}

export type HostImageMediaGate = ReturnType<typeof createHostImageMediaGate>;

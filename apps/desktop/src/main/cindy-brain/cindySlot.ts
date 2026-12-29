import { isStrictBase64Chars, parseBase64DataUrl } from '@cindy/maker-shared';
import type { DecisionModelExecution } from '../../shared/decisionModels.js';
import type { PluginMediaRequestContext } from '../model-access/pluginMediaRequest.js';
import { EvaluationError } from '../cindy-evaluate/errors.js';
import type { EvaluationContext } from '../cindy-evaluate/service.js';
import type { CindyEvaluateToolRequest } from 'cindy-tools';

import { createHash, randomUUID } from 'node:crypto';
import { acquireGhostDepositLock } from './ghostDepositQuota.js';
import { PluginLifecycleInvalidated } from './pluginRetirement.js';

import {
  GHOST_CINDY_DEPOSIT_BURST,
  GHOST_CINDY_DEPOSIT_MAX_BYTES,
  GHOST_CINDY_DEPOSIT_QUOTA_BYTES,
  GHOST_CINDY_DEPOSIT_REFILL_MS,
  GHOST_CINDY_EMBED_INPUT_TYPES,
  GHOST_CINDY_EMBED_MAX_CHARS_PER_TEXT,
  GHOST_CINDY_EMBED_MAX_TEXTS,
  GHOST_CINDY_EMBED_MAX_TOTAL_CHARS,
  GHOST_CINDY_EMBED_TIMEOUT_MS,
  GHOST_CINDY_JOB_TTL_MS,
  GHOST_CINDY_MAX_ASYNC_JOBS,
  GHOST_CINDY_SEARCH_DEFAULT_RESULTS,
  GHOST_CINDY_SEARCH_MAX_QUERY_CHARS,
  GHOST_CINDY_SEARCH_MAX_RESULTS,
  GHOST_IMAGE_ASPECT_RATIOS,
  GHOST_MODEL_TIERS,
  GHOST_ONESHOT_TEXT_MAX_PROMPT_CHARS,
  GHOST_ONESHOT_TEXT_TIMEOUT_MS,
  GHOST_VIDEO_MAX_DURATION_SECONDS,
  GHOST_VIDEO_MAX_FPS,
  GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE,
  GHOST_VIDEO_RATIOS,
  GHOST_VIDEO_REF_MODE_DEFAULT,
  GHOST_VIDEO_REF_MODES,
  GHOST_VIDEO_RESOLUTIONS,
  type GhostCindyEmbedInputType,
  type GhostDirectMediaResponse,
  type GhostImageAspectRatio,
  type GhostModelTier,
  type GhostPipeModelResult,
  type GhostVideoRatio,
  type GhostVideoRefMode,
  type GhostVideoResolution,
  type GhostVideoResultParams,
  type InstalledGhost,
  ghostCindyModelActionApproved,
} from '../../shared/ghost.js';
import type { CindyProxySearchService } from '../mcp-integrations/cindyProxySearch.js';
import type { LegacyMediaKind, LegacyMediaResult } from '../cindy-media/legacyMediaInvocation.js';
import { isLibraryBlobRelPath, isLibrarySidecarRelPath } from './librarySlot.js';
import { assertLibraryEditImageSource } from './imageChannelRegistry.js';
import type { OneshotRoute } from '../utility-model/textOneshotPinOptions.js';
import type { AgentKind } from '@cindy/model-providers';

export interface CindyMediaConfig {
  models: ReadonlyArray<{ id: string; label: string; providerId?: string }>;
  defaults: { standard: string; draft: string; best: string } | null;
}

export interface CindyVideoParams {
  ratio?: GhostVideoRatio;
  resolution?: GhostVideoResolution;
  duration?: number;
  fps?: number;
  audio?: boolean;
}

export interface CindyVideoCapabilities {
  durations: readonly number[];
  resolutions: readonly string[];
  ratios: readonly string[];
  fps: readonly number[];
  maxImagesByRefMode?: Readonly<Partial<Record<GhostVideoRefMode, number>>>;
  supportsAudio?: boolean;
}

export interface CindyImageCapabilities {
  maxEditImages?: number;
}

export interface CindySlotDeps {
  evaluate?(request: CindyEvaluateToolRequest, context: EvaluationContext): Promise<Record<string, unknown>>;
  readEvaluationImage?(path: string): Promise<Buffer>;
  getGhost(id: string): InstalledGhost | null;
  getOwnerScopeKey(): string;
  isOwnerBoundaryPending(): boolean;
  dispatchMediaRequest?(request: unknown, context: PluginMediaRequestContext): Promise<GhostDirectMediaResponse | { ok: false; errorCode: string; message: string }>;
  invokeMedia(params: {
    kind: LegacyMediaKind;
    prompt: string;
    model: string;
    providerId?: string;
    imagePaths: string[];
    imageRefs: string[];
    aspectRatio?: GhostImageAspectRatio;
    refMode?: GhostVideoRefMode;
    sessionId?: string;
    assertCurrent(): void;
  } & CindyVideoParams): Promise<LegacyMediaResult>;
  imageCapabilities?(model: string, providerId?: string): CindyImageCapabilities | null;
  videoCapabilities?(model: string, providerId?: string): CindyVideoCapabilities | null;
  resolveOwnedMedia(ghostId: string, hash: string, ownerScopeKey: string): Promise<{ absPath: string; url: string } | null>;
  getOneshotModelSelection?(
    ghostId: string,
  ): { providerId?: string; agentKind: AgentKind; model: string } | null;
  getImageConfig(action?: 'generate' | 'edit'): CindyMediaConfig;
  getVideoConfig(action?: 'generate' | 'edit'): CindyMediaConfig;
  getEmbedConfig?(): CindyMediaConfig;
  embedText?(params: {
    texts: string[];
    model: string;
    inputType?: 'query' | 'document';
    dimensions?: number;
    timeoutMs?: number;
  }): Promise<{ embeddings: number[][]; modelUsed: string }>;
  embedDocuments?(params: {
    documents: string[][];
    model: string;
    inputType?: 'query' | 'document';
    dimensions?: number;
    timeoutMs?: number;
  }): Promise<{ embeddings: number[][][]; modelUsed: string }>;
  getInflightLimit?(ghostId: string): number | null;
  saveGhostMedia(params: {
    ghostId: string;
    media: LegacyMediaResult;
    ownerScopeKey: string;
    label?: string;
    callId?: string;
  }): Promise<{ url: string; hash: string; ext: string }>;
  sniffDepositMime?(buffer: Uint8Array): string | null;
  depositMedia?(params: {
    ghostId: string;
    buffer: Uint8Array;
    mimeType: string;
    label?: string;
  }): Promise<{ url: string; hash: string; ext: string; bytes: number; deduplicated: boolean }>;
  depositUsageBytes?(ghostId: string): Promise<number>;
  releaseDeposit?(params: { ghostId: string; hash: string }): Promise<boolean>;
  searchWeb?: CindyProxySearchService['search'];
  isModelAccessReady?(): boolean;
  isModelAccessTransientlyUnavailable?(): boolean;
  accountText?(
    ghostId: string,
    input: Record<string, unknown>,
    current: () => boolean,
    signal?: AbortSignal,
    onDispatching?: (active: boolean) => void,
  ): Promise<import('../../shared/ghost.js').AccountTextReceipt>;
  oneshotText?(params: {
    prompt: string;
    maxTokens?: number;
    timeoutMs: number;
    signal?: AbortSignal;
    route?: OneshotRoute;
  }): Promise<
    | { ok: true; text: string; model?: string }
    | {
        ok: false;
        reason: 'no_candidate' | 'timeout' | 'failed';
        message: string;
        providerId?: string;
      }
  >;
  resolveOneshotModel?(modelId: string): { providerId: string; agentKind: AgentKind; model: string } | null;
  getPendingCallSignal?(ghostId: string, callId: string): AbortSignal | null;
  holdPipeCall?(ghostId: string, callId: string, budgetMs: number): void;
  releasePipeCall?(ghostId: string, callId: string): void;
  claimPipeCall?(
    ghostId: string,
    callId: string,
    callerTool: string,
    binding: string,
    requestKey: string,
  ): boolean;
  settlePipeCallClaim?(
    ghostId: string,
    callId: string,
    callerTool: string,
    binding: string,
    requestKey: string,
    allowRetry: boolean,
  ): boolean;
  videoExpectedSeconds?(model: string): number | null;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

type GhostEvaluationModelRow = Partial<DecisionModelExecution> & {
  id: string;
  provider_id: string;
  name: string;
  source?: 'cindy' | 'own' | 'remote';
  subscription?: boolean;
  agent_device_id?: string;
  device_name?: string;
  shared?: boolean;
};

const MAX_PROMPT_LEN = 4000;

const MAX_EDIT_SOURCES = 4;

const MAX_VIDEO_SOURCES = GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE.first_and_last_frame;

const MAX_CALL_ID_LEN = 128;

const MAX_EMBED_DIMENSIONS = 4096;

function supportsContextualEmbedding(model: string): boolean {
  return /(^|\/)voyage-context-/.test(model);
}

function embeddingErrorCode(err: unknown): string {
  const code = (err as { code?: unknown } | null)?.code;
  if (typeof code !== 'string') return 'INTERNAL';
  switch (code) {
    case 'INVALID_MODEL':
      return 'INVALID_PARAMS';
    case 'RATE_LIMITED':
      return 'RATE_LIMITED';
    case 'TIMEOUT':
      return 'TIMEOUT';
    case 'AUTH_FAILED':
    case 'DISABLED':
      return 'NO_CANDIDATE';
    default:
      return 'INTERNAL';
  }
}

function upstreamModelMeta(alias: string, modelUsed: string | undefined): { upstreamModel?: string } {
  if (!modelUsed || modelUsed === alias) return {};
  return { upstreamModel: modelUsed };
}

const DEFAULT_VIDEO_EXPECTED_SECONDS = 120;

const MAX_JOB_ID_LEN = 64;

const MAX_DEPOSIT_LABEL_LEN = 200;

const MAX_DEPOSIT_B64_CHARS = (GHOST_CINDY_DEPOSIT_MAX_BYTES * 4) / 3 + 8;

const BASE64_RE = /^[A-Za-z0-9+/=\r\n]*$/;

const MAX_SETTLED_JOBS_PER_GHOST = 16;

interface CindyAsyncJob {
  ghostId: string;
  verb: string;
  startedAt: number;
  status: 'running' | 'done' | 'failed';
  result?: {
    url: string;
    hash: string;
    ext: string;
    model: string;
    modelLabel: string;
    videoParams?: GhostVideoResultParams;
  };
  error?: string;
  doneAt?: number;
}

interface CindyKindInfo {
  category: 'image' | 'video';
  action: 'generate' | 'edit';
  usesSources: boolean;
  maxSources: number;
  verb: string;
}

const KIND_INFO: Record<string, CindyKindInfo> = {
  gen_image: { category: 'image', action: 'generate', usesSources: false, maxSources: 0, verb: '出图' },
  edit_image: { category: 'image', action: 'edit', usesSources: true, maxSources: MAX_EDIT_SOURCES, verb: '改图' },
  gen_video: { category: 'video', action: 'generate', usesSources: false, maxSources: 0, verb: '生成视频' },
  edit_video: { category: 'video', action: 'edit', usesSources: true, maxSources: MAX_VIDEO_SOURCES, verb: '图生视频' },
};

const CATEGORY_LABEL: Record<CindyKindInfo['category'], string> = { image: '图像', video: '视频' };

const MODEL_ACCESS_TRANSIENT_MESSAGE =
  'Cindy 模型服务正在准备凭证(账号切换、登录后下发或同步暂时失败),这是主机侧临时状态,' +
  '不是本插件的问题;请如实告知用户稍后再试,不要频繁重试。';

const HASH_RE = /^[0-9a-f]{64}$/;

function isPositiveIntWithin(value: unknown, max: number): value is number {
  return typeof value === 'number' && Number.isInteger(value) && value >= 1 && value <= max;
}

function describeUnsupportedVideoParams(
  params: CindyVideoParams,
  caps: CindyVideoCapabilities,
): string | null {
  if (params.ratio !== undefined && !caps.ratios.includes(params.ratio)) {
    return `画幅 ${params.ratio}(可用:${caps.ratios.join(' / ')})`;
  }
  if (params.resolution !== undefined && !caps.resolutions.includes(params.resolution)) {
    return `分辨率 ${params.resolution}(可用:${caps.resolutions.join(' / ')})`;
  }
  if (params.duration !== undefined && !caps.durations.includes(params.duration)) {
    return `时长 ${params.duration}s(可用:${caps.durations.join(' / ')} 秒)`;
  }
  if (params.fps !== undefined && !caps.fps.includes(params.fps)) {
    return `帧率 ${params.fps}fps(可用:${caps.fps.join(' / ')})`;
  }
  if (params.audio !== undefined && caps.supportsAudio === false) {
    return '指定是否出声(该型号没有音频开关,不传这项即按它自己的默认出片)';
  }
  return null;
}

export function stripJsonFences(text: string): string {
  const trimmed = text.trim();
  const m = /^```[a-zA-Z]*\r?\n([\s\S]*?)\r?\n?```$/.exec(trimmed);
  return m ? m[1].trim() : trimmed;
}

export class GhostCindySlot {
  private readonly inflight = new Map<string, number>();
  private readonly accountTextInflight = new Map<string, number>();
  private readonly accountTextDispatching = new Map<string, number>();
  private readonly mediaOps = new Map<string, number>();
  private readonly jobs = new Map<string, CindyAsyncJob>();
  private readonly depositBuckets = new Map<string, { tokens: number; at: number }>();

  constructor(private readonly deps: CindySlotDeps) {}

  private isModelAccessTransient(): boolean {
    if (this.deps.isOwnerBoundaryPending()) return true;
    return (
      this.deps.isModelAccessReady?.() === false &&
      this.deps.isModelAccessTransientlyUnavailable?.() === true
    );
  }

  private wasModelAccessTransient(atStart: boolean): boolean {
    return atStart || this.isModelAccessTransient();
  }

  private async handleDirectMediaRequest(ghostId: string, payload: unknown, sessionId?: string): Promise<GhostPipeModelResult> {
    const ghost = this.deps.getGhost(ghostId);
    const owner = this.deps.getOwnerScopeKey();
    const isCurrent = () => {
      const current = this.deps.getGhost(ghostId);
      return !this.deps.isOwnerBoundaryPending() && this.deps.getOwnerScopeKey() === owner
        && current?.instanceKey === ghost?.instanceKey && current?.dir === ghost?.dir
        && ghostCindyModelActionApproved(current, 'media_request');
    };
    const forbidden = { ok: false as const, errorCode: 'PERMISSION_DENIED', message: '插件或账号未获准直接调用 Cindy AI 媒体能力' };
    if (!isCurrent()) return forbidden;
    if (!this.deps.dispatchMediaRequest) return { ok: false, errorCode: 'UNAVAILABLE', message: '宿主不支持媒体直调' };

    const count = this.inflight.get(ghostId) ?? 0;
    const limit = this.deps.getInflightLimit?.(ghostId) ?? null;
    if (limit !== null && count >= limit) {
      return { ok: false, errorCode: 'BUSY', message: '同时进行的代办已达上限' };
    }
    this.inflight.set(ghostId, count + 1);
    try {
      const result = await this.deps.dispatchMediaRequest(payload, {
        owner, instance: ghost?.instanceKey ?? ghostId, sessionId, isCurrent,
        resolveAudio: async hash => {
          const media = await this.deps.resolveOwnedMedia(ghostId, hash, owner);
          return isCurrent() ? media?.absPath : undefined;
        },
      });
      return isCurrent() ? result : forbidden;
    } catch {
      return isCurrent()
        ? { ok: false, errorCode: 'INTERNAL', message: '媒体请求未完成' }
        : forbidden;
    } finally {
      const remaining = (this.inflight.get(ghostId) ?? 1) - 1;
      if (remaining > 0) this.inflight.set(ghostId, remaining);
      else this.inflight.delete(ghostId);
    }
  }

  async handleModelRequest(ghostId: string, payload: unknown, sessionId?: string): Promise<GhostPipeModelResult> {
    this.sweepJobs();
    const p = payload as {
      kind?: unknown;
      prompt?: unknown;
      tier?: unknown;
      model?: unknown;
      aspectRatio?: unknown;
      ratio?: unknown;
      resolution?: unknown;
      duration?: unknown;
      fps?: unknown;
      audio?: unknown;
      hashes?: unknown;
      refMode?: unknown;
      callId?: unknown;
      mode?: unknown;
      jobId?: unknown;
      data?: unknown;
      label?: unknown;
      hash?: unknown;
      query?: unknown;
      limit?: unknown;
      provider?: unknown;
      callerTool?: unknown;
    };
    if (p?.kind === 'media_request') {
      return this.handleDirectMediaRequest(ghostId, payload, sessionId);
    }
    if (p?.kind === 'account_text') {
      const ghost = this.deps.getGhost(ghostId);
      const owner = this.deps.getOwnerScopeKey();
      const authorityCurrent = () => {
        const live = this.deps.getGhost(ghostId);
        return !this.deps.isOwnerBoundaryPending()
          && this.deps.getOwnerScopeKey() === owner
          && live?.instanceKey === ghost?.instanceKey
          && live?.dir === ghost?.dir
          && ghostCindyModelActionApproved(live, 'account_text');
      };
      if (!authorityCurrent()) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Requires cindy.models account_text approval' };
      if (!this.deps.accountText) return { ok: false, errorCode: 'UNSUPPORTED_CAPABILITY', message: 'An interactive account picker is required' };
      if (p.callId !== undefined && (typeof p.callId !== 'string' || p.callId.length === 0 || p.callId.length > MAX_CALL_ID_LEN)) {
        return { ok: false, errorCode: 'INVALID_INPUT', message: 'Invalid callId.' };
      }
      const signal = typeof p.callId === 'string' ? this.deps.getPendingCallSignal?.(ghostId, p.callId) ?? undefined : undefined;
      if (typeof p.callId === 'string' && this.deps.getPendingCallSignal && (!signal || signal.aborted)) {
        return { ok: false, errorCode: 'CANCELLED', message: 'Tool call was cancelled.' };
      }
      const current = () => authorityCurrent() && !signal?.aborted;
      const count = this.accountTextInflight.get(ghostId) ?? 0;
      if (count > 0 || this.deps.getInflightLimit?.(ghostId) === 0) {
        return { ok: false, errorCode: 'BUSY', message: 'Wait for the current account text request to finish' };
      }
      this.accountTextInflight.set(ghostId, count + 1);
      let dispatching = false;
      const setDispatching = (active: boolean) => {
        if (dispatching === active) return;
        dispatching = active;
        if (active) {
          this.accountTextDispatching.set(ghostId, (this.accountTextDispatching.get(ghostId) ?? 0) + 1);
        } else {
          const remaining = (this.accountTextDispatching.get(ghostId) ?? 1) - 1;
          if (remaining > 0) this.accountTextDispatching.set(ghostId, remaining);
          else this.accountTextDispatching.delete(ghostId);
        }
      };
      try {
        const result = await this.deps.accountText(ghostId, payload as Record<string, unknown>, current, signal, setDispatching);
        if (!authorityCurrent()) return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Account or plugin approval changed. Start a new request.' };
        if (signal?.aborted && result.ok) return { ok: false, errorCode: 'CANCELLED', message: 'Tool call was cancelled.' };
        return result;
      } catch (err) {
        if (!authorityCurrent() || err instanceof PluginLifecycleInvalidated || (err instanceof Error && err.name === 'PluginLifecycleInvalidated')) {
          this.deps.log?.warn('ghost cindy-request account_text invalidated', { ghostId, errorCode: 'PERMISSION_DENIED' });
          return { ok: false, errorCode: 'PERMISSION_DENIED', message: 'Account or plugin approval changed. Start a new request.' };
        }
        if (signal?.aborted) {
          this.deps.log?.warn('ghost cindy-request account_text cancelled', { ghostId, errorCode: 'CANCELLED' });
          return { ok: false, errorCode: 'CANCELLED', message: 'Tool call was cancelled.' };
        }
        this.deps.log?.warn('ghost cindy-request account_text failed', { ghostId, errorCode: 'ACCOUNT_TEXT_FAILED' });
        return { ok: false, errorCode: 'ACCOUNT_TEXT_FAILED', message: 'Check account status and keep the Cindy window open. If a request was already sent, it may have used quota.' };
      } finally {
        setDispatching(false);
        const remaining = (this.accountTextInflight.get(ghostId) ?? 1) - 1;
        if (remaining > 0) this.accountTextInflight.set(ghostId, remaining);
        else this.accountTextInflight.delete(ghostId);
      }
    }
    if (p?.kind === 'decisions' || p?.kind === 'rerank' || p?.kind === 'list_models') {
      const input = payload as Record<string, unknown>;
      const api = p.kind === 'list_models' ? input.api : p.kind;
      const ghost = this.deps.getGhost(ghostId);
      if ((api !== 'decisions' && api !== 'rerank') || !ghostCindyModelActionApproved(ghost, api)) {
        return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件未获准调用所请求的模型能力' };
      }
      const count = this.inflight.get(ghostId) ?? 0;
      const limit = this.deps.getInflightLimit?.(ghostId) ?? null;
      if (limit !== null && count >= limit) return { ok: false, errorCode: 'BUSY', message: '同时进行的代办已达上限' };
      const owner = this.deps.getOwnerScopeKey();
      const assertCurrent = () => {
        if (this.deps.isOwnerBoundaryPending() || this.deps.getOwnerScopeKey() !== owner
          || !ghostCindyModelActionApproved(this.deps.getGhost(ghostId), api)) {
          throw new EvaluationError('PERMISSION_DENIED', '插件或账号授权已变化');
        }
      };
      this.inflight.set(ghostId, count + 1);
      try {
        if (input.agentDeviceId !== undefined && typeof input.agentDeviceId !== 'string') {
          return { ok: false, errorCode: 'INVALID_INPUT', message: '远程设备标识无效' };
        }
        const request = {
          ...input,
          action: p.kind,
          api,
          model_id: input.model,
          provider_id: input.providerId,
          ...(typeof input.agentDeviceId === 'string' && input.agentDeviceId ? { agent_device_id: input.agentDeviceId } : {}),
          ...(p.kind === 'list_models' && input.includeRemote === true ? { include_remote: true } : {}),
        } as CindyEvaluateToolRequest;
        if (!this.deps.evaluate || !this.deps.readEvaluationImage) return { ok: false, errorCode: 'UNAVAILABLE', message: '主机不支持决策和重排' };
        const result = await this.deps.evaluate(request, { sessionId, assertCurrent,
          readImage: async ref => {
            assertCurrent();
            if (ref.startsWith('data:')) {
              const parsed = ref.length <= 44 * 1024 * 1024
                ? parseBase64DataUrl(ref, /^data:image\/(?:png|jpeg|webp|gif);base64$/, { allowEmpty: true })
                : null;
              if (!parsed || !isStrictBase64Chars(parsed.payload, { allowEmpty: true })) {
                throw new EvaluationError('INVALID_INPUT', '图片 data URL 无效或过大');
              }
              return Buffer.from(parsed.payload, 'base64');
            }
            const hash = /^cindy-media:\/\/blobs\/([a-f0-9]{64})\.[a-z0-9]+$/.exec(ref)?.[1] ?? ref;
            const media = await this.deps.resolveOwnedMedia(ghostId, hash, owner);
            if (!media) throw new EvaluationError('PERMISSION_DENIED', '图片不属于当前插件');
            assertCurrent();
            return this.deps.readEvaluationImage!(media.absPath);
          },
        });
        if (result.ok !== true) return result as GhostPipeModelResult;
        if (p.kind === 'list_models') return { ok: true, models: (result.models as GhostEvaluationModelRow[]).map(m => ({ model: m.id, providerId: m.provider_id, name: m.name,
          ...(m.source ? { source: m.source } : {}),
          ...(m.subscription !== undefined ? { subscription: m.subscription } : {}),
          ...(m.agent_device_id ? { agentDeviceId: m.agent_device_id } : {}),
          ...(m.device_name ? { deviceName: m.device_name } : {}),
          ...(m.shared !== undefined ? { shared: m.shared } : {}),
          ...(m.execution_mode && m.capabilities ? { execution_mode: m.execution_mode, capabilities: m.capabilities } : {}) })) } as GhostPipeModelResult;
        const { estimated_cost, provider_id, agent_device_id, ...rest } = result;
        return { ...rest, ok: true, model: String(result.model),
          ...(typeof provider_id === 'string' ? { providerId: provider_id } : {}),
          ...(typeof agent_device_id === 'string' ? { agentDeviceId: agent_device_id } : {}),
          usage: result.usage, estimatedCost: estimated_cost } as GhostPipeModelResult;
      } catch {
        return { ok: false, errorCode: 'INTERNAL', message: '模型调用未完成' };
      } finally {
        const remaining = (this.inflight.get(ghostId) ?? 1) - 1;
        if (remaining > 0) this.inflight.set(ghostId, remaining); else this.inflight.delete(ghostId);
      }
    }
    if (p?.kind === 'query_job') {
      return this.handleQueryJob(ghostId, p);
    }
    if (p?.kind === 'deposit_media' || p?.kind === 'release_media') {
      const verb = p.kind === 'deposit_media' ? '寄存' : '撤回寄存';
      this.mediaOps.set(ghostId, (this.mediaOps.get(ghostId) ?? 0) + 1);
      try {
        return p.kind === 'deposit_media'
          ? await this.handleDepositMedia(ghostId, p)
          : await this.handleReleaseMedia(ghostId, p);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.log?.warn(`ghost cindy-request ${p.kind} unexpected failure`, {
          ghostId,
          error: message,
        });
        return { ok: false, message: `${verb}失败:${message}` };
      } finally {
        const left = (this.mediaOps.get(ghostId) ?? 1) - 1;
        if (left <= 0) this.mediaOps.delete(ghostId);
        else this.mediaOps.set(ghostId, left);
      }
    }
    if (p?.kind === 'oneshot_text') {
      try {
        return await this.handleOneshotText(ghostId, payload);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.log?.warn('ghost cindy-request oneshot_text unexpected failure', {
          ghostId,
          error: message,
        });
        return { ok: false, message: `快问快答失败:${message}`, errorCode: 'INTERNAL' };
      }
    }
    if (p?.kind === 'embed_text') {
      const transientAtStart = this.isModelAccessTransient();
      try {
        return await this.handleEmbedText(ghostId, payload);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        let errorCode = embeddingErrorCode(err);
        if (
          (err as { code?: unknown } | null)?.code === 'AUTH_FAILED' &&
          this.wasModelAccessTransient(transientAtStart)
        ) {
          errorCode = 'INTERNAL';
        }
        this.deps.log?.warn('ghost cindy-request embed_text unexpected failure', {
          ghostId,
          error: message,
          errorCode,
        });
        return { ok: false, message: `文本转向量失败:${message}`, errorCode };
      }
    }
    if (p?.kind === 'search_web') {
      try {
        return await this.handleSearchWeb(ghostId, payload);
      } catch (err) {
        this.deps.log?.warn('ghost cindy-request search_web unexpected failure', {
          ghostId,
          error: err instanceof Error ? err.message : String(err),
        });
        return {
          ok: false,
          message: 'Cindy AI 搜索失败，请稍后再试',
          errorCode: 'INTERNAL',
        };
      }
    }
    const info = typeof p?.kind === 'string' ? KIND_INFO[p.kind] : undefined;
    if (!info) {
      return {
        ok: false,
        message:
          `未知的代办类型(当前支持 ${Object.keys(KIND_INFO).join(' / ')} / ` +
          'deposit_media / release_media / oneshot_text / embed_text / search_web / query_job)',
      };
    }
    const kind = p.kind as string;
    if (p.mode !== undefined && p.mode !== 'submit') {
      return { ok: false, message: "mode 只支持 'submit'(异步提交)或不传(同步等待)" };
    }
    if (p.mode === 'submit' && info.category !== 'video') {
      return {
        ok: false,
        message: '异步提交(mode:submit)仅支持视频类代办;图像代办秒级完成,直接同步等待',
      };
    }
    if (typeof p.prompt !== 'string' || p.prompt.trim().length === 0) {
      return { ok: false, message: 'prompt 不能为空' };
    }
    if (p.prompt.length > MAX_PROMPT_LEN) {
      return { ok: false, message: `prompt 过长(上限 ${MAX_PROMPT_LEN} 字符)` };
    }
    const prompt = p.prompt;
    if (p.callId !== undefined && (typeof p.callId !== 'string' || p.callId.length === 0 || p.callId.length > MAX_CALL_ID_LEN)) {
      return { ok: false, message: 'callId 不合法(1–128 字符的字符串,或不传)' };
    }
    const callId = (p.callId as string | undefined) ?? 'unattributed';

    if (p.aspectRatio !== undefined) {
      if (info.category !== 'image') {
        return { ok: false, message: 'aspectRatio 仅支持图像类代办(视频画幅请用 ratio,值域不同)' };
      }
      if (
        typeof p.aspectRatio !== 'string' ||
        !(GHOST_IMAGE_ASPECT_RATIOS as readonly string[]).includes(p.aspectRatio)
      ) {
        return { ok: false, message: `未知画幅比例(可用:${GHOST_IMAGE_ASPECT_RATIOS.join(' / ')})` };
      }
    }
    const aspectRatio = p.aspectRatio as GhostImageAspectRatio | undefined;

    const videoParamKeys = ['ratio', 'resolution', 'duration', 'fps', 'audio'] as const;
    const presentVideoKeys = videoParamKeys.filter((k) => p[k] !== undefined);
    if (presentVideoKeys.length > 0 && info.category !== 'video') {
      return {
        ok: false,
        message: `${presentVideoKeys.join(' / ')} 仅支持视频类代办(图像画幅请用 aspectRatio)`,
      };
    }
    if (p.ratio !== undefined && !(GHOST_VIDEO_RATIOS as readonly unknown[]).includes(p.ratio)) {
      return { ok: false, message: `未知视频画幅(可用:${GHOST_VIDEO_RATIOS.join(' / ')})` };
    }
    if (
      p.resolution !== undefined &&
      !(GHOST_VIDEO_RESOLUTIONS as readonly unknown[]).includes(p.resolution)
    ) {
      return { ok: false, message: `未知分辨率(可用:${GHOST_VIDEO_RESOLUTIONS.join(' / ')})` };
    }
    if (p.duration !== undefined && !isPositiveIntWithin(p.duration, GHOST_VIDEO_MAX_DURATION_SECONDS)) {
      return { ok: false, message: `duration 不合法(1–${GHOST_VIDEO_MAX_DURATION_SECONDS} 的整数秒)` };
    }
    if (p.fps !== undefined && !isPositiveIntWithin(p.fps, GHOST_VIDEO_MAX_FPS)) {
      return { ok: false, message: `fps 不合法(1–${GHOST_VIDEO_MAX_FPS} 的整数)` };
    }
    if (p.audio !== undefined && typeof p.audio !== 'boolean') {
      return { ok: false, message: 'audio 不合法(true = 要音轨 / false = 静音 / 不传 = 随型号默认)' };
    }
    const videoParams: CindyVideoParams = {
      ...(p.ratio !== undefined ? { ratio: p.ratio as GhostVideoRatio } : {}),
      ...(p.resolution !== undefined ? { resolution: p.resolution as GhostVideoResolution } : {}),
      ...(p.duration !== undefined ? { duration: p.duration as number } : {}),
      ...(p.fps !== undefined ? { fps: p.fps as number } : {}),
      ...(p.audio !== undefined ? { audio: p.audio } : {}),
    };

    if (p.refMode !== undefined && kind !== 'edit_video') {
      return {
        ok: false,
        message: 'refMode 仅支持 edit_video(它描述参考图怎么用;文生视频没有参考图)',
      };
    }
    if (
      p.refMode !== undefined &&
      !(GHOST_VIDEO_REF_MODES as readonly unknown[]).includes(p.refMode)
    ) {
      return { ok: false, message: `未知参考图用法(可用:${GHOST_VIDEO_REF_MODES.join(' / ')})` };
    }
    const refMode = (p.refMode as GhostVideoRefMode | undefined) ?? GHOST_VIDEO_REF_MODE_DEFAULT;

    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态' };
    }
    if (!ghost.manifest.cindy) {
      return { ok: false, message: '本意识未声明 cindy 能力,无权请 Cindy 代办' };
    }
    const declaredActions: readonly string[] = ghost.manifest.cindy?.[info.category] ?? [];
    if (!declaredActions.includes(info.action)) {
      return {
        ok: false,
        message: `本意识未声明${CATEGORY_LABEL[info.category]}「${info.verb}」能力(身份卡 cindy.${info.category} 缺 "${info.action}"),请意识作者更新声明`,
      };
    }

    const cfg =
      info.category === 'image'
        ? this.deps.getImageConfig(info.action)
        : this.deps.getVideoConfig(info.action);
    if (cfg.models.length === 0 || cfg.defaults === null) {
      const category = CATEGORY_LABEL[info.category];
      if (this.deps.isModelAccessReady?.() === false && !this.isModelAccessTransient()) {
        return {
          ok: false,
          message:
            `当前没有可用的${category}模型：Cindy 模型服务未登录，其他已连接的供应商也没有可用的${category}模型。` +
            `请如实告知用户：登录 Cindy，或在设置中连接或启用支持${category}的模型后再试。`,
          errorCode: 'NO_CANDIDATE',
        };
      }
      return {
        ok: false,
        message:
          `主机当前没有可用的${category}模型(模型目录暂时取不到,不是本插件缺${category}能力)。` +
          '这是主机侧临时状态,不要频繁重试;请如实告知用户,可稍后再试或重启应用重新加载模型目录。',
      };
    }
    const defaults = cfg.defaults;
    let model = defaults.standard;
    let providerId: string | undefined;
    let providerModelLabel: string | undefined;
    if (p.tier !== undefined) {
      if (typeof p.tier !== 'string' || !(GHOST_MODEL_TIERS as readonly string[]).includes(p.tier)) {
        return { ok: false, message: `未知档位(可用:${GHOST_MODEL_TIERS.join(' / ')})` };
      }
      model = defaults[p.tier as GhostModelTier];
    }
    if (p.model !== undefined) {
      if (typeof p.model !== 'string') {
        return { ok: false, message: 'model 不合法（必须是字符串）' };
      }
      const requestedModel = p.model;
      const exact = cfg.models.find((candidate) => candidate.id === requestedModel);
      const basenameMatches = requestedModel.includes('/')
        ? []
        : cfg.models.filter(
            (candidate) =>
              candidate.id.slice(candidate.id.lastIndexOf('/') + 1) === requestedModel,
          );
      const selected = exact ?? (basenameMatches.length === 1 ? basenameMatches[0] : undefined);
      if (selected) {
        if (selected.id !== model) {
          providerId = undefined;
          providerModelLabel = undefined;
        }
        model = selected.id;
      } else {
        this.deps.log?.warn('ghost cindy explicit legacy model unavailable, using resolved fallback', {
          ghostId,
          requestedModel,
          fallbackModel: model,
          ...(providerId ? { fallbackProviderId: providerId } : {}),
        });
      }
    }
    if (!providerId) {
      const catalogSelection = cfg.models.find((candidate) => candidate.id === model);
      providerId = catalogSelection?.providerId;
      providerModelLabel = catalogSelection?.label;
    }

    if (info.category === 'video' && presentVideoKeys.length > 0) {
      const caps = this.deps.videoCapabilities?.(model, providerId) ?? null;
      if (caps) {
        const unsupported = describeUnsupportedVideoParams(videoParams, caps);
        if (unsupported) {
          const label = cfg.models.find((m) => m.id === model)?.label ?? model;
          return { ok: false, message: `模型「${label}」不支持${unsupported}` };
        }
      }
    }

    let hashes: string[] = [];
    if (info.usesSources) {
      const maxSources =
        kind === 'edit_video' ? GHOST_VIDEO_MAX_SOURCES_BY_REF_MODE[refMode] : info.maxSources;
      if (!Array.isArray(p.hashes) || p.hashes.length === 0) {
        return { ok: false, message: `${info.verb}需要至少 1 张源图指纹(hashes)` };
      }
      if (p.hashes.length > maxSources) {
        return { ok: false, message: `源图过多(上限 ${maxSources} 张)` };
      }
      for (const h of p.hashes) {
        if (typeof h !== 'string') {
          return { ok: false, message: '源图指纹格式不合法' };
        }
        const blobKey = h.startsWith('library:') ? h.slice('library:'.length) : h;
        if (isLibrarySidecarRelPath(blobKey) || (blobKey.includes('/') && !isLibraryBlobRelPath(blobKey))) {
          return { ok: false, message: '源图必须是 library 正本 blob,sidecar 禁止当像素' };
        }
        if (isLibraryBlobRelPath(blobKey)) continue;
        if (!HASH_RE.test(h)) {
          return { ok: false, message: '源图指纹格式不合法' };
        }
      }
      hashes = p.hashes as string[];
    }

    if (kind === 'edit_image') {
      const perModelMax = this.deps.imageCapabilities?.(model, providerId)?.maxEditImages;
      if (perModelMax !== undefined && hashes.length > perModelMax) {
        const label = cfg.models.find((m) => m.id === model)?.label ?? model;
        return {
          ok: false,
          message: `模型「${label}」最多支持 ${perModelMax} 张源图(本次 ${hashes.length} 张)`,
        };
      }
    }

    if (kind === 'edit_video') {
      const caps = this.deps.videoCapabilities?.(model, providerId) ?? null;
      const perModelMax = caps?.maxImagesByRefMode?.[refMode];
      if (caps?.maxImagesByRefMode !== undefined) {
        const label = cfg.models.find((m) => m.id === model)?.label ?? model;
        if (perModelMax === undefined) {
          const supported = Object.keys(caps.maxImagesByRefMode);
          return {
            ok: false,
            message: `模型「${label}」不支持参考图用法 ${refMode}(可用:${supported.join(' / ') || '无'})`,
          };
        }
        if (hashes.length > perModelMax) {
          return {
            ok: false,
            message: `模型「${label}」在 ${refMode} 用法下最多 ${perModelMax} 张参考图(本次 ${hashes.length} 张)`,
          };
        }
      }
    }

    const inflight = this.inflight.get(ghostId) ?? 0;
    const inflightLimit = this.deps.getInflightLimit?.(ghostId) ?? null;
    if (inflightLimit !== null && inflight >= inflightLimit) {
      return { ok: false, message: `同时进行的代办已达上限(${inflightLimit} 单),请稍后再试` };
    }

    this.inflight.set(ghostId, inflight + 1);
    let backgrounded = false;
    try {
      if (this.deps.isOwnerBoundaryPending()) {
        throw new Error('媒体任务期间账号正在切换,请稍后重试');
      }
      const ownerScopeKey = this.deps.getOwnerScopeKey();
      const assertOwnerScopeCurrent = (): void => {
        if (
          this.deps.isOwnerBoundaryPending() ||
          this.deps.getOwnerScopeKey() !== ownerScopeKey
        ) {
          throw new Error('媒体任务期间账号已切换,本次结果已丢弃');
        }
      };
      this.deps.log?.info(`ghost cindy-request ${kind} start`, {
        ghostId,
        model,
        ...(providerId ? { providerId } : {}),
        callId,
        ...(p.mode === 'submit' ? { mode: 'submit' } : {}),
      });

      const imagePaths: string[] = [];
      const imageRefs: string[] = [];
      for (const hash of hashes) {
        const lookup = hash.startsWith('library:') ? hash.slice('library:'.length) : hash;
        if (isLibrarySidecarRelPath(lookup)) {
          return { ok: false, message: '源图必须是 library 正本 blob,sidecar 禁止当像素' };
        }
        const media = await this.deps.resolveOwnedMedia(ghostId, lookup, ownerScopeKey);
        assertOwnerScopeCurrent();
        if (!media) {
          return { ok: false, message: '源图不在本意识名下(仅能改自己生成或画廊里的媒体)' };
        }
        if (isLibraryBlobRelPath(lookup)) {
          try {
            assertLibraryEditImageSource(media.absPath);
          } catch (err) {
            return {
              ok: false,
              message: err instanceof Error ? err.message : '源图必须是 library 正本 blob,sidecar 禁止当像素',
            };
          }
        }
        imagePaths.push(media.absPath);
        imageRefs.push(media.url);
      }

      const runExec = async (): Promise<{
        url: string;
        hash: string;
        ext: string;
        model: string;
        modelLabel: string;
        width?: number;
        height?: number;
        videoParams?: GhostVideoResultParams;
      }> => {
        assertOwnerScopeCurrent();
        const generated = await this.deps.invokeMedia({
          kind: kind as LegacyMediaKind, prompt, model,
          ...(providerId ? { providerId } : {}), imagePaths, imageRefs,
          ...(aspectRatio !== undefined ? { aspectRatio } : {}),
          ...(kind === 'edit_video' ? { refMode } : {}),
          ...videoParams,
          ...(sessionId ? { sessionId } : {}),
          assertCurrent: assertOwnerScopeCurrent,
        });
        assertOwnerScopeCurrent();

        const saved = await this.deps.saveGhostMedia({
          ghostId,
          media: generated,
          ownerScopeKey,
          label: prompt.slice(0, 200),
          ...(callId !== 'unattributed' ? { callId } : {}),
        });
        assertOwnerScopeCurrent();
        this.deps.log?.info(`ghost cindy-request ${kind} done`, {
          ghostId,
          model,
          ...(providerId ? { providerId } : {}),
          callId,
          hash: saved.hash,
          bytes: generated.bytes,
        });
        const modelLabel =
          providerModelLabel ?? cfg.models.find((m) => m.id === model)?.label ?? model;
        const dims = generated.width && generated.height
          ? { width: generated.width, height: generated.height } : null;
        return {
          url: saved.url,
          hash: saved.hash,
          ext: saved.ext,
          model,
          modelLabel,
          ...(dims ?? {}),
          ...(generated.videoParams !== undefined ? { videoParams: generated.videoParams } : {}),
        };
      };

      const expectedSeconds =
        info.category === 'video'
          ? (this.deps.videoExpectedSeconds?.(model) ?? DEFAULT_VIDEO_EXPECTED_SECONDS)
          : null;

      if (p.mode === 'submit') {
        const runningJobs = [...this.jobs.values()].filter(
          (j) => j.ghostId === ghostId && j.status === 'running',
        ).length;
        if (runningJobs >= GHOST_CINDY_MAX_ASYNC_JOBS) {
          return {
            ok: false,
            message: `后台任务已达上限(${GHOST_CINDY_MAX_ASYNC_JOBS} 单):先用 query_job 取回已完成的,或等在途任务结束`,
          };
        }
        this.evictSettledJobs(ghostId);
        const jobId = randomUUID();
        const job: CindyAsyncJob = { ghostId, verb: info.verb, startedAt: Date.now(), status: 'running' };
        this.jobs.set(jobId, job);
        backgrounded = true;
        void runExec()
          .then((result) => {
            job.status = 'done';
            job.result = {
              url: result.url,
              hash: result.hash,
              ext: result.ext,
              model: result.model,
              modelLabel: result.modelLabel,
              ...(result.videoParams !== undefined ? { videoParams: result.videoParams } : {}),
            };
            job.doneAt = Date.now();
          })
          .catch((err: unknown) => {
            job.status = 'failed';
            job.error = err instanceof Error ? err.message : String(err);
            job.doneAt = Date.now();
            this.deps.log?.warn(`ghost cindy-request ${kind} job failed`, {
              ghostId,
              callId,
              jobId,
              error: job.error,
            });
          })
          .finally(() => this.releaseInflight(ghostId));
        return { ok: true, jobId, status: 'running', ...(expectedSeconds !== null ? { expectedSeconds } : {}) };
      }

      const holdBudgetMs = expectedSeconds !== null ? expectedSeconds * 3 * 1000 : 0;
      const shouldHold = holdBudgetMs > 0 && callId !== 'unattributed';
      if (shouldHold) this.deps.holdPipeCall?.(ghostId, callId, holdBudgetMs);
      try {
        return { ok: true, ...(await runExec()) };
      } finally {
        if (shouldHold) this.deps.releasePipeCall?.(ghostId, callId);
      }
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log?.warn(`ghost cindy-request ${kind} failed`, { ghostId, callId, error: message });
      return { ok: false, message: `${info.verb}失败:${message}` };
    } finally {
      if (!backgrounded) this.releaseInflight(ghostId);
    }
  }

  private releaseInflight(ghostId: string): void {
    const left = (this.inflight.get(ghostId) ?? 1) - 1;
    if (left <= 0) this.inflight.delete(ghostId);
    else this.inflight.set(ghostId, left);
  }

  private sweepJobs(): void {
    if (this.jobs.size === 0) return;
    const now = Date.now();
    for (const [jobId, job] of [...this.jobs]) {
      if (job.status !== 'running' && now - (job.doneAt ?? 0) > GHOST_CINDY_JOB_TTL_MS) {
        this.jobs.delete(jobId);
      }
    }
  }

  anyInflightWork(): boolean {
    for (const job of this.jobs.values()) {
      if (job.status === 'running') return true;
    }
    for (const count of this.inflight.values()) {
      if (count > 0) return true;
    }
    for (const count of this.accountTextDispatching.values()) {
      if (count > 0) return true;
    }
    for (const count of this.mediaOps.values()) {
      if (count > 0) return true;
    }
    return false;
  }

  hasInflightWorkFor(ghostId: string): boolean {
    for (const job of this.jobs.values()) {
      if (job.ghostId === ghostId && job.status === 'running') return true;
    }
    return (this.inflight.get(ghostId) ?? 0) > 0
      || (this.accountTextDispatching.get(ghostId) ?? 0) > 0
      || (this.mediaOps.get(ghostId) ?? 0) > 0;
  }

  private evictSettledJobs(ghostId: string): void {
    const entries = [...this.jobs.entries()].filter(([, j]) => j.ghostId === ghostId);
    const running = entries.filter(([, j]) => j.status === 'running').length;
    const settled = entries
      .filter(([, j]) => j.status !== 'running')
      .sort((a, b) => (a[1].doneAt ?? 0) - (b[1].doneAt ?? 0));
    const excess = settled.length - (MAX_SETTLED_JOBS_PER_GHOST - running - 1);
    for (let i = 0; i < excess; i++) {
      this.jobs.delete(settled[i][0]);
    }
  }

  private gateMediaCapability(ghostId: string): GhostPipeModelResult | null {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态' };
    }
    if (!ghost.manifest.cindy) {
      return { ok: false, message: '本意识未声明 cindy 能力,无权请 Cindy 代办' };
    }
    const declared: readonly string[] = ghost.manifest.cindy?.media ?? [];
    if (!declared.includes('deposit')) {
      return {
        ok: false,
        message:
          '本意识未声明媒体「寄存」能力(身份卡 cindy.media 缺 "deposit"),请意识作者更新声明',
      };
    }
    return null;
  }

  private async handleSearchWeb(
    ghostId: string,
    payload: unknown,
  ): Promise<GhostPipeModelResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return {
        ok: false,
        message: '意识不在可用状态',
        errorCode: 'PERMISSION_DENIED',
      };
    }
    if (!ghost.manifest.cindy) {
      return {
        ok: false,
        message: '本意识未声明 cindy 能力，无权请 Cindy 搜索',
        errorCode: 'PERMISSION_DENIED',
      };
    }
    const declared: readonly string[] = ghost.manifest.cindy?.search ?? [];
    if (!declared.includes('web')) {
      return {
        ok: false,
        message:
          '本意识未声明搜索「网页搜索」能力(身份卡 cindy.search 缺 "web")，请意识作者更新声明',
        errorCode: 'PERMISSION_DENIED',
      };
    }

    const p = payload as {
      query?: unknown;
      limit?: unknown;
      provider?: unknown;
      callId?: unknown;
      callerTool?: unknown;
    };
    if (p.provider !== 'cindy') {
      return {
        ok: false,
        message: 'search_web 的 provider 必须固定为 cindy',
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (typeof p.query !== 'string' || p.query.trim().length === 0) {
      return { ok: false, message: 'query 不能为空', errorCode: 'INVALID_PARAMS' };
    }
    const query = p.query.trim();
    if (query.length > GHOST_CINDY_SEARCH_MAX_QUERY_CHARS) {
      return {
        ok: false,
        message: `query 过长(上限 ${GHOST_CINDY_SEARCH_MAX_QUERY_CHARS} 字符)`,
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (
      p.limit !== undefined &&
      (typeof p.limit !== 'number' ||
        !Number.isInteger(p.limit) ||
        p.limit < 1 ||
        p.limit > GHOST_CINDY_SEARCH_MAX_RESULTS)
    ) {
      return {
        ok: false,
        message: `limit 不合法(1–${GHOST_CINDY_SEARCH_MAX_RESULTS} 的整数，或不传)`,
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (
      typeof p.callId !== 'string' ||
      p.callId.length === 0 ||
      p.callId.length > MAX_CALL_ID_LEN
    ) {
      return {
        ok: false,
        message: 'callId 不合法(搜索必须透传 1–128 字符的 tool-call 归因号)',
        errorCode: 'INVALID_PARAMS',
      };
    }
    const callId = p.callId;
    if (
      typeof p.callerTool !== 'string' ||
      !/^[a-z][a-z0-9_-]{0,63}$/.test(p.callerTool)
    ) {
      return {
        ok: false,
        message: 'callerTool 不合法(必须透传本次 tool-call 的 msg.tool)',
        errorCode: 'INVALID_PARAMS',
      };
    }
    const callerTool = p.callerTool;
    const searchWeb = this.deps.searchWeb;
    if (!searchWeb) {
      return {
        ok: false,
        message: '主机当前不支持 Cindy AI 搜索(能力未接线)',
        errorCode: 'NOT_CONFIGURED',
      };
    }

    const inflight = this.inflight.get(ghostId) ?? 0;
    const inflightLimit = this.deps.getInflightLimit?.(ghostId) ?? null;
    if (inflightLimit !== null && inflight >= inflightLimit) {
      return {
        ok: false,
        message: `同时进行的代办已达上限(${inflightLimit} 单)，请稍后再试`,
        errorCode: 'RATE_LIMITED',
      };
    }

    this.inflight.set(ghostId, inflight + 1);
    try {
      if (this.deps.isOwnerBoundaryPending()) {
        return {
          ok: false,
          message: '账号正在切换，请稍后再试',
          errorCode: 'UPSTREAM_UNAVAILABLE',
        };
      }
      const limit =
        (p.limit as number | undefined) ?? GHOST_CINDY_SEARCH_DEFAULT_RESULTS;
      const requestKey = createHash('sha256')
        .update(query)
        .update('\0')
        .update(String(limit))
        .digest('hex');
      if (
        !this.deps.claimPipeCall?.(
          ghostId,
          callId,
          callerTool,
          'cindy.search.web',
          requestKey,
        )
      ) {
        return {
          ok: false,
          message: 'Cindy AI 搜索只允许由当前插件真实在途的工具调用触发',
          errorCode: 'PERMISSION_DENIED',
        };
      }
      const ownerScopeKey = this.deps.getOwnerScopeKey();
      this.deps.log?.info('ghost cindy-request search_web start', {
        ghostId,
        callId,
        logicalProvider: 'cindy',
      });
      let allowRetry = false;
      const transientAtStart = this.isModelAccessTransient();
      try {
        const outcome = await searchWeb({ query, limit });
        if (
          this.deps.isOwnerBoundaryPending() ||
          this.deps.getOwnerScopeKey() !== ownerScopeKey
        ) {
          allowRetry = false;
          return {
            ok: false,
            message: '搜索期间账号已切换，本次结果已丢弃',
            errorCode: 'UPSTREAM_UNAVAILABLE',
          };
        }
        if (!outcome.ok) {
          allowRetry = outcome.requestStarted === false;
          this.deps.log?.warn('ghost cindy-request search_web failed', {
            ghostId,
            callId,
            logicalProvider: 'cindy',
            errorCode: outcome.errorCode,
            ...(outcome.status !== undefined ? { status: outcome.status } : {}),
            ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
          });
          if (
            outcome.errorCode === 'NOT_CONFIGURED' &&
            outcome.requestStarted === false &&
            this.wasModelAccessTransient(transientAtStart)
          ) {
            return {
              ok: false,
              message: MODEL_ACCESS_TRANSIENT_MESSAGE,
              errorCode: 'UPSTREAM_UNAVAILABLE',
            };
          }
          return {
            ok: false,
            message: outcome.message,
            errorCode: outcome.errorCode,
          };
        }
        allowRetry = false;
        this.deps.log?.info('ghost cindy-request search_web done', {
          ghostId,
          callId,
          logicalProvider: 'cindy',
          resultCount: outcome.results.length,
          ...(outcome.webSearchRequests !== undefined
            ? { webSearchRequests: outcome.webSearchRequests }
            : {}),
          ...(outcome.requestId ? { requestId: outcome.requestId } : {}),
        });
        return {
          ok: true,
          provider: 'cindy',
          results: outcome.results,
        };
      } finally {
        this.deps.settlePipeCallClaim?.(
          ghostId,
          callId,
          callerTool,
          'cindy.search.web',
          requestKey,
          allowRetry,
        );
      }
    } finally {
      this.releaseInflight(ghostId);
    }
  }

  private async handleOneshotText(
    ghostId: string,
    payload: unknown,
  ): Promise<GhostPipeModelResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态', errorCode: 'PERMISSION_DENIED' };
    }
    if (!ghost.manifest.cindy) {
      return {
        ok: false,
        message: '本意识未声明 cindy 能力,无权请 Cindy 代办',
        errorCode: 'PERMISSION_DENIED',
      };
    }
    const declared: readonly string[] = ghost.manifest.cindy?.text ?? [];
    if (!declared.includes('oneshot')) {
      return {
        ok: false,
        message:
          '本意识未声明文本「快问快答」能力(身份卡 cindy.text 缺 "oneshot"),请意识作者更新声明',
        errorCode: 'PERMISSION_DENIED',
      };
    }
    const p = payload as {
      prompt?: unknown;
      expectJson?: unknown;
      maxTokens?: unknown;
      callId?: unknown;
    };
    if (typeof p.prompt !== 'string' || p.prompt.trim().length === 0) {
      return { ok: false, message: 'prompt 不能为空', errorCode: 'INVALID_PARAMS' };
    }
    if (p.prompt.length > GHOST_ONESHOT_TEXT_MAX_PROMPT_CHARS) {
      return {
        ok: false,
        message: `prompt 过长(上限 ${GHOST_ONESHOT_TEXT_MAX_PROMPT_CHARS} 字符)`,
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (p.expectJson !== undefined && typeof p.expectJson !== 'boolean') {
      return { ok: false, message: 'expectJson 必须是布尔值(或不传)', errorCode: 'INVALID_PARAMS' };
    }
    if (p.maxTokens !== undefined && !isPositiveIntWithin(p.maxTokens, Number.MAX_SAFE_INTEGER)) {
      return {
        ok: false,
        message: 'maxTokens 不合法(正整数,或不传)',
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (
      p.callId !== undefined &&
      (typeof p.callId !== 'string' || p.callId.length === 0 || p.callId.length > MAX_CALL_ID_LEN)
    ) {
      return { ok: false, message: 'callId 不合法(1–128 字符的字符串,或不传)', errorCode: 'INVALID_PARAMS' };
    }
    const callId = (p.callId as string | undefined) ?? 'unattributed';
    const signal = typeof p.callId === 'string' ? this.deps.getPendingCallSignal?.(ghostId, p.callId) ?? undefined : undefined;
    const cancelled = () => ({ ok: false as const, message: '原工具调用已取消', errorCode: 'CANCELLED' });
    if (signal?.aborted || typeof p.callId === 'string' && this.deps.getPendingCallSignal && !signal) return cancelled();
    const oneshot = this.deps.oneshotText;
    if (!oneshot) {
      return { ok: false, message: '主机当前不支持快问快答(能力未接线)', errorCode: 'INTERNAL' };
    }

    const inflight = this.inflight.get(ghostId) ?? 0;
    const inflightLimit = this.deps.getInflightLimit?.(ghostId) ?? null;
    if (inflightLimit !== null && inflight >= inflightLimit) {
      return {
        ok: false,
        message: `同时进行的代办已达上限(${inflightLimit} 单),请稍后再试`,
        errorCode: 'RATE_LIMITED',
      };
    }
    this.inflight.set(ghostId, inflight + 1);
    try {
      this.deps.log?.info('ghost cindy-request oneshot_text start', { ghostId, callId });
      const expectJson = p.expectJson === true;
      const prompt = expectJson
        ? `${p.prompt}\n\n(只输出 JSON 本体,不要任何解释、前后缀或代码围栏)`
        : p.prompt;
      const selected = this.deps.getOneshotModelSelection?.(ghostId) ?? null;
      let route: OneshotRoute | undefined;
      if (selected) {
        route = { kind: 'catalog', ...selected };
      } else {
        const declaredModel = ghost.manifest.cindy?.oneshotModel;
        const resolved = declaredModel ? this.deps.resolveOneshotModel?.(declaredModel) : null;
        if (resolved) route = { kind: 'catalog', ...resolved };
      }
      const transientAtStart = this.isModelAccessTransient();
      const outcome = await oneshot({
        prompt,
        maxTokens: p.maxTokens as number | undefined,
        timeoutMs: GHOST_ONESHOT_TEXT_TIMEOUT_MS,
        route,
        ...(signal ? { signal } : {}),
      });
      if (signal?.aborted) return cancelled();
      if (!outcome.ok) {
        this.deps.log?.warn('ghost cindy-request oneshot_text failed', {
          ghostId,
          callId,
          reason: outcome.reason,
        });
        const pinnedOutsideCindy = route !== undefined && (route.providerId ?? outcome.providerId) !== 'xd';
        if (
          outcome.reason === 'no_candidate' &&
          (this.deps.isOwnerBoundaryPending() ||
            (!pinnedOutsideCindy && this.wasModelAccessTransient(transientAtStart)))
        ) {
          return {
            ok: false,
            message: MODEL_ACCESS_TRANSIENT_MESSAGE,
            errorCode: 'INTERNAL',
          };
        }
        const errorCode =
          outcome.reason === 'no_candidate'
            ? 'NO_CANDIDATE'
            : outcome.reason === 'timeout'
              ? 'TIMEOUT'
              : 'INTERNAL';
        return { ok: false, message: outcome.message, errorCode };
      }
      let text = outcome.text;
      if (expectJson) {
        const cleaned = stripJsonFences(text);
        try {
          JSON.parse(cleaned);
          text = cleaned;
        } catch {
          this.deps.log?.warn('ghost cindy-request oneshot_text bad json', {
            ghostId,
            callId,
            chars: text.length,
          });
          return {
            ok: false,
            errorCode: 'BAD_MODEL_OUTPUT',
            message: `模型未按 JSON 输出(原始输出开头:${text.slice(0, 200)})`,
          };
        }
      }
      this.deps.log?.info('ghost cindy-request oneshot_text done', {
        ghostId,
        callId,
        chars: text.length,
      });
      return { ok: true, text, ...(outcome.model !== undefined ? { model: outcome.model } : {}) };
    } catch (error) {
      if (signal?.aborted) return cancelled();
      throw error;
    } finally {
      this.releaseInflight(ghostId);
    }
  }

  private async handleEmbedText(
    ghostId: string,
    payload: unknown,
  ): Promise<GhostPipeModelResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态', errorCode: 'PERMISSION_DENIED' };
    }
    if (!ghost.manifest.cindy) {
      return {
        ok: false,
        message: '本意识未声明 cindy 能力,无权请 Cindy 代办',
        errorCode: 'PERMISSION_DENIED',
      };
    }
    const declared: readonly string[] = ghost.manifest.cindy?.embed ?? [];
    if (!declared.includes('text')) {
      return {
        ok: false,
        message:
          '本意识未声明「文本转向量」能力(身份卡 cindy.embed 缺 "text"),请意识作者更新声明',
        errorCode: 'PERMISSION_DENIED',
      };
    }
    const p = payload as {
      texts?: unknown;
      documents?: unknown;
      inputType?: unknown;
      dimensions?: unknown;
      tier?: unknown;
      model?: unknown;
      callId?: unknown;
    };
    if (p.texts !== undefined && p.documents !== undefined) {
      return {
        ok: false,
        message: 'texts 与 documents 只能传一个(前者逐条独立嵌,后者同文档 chunk 互为上下文)',
        errorCode: 'INVALID_PARAMS',
      };
    }
    const isContextual = p.documents !== undefined;
    if (isContextual) {
      if (
        !Array.isArray(p.documents) ||
        p.documents.length === 0 ||
        !p.documents.every(
          (doc) =>
            Array.isArray(doc) &&
            doc.length > 0 &&
            doc.every((c) => typeof c === 'string' && c.length > 0),
        )
      ) {
        return {
          ok: false,
          message: 'documents 必须是非空数组,每项是该文档的非空 chunk 字符串数组',
          errorCode: 'INVALID_PARAMS',
        };
      }
    } else if (
      !Array.isArray(p.texts) ||
      p.texts.length === 0 ||
      !p.texts.every((t) => typeof t === 'string' && t.length > 0)
    ) {
      return {
        ok: false,
        message: 'texts 必须是非空字符串数组',
        errorCode: 'INVALID_PARAMS',
      };
    }
    const documents = isContextual ? (p.documents as string[][]) : [];
    const texts = isContextual ? documents.flat() : (p.texts as string[]);
    if (texts.length > GHOST_CINDY_EMBED_MAX_TEXTS) {
      return {
        ok: false,
        message: isContextual
          ? `chunk 总数最多 ${GHOST_CINDY_EMBED_MAX_TEXTS} 个(收到 ${texts.length} 个),请按文档分批`
          : `一次最多嵌 ${GHOST_CINDY_EMBED_MAX_TEXTS} 条(收到 ${texts.length} 条),请自行分批`,
        errorCode: 'INVALID_PARAMS',
      };
    }
    const overLong = texts.findIndex((t) => t.length > GHOST_CINDY_EMBED_MAX_CHARS_PER_TEXT);
    if (overLong >= 0) {
      return {
        ok: false,
        message:
          `第 ${overLong + 1} 条过长(上限 ${GHOST_CINDY_EMBED_MAX_CHARS_PER_TEXT} 字符)。` +
          '请按语义切块后再嵌 —— 交给上游截断会让向量代表被截掉后半段的文本。',
        errorCode: 'INVALID_PARAMS',
      };
    }
    const totalChars = texts.reduce((sum, t) => sum + t.length, 0);
    if (totalChars > GHOST_CINDY_EMBED_MAX_TOTAL_CHARS) {
      return {
        ok: false,
        message: `本批合计 ${totalChars} 字符,超出单批上限 ${GHOST_CINDY_EMBED_MAX_TOTAL_CHARS},请分批`,
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (
      p.inputType !== undefined &&
      !GHOST_CINDY_EMBED_INPUT_TYPES.includes(p.inputType as GhostCindyEmbedInputType)
    ) {
      return {
        ok: false,
        message: `inputType 只支持 ${GHOST_CINDY_EMBED_INPUT_TYPES.join(' / ')}(或不传)`,
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (p.dimensions !== undefined && !isPositiveIntWithin(p.dimensions, MAX_EMBED_DIMENSIONS)) {
      return {
        ok: false,
        message: `dimensions 不合法(1–${MAX_EMBED_DIMENSIONS} 的整数,或不传)`,
        errorCode: 'INVALID_PARAMS',
      };
    }
    if (
      p.callId !== undefined &&
      (typeof p.callId !== 'string' || p.callId.length === 0 || p.callId.length > MAX_CALL_ID_LEN)
    ) {
      return {
        ok: false,
        message: 'callId 不合法(1–128 字符的字符串,或不传)',
        errorCode: 'INVALID_PARAMS',
      };
    }
    const callId = (p.callId as string | undefined) ?? 'unattributed';

    const embed = this.deps.embedText;
    const embedDocs = this.deps.embedDocuments;
    const getConfig = this.deps.getEmbedConfig;
    if (!embed || !getConfig) {
      return { ok: false, message: '主机当前不支持文本转向量(能力未接线)', errorCode: 'INTERNAL' };
    }
    if (isContextual && !embedDocs) {
      return {
        ok: false,
        message: '主机当前不支持上下文化嵌入(能力未接线)',
        errorCode: 'INTERNAL',
      };
    }
    const cfg = getConfig();
    if (cfg.models.length === 0 || cfg.defaults === null) {
      if (this.isModelAccessTransient()) {
        return { ok: false, message: MODEL_ACCESS_TRANSIENT_MESSAGE, errorCode: 'INTERNAL' };
      }
      return {
        ok: false,
        message: '当前没有可用的向量模型(可能已在设置里停用,或该版本未提供该能力)',
        errorCode: 'NO_CANDIDATE',
      };
    }
    const whitelist = new Set(cfg.models.map((m) => m.id));
    let model = cfg.defaults.standard;
    if (p.tier !== undefined) {
      if (typeof p.tier !== 'string' || !(GHOST_MODEL_TIERS as readonly string[]).includes(p.tier)) {
        return {
          ok: false,
          message: `未知档位(可用:${GHOST_MODEL_TIERS.join(' / ')},或不传)`,
          errorCode: 'INVALID_PARAMS',
        };
      }
      model = cfg.defaults[p.tier as GhostModelTier];
    }
    if (p.model !== undefined) {
      if (typeof p.model !== 'string' || !whitelist.has(p.model)) {
        return {
          ok: false,
          message: `不支持的模型(不在主机白名单内)。当前可用:${cfg.models.map((m) => m.id).join(' / ')}`,
          errorCode: 'INVALID_PARAMS',
        };
      }
      model = p.model;
    }
    if (!whitelist.has(model)) {
      return {
        ok: false,
        message: '目录默认的向量模型已不可用(可能刚被停用),本次请求已取消',
        errorCode: 'NO_CANDIDATE',
      };
    }
    if (isContextual && !supportsContextualEmbedding(model)) {
      const label = cfg.models.find((m) => m.id === model)?.label ?? model;
      return {
        ok: false,
        message:
          `${label} 不支持上下文化嵌入(documents)。改用 texts 逐条嵌,` +
          '或显式点名支持的型号(当前为 voyage-context 系列)。',
        errorCode: 'INVALID_PARAMS',
      };
    }

    const inflight = this.inflight.get(ghostId) ?? 0;
    const inflightLimit = this.deps.getInflightLimit?.(ghostId) ?? null;
    if (inflightLimit !== null && inflight >= inflightLimit) {
      return {
        ok: false,
        message: `同时进行的代办已达上限(${inflightLimit} 单),请稍后再试`,
        errorCode: 'RATE_LIMITED',
      };
    }
    this.inflight.set(ghostId, inflight + 1);
    try {
      const common = {
        model,
        ...(p.inputType !== undefined ? { inputType: p.inputType as GhostCindyEmbedInputType } : {}),
        ...(p.dimensions !== undefined ? { dimensions: p.dimensions as number } : {}),
        timeoutMs: GHOST_CINDY_EMBED_TIMEOUT_MS,
      };
      this.deps.log?.info('ghost cindy-request embed_text start', {
        ghostId,
        callId,
        model,
        mode: isContextual ? 'documents' : 'texts',
        count: texts.length,
        docs: isContextual ? documents.length : undefined,
        totalChars,
      });
      const label = cfg.models.find((m) => m.id === model)?.label ?? model;

      if (isContextual) {
        const outcome = await embedDocs!({ documents, ...common });
        const sameShape =
          outcome.embeddings.length === documents.length &&
          outcome.embeddings.every((doc, i) => doc.length === documents[i].length);
        if (!sameShape) {
          this.deps.log?.warn('ghost cindy-request embed_text shape mismatch', {
            ghostId,
            callId,
            expected: documents.map((d) => d.length),
            got: outcome.embeddings.map((d) => d.length),
          });
          return {
            ok: false,
            message: '向量通道返回的分组与请求不一致,本次结果已丢弃',
            errorCode: 'INTERNAL',
          };
        }
        const dim = outcome.embeddings[0]?.[0]?.length ?? 0;
        this.deps.log?.info('ghost cindy-request embed_text done', {
          ghostId,
          callId,
          model: outcome.modelUsed,
          docs: outcome.embeddings.length,
          dim,
        });
        return {
          ok: true,
          documentEmbeddings: outcome.embeddings,
          model,
          ...upstreamModelMeta(model, outcome.modelUsed),
          dim,
          modelLabel: label,
        };
      }

      const outcome = await embed({ texts, ...common });
      if (outcome.embeddings.length !== texts.length) {
        this.deps.log?.warn('ghost cindy-request embed_text length mismatch', {
          ghostId,
          callId,
          expected: texts.length,
          got: outcome.embeddings.length,
        });
        return {
          ok: false,
          message: '向量通道返回条数与请求不一致,本次结果已丢弃',
          errorCode: 'INTERNAL',
        };
      }
      const dim = outcome.embeddings[0]?.length ?? 0;
      this.deps.log?.info('ghost cindy-request embed_text done', {
        ghostId,
        callId,
        model: outcome.modelUsed,
        dim,
      });
      return {
        ok: true,
        embeddings: outcome.embeddings,
        model,
        ...upstreamModelMeta(model, outcome.modelUsed),
        dim,
        modelLabel: label,
      };
    } finally {
      this.releaseInflight(ghostId);
    }
  }

  private takeDepositToken(ghostId: string): boolean {
    const now = Date.now();
    const bucket = this.depositBuckets.get(ghostId);
    if (!bucket) {
      this.depositBuckets.set(ghostId, { tokens: GHOST_CINDY_DEPOSIT_BURST - 1, at: now });
      return true;
    }
    const refilled = Math.floor((now - bucket.at) / GHOST_CINDY_DEPOSIT_REFILL_MS);
    if (refilled > 0) {
      const next = bucket.tokens + refilled;
      if (next >= GHOST_CINDY_DEPOSIT_BURST) {
        bucket.tokens = GHOST_CINDY_DEPOSIT_BURST;
        bucket.at = now;
      } else {
        bucket.tokens = next;
        bucket.at += refilled * GHOST_CINDY_DEPOSIT_REFILL_MS;
      }
    }
    if (bucket.tokens <= 0) return false;
    bucket.tokens -= 1;
    return true;
  }

  private async handleDepositMedia(
    ghostId: string,
    p: { data?: unknown; label?: unknown; callId?: unknown },
  ): Promise<GhostPipeModelResult> {
    const denied = this.gateMediaCapability(ghostId);
    if (denied) return denied;

    const sniff = this.deps.sniffDepositMime;
    const deposit = this.deps.depositMedia;
    const readUsage = this.deps.depositUsageBytes;
    if (!sniff || !deposit || !readUsage) {
      return { ok: false, message: '主机当前不支持媒体寄存(能力未接线)' };
    }

    if (
      p.label !== undefined &&
      (typeof p.label !== 'string' || p.label.length > MAX_DEPOSIT_LABEL_LEN)
    ) {
      return { ok: false, message: `label 不合法(≤${MAX_DEPOSIT_LABEL_LEN} 字符的字符串,或不传)` };
    }
    if (
      p.callId !== undefined &&
      (typeof p.callId !== 'string' || p.callId.length === 0 || p.callId.length > MAX_CALL_ID_LEN)
    ) {
      return { ok: false, message: 'callId 不合法(1–128 字符的字符串,或不传)' };
    }
    const label = p.label as string | undefined;
    const callId = (p.callId as string | undefined) ?? 'unattributed';

    if (typeof p.data !== 'string' || p.data.length === 0) {
      return { ok: false, message: 'data 必须是媒体字节的 base64 字符串(不含 data: 前缀)' };
    }
    const overLimit = `媒体过大(单次寄存上限 ${GHOST_CINDY_DEPOSIT_MAX_BYTES} 字节)`;
    if (p.data.length > MAX_DEPOSIT_B64_CHARS) return { ok: false, message: overLimit };
    if (!BASE64_RE.test(p.data)) {
      return { ok: false, message: 'data 不是合法 base64(不要带 data: 前缀)' };
    }
    const buffer = new Uint8Array(Buffer.from(p.data, 'base64'));
    if (buffer.byteLength === 0) return { ok: false, message: 'data 解码后为空' };
    if (buffer.byteLength > GHOST_CINDY_DEPOSIT_MAX_BYTES) return { ok: false, message: overLimit };

    const mimeType = sniff(buffer);
    if (!mimeType) {
      return {
        ok: false,
        message:
          '不是受支持的媒体类型(按字节识别,不看自报类型):只收图片 / 视频 / 音频 / glb,识别不出一律不入媒体库',
      };
    }

    if (!this.takeDepositToken(ghostId)) {
      return {
        ok: false,
        message:
          `寄存过于频繁(允许 ${GHOST_CINDY_DEPOSIT_BURST} 张突发,之后约每 ` +
          `${Math.round(GHOST_CINDY_DEPOSIT_REFILL_MS / 1000)} 秒 1 张),请稍后重试`,
      };
    }

    const ownerScopeKey = this.deps.getOwnerScopeKey();
    const release = await acquireGhostDepositLock(ghostId);
    try {
      if (this.deps.isOwnerBoundaryPending() || this.deps.getOwnerScopeKey() !== ownerScopeKey) {
        return { ok: false, message: '媒体任务期间账号已切换,本次结果已丢弃' };
      }
      const deniedAfterWait = this.gateMediaCapability(ghostId);
      if (deniedAfterWait) return deniedAfterWait;
      let used: number;
      try {
        used = await readUsage(ghostId);
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.log?.warn('ghost cindy-request deposit_media quota read failed', {
          ghostId,
          callId,
          error: message,
        });
        return { ok: false, message: `寄存失败:配额查询出错(${message})` };
      }
      if (used + buffer.byteLength > GHOST_CINDY_DEPOSIT_QUOTA_BYTES) {
        return {
          ok: false,
          message:
            `寄存配额已满(本插件上限 ${GHOST_CINDY_DEPOSIT_QUOTA_BYTES} 字节,已用 ${used})。` +
            '请对不再需要的寄存物调用 release_media 释放后重试,并如实告知用户。',
        };
      }

      let saved: { url: string; hash: string; ext: string; bytes: number; deduplicated: boolean };
      try {
        saved = await deposit({ ghostId, buffer, mimeType, ...(label ? { label } : {}) });
      } catch (err) {
        const message = err instanceof Error ? err.message : String(err);
        this.deps.log?.warn('ghost cindy-request deposit_media failed', {
          ghostId,
          callId,
          error: message,
        });
        return { ok: false, message: `寄存失败:${message}` };
      }

      let usedAfter = used + saved.bytes;
      try {
        usedAfter = await readUsage(ghostId);
      } catch {
      }
      this.deps.log?.info('ghost cindy-request deposit_media done', {
        ghostId,
        callId,
        hash: saved.hash,
        mime: mimeType,
        bytes: saved.bytes,
        ...(saved.deduplicated ? { deduplicated: true } : {}),
      });
      return {
        ok: true,
        url: saved.url,
        hash: saved.hash,
        ext: saved.ext,
        bytes: saved.bytes,
        deduplicated: saved.deduplicated,
        quotaUsedBytes: usedAfter,
        quotaLimitBytes: GHOST_CINDY_DEPOSIT_QUOTA_BYTES,
      };
    } finally { release(); }
  }

  private async handleReleaseMedia(
    ghostId: string,
    p: { hash?: unknown },
  ): Promise<GhostPipeModelResult> {
    const denied = this.gateMediaCapability(ghostId);
    if (denied) return denied;

    const release = this.deps.releaseDeposit;
    const readUsage = this.deps.depositUsageBytes;
    if (!release || !readUsage) {
      return { ok: false, message: '主机当前不支持媒体寄存(能力未接线)' };
    }
    if (typeof p.hash !== 'string' || !HASH_RE.test(p.hash)) {
      return { ok: false, message: '指纹格式不合法' };
    }
    try {
      const released = await release({ ghostId, hash: p.hash });
      const usedAfter = await readUsage(ghostId);
      if (released) {
        this.deps.log?.info('ghost cindy-request release_media done', { ghostId, hash: p.hash });
      }
      return {
        ok: true,
        released,
        quotaUsedBytes: usedAfter,
        quotaLimitBytes: GHOST_CINDY_DEPOSIT_QUOTA_BYTES,
      };
    } catch (err) {
      const message = err instanceof Error ? err.message : String(err);
      this.deps.log?.warn('ghost cindy-request release_media failed', {
        ghostId,
        hash: p.hash,
        error: message,
      });
      return { ok: false, message: `撤回寄存失败:${message}` };
    }
  }

  private handleQueryJob(ghostId: string, p: { jobId?: unknown }): GhostPipeModelResult {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost || !ghost.enabled) {
      return { ok: false, message: '意识不在可用状态' };
    }
    if (!ghost.manifest.cindy) {
      return { ok: false, message: '本意识未声明 cindy 能力,无权请 Cindy 代办' };
    }
    if (typeof p.jobId !== 'string' || p.jobId.length === 0 || p.jobId.length > MAX_JOB_ID_LEN) {
      return { ok: false, message: 'jobId 不合法(mode:submit 受理时返回的任务号)' };
    }
    const job = this.jobs.get(p.jobId);
    if (!job || job.ghostId !== ghostId) {
      return { ok: false, message: '查无此任务(可能已过期清理或应用重启丢失;请重新提交)' };
    }
    if (job.status === 'running') {
      return {
        ok: true,
        jobId: p.jobId,
        status: 'running',
        elapsedSeconds: Math.round((Date.now() - job.startedAt) / 1000),
      };
    }
    if (job.status === 'failed' || !job.result) {
      return { ok: false, message: `${job.verb}失败:${job.error ?? '未知原因'}` };
    }
    return { ok: true, jobId: p.jobId, status: 'done', ...job.result };
  }
}

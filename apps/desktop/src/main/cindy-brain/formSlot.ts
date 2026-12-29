import { PluginLifecycleInvalidated, type PluginOperation } from './pluginRetirement.js';
import type { InstalledGhost } from '../../shared/ghost.js';
import {
  GHOST_FORM_MIN_INTERVAL_MS,
  coerceGhostFormValues,
  parseGhostFormRequest,
  type GhostFormAnswer,
  type GhostFormSpec,
  type GhostPipeFormResult,
} from '../../shared/ghostForm.js';
import { sanitizeGhostNoticeText } from './notifySlot.js';
import { uiText } from '../uiText.js';

export interface GhostFormShowParams {
  ghostId: string;
  ghostName: string;
  iconDataUrl?: string;
  spec: GhostFormSpec;
}

export type GhostFormUnavailableReason = 'remote' | 'unfocused' | 'window_unavailable';

export type GhostHostedFormResult =
  | { ok: true; value: GhostFormAnswer }
  | {
      ok: false;
      errorCode: 'PERMISSION_DENIED' | 'UNAVAILABLE' | 'BUSY' | 'CANCELLED' | 'LIFECYCLE_INVALIDATED';
      reason?: GhostFormUnavailableReason;
      message: string;
    };

export interface FormSlotDeps {
  beginOperation?(id: string): PluginOperation;
  getGhost(id: string): InstalledGhost | null;
  isRemoteCallActive?(id: string, callId?: string): boolean;
  hasFocusedWindow(): boolean;
  showForm(params: GhostFormShowParams, signal?: AbortSignal): Promise<GhostFormAnswer>;
  now?(): number;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

function fail(
  errorCode: Extract<GhostPipeFormResult, { ok: false }>['errorCode'],
  message: string,
): GhostPipeFormResult {
  return { ok: false, errorCode, message };
}

export class GhostFormSlot {
  private readonly lastAttemptAt = new Map<string, number>();
  private dialogInFlight = false;

  constructor(private readonly deps: FormSlotDeps) {}

  async handleRequest(ghostId: string, payload: unknown): Promise<GhostPipeFormResult> {
    return this.runScoped(
      ghostId,
      () => this.handleCurrentRequest(ghostId, payload),
      (message) => fail('LIFECYCLE_INVALIDATED', message),
    );
  }

  async requestHostForm(
    ghostId: string,
    spec: GhostFormSpec,
    options?: { callId?: string; signal?: AbortSignal },
  ): Promise<GhostHostedFormResult> {
    if (options?.signal?.aborted) return { ok: false, errorCode: 'CANCELLED', message: '请求已取消' };
    return this.runScoped(
      ghostId,
      async () => {
        const ghost = this.deps.getGhost(ghostId);
        if (!ghost?.enabled) return { ok: false, errorCode: 'PERMISSION_DENIED', message: '插件当前未启用' };
        if (this.deps.isRemoteCallActive?.(ghostId, options?.callId)) return this.remoteUnavailable();
        const shown = await this.showDialog(ghost, ghostId, spec, {
          signal: options?.signal,
          logContext: 'ghost host form dialog failed',
        });
        if (!shown.ok) return shown;
        if (options?.signal?.aborted) return { ok: false, errorCode: 'CANCELLED', message: '请求已取消' };
        return shown;
      },
      (message) => ({ ok: false, errorCode: 'LIFECYCLE_INVALIDATED', message }),
    );
  }

  private async runScoped<T>(ghostId: string, work: () => Promise<T>, onInvalidated: (message: string) => T): Promise<T> {
    let operation: PluginOperation | undefined;
    try {
      operation = this.deps.beginOperation?.(ghostId);
      const result = await work();
      if (operation && !operation.current()) throw new PluginLifecycleInvalidated();
      return result;
    } catch (error) {
      if (error instanceof PluginLifecycleInvalidated) return onInvalidated(error.message);
      throw error;
    } finally { operation?.release(); }
  }

  private remoteUnavailable(): Extract<GhostHostedFormResult, { ok: false }> {
    return { ok: false, errorCode: 'UNAVAILABLE', reason: 'remote',
      message: uiText('remotePluginCall.formUiUnsupported', '远程插件调用暂不支持在本机弹出表单，请到插件安装设备操作') };
  }

  private async showDialog(
    ghost: InstalledGhost,
    ghostId: string,
    spec: GhostFormSpec,
    options?: { signal?: AbortSignal; updateRateLimit?: boolean; logContext?: string },
  ): Promise<GhostHostedFormResult> {
    if (this.dialogInFlight) return { ok: false, errorCode: 'BUSY', message: '已有一个表单在等用户填写' };
    if (!this.deps.hasFocusedWindow()) {
      return { ok: false, errorCode: 'UNAVAILABLE', reason: 'unfocused',
        message: 'Cindy 窗口不在前台;表单只在用户正看着 Cindy 时弹出' };
    }
    this.dialogInFlight = true;
    try {
      const params: GhostFormShowParams = {
        ghostId, ghostName: ghost.manifest.name, ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}), spec,
      };
      const value = options?.signal ? await this.deps.showForm(params, options.signal) : await this.deps.showForm(params);
      return { ok: true, value };
    } catch (error) {
      if (error instanceof PluginLifecycleInvalidated) throw error;
      this.deps.log?.warn(options?.logContext ?? 'ghost form dialog failed', {
        ghostId, err: error instanceof Error ? error.message : String(error),
      });
      return { ok: false, errorCode: 'UNAVAILABLE', reason: 'window_unavailable', message: '表单打不开(没有可挂靠的窗口)' };
    } finally {
      this.dialogInFlight = false;
      if (options?.updateRateLimit) this.lastAttemptAt.set(ghostId, this.deps.now?.() ?? Date.now());
    }
  }

  private async handleCurrentRequest(ghostId: string, payload: unknown): Promise<GhostPipeFormResult> {
    const ghost = this.deps.getGhost(ghostId);
    if (!ghost?.enabled || ghost.manifest.form !== true) {
      return fail('PERMISSION_DENIED', '插件未申请表单弹窗权限(form),或当前未启用');
    }
    if (payload && typeof payload === 'object' && 'mobilePageId' in payload) {
      return fail('UNAVAILABLE', '手机上的插件页面暂不支持表单弹窗');
    }
    const reqCallId = payload && typeof payload === 'object' && typeof (payload as Record<string, unknown>).callId === 'string'
      ? ((payload as Record<string, unknown>).callId as string)
      : undefined;
    if (this.deps.isRemoteCallActive?.(ghostId, reqCallId)) {
      const denied = this.remoteUnavailable();
      return fail('UNAVAILABLE', denied.message);
    }
    const parsed = parseGhostFormRequest(payload, sanitizeGhostNoticeText);
    if (!parsed.ok) return fail('INVALID_REQUEST', parsed.message);
    const spec = parsed.value;

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastAttemptAt.get(ghostId);
    this.lastAttemptAt.set(ghostId, now);
    if (last !== undefined && now - last < GHOST_FORM_MIN_INTERVAL_MS) {
      return fail('RATE_LIMITED', '表单请求太频繁,稍后再试');
    }
    const shown = await this.showDialog(ghost, ghostId, spec, { updateRateLimit: true });
    if (!shown.ok) {
      return fail(shown.errorCode === 'BUSY' ? 'BUSY' : 'UNAVAILABLE', shown.message);
    }
    const answer = shown.value;
    this.deps.log?.info('ghost form answered', { ghostId, outcome: answer.outcome });
    if (answer.outcome === 'submit') {
      return { ok: true, outcome: 'submit', values: coerceGhostFormValues(spec.fields, answer.values) };
    }
    if (answer.outcome === 'action' && spec.action) return { ok: true, outcome: 'action', action: spec.action.id };
    return { ok: true, outcome: 'cancel' };
  }
}

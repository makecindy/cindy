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

export interface FormSlotDeps {
  beginOperation?(id: string): PluginOperation;
  getGhost(id: string): InstalledGhost | null;
  isRemoteCallActive?(id: string, callId?: string): boolean;
  hasFocusedWindow(): boolean;
  showForm(params: GhostFormShowParams): Promise<GhostFormAnswer>;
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
    let operation: PluginOperation | undefined;
    try {
      operation = this.deps.beginOperation?.(ghostId);
      const result = await this.handleCurrentRequest(ghostId, payload);
      if (operation && !operation.current()) throw new PluginLifecycleInvalidated();
      return result;
    } catch (error) {
      if (error instanceof PluginLifecycleInvalidated) return fail('LIFECYCLE_INVALIDATED', error.message);
      throw error;
    } finally { operation?.release(); }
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
      return fail('UNAVAILABLE', uiText('remotePluginCall.formUiUnsupported', '远程插件调用暂不支持在本机弹出表单，请到插件安装设备操作'));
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
    if (this.dialogInFlight) return fail('BUSY', '已有一个表单在等用户填写');
    if (!this.deps.hasFocusedWindow()) {
      return fail('UNAVAILABLE', 'Cindy 窗口不在前台;表单只在用户正看着 Cindy 时弹出');
    }

    this.dialogInFlight = true;
    let answer: GhostFormAnswer;
    try {
      answer = await this.deps.showForm({
        ghostId,
        ghostName: ghost.manifest.name,
        ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
        spec,
      });
    } catch (error) {
      if (error instanceof PluginLifecycleInvalidated) throw error;
      this.deps.log?.warn('ghost form dialog failed', {
        ghostId,
        err: error instanceof Error ? error.message : String(error),
      });
      return fail('UNAVAILABLE', '表单打不开(没有可挂靠的窗口)');
    } finally {
      this.dialogInFlight = false;
      this.lastAttemptAt.set(ghostId, this.deps.now?.() ?? Date.now());
    }

    this.deps.log?.info('ghost form answered', { ghostId, outcome: answer.outcome });
    if (answer.outcome === 'submit') {
      return { ok: true, outcome: 'submit', values: coerceGhostFormValues(spec.fields, answer.values) };
    }
    if (answer.outcome === 'action' && spec.action) return { ok: true, outcome: 'action', action: spec.action.id };
    return { ok: true, outcome: 'cancel' };
  }
}

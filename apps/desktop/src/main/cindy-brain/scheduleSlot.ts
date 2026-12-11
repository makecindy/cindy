import { randomUUID } from 'node:crypto';

import { hasDeliveryNamespace, pluginAutomationHostKey } from '../../shared/pluginIdentity.js';
import { installedGhostStoragePart } from '../../shared/pluginIdentity.js';

import {
  GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_MS,
  GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_SUGGESTION_MS,
  GHOST_SCHEDULE_DRAFT_NAME_MAX_CHARS,
  GHOST_SCHEDULE_DRAFT_PROMPT_MAX_CHARS,
  ghostControlPointActive,
  type GhostPipeScheduleDraftResult,
  type GhostScheduleDraftPush,
  type InstalledGhost,
} from '../../shared/ghost.js';
import { sanitizeGhostNoticeText } from './notifySlot.js';

export interface ScheduleSlotDeps {
  getGhost(id: string): InstalledGhost | null;
  sendToWindow(payload: GhostScheduleDraftPush): boolean;
  sendToMobile?(pageId: string, payload: GhostScheduleDraftPush, instanceId: string): boolean;
  now?(): number;
  newRequestId?(): string;
  log?: {
    info: (msg: string, meta?: Record<string, unknown>) => void;
    warn: (msg: string, meta?: Record<string, unknown>) => void;
  };
}

function fail(
  errorCode: Extract<GhostPipeScheduleDraftResult, { ok: false }>['errorCode'],
  message: string,
): GhostPipeScheduleDraftResult {
  return { ok: false, errorCode, message };
}

export function isMainShellWindowUrl(rawUrl: string): boolean {
  if (!rawUrl.trim()) return false;
  let parsed: URL;
  try {
    parsed = new URL(rawUrl);
  } catch {
    return false;
  }
  if (parsed.protocol !== 'file:' && parsed.protocol !== 'http:' && parsed.protocol !== 'https:') {
    return false;
  }
  if (
    parsed.searchParams.has('view') ||
    parsed.searchParams.has('sidebarWindow') ||
    ['direct', 'files', 'recording'].includes(parsed.searchParams.get('mode') ?? '') ||
    ['cloudLoginWindow', 'recordingPreview', 'remoteDesktopViewer', 'resourceUsageWindow',
      'regionScreenshot', 'regionScreenshotEditor', 'regionScreenshotPin', 'quotaTray']
      .some(key => parsed.searchParams.get(key) === '1') ||
    parsed.searchParams.get('secondaryWindow') === '1'
  ) {
    return false;
  }
  const hash = parsed.hash;
  if (hash.includes('/sidebar-window')) return false;
  return true;
}

export class GhostScheduleSlot {
  private readonly lastAttemptAt = new Map<string, number>();

  constructor(private readonly deps: ScheduleSlotDeps) {}

  handleRequest(ghostId: string, payload: unknown): GhostPipeScheduleDraftResult {
    const ghost = this.deps.getGhost(ghostId);
    if (
      !ghost?.enabled ||
      ghost.manifest.agent?.schedule !== true
    ) {
      return fail(
        'PERMISSION_DENIED',
        '插件未申请「可以请你新建自动化任务」权限(agent 槽的 schedule 加档),或当前未启用',
      );
    }
    if (!payload || typeof payload !== 'object' || Array.isArray(payload)) {
      return fail('INVALID_REQUEST', 'schedule-request 载荷必须是对象');
    }
    const request = payload as Record<string, unknown>;
    if (request.preRunCheck !== undefined && typeof request.preRunCheck !== 'boolean')
      return fail('INVALID_REQUEST', 'preRunCheck must be boolean');
    if (request.preRunCheck === true && !ghostControlPointActive(ghost, 'will-schedule-run'))
      return fail('PERMISSION_DENIED', 'The plugin has not been approved for automation checks');
    if (request.mobilePageId !== undefined && (typeof request.mobilePageId !== 'string' || request.mobilePageId.length > 128)) return fail('INVALID_REQUEST', 'Invalid mobile page context');
    if (typeof request.name !== 'string' || request.name.trim().length === 0) {
      return fail('INVALID_REQUEST', 'name 必填且必须是非空字符串(预填的任务名)');
    }
    if (typeof request.prompt !== 'string' || request.prompt.trim().length === 0) {
      return fail(
        'INVALID_REQUEST',
        'prompt 必填且必须是非空字符串(这条任务到点要干什么,用自然语言写)',
      );
    }
    if (request.intervalMs !== undefined) {
      if (typeof request.intervalMs !== 'number' || !Number.isFinite(request.intervalMs)) {
        return fail('INVALID_REQUEST', 'intervalMs 必须是有限数字(毫秒)');
      }
      if (request.intervalMs <= 0) {
        return fail('INVALID_REQUEST', 'intervalMs 必须大于 0');
      }
    }

    const name = sanitizeGhostNoticeText(request.name).slice(0, GHOST_SCHEDULE_DRAFT_NAME_MAX_CHARS);
    const prompt = sanitizeGhostNoticeText(request.prompt).slice(
      0,
      GHOST_SCHEDULE_DRAFT_PROMPT_MAX_CHARS,
    );
    if (!name || !prompt) {
      return fail('INVALID_REQUEST', 'name / prompt 净化后为空');
    }

    const now = this.deps.now?.() ?? Date.now();
    const last = this.lastAttemptAt.get(ghostId);
    this.lastAttemptAt.set(ghostId, now);
    if (last !== undefined && now - last < GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_MS) {
      return fail('RATE_LIMITED', '打开自动化面板的请求太频繁,稍后再试');
    }

    const intervalMs =
      typeof request.intervalMs === 'number'
        ? Math.max(
            Math.floor(request.intervalMs),
            GHOST_SCHEDULE_DRAFT_MIN_INTERVAL_SUGGESTION_MS,
          )
        : undefined;

    const logicalId = ghost.manifest.id;
    const pending = ghost.namespaceState === 'pending' || !hasDeliveryNamespace(ghost);
    const address = pending
      ? `

调用这个插件时只传 ghost_id「${logicalId}」，不要传 namespace。`
      : ghost.namespace
        ? `

调用这个插件时使用 ghost_id「${logicalId}」，namespace 传「${ghost.namespace}」。`
        : `

调用这个插件时使用 ghost_id「${logicalId}」，namespace 传 null。`;
    if (request.primaryDeviceOnly === true && (pending || ghost.namespaceState !== 'confirmed' || ghost.manifest.deviceSync !== true)) {
      return fail('INVALID_REQUEST', 'A confirmed device-sync plugin is required');
    }
    const primaryHostKey = request.primaryDeviceOnly === true
      ? pluginAutomationHostKey(ghost.namespace ?? null, logicalId)
      : undefined;
    const draft: GhostScheduleDraftPush = {
      ...(primaryHostKey ? { primaryHostKey } : {}),
      requestId: this.deps.newRequestId?.() ?? randomUUID(),
      ghostId: logicalId,
      ...(pending ? {} : { namespace: ghost.namespace ?? null }),
      ghostName: ghost.manifest.name,
      ...(ghost.iconDataUrl ? { iconDataUrl: ghost.iconDataUrl } : {}),
      name,
      prompt: prompt + address,
      ...(intervalMs !== undefined ? { intervalMs } : {}),
      ...(request.preRunCheck === true ? { preRunPlugin: { pluginId: installedGhostStoragePart(ghost), onFailure: 'allow' as const } } : {}),
    };
    const delivered = !primaryHostKey && typeof request.mobilePageId === 'string'
      ? this.deps.sendToMobile?.(request.mobilePageId, draft, installedGhostStoragePart(ghost)) : this.deps.sendToWindow(draft);
    if (!delivered) {
      return fail('HOST_NOT_READY', '当前没有可用的宿主窗口');
    }
    this.deps.log?.info('ghost schedule draft requested', {
      ghostId,
      intervalMs: intervalMs ?? null,
      promptChars: prompt.length,
    });
    return { ok: true };
  }
}

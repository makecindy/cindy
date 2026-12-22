import { randomUUID } from 'node:crypto';
import { pluginToolVisible } from '@cindy/plugin-protocol';

import {
  ghostInstallApprovalToken,
  type InstalledGhost,
} from '../../shared/ghost.js';
import {
  installedGhostLogicalIdentity,
  installedGhostStoragePart,
} from '../../shared/pluginIdentity.js';
import { uiText } from '../uiText.js';

export const MAX_REMOTE_GHOST_CALL_HOPS = 1;
export const REMOTE_GHOST_MODEL_IMAGE_BUDGET_BYTES = 1_500_000;

const REMOTE_SETUP_REQUIRED_ERROR_CODES = new Set([
  'AUTH_EXPIRED',
  'AUTH_REQUIRED',
  'SETUP_REQUIRED',
  'TOKEN_EXPIRED',
  'OAUTH_EXPIRED',
  'REAUTH_REQUIRED',
  'UNAUTHORIZED',
]);

export function isRemoteSetupRequiredErrorCode(errorCode: string | undefined): boolean {
  return typeof errorCode === 'string' && REMOTE_SETUP_REQUIRED_ERROR_CODES.has(errorCode);
}

export type RemoteGhostEffectiveToolApproval =
  | 'auto-approve'
  | 'prompt'
  | 'prompt-each-time';

export interface RemoteGhostApprovalSnapshot {
  ghostInstanceId: string;
  ghostId: string;
  namespace?: string | null;
  approvalToken: string;
  catalogVersion: string;
  tools: Record<string, RemoteGhostEffectiveToolApproval>;
}

export interface RemoteGhostCallTrackerEntry {
  ghostInstanceId: string;
  externalCallId: string;
  callerDeviceId: string;
  hop: number;
}

export interface RemoteGhostCallLease {
  readonly localExecutionId: string;
  readonly ghostInstanceId: string;
  readonly externalCallId: string;
  readonly callerDeviceId: string;
  readonly hop: number;
  isActive(): boolean;
  release(): void;
}

const RETAINED_SETTLED_REMOTE_CALL_TTL_MS = 10 * 60_000;
const RETAINED_SETTLED_REMOTE_CALL_MAX = 512;

export class RemoteGhostCallTracker {
  private readonly activeByInstance = new Map<string, Map<string, RemoteGhostCallTrackerEntry>>();
  private readonly activeByLocalExecutionId = new Set<string>();
  private readonly retainedSettledCalls = new Map<string, { ghostInstanceId: string; expiresAt: number }>();
  private readonly now: () => number;

  constructor(options?: { now?: () => number }) {
    this.now = options?.now ?? (() => Date.now());
  }

  private pruneRetainedSettled(currentMs: number): void {
    for (const [callId, rec] of this.retainedSettledCalls) {
      if (rec.expiresAt <= currentMs) {
        this.retainedSettledCalls.delete(callId);
      }
    }
    while (this.retainedSettledCalls.size > RETAINED_SETTLED_REMOTE_CALL_MAX) {
      const oldest = this.retainedSettledCalls.keys().next().value;
      if (oldest === undefined) break;
      this.retainedSettledCalls.delete(oldest);
    }
  }

  private retainSettled(ghostInstanceId: string, localExecutionId: string): void {
    const currentMs = this.now();
    this.retainedSettledCalls.delete(localExecutionId);
    this.retainedSettledCalls.set(localExecutionId, {
      ghostInstanceId,
      expiresAt: currentMs + RETAINED_SETTLED_REMOTE_CALL_TTL_MS,
    });
    this.pruneRetainedSettled(currentMs);
  }

  private hasRetainedSettledCall(ghostInstanceId: string, localCallId: string): boolean {
    const rec = this.retainedSettledCalls.get(localCallId);
    if (!rec) return false;
    if (rec.expiresAt <= this.now()) {
      this.retainedSettledCalls.delete(localCallId);
      return false;
    }
    return rec.ghostInstanceId === ghostInstanceId;
  }

  begin(entry: RemoteGhostCallTrackerEntry): RemoteGhostCallLease {
    const localExecutionId = randomUUID();
    const bucket = this.activeByInstance.get(entry.ghostInstanceId) ?? new Map();
    bucket.set(localExecutionId, entry);
    this.activeByInstance.set(entry.ghostInstanceId, bucket);
    this.activeByLocalExecutionId.add(localExecutionId);

    let released = false;
    return {
      localExecutionId,
      ghostInstanceId: entry.ghostInstanceId,
      externalCallId: entry.externalCallId,
      callerDeviceId: entry.callerDeviceId,
      hop: entry.hop,
      isActive: () => !released && this.activeByInstance.get(entry.ghostInstanceId)?.has(localExecutionId) === true,
      release: () => {
        if (released) return;
        released = true;
        this.activeByLocalExecutionId.delete(localExecutionId);
        const current = this.activeByInstance.get(entry.ghostInstanceId);
        current?.delete(localExecutionId);
        if (current?.size === 0) {
          this.activeByInstance.delete(entry.ghostInstanceId);
        }
        this.retainSettled(entry.ghostInstanceId, localExecutionId);
      },
    };
  }

  hasActiveRemoteCall(ghostInstanceId: string): boolean {
    const bucket = this.activeByInstance.get(ghostInstanceId);
    return bucket !== undefined && bucket.size > 0;
  }

  isRemoteExecution(
    ghostInstanceId: string,
    localCallId?: string,
    isConfirmedLocalCall?: (ghostInstanceId: string, localCallId: string) => boolean,
  ): boolean {
    const trimmed = typeof localCallId === 'string' ? localCallId.trim() : '';
    if (trimmed && this.hasRetainedSettledCall(ghostInstanceId, trimmed)) {
      return true;
    }
    if (!this.hasActiveRemoteCall(ghostInstanceId)) return false;
    if (!trimmed) return true;
    if (this.activeByLocalExecutionId.has(trimmed)) return true;
    if (isConfirmedLocalCall && isConfirmedLocalCall(ghostInstanceId, trimmed)) {
      return false;
    }
    return true;
  }

  activeMaxHopFor(ghostInstanceId: string): number {
    const bucket = this.activeByInstance.get(ghostInstanceId);
    if (!bucket || bucket.size === 0) return 0;
    let maxHop = 0;
    for (const entry of bucket.values()) {
      if (entry.hop > maxHop) maxHop = entry.hop;
    }
    return maxHop;
  }

  activeCount(ghostInstanceId?: string): number {
    if (ghostInstanceId !== undefined) {
      return this.activeByInstance.get(ghostInstanceId)?.size ?? 0;
    }
    let total = 0;
    for (const bucket of this.activeByInstance.values()) {
      total += bucket.size;
    }
    return total;
  }
}

export function buildRemoteGhostToolApprovalSnapshot(
  ghost: InstalledGhost,
  catalogVersion: string,
): RemoteGhostApprovalSnapshot | null {
  if (!ghost.enabled || ghost.approval.state !== 'approved') return null;
  const tools: Record<string, RemoteGhostEffectiveToolApproval> = {};
  for (const decl of ghost.manifest.tools ?? []) {
    if (!pluginToolVisible(ghost.manifest, decl.name, 'model')) continue;
    if (decl.approval === 'each-call') {
      tools[decl.name] = 'prompt-each-time';
    } else if (decl.approval === 'auto' && ghost.approvedAutoTools?.includes(decl.name) === true) {
      tools[decl.name] = 'auto-approve';
    } else {
      tools[decl.name] = 'prompt';
    }
  }
  const logical = installedGhostLogicalIdentity(ghost);
  return {
    ghostInstanceId: installedGhostStoragePart(ghost),
    ghostId: logical.ghostId,
    ...(logical.namespace !== undefined ? { namespace: logical.namespace } : {}),
    approvalToken: ghostInstallApprovalToken(ghost.approval),
    catalogVersion,
    tools,
  };
}

export interface RemoteGhostCallInputCheck {
  attachments?: readonly unknown[];
  dir?: unknown;
  saveDir?: unknown;
  grantOnly?: unknown;
  setupPlan?: unknown;
  args?: Record<string, unknown>;
  hop?: unknown;
}

export type RemoteGhostCallValidationResult =
  | { ok: true; sanitizedArgs: Record<string, unknown>; hop: number }
  | {
    ok: false;
    errorCode:
      | 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED'
      | 'REMOTE_SETUP_UNSUPPORTED'
      | 'REMOTE_HOP_LIMIT_EXCEEDED';
    message: string;
  };

export function validateRemoteGhostCallInput(
  input: RemoteGhostCallInputCheck,
): RemoteGhostCallValidationResult {
  const hop = typeof input.hop === 'number' && Number.isInteger(input.hop) && input.hop >= 0
    ? input.hop
    : 0;
  if (hop >= MAX_REMOTE_GHOST_CALL_HOPS) {
    return {
      ok: false,
      errorCode: 'REMOTE_HOP_LIMIT_EXCEEDED',
      message: uiText('remotePluginCall.hopLimitExceeded', '已达到跨设备插件调用最大跳数限制，禁止嵌套跨设备调用插件。'),
    };
  }
  if (input.setupPlan !== undefined && input.setupPlan !== null) {
    return {
      ok: false,
      errorCode: 'REMOTE_SETUP_UNSUPPORTED',
      message: uiText('remotePluginCall.setupUnsupported', '跨设备暂不支持远程登录或配置插件，请到插件安装设备完成配置后再试。'),
    };
  }
  if (
    (Array.isArray(input.attachments) && input.attachments.length > 0)
    || (typeof input.dir === 'string' && input.dir.trim().length > 0)
    || (typeof input.saveDir === 'string' && input.saveDir.trim().length > 0)
    || input.grantOnly === true
  ) {
    return {
      ok: false,
      errorCode: 'REMOTE_LOCAL_RESOURCE_UNSUPPORTED',
      message: uiText('remotePluginCall.localResourceUnsupported', '跨设备插件调用暂不支持传递本地附件或工作目录参数。'),
    };
  }
  const rawArgs = input.args && typeof input.args === 'object' && !Array.isArray(input.args)
    ? input.args
    : {};
  if ('session_context' in rawArgs) {
    const { session_context: _dropped, ...rest } = rawArgs;
    void _dropped;
    return { ok: true, sanitizedArgs: rest, hop: hop + 1 };
  }
  return { ok: true, sanitizedArgs: { ...rawArgs }, hop: hop + 1 };
}

const RESERVED_REMOTE_RESULT_KEYS: ReadonlySet<string> = new Set([
  '_meta',
  '_xdt_render_image',
  'producedMedia',
  'xdt_anchor_card_id',
  'xdt_audio_in_card',
  'xdt_audio_tracks',
  'xdt_audio_urls',
  'xdt_card_id',
  'xdt_card_turn_end',
  'xdt_image_url',
  'xdt_image_urls',
  'xdt_images_in_card',
  'xdt_media_inline',
  'xdt_media_produced',
  'xdt_video_url',
  'xdt_video_urls',
]);

const MAX_SANITIZE_DEPTH = 16;

function sanitizeNode(value: unknown, depth: number, seen: WeakSet<object>): unknown {
  if (value === null || value === undefined || typeof value !== 'object') {
    return value;
  }
  if (depth >= MAX_SANITIZE_DEPTH || seen.has(value)) {
    return undefined;
  }
  seen.add(value);
  if (Array.isArray(value)) {
    const out: unknown[] = [];
    for (const item of value) {
      out.push(sanitizeNode(item, depth + 1, seen));
    }
    return out;
  }
  const proto = Object.getPrototypeOf(value);
  if (proto !== Object.prototype && proto !== null) {
    return value;
  }
  const record = value as Record<string, unknown>;
  const out: Record<string, unknown> = {};
  for (const [key, entry] of Object.entries(record)) {
    if (RESERVED_REMOTE_RESULT_KEYS.has(key)) continue;
    const cleaned = sanitizeNode(entry, depth + 1, seen);
    if (cleaned !== undefined) {
      out[key] = cleaned;
    }
  }
  return out;
}

export function sanitizeRemoteGhostCallResult(value: unknown): unknown {
  return sanitizeNode(value, 0, new WeakSet());
}

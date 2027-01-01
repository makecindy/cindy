import { randomUUID } from 'node:crypto';
import { matchesHostIpcOwnerStamp, type HostIpcOwnerStamp } from '@cindy/maker-shared/host-ipc-registry';
import { GhostPreviewSlot } from '../../../../desktop/src/main/cindy-brain/previewSlot.js';
import { GhostScheduleSlot } from '../../../../desktop/src/main/cindy-brain/scheduleSlot.js';
import { GhostTaskViewSlot } from '../../../../desktop/src/main/cindy-brain/taskViewSlot.js';
import {
  ghostPreviewUrlAllowed,
  type GhostPipePreviewResult,
  type GhostPipeScheduleDraftResult,
  type GhostPipeTaskViewResult,
  type InstalledGhost,
} from '../../../../desktop/src/shared/ghost.js';
import type { PluginPreviewRecord } from '../../../../desktop/src/main/loopback-tunnel/pluginPreviewAddresses.js';
import type { HostPromptDocumentTarget } from '../../host-confirmations.js';

export const HOST_PLUGIN_SCHEDULE_DRAFT_CHANNEL = 'ghosts:schedule-draft';
export const HOST_PLUGIN_TASK_VIEW_OPEN_CHANNEL = 'ghosts:task-view-open';
export const HOST_PLUGIN_PREVIEW_OPEN_CHANNEL = 'ghosts:preview-open';

export interface HostPluginWindowOpenCall {
  getGhost(id: string): InstalledGhost | null;
  isLive(): boolean;
  canWrite(): boolean;
  focusedSessionOf(document: string): string | null;
}

export interface HostPluginWindowOpensPorts {
  selectMainDocument(): HostPromptDocumentTarget | null;
  readOwnerStamp(): HostIpcOwnerStamp | null;
  rememberPreview?(record: PluginPreviewRecord): void;
  now?(): number;
  newRequestId?(): string;
  log?: {
    info(message: string, meta?: Record<string, unknown>): void;
    warn(message: string, meta?: Record<string, unknown>): void;
  };
}

export interface HostPluginWindowOpens {
  handleScheduleRequest(id: string, payload: unknown, call: HostPluginWindowOpenCall): GhostPipeScheduleDraftResult;
  handleTaskViewRequest(id: string, payload: unknown, call: HostPluginWindowOpenCall): GhostPipeTaskViewResult;
  handlePreviewRequest(id: string, payload: unknown, call: HostPluginWindowOpenCall): GhostPipePreviewResult;
}

interface ActiveCall {
  readonly id: string;
  readonly call: HostPluginWindowOpenCall;
  readonly owner: HostIpcOwnerStamp;
  readonly needsWrite: boolean;
  target?: HostPromptDocumentTarget | null;
  sent: boolean;
}

const UNAVAILABLE = { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: 'The original Cindy window is unavailable' };
const UNSUPPORTED_MOBILE = { ok: false as const, errorCode: 'HOST_NOT_READY' as const, message: 'This Host cannot open a desktop window from a phone plugin page' };

function hasMobilePageId(payload: unknown): boolean {
  return Boolean(
    payload && typeof payload === 'object' && 'mobilePageId' in payload &&
      (payload as { mobilePageId?: unknown }).mobilePageId !== undefined,
  );
}

export function createHostPluginWindowOpens(ports: HostPluginWindowOpensPorts): HostPluginWindowOpens {
  let active: ActiveCall | null = null;

  function admitted(call: ActiveCall): boolean {
    const owner = ports.readOwnerStamp();
    return (call.needsWrite ? call.call.canWrite() : call.call.isLive())
      && !!owner?.dataOwnerId && matchesHostIpcOwnerStamp(owner, call.owner);
  }

  function originalWindow(): HostPromptDocumentTarget | null {
    const call = active;
    if (!call) return null;
    if (call.target === undefined) call.target = ports.selectMainDocument();
    const target = call.target;
    if (!target || target.registration.signal.aborted
      || !matchesHostIpcOwnerStamp(target.registration.owner, call.owner)) return null;
    return target;
  }

  function deliver(channel: string, payload: unknown): boolean {
    const call = active;
    if (!call || call.sent) return false;
    const target = originalWindow();
    if (!target || !admitted(call)) return false;
    call.sent = true;
    return target.send(channel, payload);
  }

  function focusedSessionId(): string | null {
    const target = originalWindow();
    return target && active ? active.call.focusedSessionOf(target.registration.document) : null;
  }

  const getGhost = (id: string) => (active?.id === id ? active.call.getGhost(id) : null);

  const schedule = new GhostScheduleSlot({
    getGhost,
    sendToWindow: payload => deliver(HOST_PLUGIN_SCHEDULE_DRAFT_CHANNEL, payload),
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.newRequestId ? { newRequestId: ports.newRequestId } : {}),
    ...(ports.log ? { log: ports.log } : {}),
  });
  const taskView = new GhostTaskViewSlot({
    getGhost,
    focusedSessionId,
    consumeUserGesture: () => false,
    broadcast: payload => deliver(HOST_PLUGIN_TASK_VIEW_OPEN_CHANNEL, payload),
    usageActivation: (ghost, instanceId, source) => {
      const owner = active?.owner;
      if (!owner?.dataOwnerId || ghost.approval.state !== 'approved') return undefined;
      return { eventId: randomUUID(), instanceId, kind: 'task-view', source, revision: ghost.approval.revision,
        owner: { dataOwnerId: owner.dataOwnerId, ownerGeneration: owner.ownerGeneration } };
    },
    ...(ports.log ? { log: ports.log } : {}),
  });
  const preview = new GhostPreviewSlot({
    getGhost,
    focusedSessionId,
    broadcast: payload => deliver(HOST_PLUGIN_PREVIEW_OPEN_CHANNEL, payload),
    remember: ({ sessionId, url, linkedOrigins }) => {
      if (!active) return;
      const { id, owner, call } = active;
      ports.rememberPreview?.({
        sessionId, url, linkedOrigins,
        isCurrent: () => {
          const ghost = call.getGhost(id);
          const current = ports.readOwnerStamp();
          return !!current && matchesHostIpcOwnerStamp(current, owner)
            && ghost?.enabled === true
            && [url, ...linkedOrigins].every((address) => ghostPreviewUrlAllowed(ghost.manifest, address));
        },
      });
    },
    ...(ports.now ? { now: ports.now } : {}),
    ...(ports.log ? { log: ports.log } : {}),
  });

  function run<T>(id: string, call: HostPluginWindowOpenCall, needsWrite: boolean, work: () => T, unavailable: T): T {
    const owner = ports.readOwnerStamp();
    if (active || !owner?.dataOwnerId) return unavailable;
    const entry: ActiveCall = { id, call, owner: { ...owner }, needsWrite, sent: false };
    if (!admitted(entry)) return unavailable;
    active = entry;
    try {
      return work();
    } finally {
      active = null;
    }
  }

  return {
    handleScheduleRequest: (id, payload, call) =>
      hasMobilePageId(payload)
        ? UNSUPPORTED_MOBILE
        : run(id, call, true, () => schedule.handleRequest(id, payload), UNAVAILABLE),
    handleTaskViewRequest: (id, payload, call) =>
      hasMobilePageId(payload)
        ? UNSUPPORTED_MOBILE
        : run(id, call, false, () => taskView.handleRequest(id, payload), UNAVAILABLE),
    handlePreviewRequest: (id, payload, call) =>
      hasMobilePageId(payload)
        ? UNSUPPORTED_MOBILE
        : run(id, call, false, () => preview.handleRequest(id, payload), UNAVAILABLE),
  };
}

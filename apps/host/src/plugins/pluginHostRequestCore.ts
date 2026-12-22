import { addAbortListener } from 'node:events';
import type { MachineStatus } from '@cindy/device-link';
import type { CindyMediaCatalogConfig } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalog.js';
import type { LegacyCindyMediaAction } from '../../../desktop/src/main/cindy-brain/cindyMediaCatalogConfigCore.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import {
  GHOST_MEDIA_CAPABILITIES,
  type GhostCindyPreferenceResult,
  type GhostMediaCapability,
  type GhostResourceUsageResult,
  type InstalledGhost,
} from '../../../desktop/src/shared/ghost.js';
import { installedGhostStoragePart } from '../../../desktop/src/shared/pluginIdentity.js';

export interface HostPluginMediaCatalog {
  prepare(): Promise<unknown>;
  config(action: LegacyCindyMediaAction): CindyMediaCatalogConfig;
}

export interface HostPluginHostRequestPorts {
  media(type: 'image' | 'video'): HostPluginMediaCatalog | null;
  machineStatus(): Promise<MachineStatus>;
  warn(message: string, meta: Record<string, unknown>): void;
}

export interface HostPluginHostRequests {
  cindyPreference(
    readGhost: () => InstalledGhost | null,
    capability: unknown,
    isLive: () => boolean,
    signal: AbortSignal,
  ): Promise<GhostCindyPreferenceResult>;
  resourceUsage(readGhost: () => InstalledGhost | null, isLive: () => boolean): Promise<GhostResourceUsageResult>;
}

const RESOURCE_SAMPLE_REUSE_MS = 1_000;
const REQUEST_EXPIRED = '插件请求已失效';

const measured = (value: unknown): number | null =>
  typeof value === 'number' && Number.isFinite(value) && value >= 0 ? value : null;

function mediaAdmission(
  ghost: InstalledGhost | null,
  capability: GhostMediaCapability,
): Extract<GhostCindyPreferenceResult, { ok: false }> | null {
  const [type, action] = capability.split('.') as ['image' | 'video', LegacyCindyMediaAction];
  if (!ghost?.enabled) return { ok: false, errorCode: 'NOT_AVAILABLE', message: '插件当前不可用' };
  if (!(ghost.manifest.cindy?.[type] ?? []).includes(action)) {
    return { ok: false, errorCode: 'PERMISSION_DENIED', message: `插件未声明 Cindy ${capability} 能力` };
  }
  return null;
}

export function createHostPluginHostRequests(ports: HostPluginHostRequestPorts): HostPluginHostRequests {
  type Sample = { capturedAt: number; machine: MachineStatus | null };
  let latest: Sample | null = null;
  let sampling: Promise<Sample> | null = null;
  let machineFailing = false;

  function sample(): Promise<Sample> {
    if (latest && Date.now() - latest.capturedAt < RESOURCE_SAMPLE_REUSE_MS) return Promise.resolve(latest);
    sampling ??= ports.machineStatus()
      .then(machine => {
        machineFailing = false;
        return machine;
      }, (error: unknown) => {
        if (!machineFailing) ports.warn('plugin resource usage machine sample failed', { errorName: error instanceof Error ? error.name : typeof error });
        machineFailing = true;
        return null;
      })
      .then(machine => (latest = { capturedAt: Date.now(), machine }))
      .finally(() => { sampling = null; });
    return sampling;
  }

  return {
    async cindyPreference(readGhost, capability, isLive, signal) {
      if (typeof capability !== 'string' || !(GHOST_MEDIA_CAPABILITIES as readonly string[]).includes(capability)) {
        return { ok: false, errorCode: 'INVALID_REQUEST', message: '未知的 Cindy 媒体能力' };
      }
      const mediaCapability = capability as GhostMediaCapability;
      const refused = mediaAdmission(readGhost(), mediaCapability);
      if (refused) return refused;
      const [type, action] = mediaCapability.split('.') as ['image' | 'video', LegacyCindyMediaAction];
      const catalog = ports.media(type);
      if (!catalog) return { ok: false, errorCode: 'NOT_AVAILABLE', message: '当前没有可用的媒体模型' };
      if (signal.aborted || !isLive()) throwIpcError('PERMISSION_DENIED', REQUEST_EXPIRED);
      const prepared = catalog.prepare().catch(() => undefined);
      const cancelled = Promise.withResolvers<void>();
      const subscription = addAbortListener(signal, () => cancelled.resolve());
      try {
        await Promise.race([prepared, cancelled.promise]);
      } finally {
        subscription[Symbol.dispose]();
      }
      if (signal.aborted || !isLive()) throwIpcError('PERMISSION_DENIED', REQUEST_EXPIRED);
      const stillRefused = mediaAdmission(readGhost(), mediaCapability);
      if (stillRefused) return stillRefused;
      const config = catalog.config(action);
      const selected = config.models.find(model => model.id === config.defaults?.standard);
      if (!selected) return { ok: false, errorCode: 'NOT_AVAILABLE', message: '当前没有可用的媒体模型' };
      return { ok: true, capability: mediaCapability, modelId: selected.id, providerId: selected.providerId };
    },

    async resourceUsage(readGhost, isLive) {
      const ghost = readGhost();
      const part = ghost?.enabled ? installedGhostStoragePart(ghost) : null;
      const current = () => {
        const now = readGhost();
        return part !== null && isLive() && now?.enabled === true && installedGhostStoragePart(now) === part;
      };
      if (!current()) throwIpcError('PERMISSION_DENIED', REQUEST_EXPIRED);
      const { capturedAt, machine } = await sample();
      if (!current()) throwIpcError('PERMISSION_DENIED', REQUEST_EXPIRED);
      return {
        ok: true,
        capturedAt: new Date(capturedAt).toISOString(),
        machine: {
          memoryTotalBytes: measured(machine?.memory?.totalBytes),
          memoryAvailableBytes: measured(machine?.memory?.availableBytes),
          cpuBusyPercent: measured(machine?.cpu?.busyPercent),
          cpuLogicalCores: measured(machine?.cpu?.logicalCores),
          cpuLoadAverage1m: measured(machine?.cpu?.loadAverage1m),
        },
        plugin: { memoryBytes: null, cpuPercent: null },
        gpu: { memoryBytes: null },
      };
    },
  };
}

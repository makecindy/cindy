import { readFile } from 'node:fs/promises';
import path from 'node:path';
import { DEFAULT_ORCA_COLLABORATION_SETTINGS, parseRemoteWorkerDefault, type OrcaCollaborationSettings } from '@cindy/maker-shared/orca-team';
import { defaultBotRotation, isBotRotationSettings, type BotRotationSettings } from '../../shared/botRotationSettings.js';

export type CollaborationSettings = OrcaCollaborationSettings & { botRotation?: BotRotationSettings };
export const collaborationSettingsDefaults = DEFAULT_ORCA_COLLABORATION_SETTINGS;

export function normalizeCollaborationSettings(raw: unknown): CollaborationSettings {
  if (!raw || typeof raw !== 'object') return { ...collaborationSettingsDefaults };
  const r = raw as Record<string, unknown>;
  const soft = typeof r.workerSoftLimit === 'number' ? r.workerSoftLimit : collaborationSettingsDefaults.workerSoftLimit;
  const hard = typeof r.workerHardLimit === 'number' ? r.workerHardLimit : collaborationSettingsDefaults.workerHardLimit;
  const clampedSoft = clamp(soft, 1, 20);
  const remoteWorkerModel = parseRemoteWorkerDefault(r.remoteWorkerModel);
  return {
    ...(isBotRotationSettings(r.botRotation) ? { botRotation: r.botRotation } : {}),
    ...(remoteWorkerModel ? { remoteWorkerModel } : {}),
    workerSoftLimit: clampedSoft,
    workerHardLimit: clamp(hard, clampedSoft, 20),
    workerIdleReleaseMinutes:
      typeof r.workerIdleReleaseMinutes === 'number'
        ? clamp(r.workerIdleReleaseMinutes, 0, 120)
        : collaborationSettingsDefaults.workerIdleReleaseMinutes,
  };
}

function clamp(v: number, min: number, max: number): number {
  if (!Number.isFinite(v)) return min;
  return Math.max(min, Math.min(max, v));
}

export async function readHostCollaborationSettings(profileDir: string) {
  let raw: unknown;
  try {
    raw = JSON.parse(await readFile(path.join(profileDir, 'collaboration-settings.json'), 'utf8'));
  } catch (error) {
    if (!(error instanceof SyntaxError) && (error as NodeJS.ErrnoException).code !== 'ENOENT') throw error;
  }
  const overrides = raw && typeof raw === 'object' && !Array.isArray(raw) ? raw : {};
  const customizedKeys = Object.keys(overrides);
  return {
    ...normalizeCollaborationSettings(overrides),
    isCustomized: customizedKeys.length > 0,
    customizedKeys,
    defaults: { ...collaborationSettingsDefaults },
  };
}

const intervalListeners = new Set<(minutes: number) => void>();

export function onBotRotationIntervalChanged(listener: (minutes: number) => void) {
  intervalListeners.add(listener);
  return () => { intervalListeners.delete(listener); };
}

export function notifyBotRotationIntervalChanged(settings: CollaborationSettings) {
  const minutes = settings.botRotation?.intervalMinutes ?? defaultBotRotation.intervalMinutes;
  for (const listener of intervalListeners) listener(minutes);
}

import { app } from 'electron';
import {
  isPrereleaseAppVersion,
  resolveAutoDiagnosticsDefault,
  resolveEffectiveAutoDiagnosticsEnabled,
} from '@cindy/maker-shared/diagnostic-events';

import type { AutoDiagnosticsDefaultSource } from '../../shared/logUpload';
import * as canaryFlagStore from '../canaryFlagStore';
import { inspectUpdateChannelSettings } from '../updateChannelStore';

export interface AutoDiagnosticsChannel {
  isBeta: boolean;
  isCanary: boolean;
  appVersion: string;
}

export interface AutoDiagnosticsDefault {
  enabled: boolean;
  source: AutoDiagnosticsDefaultSource;
}

export function classifyAutoDiagnosticsDefault(channel: AutoDiagnosticsChannel): AutoDiagnosticsDefault {
  const enabled = resolveAutoDiagnosticsDefault({
    isBeta: channel.isBeta,
    isCanary: channel.isCanary,
    appVersion: channel.appVersion,
  });
  if (!enabled) return { enabled: false, source: 'stable' };
  if (channel.isCanary) return { enabled: true, source: 'canary' };
  if (channel.isBeta) return { enabled: true, source: 'beta' };
  return { enabled: true, source: isPrereleaseAppVersion(channel.appVersion) ? 'prerelease' : 'beta' };
}

export function resolveEffectiveAutoDiagnostics(input: {
  customized: boolean;
  storedEnabled: boolean;
  channelDefault: AutoDiagnosticsDefault;
}): boolean {
  return resolveEffectiveAutoDiagnosticsEnabled({
    userOverride: input.customized ? input.storedEnabled : null,
    defaultEnabled: input.channelDefault.enabled,
  });
}

export class AutoDiagnosticsChannelUnreadableError extends Error {
  constructor(readonly source: 'update-channel' | 'canary-flag') {
    super(`${source} settings are present but unreadable`);
    this.name = 'AutoDiagnosticsChannelUnreadableError';
  }
}

function readBetaChannel(): boolean {
  let inspection: ReturnType<typeof inspectUpdateChannelSettings>;
  try {
    inspection = inspectUpdateChannelSettings();
  } catch {
    throw new AutoDiagnosticsChannelUnreadableError('update-channel');
  }
  if (inspection.status !== 'ready') throw new AutoDiagnosticsChannelUnreadableError('update-channel');
  return inspection.value.enableBeta === true;
}

function readCanaryChannel(): boolean {
  let state: boolean | null;
  try {
    state = canaryFlagStore.readState();
  } catch {
    state = null;
  }
  if (state === null) throw new AutoDiagnosticsChannelUnreadableError('canary-flag');
  return state;
}

function readAppVersion(): string {
  try {
    return app.getVersion();
  } catch {
    return '';
  }
}

export function readAutoDiagnosticsChannel(): AutoDiagnosticsChannel {
  return { isBeta: readBetaChannel(), isCanary: readCanaryChannel(), appVersion: readAppVersion() };
}

export function readAutoDiagnosticsDefault(): AutoDiagnosticsDefault {
  return classifyAutoDiagnosticsDefault(readAutoDiagnosticsChannel());
}

export function readAutoDiagnosticsDefaultForDisplay(): AutoDiagnosticsDefault {
  try {
    return readAutoDiagnosticsDefault();
  } catch {
    return { enabled: false, source: 'stable' };
  }
}

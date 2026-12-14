import type { CindyRegion } from '@cindy/maker-shared/brand-identity';

import type { LogUploadTarget } from './types';

interface InjectedTarget extends LogUploadTarget {
  region: CindyRegion;
}

function injectedRaw(): string {
  return process.env.XDT_LOG_UPLOAD_TARGET ?? '';
}

function isNonEmptyString(value: unknown): value is string {
  return typeof value === 'string' && value.trim().length > 0;
}

const SLS_ENDPOINT_HOST_RE = /^[a-z0-9][a-z0-9-]*\.log\.aliyuncs\.com$/;

const SLS_NAME_RE = /^[a-z0-9][a-z0-9-]*$/;

export function parseInjectedTarget(raw: string): InjectedTarget | null {
  if (!raw.trim()) return null;
  let parsed: unknown;
  try {
    parsed = JSON.parse(raw);
  } catch {
    return null;
  }
  if (!parsed || typeof parsed !== 'object' || Array.isArray(parsed)) return null;
  const r = parsed as Record<string, unknown>;
  if (
    !isNonEmptyString(r.region) ||
    !isNonEmptyString(r.project) ||
    !isNonEmptyString(r.logstore) ||
    !isNonEmptyString(r.endpointHost)
  ) {
    return null;
  }
  const endpointHost = r.endpointHost.trim();
  if (!SLS_ENDPOINT_HOST_RE.test(endpointHost)) return null;
  const project = r.project.trim();
  const logstore = r.logstore.trim();
  if (!SLS_NAME_RE.test(project) || !SLS_NAME_RE.test(logstore)) return null;

  return {
    region: r.region.trim() as CindyRegion,
    project,
    logstore,
    endpointHost,
  };
}

export interface ResolveTargetOptions {
  region: CindyRegion;
  raw?: string;
}

export function resolveLogUploadTarget(options: ResolveTargetOptions): LogUploadTarget | null {
  const injected = parseInjectedTarget(options.raw ?? injectedRaw());
  if (!injected) return null;
  if (injected.region !== options.region) return null;
  return {
    project: injected.project,
    logstore: injected.logstore,
    endpointHost: injected.endpointHost,
  };
}

export function isTargetConfigured(target: LogUploadTarget | null): target is LogUploadTarget {
  return target !== null;
}

export const __testing = { injectedRaw };

import type { AgentKind, AtResourceItem, Maker } from '@cindy/maker-core';
import { throwIpcError } from '../utils/ipcValidate.js';
import {
  finalizeAtProjectAgentResources,
  listAtProjectAgentResources,
  supportsAtProjectAgentResources,
} from './atAgentCatalog.js';

export interface ScanAtResourcesParams {
  workingDir: string;
  cap?: number;
  query?: string;
}

export interface ScanAtResourcesResponse {
  success: boolean;
  error?: string;
  items: AtResourceItem[];
  truncated: boolean;
}

export type ScanAtResourcesMakerPort = Pick<Maker, 'scanAtResources' | 'listCustomizations'>;

export interface ScanAtResourcesOptions {
  /** Desktop-only pre-scan hook (e.g. preparePaletteProjectSkillLinks); skipped on remote invokes. */
  beforeScan?: (workingDir: unknown) => Promise<unknown>;
  log?: { warn(message: string, err?: unknown): void };
}

function parseScanAgentKind(value: unknown): AgentKind {
  if (value === 'claude-code' || value === 'codex' || value === 'pi') return value;
  throwIpcError('INVALID_PARAMS', 'agentKind required');
}

/**
 * Shared `maker:scan-at-resources` handler body used by both Desktop main and Node Host.
 * Zero Electron dependencies; preserves the `{ success, items, truncated, error? }` wire contract.
 */
export async function scanAtResourcesCore(
  maker: ScanAtResourcesMakerPort,
  agentKind: unknown,
  params: unknown,
  options: ScanAtResourcesOptions = {},
): Promise<ScanAtResourcesResponse> {
  try {
    const rawParams =
      params && typeof params === 'object' && !Array.isArray(params)
        ? (params as Record<string, unknown>)
        : null;
    await options.beforeScan?.(rawParams?.workingDir);
    const kind = parseScanAgentKind(agentKind);
    if (!rawParams || typeof rawParams.workingDir !== 'string' || !rawParams.workingDir) {
      throw new Error('workingDir not found');
    }
    const resourceParams: ScanAtResourcesParams = {
      workingDir: rawParams.workingDir,
      ...(typeof rawParams.cap === 'number' ? { cap: rawParams.cap } : {}),
      ...(typeof rawParams.query === 'string' ? { query: rawParams.query } : {}),
    };
    const includeProjectAgents = supportsAtProjectAgentResources(kind);
    const [result, customizationResult] = await Promise.all([
      maker.scanAtResources(kind, resourceParams),
      includeProjectAgents
        ? maker
            .listCustomizations({
              agentKind: 'claude-code',
              workingDirs: [resourceParams.workingDir],
              kinds: ['agent'],
            })
            .catch((err: unknown) => {
              options.log?.warn(
                'Project Agent @ catalog failed; keeping workspace resources available',
                err,
              );
              return null;
            })
        : Promise.resolve(null),
    ]);
    const projectAgents = customizationResult
      ? listAtProjectAgentResources(
          customizationResult.items,
          resourceParams.workingDir,
          resourceParams.query,
        )
      : [];
    const merged = finalizeAtProjectAgentResources(
      kind,
      result.items,
      projectAgents,
      resourceParams.cap,
    );
    return {
      success: true,
      items: merged.items,
      truncated: result.truncated || merged.capped,
    };
  } catch (err) {
    return {
      success: false,
      error: err instanceof Error ? err.message : String(err),
      items: [],
      truncated: false,
    };
  }
}

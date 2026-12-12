import type { AgentSkillCommand } from '@cindy/maker-core';

import { activeOwnerScopeKey } from '../appSessionState.js';
import { createPaletteDiscoveryReuse } from './paletteDiscoveryReuse.js';

export type PaletteSkillListing = { success: true; skills: AgentSkillCommand[] };

export function paletteSkillListReuseKey(fields: {
  agentKind: string;
  workingDir?: string;
  sessionId?: string;
  remoteHostId?: string;
  runtimeGeneration?: string;
}): string {
  return JSON.stringify([
    fields.agentKind,
    fields.workingDir ?? null,
    fields.sessionId ?? null,
    fields.remoteHostId ?? null,
    fields.runtimeGeneration ?? null,
  ]);
}

export const PALETTE_SKILL_LIST_REUSE_MS = 30_000;

export const paletteSkillListReuse = createPaletteDiscoveryReuse<PaletteSkillListing>({
  ttlMs: PALETTE_SKILL_LIST_REUSE_MS,
  scope: activeOwnerScopeKey,
});

export interface PaletteSkillListCacheFacts {
  preparationClean: boolean;
  scanClean: boolean;
  scanComplete: boolean;
  ownerStable: boolean;
  boundaryPending: boolean;
  readOnlyRemote: boolean;
}

export function shouldCachePaletteSkillListing(facts: PaletteSkillListCacheFacts): boolean {
  return (
    facts.preparationClean
    && facts.scanClean
    && facts.scanComplete
    && facts.ownerStable
    && !facts.boundaryPending
    && !facts.readOnlyRemote
  );
}

export function isPalettePreviewRead(forceReload: unknown): boolean {
  return !forceReload;
}

export function paletteRosterReuseTtlMs(facts: {
  inspectedAt?: number;
  inspectionReuseMs: number;
  now?: number;
}): number | undefined {
  if (facts.inspectedAt === undefined) return undefined;
  const remaining = facts.inspectedAt + facts.inspectionReuseMs - (facts.now ?? Date.now());
  return Math.max(0, Math.min(PALETTE_SKILL_LIST_REUSE_MS, remaining));
}

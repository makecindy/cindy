import {
  isChatEmbeddingOwnerStampCurrent,
  parseChatEmbeddingOwnerStamp,
} from '../../../desktop/src/main/maker-host/chat-embedding-owner-stamp.js';
import {
  getPiCompactionSettingsStore,
  readCodexCompactionState,
  readCompactionPct,
  readCompactionState,
  resetCompactionPct,
  resetPiCompactionPct,
  writeCodexServerCompaction,
  writeCompactionPct,
  writePiCompactionPct,
} from '../../../desktop/src/main/maker-host/compaction-settings-store.js';
import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import type { HostIpcBinding, HostIpcHandlerContext, HostIpcResultFields, ResultFields } from './index.js';

export interface MakerCompactionDeps {
  readonly isOwnerBoundaryPending: () => boolean;
}

interface CompactionStateWire {
  pct: number;
  isCustomized: boolean;
  defaultPct: number;
}

interface CodexCompactionWire {
  enabled: boolean;
  isCustomized: boolean;
}

const COMPACTION_STATE_FIELDS = {
  defaultPct: 'required',
  isCustomized: 'required',
  pct: 'required',
} as const satisfies ResultFields<CompactionStateWire>;

const CODEX_COMPACTION_FIELDS = {
  enabled: 'required',
  isCustomized: 'required',
} as const satisfies ResultFields<CodexCompactionWire>;

export const MAKER_COMPACTION_RESULT_FIELDS = {
  'maker:codex-compaction:get': { result: CODEX_COMPACTION_FIELDS },
  'maker:codex-compaction:set': { result: CODEX_COMPACTION_FIELDS },
  'maker:compaction:get-state': { result: COMPACTION_STATE_FIELDS },
  'maker:compaction:reset-pct': { result: COMPACTION_STATE_FIELDS },
  'maker:compaction:set-pct': { result: COMPACTION_STATE_FIELDS },
  'maker:pi-compaction:get-state': { result: COMPACTION_STATE_FIELDS },
  'maker:pi-compaction:reset-pct': { result: COMPACTION_STATE_FIELDS },
  'maker:pi-compaction:set-pct': { result: COMPACTION_STATE_FIELDS },
} as const satisfies HostIpcResultFields;

function codexCompactionWire(): CodexCompactionWire {
  const state = readCodexCompactionState();
  return { enabled: state.value.serverEnabled !== false, isCustomized: state.isCustomized };
}

function compactionWire(): CompactionStateWire {
  const state = readCompactionState();
  return {
    pct: state.value.claudeCodeAutoCompactPct,
    isCustomized: state.isCustomized,
    defaultPct: state.defaults.claudeCodeAutoCompactPct,
  };
}

function piCompactionWire(): CompactionStateWire {
  // Passive store read: NEVER trigger legacy migration file writes on access:'read' (safe under profileHold).
  const store = getPiCompactionSettingsStore();
  store.invalidateIfChanged();
  const state = store.readState();
  return {
    pct: state.value.piAutoCompactPct,
    isCustomized: state.isCustomized,
    defaultPct: state.defaults.piAutoCompactPct,
  };
}

function assertCompactionMutationOwner(
  rawOwner: unknown,
  ctx: HostIpcHandlerContext,
  isOwnerBoundaryPending: () => boolean,
): void {
  const expected = parseChatEmbeddingOwnerStamp(rawOwner);
  if (!expected || expected.ownerGeneration < 0) throwIpcError('INVALID_PARAMS', 'compaction owner stamp required');
  if (!isChatEmbeddingOwnerStampCurrent(expected, ctx.owner, isOwnerBoundaryPending())) {
    throwIpcError('PRECONDITION_FAILED', 'compaction mutation owner changed');
  }
}

/** Registry family `maker-compaction`. */
export function makerCompactionIpcBindings(deps: MakerCompactionDeps): Record<string, HostIpcBinding> {
  return {
    'maker:codex-compaction:get': () => codexCompactionWire(),
    'maker:codex-compaction:set': ([enabled, owner], ctx) => {
      assertCompactionMutationOwner(owner, ctx, deps.isOwnerBoundaryPending);
      if (enabled !== null && typeof enabled !== 'boolean') {
        throwIpcError('INVALID_PARAMS', 'codex compaction enabled must be boolean or null');
      }
      writeCodexServerCompaction(enabled as boolean | null);
      return codexCompactionWire();
    },
    'maker:compaction:get-pct': () => readCompactionPct(),
    'maker:compaction:get-state': () => compactionWire(),
    'maker:compaction:reset-pct': ([owner], ctx) => {
      assertCompactionMutationOwner(owner, ctx, deps.isOwnerBoundaryPending);
      resetCompactionPct();
      return compactionWire();
    },
    'maker:compaction:set-pct': ([pct, owner], ctx) => {
      if (typeof pct !== 'number' || !Number.isFinite(pct)) {
        throwIpcError('INVALID_PARAMS', 'compaction pct required (number)');
      }
      assertCompactionMutationOwner(owner, ctx, deps.isOwnerBoundaryPending);
      writeCompactionPct(pct);
      return compactionWire();
    },
    'maker:pi-compaction:get-pct': () => piCompactionWire().pct,
    'maker:pi-compaction:get-state': () => piCompactionWire(),
    'maker:pi-compaction:reset-pct': ([owner], ctx) => {
      assertCompactionMutationOwner(owner, ctx, deps.isOwnerBoundaryPending);
      resetPiCompactionPct();
      return piCompactionWire();
    },
    'maker:pi-compaction:set-pct': ([pct, owner], ctx) => {
      if (typeof pct !== 'number' || !Number.isFinite(pct)) {
        throwIpcError('INVALID_PARAMS', 'pi compaction pct required (number)');
      }
      assertCompactionMutationOwner(owner, ctx, deps.isOwnerBoundaryPending);
      writePiCompactionPct(pct);
      return piCompactionWire();
    },
  };
}

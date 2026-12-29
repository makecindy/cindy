import { isDraftAppend, validDraftAppendText, type GhostHostUi } from '@cindy/plugin-protocol';
import { isDataOwnerPushStamp, type DataOwnerPushStamp } from '../../shared/dataOwnerPush.js';
import { isPluginInstanceKey } from '../../shared/pluginIdentity.js';
import type { DraftAppendCheck, DraftAppendResult } from '../../shared/pluginUi.js';
import type { NativePluginUiState } from './nativeState.js';

const op = 'check-draft-append-v1';
const fields = new Set(['op', 'instanceId', 'sessionId', 'approvalRevision', 'contributionId', 'stateRevision', 'ownerStamp', 'itemId']);
const id = (value: unknown, limit: number) => typeof value === 'string' && value.length <= limit && !!value.trim();

export function validDraftAppendRequest(value: unknown): value is DraftAppendCheck {
  if (!value || typeof value !== 'object' || Array.isArray(value)) return false;
  const input = value as Partial<DraftAppendCheck>;
  return input.op === op && Object.keys(input).every(key => fields.has(key)) &&
    isDataOwnerPushStamp(input.ownerStamp) && Object.keys(input.ownerStamp).length === 2 &&
    isPluginInstanceKey(input.instanceId) && id(input.instanceId, 256) &&
    id(input.sessionId, 256) && id(input.approvalRevision, 256) && id(input.contributionId, 64) &&
    (!('itemId' in input) || id(input.itemId, 256)) &&
    (input.stateRevision === null || typeof input.stateRevision === 'number' &&
      Number.isSafeInteger(input.stateRevision) && input.stateRevision > 0);
}

interface Authority {
  ghost: { approval: { state: string; revision?: string } };
  readCurrentHost(): GhostHostUi | null | undefined;
}

export function checkDraftAppend(args: readonly unknown[], caller: string, owner: DataOwnerPushStamp,
  lookup: (instance: string) => Authority | undefined, controls: NativePluginUiState): DraftAppendResult {
  const [input] = args;
  if (args.length !== 1 || !validDraftAppendRequest(input)) return { op, ok: false, reason: 'invalid' };
  const stale = { op, ok: false, reason: 'stale' } as const;
  if (input.ownerStamp.dataOwnerId !== owner.dataOwnerId || input.ownerStamp.ownerGeneration !== owner.ownerGeneration) return stale;
  const { instanceId, sessionId, contributionId, itemId } = input;
  const entry = lookup(instanceId);
  if (!entry || entry.ghost.approval.state !== 'approved' || entry.ghost.approval.revision !== input.approvalRevision) return stale;
  const host = entry.readCurrentHost();
  if (host === null) return { op, ok: false, reason: 'unavailable' };
  const action = host?.contributions?.find(c => c.id === contributionId);
  if (!host?.capabilities?.includes('draft') || !action || !isDraftAppend(action) || !!action.dynamicItems !== (itemId !== undefined)) return stale;
  const latest = controls.draftSnapshot(caller, { instanceId, sessionId, id: contributionId }, entry);
  if (latest === undefined || (latest?.revision ?? null) !== input.stateRevision) return stale;
  const state = latest?.state;
  if (state?.disabled || !(state?.visible ?? action.visible ?? !action.dynamicItems)) return stale;
  const item = state?.items?.find(i => i.id === itemId);
  if (action.dynamicItems && (!item || item.disabled || item.visible === false)) return stale;
  const text = action.dynamicItems ? item?.appendText : action.appendText;
  return validDraftAppendText(text) ? { op, ok: true, text } : stale;
}

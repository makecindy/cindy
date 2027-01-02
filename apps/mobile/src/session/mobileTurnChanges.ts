import { isContinuationMessage } from '@cindy/maker-shared/synthetic-trigger';
import {
  dropSyntheticTriggerItems,
  isHiddenSyntheticTriggerItem,
  isHiddenTurnBoundary,
  type MobileMessageRenderItem,
} from '@/session/messageRenderModel';

export interface MobileTurnChangeFile {
  name: string;
  folder?: string;
  additions: number;
  deletions: number;
}

export interface MobileTurnChanges {
  id: string;
  anchorClientId: string;
  fileCount: number;
  additions: number;
  deletions: number;
  files: MobileTurnChangeFile[];
  partial: boolean;
}

function record(value: unknown): Record<string, unknown> | undefined {
  return value && typeof value === 'object' && !Array.isArray(value)
    ? value as Record<string, unknown> : undefined;
}

function count(value: unknown): value is number {
  return typeof value === 'number' && Number.isSafeInteger(value) && value >= 0;
}

export function parseMobileTurnChanges(value: unknown, sessionId: string): MobileTurnChanges | null {
  const summary = record(value);
  if (!summary || summary.sessionId !== sessionId) return null;
  const { id, anchorClientId, fileCount, additions, deletions, files, state } = summary;
  if (typeof id !== 'string' || !id || typeof anchorClientId !== 'string' || !anchorClientId ||
    !count(fileCount) || fileCount === 0 || !count(additions) || !count(deletions) ||
    !Array.isArray(files)) return null;

  const listed = files.slice(0, Math.min(fileCount, 50)).flatMap((value) => {
    const file = record(value);
    if (typeof file?.path !== 'string') return [];
    const segments = file.path.split(/[\\/]/).filter((part) => part !== '.');
    const name = segments.pop();
    if (!name || name === '..') return [];
    const insideTask = segments.length > 0 && segments[0] !== '' && !segments[0]!.includes(':') && !segments.includes('..');
    return [{
      name,
      folder: insideTask ? segments.join('/') : undefined,
      additions: count(file.additions) ? file.additions : 0,
      deletions: count(file.deletions) ? file.deletions : 0,
    }];
  });
  const sameName = new Map<string, number>();
  for (const { name } of listed) sameName.set(name, (sameName.get(name) ?? 0) + 1);
  return {
    id, anchorClientId, fileCount, additions, deletions, partial: state === 'partial',
    files: listed.map(({ folder, ...file }) => folder && sameName.get(file.name)! > 1 ? { ...file, folder } : file),
  };
}

export function insertMobileTurnChanges(
  items: readonly MobileMessageRenderItem[],
  summaries: readonly MobileTurnChanges[],
): readonly MobileMessageRenderItem[] {
  if (summaries.length === 0) return dropSyntheticTriggerItems(items);
  const byAnchor = new Map<string, MobileTurnChanges[]>();
  for (const summary of summaries) {
    const changes = byAnchor.get(summary.anchorClientId) ?? [];
    changes.push(summary);
    byAnchor.set(summary.anchorClientId, changes);
  }

  const result: MobileMessageRenderItem[] = [];
  let pending: MobileTurnChanges[] | undefined;
  let changed = false;
  const finishTurn = () => {
    for (const summary of pending ?? []) {
      changed = true;
      result.push({ type: 'turn_changes', key: `turnchanges-${summary.id}`, summary });
    }
  };
  for (const item of items) {
    if (item.type === 'message' && item.message.kind === 'user') {
      const { source, isSyntheticTrigger } = item.message;
      const anchored = byAnchor.get(source.clientId);
      const followsBatchHead = pending && !anchored && source.agentMeta?.delivery === 'turn' &&
        source.agentMeta.queuedBatchHeadClientId === pending[0]?.anchorClientId;
      if (!followsBatchHead && source.agentMeta?.delivery !== 'steer' &&
        (!isSyntheticTrigger || anchored || isContinuationMessage(source) ||
          isHiddenTurnBoundary(item) || item.message.systemCardType === 'input-handoff')) {
        finishTurn();
        pending = anchored;
        byAnchor.delete(source.clientId);
      }
    }
    if (isHiddenSyntheticTriggerItem(item)) changed = true;
    else result.push(item);
  }
  finishTurn();
  return changed ? result : items;
}

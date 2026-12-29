import { useCallback, useSyncExternalStore } from 'react';
import { subscribeDataOwnerGeneration } from '@/contexts/dataOwnerGeneration';
import { i18n } from '@/i18n';
import { saveChatAttachmentWithToasts, type ChatAttachmentFile } from './chatAttachmentSave';
import { createTransferPercent } from './fileTransferProgress';
import type { SessionFileOrigin } from './sessionFileOrigin';
import { toast } from './toast';

export type DeliverySave =
  | { phase: 'saving'; percent?: number; cancel?: () => void }
  | { phase: 'canceling' }
  | { phase: 'failed' };

type SaveContext = { origin: SessionFileOrigin; workingDir: string };

const saves = new Map<string, DeliverySave>();
const reached = new Map<string, number>();
const listeners = new Set<() => void>();

const keyOf = (ctx: SaveContext, path: string) => JSON.stringify([ctx.origin, path]);

function publish(key: string, save: DeliverySave | null) {
  if (save) saves.set(key, save);
  else saves.delete(key);
  for (const listener of [...listeners]) listener();
}

export async function saveDelivery(ctx: SaveContext, file: ChatAttachmentFile): Promise<void> {
  const key = keyOf(ctx, file.path);
  const active = saves.get(key);
  if (active && active.phase !== 'failed') return;
  const percentOf = createTransferPercent();
  let current = { phase: 'saving' } as DeliverySave;
  const update = (next: DeliverySave | null) => {
    if (saves.get(key) !== current) return;
    if (next) current = next;
    publish(key, next);
  };
  publish(key, current);
  let failed = false;
  try {
    failed = await saveChatAttachmentWithToasts(ctx, file, undefined, {
      onStart: cancel => update({ phase: 'saving', percent: reached.get(key), cancel: () => {
        update({ phase: 'canceling' });
        cancel();
      } }),
      onProgress: event => {
        if (current.phase !== 'saving') return;
        const exact = percentOf(event);
        if (exact === undefined) return;
        const percent = Math.floor(exact);
        if (percent === current.percent) return;
        reached.set(key, percent);
        update({ ...current, percent });
      },
    }) === 'failed';
  } catch {
    failed = true;
    toast.error(i18n.t('chat.userMessage.attachmentSaveFailed'));
  }
  if (!failed && current.phase !== 'canceling') reached.delete(key);
  update(failed && current.phase !== 'canceling' ? { phase: 'failed' } : null);
}

subscribeDataOwnerGeneration(() => {
  reached.clear();
  if (!saves.size) return;
  saves.clear();
  for (const listener of [...listeners]) listener();
});

function subscribe(listener: () => void) {
  listeners.add(listener);
  return () => { listeners.delete(listener); };
}

export function useDeliverySave(ctx: SaveContext, path: string): DeliverySave | undefined {
  const key = keyOf(ctx, path);
  return useSyncExternalStore(subscribe, useCallback(() => saves.get(key), [key]));
}

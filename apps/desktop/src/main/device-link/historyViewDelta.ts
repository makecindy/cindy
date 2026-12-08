import { createHash } from 'node:crypto';
import {
  HISTORY_VIEW_DELTA_SAME, HISTORY_VIEW_DELTA_VERSION,
  type HistoryViewDeltaInfo, type HistoryViewDeltaOptions,
} from '@cindy/device-link';
import type { HistoryMessageSource, HistoryViewPage } from '@cindy/maker-shared/message-window';
import type { HistoryPageShape } from '../localDb/ipc/historyViewReader';

const BASES_PER_VIEW = 4;
const MAX_VIEWS = 128;

interface Base {
  token: string;
  suffix?: string;
  keys: readonly string[];
  fingerprints: ReadonlyMap<string, string>;
}
const views = new Map<string, Base[]>();

const viewKey = (controller: string, sessionId: string) => `${controller}\u0000${sessionId}`;

function remember(key: string, base: Base): void {
  const list = (views.get(key) ?? []).filter((value) => value.token !== base.token);
  list.push(base);
  views.delete(key);
  views.set(key, list.slice(-BASES_PER_VIEW));
  while (views.size > MAX_VIEWS) views.delete(views.keys().next().value!);
}

export function clearHistoryViewDeltas(controller?: string): void {
  if (controller === undefined) {
    views.clear();
    return;
  }
  for (const key of [...views.keys()]) if (key.startsWith(`${controller}\u0000`)) views.delete(key);
}

export function encodeHistoryViewDelta<T extends HistoryMessageSource>(
  controller: string,
  sessionId: string,
  variant: string,
  request: HistoryViewDeltaOptions,
  page: HistoryViewPage<T>,
  shape: HistoryPageShape | undefined,
): HistoryViewPage<T> & { historyDelta?: HistoryViewDeltaInfo } {
  if (!shape || shape.keys.length !== page.items.length
    || page.items.some((item, index) => item.key !== shape.keys[index])
    || new Set(shape.keys).size !== shape.keys.length) return page;
  const fingerprints = new Map<string, string>();
  shape.keys.forEach((key, index) => {
    if (!shape.running.has(key)) fingerprints.set(key, shape.fingerprints[index]);
  });
  const token = createHash('sha256').update(JSON.stringify([variant, shape.revisionSuffix ?? null, shape.keys,
    shape.keys.map((key) => fingerprints.get(key) ?? null)])).digest('base64url').slice(0, 32);
  const key = viewKey(controller, sessionId);
  const base = request.base ? views.get(key)?.find((value) => value.token === request.base) : undefined;
  remember(key, { token, keys: shape.keys, fingerprints, ...(shape.revisionSuffix ? { suffix: shape.revisionSuffix } : {}) });
  const historyDelta: HistoryViewDeltaInfo = {
    version: HISTORY_VIEW_DELTA_VERSION, token,
    ...(shape.revisionSuffix ? { revisionSuffix: shape.revisionSuffix } : {}),
  };
  if (!base || !!base.suffix !== !!shape.revisionSuffix) return { ...page, historyDelta };
  const baseIndex = new Map(base.keys.map((value, index) => [value, index]));
  const items: typeof page.items = [];
  let same = 0;
  let run: { type: typeof HISTORY_VIEW_DELTA_SAME; from: number; count: number } | null = null;
  for (const item of page.items) {
    const previous = base.fingerprints.get(item.key);
    const at = baseIndex.get(item.key);
    if (previous === undefined || at === undefined || previous !== fingerprints.get(item.key)) {
      items.push(item);
      run = null;
      continue;
    }
    same += 1;
    if (run && run.from + run.count === at) run.count += 1;
    else {
      run = { type: HISTORY_VIEW_DELTA_SAME, from: at, count: 1 };
      items.push(run as unknown as (typeof page.items)[number]);
    }
  }
  return same ? { ...page, items, historyDelta: { ...historyDelta, base: base.token } } : { ...page, historyDelta };
}

export function withoutHistoryViewDeltaToken(page: Record<string, unknown>): Record<string, unknown> {
  const delta = page.historyDelta;
  if (!delta || typeof delta !== 'object' || Array.isArray(delta) || !('token' in delta)) return page;
  const { token: _token, ...rest } = delta as Record<string, unknown>;
  return { ...page, historyDelta: rest };
}

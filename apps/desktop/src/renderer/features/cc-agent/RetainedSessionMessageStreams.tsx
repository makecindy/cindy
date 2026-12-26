import { Activity, useEffect, useRef, useState, type ReactNode } from 'react';
import { sessionsStore } from '@/lib/sessionsStore';

export const MAX_RETAINED_SESSION_STREAMS = 4;

export interface RetainedStreamMetadata {
  historyClearedAtMs?: number | null;
  liveChatRealtime?: boolean;
  onBotReadThrough?: unknown;
  groupContextRef?: unknown;
}

export interface RetainedStreamEntry<TProps> {
  key: string;
  sessionId: string;
  clearedAtMs: number | null;
  seenInStore: boolean;
  seenStatus: string | null;
  props: TProps;
}

export function upsertRetainedStreamEntries<TProps>(
  entries: readonly RetainedStreamEntry<TProps>[],
  next: RetainedStreamEntry<TProps>,
  maxEntries = MAX_RETAINED_SESSION_STREAMS,
): RetainedStreamEntry<TProps>[] {
  const existing = entries.find((entry) => entry.key === next.key);
  const merged: RetainedStreamEntry<TProps> = existing
    ? {
        ...next,
        seenInStore: existing.seenInStore || next.seenInStore,
        seenStatus: next.seenStatus ?? existing.seenStatus,
      }
    : next;
  const filtered = entries.filter((entry) => entry.key !== next.key);
  const updated = [...filtered, merged];
  if (updated.length <= maxEntries) return updated;
  return updated.slice(updated.length - maxEntries);
}

export function pruneRetainedStreamEntries<TProps>(
  entries: readonly RetainedStreamEntry<TProps>[],
  activeKey: string,
  isEntryValid: (entry: RetainedStreamEntry<TProps>) => boolean,
): RetainedStreamEntry<TProps>[] {
  let changed = false;
  const kept: RetainedStreamEntry<TProps>[] = [];
  for (const entry of entries) {
    if (entry.key === activeKey || isEntryValid(entry)) {
      kept.push(entry);
    } else {
      changed = true;
    }
  }
  return changed ? kept : (entries as RetainedStreamEntry<TProps>[]);
}

export function RetainedSessionMessageStreams<TProps extends RetainedStreamMetadata>({
  activeKey,
  sessionId,
  retainable,
  streamProps,
  renderStream,
  maxRetained = MAX_RETAINED_SESSION_STREAMS,
}: {
  activeKey: string;
  sessionId: string | undefined;
  retainable: boolean;
  streamProps: TProps;
  renderStream: (props: TProps) => ReactNode;
  maxRetained?: number;
}) {
  const entriesRef = useRef<RetainedStreamEntry<TProps>[]>([]);
  const [, setRevision] = useState(0);

  const canRetain = Boolean(retainable && sessionId);

  if (canRetain && sessionId) {
    const storeSession = sessionsStore.findById(sessionId);
    entriesRef.current = upsertRetainedStreamEntries(
      entriesRef.current,
      {
        key: activeKey,
        sessionId,
        clearedAtMs: streamProps.historyClearedAtMs ?? null,
        seenInStore: Boolean(storeSession),
        seenStatus: storeSession?.status ?? null,
        props: streamProps,
      },
      maxRetained,
    );
  }

  useEffect(() => {
    const prune = () => {
      const next = pruneRetainedStreamEntries(entriesRef.current, activeKey, (entry) => {
        const snapshot = sessionsStore.findById(entry.sessionId);
        if (!snapshot) return !entry.seenInStore;
        const snapshotClearedMs = snapshot.clearedAt ? Date.parse(snapshot.clearedAt) : null;
        if (snapshotClearedMs !== entry.clearedAtMs) return false;
        if (entry.seenStatus && snapshot.status && snapshot.status !== entry.seenStatus) return false;
        return true;
      });
      if (next !== entriesRef.current) {
        entriesRef.current = next;
        setRevision((value) => value + 1);
      }
    };
    prune();
    return sessionsStore.subscribe(prune);
  }, [activeKey]);

  const activeInPool = canRetain && entriesRef.current.some((entry) => entry.key === activeKey);
  const entriesToRender = activeInPool
    ? entriesRef.current
    : [
        ...entriesRef.current.filter((entry) => entry.key !== activeKey),
        {
          key: activeKey,
          sessionId: sessionId ?? '',
          clearedAtMs: streamProps.historyClearedAtMs ?? null,
          seenInStore: false,
          seenStatus: null,
          props: streamProps,
        },
      ];

  return (
    <>
      {entriesToRender.map((entry) => {
        const isActive = entry.key === activeKey;
        const effectiveProps: TProps = isActive
          ? streamProps
          : {
              ...entry.props,
              liveChatRealtime: false,
              onBotReadThrough: undefined,
              groupContextRef: undefined,
            };
        return (
          <Activity key={entry.key} mode={isActive ? 'visible' : 'hidden'}>
            {renderStream(effectiveProps)}
          </Activity>
        );
      })}
    </>
  );
}

/**
 * Keeps scheduler-held session references synchronized with their main-process
 * lifecycle classification. Existing results stay visible while a new batch is
 * fetched, matching the scheduler page's no-empty-frame data policy.
 */

import { useCallback, useEffect, useMemo, useRef, useState, useSyncExternalStore } from 'react';

import { isDataOwnerPushCurrent } from '@/contexts/dataOwnerGeneration';
import { remoteProjectsStore } from '@/features/device-link/remoteProjectsStore';
import * as sessionService from '@/lib/sessionService';
import type { SessionReference } from '../../../../shared/sessionReference';

export function useSessionReferences(
  sessionIds: readonly string[],
  deviceId: string | null = null,
): ReadonlyMap<string, SessionReference> {
  const key = useMemo(
    () =>
      Array.from(new Set(sessionIds.filter(Boolean)))
        .sort()
        .join('\u0000'),
    [sessionIds],
  );
  const ids = useMemo(() => (key ? key.split('\u0000') : []), [key]);
  const idsRef = useRef(ids);
  idsRef.current = ids;
  const requestRevisionRef = useRef(0);
  const [localReferences, setLocalReferences] = useState<ReadonlyMap<string, SessionReference>>(
    () => new Map(),
  );

  // 远程设备会话引用从 remoteProjectsStore 镜像解析，不误查本机 SQLite。
  const remoteSnapshotVersion = useSyncExternalStore(
    remoteProjectsStore.subscribe,
    () => (deviceId ? remoteProjectsStore.getDeviceSessions(deviceId) : null),
  );
  const remoteReferences = useMemo(() => {
    if (!deviceId || ids.length === 0) return new Map<string, SessionReference>();
    const active = remoteSnapshotVersion ?? [];
    const archived = remoteProjectsStore.getDeviceSessions(deviceId, 'archived');
    const byId = new Map([...archived, ...active].map((row) => [row.id, row]));
    const result = new Map<string, SessionReference>();
    for (const id of ids) {
      const row = byId.get(id);
      if (row) {
        const agentKind =
          row.agentKind === 'cc' || row.agentKind === 'codex' || row.agentKind === 'pi'
            ? row.agentKind
            : undefined;
        result.set(id, {
          sessionId: id,
          state: row.status === 'deleted' ? 'deleted' : 'available',
          status:
            row.status === 'active' || row.status === 'archived' || row.status === 'deleted'
              ? row.status
              : undefined,
          title: row.title,
          agentKind,
          agentDeviceId: row.agentDeviceId ?? null,
        });
      }
    }
    return result;
  }, [deviceId, ids, remoteSnapshotVersion]);

  const refresh = useCallback(async () => {
    if (deviceId) return;
    const requestedIds = idsRef.current;
    const revision = ++requestRevisionRef.current;
    if (requestedIds.length === 0) {
      setLocalReferences(new Map());
      return;
    }
    try {
      const resolved = await sessionService.resolveReferences(requestedIds);
      if (requestRevisionRef.current !== revision) return;
      setLocalReferences(new Map(resolved.map((reference) => [reference.sessionId, reference])));
    } catch {
      // Keep the previous snapshot. Navigation performs its own final preflight,
      // so a transient read failure cannot open a known-deleted session.
    }
  }, [deviceId, key]);

  useEffect(() => {
    if (deviceId) return;
    void refresh();
    if (ids.length === 0) return;
    const offPatched = window.electronAPI.localDb.sessionsPush.onPatched(
      ({ sessionId }, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        if (idsRef.current.includes(sessionId)) void refresh();
      },
    );
    const offCreated = window.electronAPI.localDb.sessionsPush.onCreated(
      ({ sessionId }, ownerStamp) => {
        if (!isDataOwnerPushCurrent(ownerStamp)) return;
        if (idsRef.current.includes(sessionId)) void refresh();
      },
    );
    return () => {
      requestRevisionRef.current += 1;
      offPatched();
      offCreated();
    };
  }, [deviceId, refresh]);

  return deviceId ? remoteReferences : localReferences;
}

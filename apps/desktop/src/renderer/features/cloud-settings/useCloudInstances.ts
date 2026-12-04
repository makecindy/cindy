import { useCallback, useEffect, useRef, useState, useSyncExternalStore } from 'react';
import { useTranslation } from 'react-i18next';
import {
  getDataOwnerGeneration,
  isDataOwnerGenerationCurrent,
  subscribeDataOwnerGeneration,
  type DataOwnerGeneration,
} from '@/contexts/dataOwnerGeneration';
import { useConfirmDialog } from '@/components/ui/confirm-dialog-provider';
import type { CloudSettingsRendererApi } from '../../../shared/cloudSettingsClient';
import type { CloudInstanceView } from '../../../shared/cloudInstanceControl';
import { stableInstanceState, canChangeInstancePower } from './instanceState';
import { isForeground, onForegroundChange } from './foreground';
import { cloudBusyRetryAfterMs } from '../../../shared/cloudSettingsErrors';
import { SETTLE_DELAYS_MS, useSettleUnknownByKey } from './useSettleUnknown';
import { cloudRefusalKey } from './refusal';

export type CloudInstancesApi = Pick<
  CloudSettingsRendererApi,
  'instanceList' | 'instanceInitialize' | 'instancePower'
> & {
    onLoginCompleted?(cb: () => void): () => void;
  };
/** A sleep or wake just requested; `uncertain` while its unknown result is read back. */
export type PowerPending = { deviceId: string; action: 'wake' | 'sleep'; uncertain: boolean };
/**
 * What the instance list said about an unknown sleep or wake, or that it could not be read; or that
 * CIS refused it (`refusal` is the message key), which certainly changed nothing.
 */
export type PowerNote = {
  deviceId: string;
  action: 'wake' | 'sleep';
  kind: 'notTaken' | 'unreadable' | 'refused';
  refusal?: string;
};
/** The sleep confirmation, as the card asks it (and as a simulated frame shows it). */
export const sleepConfirmation = (t: (key: string, values?: Record<string, string>) => string, name: string) => ({
  title: t('cloudSettings.instance.sleepTitle', { name }),
  description: t('cloudSettings.instance.sleepBody', { name }),
  confirmText: t('cloudSettings.instance.sleepConfirm'),
  // As the local delete and update confirmations: the main button has focus.
  autoFocusConfirm: true,
});

const powerVerdict = (list: readonly CloudInstanceView[], pending: PowerPending) =>
  list.find((item) => item.deviceId === pending.deviceId)?.desiredState ===
  (pending.action === 'wake' ? 'running' : 'stopped')
    ? 'done'
    : 'notDone';

/**
 * The owner's CIS instance list with its login and power actions, polled once per view:
 * every 30 s, every 5 s while an instance is changing, never while the window is hidden.
 * Reading it never creates, signs in or wakes an instance. New instances are not claimed from the
 * client: only instances the owner already has are listed and managed.
 * A sleep or wake with an unknown result is read back, never submitted again.
 * Each instance sleeps and wakes on its own: one still waking never holds up another.
 */
let cloudInstancesCacheByReader = new WeakMap<
  object,
  { owner: DataOwnerGeneration; instances: CloudInstanceView[] }
>();
subscribeDataOwnerGeneration(() => {
  cloudInstancesCacheByReader = new WeakMap();
});

function readCachedCloudInstances(api: CloudInstancesApi): CloudInstanceView[] | null {
  const cached = cloudInstancesCacheByReader.get(api.instanceList);
  if (!cached || !isDataOwnerGenerationCurrent(cached.owner) || cached.instances.length === 0) {
    return null;
  }
  return cached.instances;
}

function writeCachedCloudInstances(
  api: CloudInstancesApi,
  owner: DataOwnerGeneration,
  instances: CloudInstanceView[],
): void {
  if (!isDataOwnerGenerationCurrent(owner)) return;
  cloudInstancesCacheByReader.set(api.instanceList, { owner, instances });
}

export function useCloudInstances(api: CloudInstancesApi, onOpen: (deviceId: string) => void) {
  const { t } = useTranslation();
  const { confirm } = useConfirmDialog();
  const ownerGeneration = useSyncExternalStore(
    subscribeDataOwnerGeneration,
    getDataOwnerGeneration,
    getDataOwnerGeneration,
  );
  const [instances, setInstances] = useState<CloudInstanceView[] | null>(() => readCachedCloudInstances(api));
  const [busy, setBusy] = useState(false);
  const [error, setError] = useState<string>();
  // Failed list reads, counted so a caller can try again after each (useBlockRetry).
  const [failures, setFailures] = useState(0);
  const [waiting, setWaiting] = useState<string>();
  // Per instance: the sleep or wake under way, and what one that did not happen left to say.
  const [powerPending, setPowerPending] = useState<ReadonlyMap<string, PowerPending>>(
    () => new Map(),
  );
  const [notTaken, setNotTaken] = useState<ReadonlyMap<string, PowerPending['action']>>(
    () => new Map(),
  );
  const [refusedPower, setRefusedPower] = useState<ReadonlyMap<string, PowerNote>>(
    () => new Map(),
  );
  const powerRef = useRef<ReadonlyMap<string, PowerPending>>(new Map());
  const markPower = (deviceId: string, value: PowerPending | undefined) => {
    const next = new Map(powerRef.current);
    if (value) next.set(deviceId, value);
    else next.delete(deviceId);
    powerRef.current = next;
    setPowerPending(next);
  };
  const without = <V,>(map: ReadonlyMap<string, V>, deviceId: string) => {
    if (!map.has(deviceId)) return map;
    const next = new Map(map);
    next.delete(deviceId);
    return next;
  };
  // The service's earliest next list read after it throttled one: polls, retries and reloads wait.
  const notBefore = useRef(0);
  const live = useRef(false),
    inFlight = useRef(false),
    loadTokenRef = useRef(0),
    openWhenReady = useRef<string | undefined>(undefined);
  const settlePower = (verdict: 'done' | 'notDone', pending: PowerPending) => {
    if (!live.current) return;
    // Arrived: wait for it like a confirmed request. Not arrived: say so, and allow it again.
    if (verdict === 'done') markPower(pending.deviceId, { ...pending, uncertain: false });
    else {
      markPower(pending.deviceId, undefined);
      setNotTaken((notes) => new Map(notes).set(pending.deviceId, pending.action));
    }
  };
  const readList = async () => {
    const owner = getDataOwnerGeneration();
    const next = await api.instanceList({});
    if (live.current && isDataOwnerGenerationCurrent(owner)) {
      writeCachedCloudInstances(api, owner, next);
      setInstances(next);
      setError(undefined);
    }
    return next;
  };
  const powerCheck = useSettleUnknownByKey<PowerPending>({
    keyOf: (pending) => pending.deviceId,
    delays: SETTLE_DELAYS_MS.power,
    check: async (pending) => powerVerdict(await readList(), pending),
    onSettled: settlePower,
  });
  const checks = useRef({ power: powerCheck });
  checks.current = { power: powerCheck };
  const load = useCallback(
    async () => {
      if (inFlight.current || Date.now() < notBefore.current) return;
      const token = ++loadTokenRef.current;
      inFlight.current = true;
      try {
        const owner = getDataOwnerGeneration();
        const next = await api.instanceList({});
        if (live.current && isDataOwnerGenerationCurrent(owner)) {
          writeCachedCloudInstances(api, owner, next);
          setInstances(next);
          setError(undefined);
          const { power: powerState } = checks.current;
          for (const pending of powerRef.current.values()) {
            // A list that answers after the read-backs ran out settles them as well.
            if (pending.uncertain && powerState.entries.get(pending.deviceId)?.state === 'unreadable') {
              powerState.stop(pending.deviceId);
              settlePower(powerVerdict(next, pending), pending);
            } else if (
              !pending.uncertain &&
              next.some(
                (item) =>
                  item.deviceId === pending.deviceId &&
                  powerVerdict([item], pending) === 'done' &&
                  stableInstanceState(item),
              )
            )
              markPower(pending.deviceId, undefined);
          }
          // "It did not go to sleep" holds until the instance gets there some other way.
          const arrived = (deviceId: string, action: PowerPending['action']) =>
            next.some(
              (v) =>
                v.deviceId === deviceId &&
                powerVerdict([v], { deviceId, action, uncertain: false }) === 'done',
            );
          setNotTaken((notes) => {
            let kept = notes;
            for (const [deviceId, action] of notes)
              if (arrived(deviceId, action)) kept = without(kept, deviceId);
            return kept;
          });
          setRefusedPower((notes) => {
            let kept = notes;
            for (const note of notes.values())
              if (arrived(note.deviceId, note.action)) kept = without(kept, note.deviceId);
            return kept;
          });
        }
      } catch (error) {
        const wait = cloudBusyRetryAfterMs(String((error as Error | undefined)?.message));
        if (wait !== null) notBefore.current = Date.now() + wait;
        if (live.current) {
          setError('readFailed');
          setFailures((count) => count + 1);
        }
      } finally {
        if (loadTokenRef.current === token) inFlight.current = false;
      }
    },
    [api],
  );
  const seenOwnerRef = useRef<DataOwnerGeneration>(ownerGeneration);
  useEffect(() => {
    live.current = true;
    if (seenOwnerRef.current !== ownerGeneration) {
      seenOwnerRef.current = ownerGeneration;
      loadTokenRef.current += 1;
      inFlight.current = false;
      setInstances(readCachedCloudInstances(api));
      setError(undefined);
    }
    void load();
    return () => {
      live.current = false;
    };
  }, [api, load, ownerGeneration]);
  useEffect(
    () =>
      api.onLoginCompleted?.(() => {
        void load();
      }),
    [api, load],
  );
  const checking = [...powerCheck.entries.values()].some((entry) => entry.state === 'checking');
  // An update was just requested from the card's dialog: the list is read every 2 s for 30 s, so
  // the card moves from scheduled to updating soon.
  const [hurrying, setHurrying] = useState(0);
  useEffect(() => {
    if (!hurrying) return;
    const timer = setTimeout(() => setHurrying(0), 30_000);
    return () => clearTimeout(timer);
  }, [hurrying]);
  useEffect(() => {
    const pending =
      powerPending.size > 0 || instances?.some((v) => v.loginRequired || !stableInstanceState(v));
    // A hidden or minimised window reads nothing, even with background throttling off; coming
    // back reads once.
    const timer = setInterval(
      () => {
        // While a result is read back on its own schedule, the list waits for it.
        if (isForeground() && !checking) void load();
      },
      hurrying ? 2_000 : pending ? 5_000 : 30_000,
    );
    const stopFollowing = onForegroundChange((foreground) => {
      if (foreground && !checking) void load();
    });
    return () => {
      clearInterval(timer);
      stopFollowing();
    };
  }, [instances, load, powerPending, checking, hurrying]);
  useEffect(() => {
    const completed = instances?.find(
      (v) => v.deviceId === openWhenReady.current && !v.loginRequired && v.ready,
    );
    if (completed) {
      openWhenReady.current = undefined;
      onOpen(completed.deviceId);
    }
  }, [instances, onOpen]);

  const initialize = async (deviceId: string) => {
    await api.instanceInitialize({ deviceId });
    if (live.current) {
      setWaiting(deviceId);
      // An auxiliary login must not navigate the workspace when it completes.
      if (!api.onLoginCompleted) openWhenReady.current = deviceId;
    }
  };
  /** Starts the sign-in of an instance the owner already has. */
  const act = async (deviceId: string) => {
    if (inFlight.current) return;
    inFlight.current = true;
    setBusy(true);
    setError(undefined);
    try {
      await initialize(deviceId);
    } catch (caught) {
      if (live.current) setError(cloudRefusalKey(caught) ?? 'loginFailed');
    } finally {
      inFlight.current = false;
      if (live.current) setBusy(false);
    }
  };
  /**
   * `confirmed`: the user already confirmed this request once (its retry); no second ask.
   * Only this instance's own sleep or wake waits for it; the others stay free.
   */
  const power = async (instance: CloudInstanceView, name: string, options?: { confirmed?: boolean }) => {
    if (
      inFlight.current ||
      powerRef.current.has(instance.deviceId) ||
      error ||
      !canChangeInstancePower(instance)
    )
      return;
    inFlight.current = true;
    setBusy(true);
    const action = instance.desiredState === 'stopped' ? 'wake' : 'sleep';
    let unknown = false;
    try {
      if (action === 'sleep' && !options?.confirmed && !(await confirm(sleepConfirmation(t, name))))
        return;
      if (!live.current) return;
      if (action === 'sleep') {
        if (openWhenReady.current === instance.deviceId) openWhenReady.current = undefined;
        setWaiting((current) => (current === instance.deviceId ? undefined : current));
      }
      setNotTaken((notes) => without(notes, instance.deviceId));
      setRefusedPower((notes) => without(notes, instance.deviceId));
      markPower(instance.deviceId, { deviceId: instance.deviceId, action, uncertain: false });
      await api.instancePower({ deviceId: instance.deviceId, action });
    } catch (caught) {
      const refusal = cloudRefusalKey(caught);
      if (live.current && refusal) {
        // A refusal certainly changed nothing: say why on the card, nothing to read back.
        markPower(instance.deviceId, undefined);
        setRefusedPower((notes) =>
          new Map(notes).set(instance.deviceId, {
            deviceId: instance.deviceId,
            action,
            kind: 'refused',
            refusal,
          }),
        );
      } else if (live.current) {
        unknown = true;
        const pending = { deviceId: instance.deviceId, action, uncertain: true } as const;
        markPower(instance.deviceId, pending);
        void powerCheck.start(pending);
      }
    } finally {
      inFlight.current = false;
      if (live.current) {
        setBusy(false);
        if (!unknown) await load();
      }
    }
  };
  /** What this instance's last unknown sleep or wake turned out to be, or why CIS refused it. */
  const powerNote = (deviceId: string): PowerNote | undefined => {
    const check = powerCheck.entries.get(deviceId);
    if (check?.state === 'unreadable') {
      const { deviceId: target, action } = check.context;
      return { deviceId: target, action, kind: 'unreadable' };
    }
    const refused = refusedPower.get(deviceId);
    if (refused) return refused;
    const action = notTaken.get(deviceId);
    return action && { deviceId, action, kind: 'notTaken' };
  };
  return {
    instances,
    busy,
    error,
    failures,
    /** Reads the list more often for a while, after an update was requested. */
    hurry: () => setHurrying((count) => count + 1),
    waiting,
    /** This instance's own sleep or wake under way, its read-back included. */
    powerPending: (deviceId: string) => powerPending.get(deviceId),
    powerNote,
    /** After this instance's power read-backs ran out: read the list once more. */
    reloadPower: powerCheck.reload,
    load,
    act,
    power,
  };
}

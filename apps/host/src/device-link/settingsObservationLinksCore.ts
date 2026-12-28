import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';

export type DesktopSettingsListener = (version: string | undefined) => void;

export interface LinkSettingsObserver<Store, Epochs, Attached, Context> {
  attach(store: Store, closeEpochs: () => Epochs): Attached;
  binding(args: readonly unknown[], ctx: Context): unknown;
  retire(): void;
}

export interface LinkSettingsObservationPorts<Store, Epochs, Attached, Context> {
  readonly enabled: boolean;
  create(committed: DesktopSettingsListener): LinkSettingsObserver<Store, Epochs, Attached, Context>;
  readonly boundaries?: readonly ((listener: () => void) => () => void)[];
  readonly onMainWindow?: (listener: () => void) => () => void;
}

export type LinkSettingsHook<Store, Epochs, Attached> = {
  desktopSettings(store: Store, closeEpochs: () => Epochs): Attached;
};

type Slot<Store, Epochs, Attached, Context, Link> = {
  readonly observer: LinkSettingsObserver<Store, Epochs, Attached, Context>;
  readonly epochs: Set<string>;
  attached: boolean;
  link?: Link;
};

const MAX_RETIRED_EPOCHS = 256;

function unavailable(): never {
  return throwIpcError('PRECONDITION_FAILED', 'Desktop settings observation has no current Device Link');
}

function messageOf(args: readonly unknown[]) {
  const raw = args[0];
  if (!raw || typeof raw !== 'object' || Array.isArray(raw)) return;
  const { operation, epoch } = raw as { operation?: unknown; epoch?: unknown };
  return { operation, epoch: typeof epoch === 'string' ? epoch : undefined };
}

export function createLinkSettingsObservations<Store, Epochs, Attached, Context, Link extends object>(
  ports: LinkSettingsObservationPorts<Store, Epochs, Attached, Context>,
) {
  let current: Slot<Store, Epochs, Attached, Context, Link> | undefined;
  let disposed = false;
  const retired = new Set<string>();
  const watchers = new Set<{ readonly listener: DesktopSettingsListener; off?: () => void }>();

  function committed(version: string | undefined) {
    for (const watcher of [...watchers]) {
      if (!watchers.has(watcher)) continue;
      try { watcher.listener(version); } catch {}
    }
  }

  function onDesktopSettingsCommitted(listener: DesktopSettingsListener): () => void {
    if (disposed) throwIpcError('PRECONDITION_FAILED', 'Desktop settings observation is disposed');
    const watcher: { readonly listener: DesktopSettingsListener; off?: () => void } = { listener };
    watchers.add(watcher);
    watcher.off = ports.onMainWindow?.(() => { if (watchers.has(watcher)) listener(undefined); });
    if (!watchers.has(watcher)) watcher.off?.();
    return () => {
      watchers.delete(watcher);
      watcher.off?.();
    };
  }

  function remember(epochs: Set<string>, epoch: string) {
    epochs.add(epoch);
    if (epochs.size > MAX_RETIRED_EPOCHS) epochs.delete(epochs.values().next().value!);
  }

  function drop(slot: Slot<Store, Epochs, Attached, Context, Link> | undefined) {
    if (!slot) return;
    if (current === slot) current = undefined;
    slot.observer.retire();
    for (const epoch of slot.epochs) remember(retired, epoch);
    slot.epochs.clear();
  }

  const offs = ports.enabled ? (ports.boundaries ?? []).map(subscribe => subscribe(() => current?.observer.retire())) : [];

  function start(create: (hook: LinkSettingsHook<Store, Epochs, Attached> | Record<string, never>) => Link): Link {
    if (!ports.enabled) return create({});
    if (disposed) throwIpcError('PRECONDITION_FAILED', 'Desktop settings observation is disposed');
    drop(current);
    const slot: Slot<Store, Epochs, Attached, Context, Link> = { observer: ports.create(committed), epochs: new Set(), attached: false };
    current = slot;
    let link: Link;
    try {
      link = create({
        desktopSettings(store, closeEpochs) {
          if (current !== slot || slot.attached || slot.link) throw new Error('Desktop settings observation hook is not current');
          slot.attached = true;
          return slot.observer.attach(store, closeEpochs);
        },
      });
    } catch (error) {
      drop(slot);
      throw error;
    }
    if (current !== slot || !slot.attached) drop(slot);
    else slot.link = link;
    return link;
  }

  function stop(link: Link | null | undefined) {
    if (link && current?.link === link) drop(current);
  }

  function binding(args: readonly unknown[], ctx: Context) {
    const message = messageOf(args);
    if (message?.epoch !== undefined && retired.has(message.epoch)) {
      if (message.operation === 'close') return { epoch: message.epoch, closed: true };
      unavailable();
    }
    const slot = current;
    if (!slot?.link) unavailable();
    const reply = slot.observer.binding(args, ctx);
    if (message?.operation === 'open' && reply && typeof reply === 'object' && typeof (reply as { epoch?: unknown }).epoch === 'string') {
      const epoch = (reply as { epoch: string }).epoch;
      remember(current === slot ? slot.epochs : retired, epoch);
    }
    return reply;
  }

  return {
    start,
    stop,
    binding,
    retire: () => current?.observer.retire(),
    current: () => current?.link,
    onDesktopSettingsCommitted,
    dispose() {
      disposed = true;
      for (const off of offs.splice(0)) off();
      drop(current);
      const ended = [...watchers];
      watchers.clear();
      for (const watcher of ended) watcher.off?.();
    },
  };
}

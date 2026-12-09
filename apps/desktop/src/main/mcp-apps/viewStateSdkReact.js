import { createViewState } from '@cindy/ext-apps';

function disconnected(initial) {
  let value = initial;
  const listeners = new Set();
  return {
    get: () => value,
    subscribe(listener) { listeners.add(listener); return () => listeners.delete(listener); },
    set(next) {
      value = typeof next === 'function' ? next(value) : next;
      for (const listener of listeners) listener();
    },
  };
}

/// <reference path="../../../resources/system-skills/cindy-plugin-creator/references/examples/interactive-pages/cindy-ext-apps.d.ts" />
/** @type {typeof import('@cindy/ext-apps/react').createViewStateHooks} */
export function createViewStateHooks({ useState, useRef, useEffect, useCallback, useSyncExternalStore }) {
  const useStore = useSyncExternalStore ?? ((subscribe, get) => {
    const [, update] = useState(0);
    const value = get();
    useEffect(() => {
      let seen = value;
      const changed = () => {
        const next = get();
        if (!Object.is(seen, next)) { seen = next; update(revision => revision + 1); }
      };
      const stop = subscribe(changed);
      changed();
      return stop;
    }, [subscribe, get]);
    return value;
  });
  function useViewState(app, initial, options) {
    const defaults = useRef(initial);
    const makeSlot = previous => {
      const seed = previous?.app === null && previous.edited ? previous.controller.get() : undefined;
      const controller = app ? createViewState(app, defaults.current, options) : disconnected(seed ?? defaults.current);
      return { app, controller, seed: app ? seed : undefined, mounts: 0, edited: seed !== undefined };
    };
    const [slot, setSlot] = useState(() => makeSlot(undefined));
    let current = slot;
    if (slot.app !== app) {
      current = makeSlot(slot);
      setSlot(current);
    }
    const value = useStore(current.controller.subscribe, current.controller.get, current.controller.get);
    const set = useCallback(next => {
      if (current.seed !== undefined) {
        const seed = current.seed; current.seed = undefined;
        current.controller.set(seed);
      }
      const before = current.controller.get();
      current.controller.set(next);
      current.edited ||= !Object.is(before, current.controller.get());
    }, [current]);
    const visible = current.seed ?? value;
    useEffect(() => {
      if (current.seed !== undefined) {
        const seed = current.seed; current.seed = undefined;
        current.controller.set(seed);
      }
    }, [current]);
    useEffect(() => {
      current.mounts++;
      return () => {
        current.mounts--;
        queueMicrotask(() => {
          if (current.mounts) return;
          if (current.edited && app?.transport) void current.controller.flush().catch(() => {});
        });
      };
    }, [current]);
    return [visible, set];
  }
  return { useViewState };
}

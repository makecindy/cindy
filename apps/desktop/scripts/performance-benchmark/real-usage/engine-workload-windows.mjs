import { withDelivery } from '../suite-deliveries.mjs';
import { withCollectionWindow } from '../collection-window.mjs';

/** Sequential scopes, never nested collection windows. A scope stays open until
 * its owners have settled; ending it marks, opening the next one really freezes
 * and exports it. Requests retain the normal registered-delivery authorization. */
export async function withEngineCaptureWindows(options, action) {
  if (!options.split)
    return withCollectionWindow(options, () =>
      action({
        split: false,
        current: null,
        rotate: async () => {},
      }),
    );
  let active = null,
    index = 0,
    rotating = false;
  const finish = async () => {
    if (!active) return;
    const previous = active;
    active = null;
    previous.release();
    await previous.task;
  };
  const controller = {
    split: true,
    get current() {
      return active
        ? {
            label: active.label,
            windowId: active.request.windowId,
            startEvidence: active.startEvidence,
          }
        : null;
    },
    async rotate(label, { confirmedIdle = false } = {}) {
      if (!confirmedIdle) throw Error('Collection rotation requires confirmed settled owners');
      if (rotating) throw Error('Concurrent collection rotation refused');
      if (!/^[a-z][a-z0-9-]{0,63}$/.test(label)) throw Error('Invalid collection phase');
      rotating = true;
      try {
        await finish();
        const phase = { label, index: index++, request: null, startEvidence: null };
        let ready, failed;
        const started = new Promise((resolve, reject) => {
          ready = resolve;
          failed = reject;
        });
        const held = new Promise((resolve) => {
          phase.release = resolve;
        });
        phase.task = withDelivery(
          {
            root: options.root,
            runId: options.runId,
            sceneId: options.sceneId,
            kind: 'engine-pair/' + label,
          },
          () =>
            withCollectionWindow(
              {
                ...options,
                save: async (name, raw) => {
                  const ref = await options.save(name, raw, { label, index: phase.index });
                  if (name === 'collection-window-start') {
                    phase.request = raw.request;
                    phase.startEvidence = ref;
                    // A switch without the previous export is not a complete pair.
                    if (raw.receipt?.frozen !== true || raw.receipt?.exported !== true)
                      throw Error('Previous collection window freeze/export unconfirmed');
                  }
                  return ref;
                },
              },
              async () => {
                if (!phase.request)
                  throw Error('Pair collection requires an enabled trusted window');
                ready();
                await held;
              },
            ),
        );
        phase.task.catch(failed); // Propagate pre-action failures without an unhandled rejection.
        active = phase;
        try {
          await started;
        } catch (error) {
          active = null;
          throw error;
        }
        return controller.current;
      } finally {
        rotating = false;
      }
    },
  };
  await controller.rotate('setup', { confirmedIdle: true });
  try {
    return await action(controller);
  } finally {
    await finish();
  }
}

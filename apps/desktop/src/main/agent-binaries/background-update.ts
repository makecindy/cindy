import { app } from 'electron';
import { isCindyPersonalRuntime } from '../cindy-make/versionRuntimeIdentity.js';
import { getCachedManifest, onManifestFetched, type Manifest } from '../manifestService.js';
import { getReadyBinaryPath, hotUpdate, isManagedCliDisabled, prepare, prefetch } from './index.js';
import type { ManagedCliKind } from './disabledEnginesCore.js';
import { createLogger } from '../logger.js';

const log = createLogger('agent-binaries/background-update');
let unsubscribe: (() => void) | undefined;
let timer: ReturnType<typeof setTimeout> | undefined;
let controller: AbortController | undefined;
let activeKindTask: { kind: 'claude-code' | 'codex' | 'pi'; controller: AbortController; settled: Promise<void> } | undefined;
let pending: Manifest | undefined;
let running = false;

export async function abortBinaryBackgroundUpdate(kind?: ManagedCliKind): Promise<void> {
  const current = activeKindTask;
  if (!current) return;
  if (!kind || current.kind === kind) {
    current.controller.abort();
    await current.settled;
  }
}

export function startBinaryBackgroundUpdates(): void {
  if (unsubscribe || !app.isPackaged || isCindyPersonalRuntime()) return;
  controller = new AbortController();
  const signal = controller.signal;
  const queue = (manifest: Manifest): void => {
    pending = manifest;
    if (running || timer) return;
    timer = setTimeout(() => { timer = undefined; void run(signal); }, 0);
    timer.unref?.();
  };
  unsubscribe = onManifestFetched(queue);
  timer = setTimeout(() => {
    timer = undefined;
    const manifest = pending ?? getCachedManifest();
    if (manifest) queue(manifest);
  }, 10_000);
  timer.unref?.();
}

async function run(signal: AbortSignal): Promise<void> {
  running = true;
  try {
    while (pending && !signal.aborted) {
      const manifest = pending;
      pending = undefined;
      for (const kind of ['claude-code', 'codex', 'pi'] as const) {
        if (signal.aborted) break;
        if (isManagedCliDisabled(kind)) continue;
        const kindController = new AbortController();
        const kindSignal = AbortSignal.any([signal, kindController.signal]);
        let resolveSettled!: () => void;
        const settled = new Promise<void>((resolve) => { resolveSettled = resolve; });
        activeKindTask = { kind, controller: kindController, settled };
        try {
          if (kind === 'pi') {
            await prefetch(kind, { manifest, signal: kindSignal });
          } else if (!getReadyBinaryPath(kind)) {
            await prepare(kind, { signal: kindSignal, broadcastProgress: false, broadcastFailure: false });
          } else {
            await hotUpdate(kind, { manifest, signal: kindSignal });
          }
        } catch (error) {
          if (kindController.signal.aborted && !signal.aborted) continue;
          throw error;
        } finally {
          resolveSettled();
          if (activeKindTask?.controller === kindController) {
            activeKindTask = undefined;
          }
        }
      }
    }
  } catch {
    log.warn('Binary prefetch stopped; a later update check will retry');
  } finally { running = false; }
}

export function stopBinaryBackgroundUpdates(): void {
  unsubscribe?.();
  unsubscribe = undefined;
  if (timer) clearTimeout(timer);
  timer = undefined;
  activeKindTask?.controller.abort();
  activeKindTask = undefined;
  controller?.abort();
  controller = undefined;
  pending = undefined;
}

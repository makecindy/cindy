/**
 * Dedicated OffscreenCanvas worker for Desktop confetti bursts.
 *
 * Runs particle integration and batched Canvas 2D drawing completely off the
 * renderer main thread so Chromium's Viz compositor presents frames directly
 * from the worker at native refresh rate without blocking React commits,
 * streaming markdown, or user input.
 */
import {
  runConfettiAnimation,
  type ConfettiAnimationHandle,
  type ConfettiRunConfig,
} from './confettiEngine';

export type ConfettiWorkerRequest =
  | { type: 'start'; canvas: OffscreenCanvas; config: ConfettiRunConfig }
  | { type: 'stop' };

export type ConfettiWorkerResponse = { type: 'done' };

let active: ConfettiAnimationHandle | null = null;

self.addEventListener('message', (event: MessageEvent<ConfettiWorkerRequest>) => {
  const message = event.data;
  if (!message) return;

  if (message.type === 'stop') {
    active?.stop();
    active = null;
    return;
  }

  if (message.type === 'start') {
    active?.stop();
    active = runConfettiAnimation(message.canvas, message.config, () => {
      active = null;
      (self as unknown as Worker).postMessage({ type: 'done' } satisfies ConfettiWorkerResponse);
    });
  }
});

export {};

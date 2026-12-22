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

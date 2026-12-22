import { providerShareIdOfAgentDeviceId } from '../../shared/providerShare.js';
import { createSessionVision, sessionVision } from './sessionVision.js';
import { createStepSession } from './stepSession.js';
import { isTerraStreamRoute } from '../../shared/cindyTest.js';
import type { ObserveFrame } from './terraFrames.js';
import sharp from 'sharp';
import { randomInt } from 'node:crypto';
import { REMOTE_DECISION_MAX_STATE_CHARS } from '@cindy/device-link';
import type { CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import { callRemoteDecisions } from '../cindy-evaluate/remoteDecisions.js';

const maximumFrameBytes = 8 * 1024 * 1024;

async function motionPreview(previous: Buffer, frame: Buffer, width: number, height: number) {
  if (
    !Buffer.isBuffer(previous) ||
    !previous.length ||
    previous.length > maximumFrameBytes ||
    previous.equals(frame)
  )
    return;
  try {
    const image = sharp(previous, { limitInputPixels: 16_000_000 });
    const size = await image.metadata();
    if (
      (size.format !== 'png' && size.format !== 'jpeg') ||
      size.width !== width ||
      size.height !== height
    )
      return;
    const preview = await image
      .resize(384, 256, { fit: 'inside', withoutEnlargement: true })
      .jpeg({ quality: 65 })
      .toBuffer();
    if (preview.length <= 96 * 1024 && preview.length + frame.length <= maximumFrameBytes)
      return preview;
  } catch {
    return;
  }
}

export function createSharedVisionRun(
  route: CatalogModelPinRoute,
  parent: AbortSignal,
  current: () => boolean,
  continuous = false,
  gamepad = false,
  tracking = false,
  trackingEffort?: 'low',
) {
  const pinned = { ...route };
  if (typeof tracking !== 'boolean' || (tracking && gamepad !== true)) throw Error('CINDY_TEST_VISION_FAILED');
  if (gamepad && (!continuous || process.platform !== 'win32' || !isTerraStreamRoute(pinned)))
    throw Error('CINDY_TEST_VISION_FAILED');
  const session = createSessionVision(pinned, parent, current, gamepad, tracking, trackingEffort);
  const stamps = new Set<string>();
  function stamp() {
    let code: string;
    do { code = String(randomInt(10_000_000, 100_000_000)); } while (stamps.has(code));
    stamps.add(code);
    return code;
  }
  let terra = session.terra;
  function begin() {
    return continuous && process.platform === 'win32' && isTerraStreamRoute(pinned) && terra
      ? createStepSession({ start: session.start, steer: session.steer }, session.signal, terra.metrics, tracking ? stamp : undefined, undefined, gamepad, tracking)
      : undefined;
  }
  let steps = begin();
  if (tracking && steps && !parent.aborted && current()) session.prepareTracking();
  function close() {
    steps?.close();
    return session.close();
  }
  let busy = false;
  return {
    get terra() { return terra; },
    restartTracking() {
      if (!tracking || busy || !steps || !terra || !current() || session.signal.aborted ||
          terra.metrics.confirmed !== 2 || terra.metrics.stale || !session.resetTracking()) return false;
      steps.close();
      terra = { ...terra, metrics: { sent: 0, accepted: 0, confirmed: 0, stale: 0 } };
      steps = begin();
      return !!steps;
    },
    async invoke(prompt: string, frame: Buffer, cancel: AbortSignal, previousFrame?: Buffer, observe?: ObserveFrame) {
      if (busy) throw Error('CINDY_TEST_VISION_BUSY');
      busy = true;
      try {
        const signal = AbortSignal.any([session.signal, cancel]);
        if (steps) {
          signal.throwIfAborted();
          if (!current()) throw Error('SESSION_CHANGED');
          const proposal = await steps.invoke(prompt, frame, signal);
          signal.throwIfAborted();
          if (!current()) throw Error('SESSION_CHANGED');
          return proposal;
        }
        return await invokeSharedVision(
          pinned,
          prompt,
          frame,
          signal,
          current,
          session.terra && observe
            ? (text, image, signal, preview) => session.invoke(text, image, signal, preview, observe)
            : session.invoke,
          previousFrame,
        );
      } catch (error) {
        if (error instanceof Error && error.message === 'CINDY_TEST_TERRA_STALE') throw error;
        await close();
        throw error;
      } finally {
        busy = false;
      }
    },
    close,
  };
}

export async function invokeSharedVision(
  route: CatalogModelPinRoute,
  prompt: string,
  frame: Buffer,
  signal: AbortSignal,
  current: () => boolean,
  reuse?: ReturnType<typeof createSessionVision>['invoke'],
  previousFrame?: Buffer,
) {
  const { agentDeviceId, providerId, model } = route;
  function assertCurrent() {
    signal.throwIfAborted();
    if (!current()) throw Error('SESSION_CHANGED');
  }
  assertCurrent();
  if (!agentDeviceId || !frame.length || frame.length > maximumFrameBytes)
    throw Error('CINDY_TEST_VISION_UNAVAILABLE');
  const invokeSession = () =>
    reuse ? reuse(prompt, frame, signal) : sessionVision(route, prompt, frame, signal, current);
  const input = sharp(frame, { limitInputPixels: 16_000_000 });
  if (providerShareIdOfAgentDeviceId(agentDeviceId)) {
    const { format, width, height } = await input.metadata();
    if (format !== 'png' && format !== 'jpeg') throw Error('CINDY_TEST_VISION_UNAVAILABLE');
    assertCurrent();
    if (reuse && previousFrame) {
      const preview = await motionPreview(previousFrame, frame, width, height);
      assertCurrent();
      if (preview) return reuse(prompt, frame, signal, preview);
    }
    return invokeSession();
  }
  for (const quality of [85, 60, 35, 18]) {
    const data = (await input.clone().jpeg({ quality }).toBuffer()).toString('base64');
    const state = { prompt, image: { mediaType: 'image/jpeg', data } };
    if (JSON.stringify(state).length > REMOTE_DECISION_MAX_STATE_CHARS) continue;
    assertCurrent();
    const result = await callRemoteDecisions({
      agentDeviceId,
      providerId,
      modelId: model,
      signal,
      assertCurrent,
      state,
      cindyTestVision: true,
      questions: {
        cindyTestVision: {
          type: 'choice',
          instructions: 'cindy-test-vision-v1',
          criteria: { stop: 'stop' },
        },
      },
    }).catch((error: unknown) => {
      if (error instanceof Error && error.message === 'CINDY_TEST_VISION_UNAVAILABLE') return null;
      throw error;
    });
    if (!result) break;
    assertCurrent();
    const answers = result.answers as { cindyTestVision?: { text?: unknown } } | undefined;
    const text = answers?.cindyTestVision?.text;
    if (
      result.ok !== true ||
      result.agent_device_id !== agentDeviceId ||
      result.provider_id !== providerId ||
      result.model !== model ||
      typeof text !== 'string' ||
      !text.trim() ||
      text.length > 8192
    )
      throw Error('CINDY_TEST_VISION_FAILED');
    return text;
  }
  assertCurrent();
  return invokeSession();
}

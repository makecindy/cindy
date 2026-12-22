import { reviewQuestions, reviewState } from './review.js';
import type { CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import { isRecord } from '../cindy-evaluate/decisionQuestions.js';
import type { callEvaluate } from '../cindy-evaluate/service.js';

const stopped = JSON.stringify({ action: 'stop' });
const allowedKeys = new Set(['Space', 'ArrowUp', 'ArrowDown', 'ArrowLeft', 'ArrowRight', 'Tab']);

function validWatch(watch: unknown, state: Record<string, unknown>) {
  if (!isRecord(watch) || Object.keys(watch).length !== 6) return false;
  const { left, top, width, height, below, pixels } = watch;
  const integer = (value: unknown): value is number =>
    typeof value === 'number' && Number.isSafeInteger(value);
  return (
    integer(left) &&
    integer(top) &&
    integer(width) &&
    integer(height) &&
    integer(below) &&
    integer(pixels) &&
    integer(state.width) &&
    integer(state.height) &&
    left >= 0 &&
    top >= 0 &&
    width > 0 &&
    height > 0 &&
    left + width <= state.width &&
    top + height <= state.height &&
    below > 0 &&
    below <= 255 &&
    pixels > 0 &&
    pixels <= width * height
  );
}

function validProposal(proposal: Record<string, unknown>, state: Record<string, unknown>) {
  const { action, observation, x, y, toX, toY, deltaY, key } = proposal;
  if (typeof observation !== 'string' || !observation.trim()) return false;
  const fields = (...names: string[]) =>
    Object.keys(proposal).every(
      (name) => name === 'action' || name === 'observation' || names.includes(name),
    );
  if (action === 'done') return fields();
  if (state.remaining === 0) return false;
  if (action === 'key')
    return (
      fields('key', 'label', 'watch') &&
      typeof key === 'string' &&
      allowedKeys.has(key) &&
      (!Object.hasOwn(proposal, 'watch') || validWatch(proposal.watch, state))
    );
  const coordinate = (value: unknown, bound: unknown) =>
    typeof value === 'number' &&
    Number.isSafeInteger(value) &&
    value >= 0 &&
    (bound === undefined || (typeof bound === 'number' && value < bound));
  if (!coordinate(x, state.width) || !coordinate(y, state.height)) return false;
  if (action === 'click') return fields('x', 'y', 'label');
  if (action === 'drag')
    return (
      fields('x', 'y', 'toX', 'toY', 'label') &&
      coordinate(toX, state.width) &&
      coordinate(toY, state.height)
    );
  return (
    action === 'scroll' &&
    fields('x', 'y', 'deltaY', 'label') &&
    typeof deltaY === 'number' &&
    Number.isSafeInteger(deltaY) &&
    deltaY !== 0
  );
}

export async function reviewDecision(
  evaluate: typeof callEvaluate,
  selection: CatalogModelPinRoute,
  prompt: string,
  image: Buffer | undefined,
  signal: AbortSignal,
  reportStop = false,
): Promise<string> {
  signal.throwIfAborted();
  if (
    image !== undefined ||
    selection.agentDeviceId === 'local' ||
    !selection.model ||
    !selection.providerId
  )
    throw new Error('CINDY_TEST_REMOTE_DECISION_ONLY');
  const separator = prompt.indexOf('\n');
  if (separator < 0) return stopped;
  const state: unknown = JSON.parse(prompt.slice(separator + 1));
  if (!isRecord(state) || typeof state.goal !== 'string' || !state.goal.trim()) return stopped;
  const planning = Number.isInteger(state.maxClicks) && !Object.hasOwn(state, 'proposal');
  const proposal = isRecord(state.proposal) ? state.proposal : undefined;
  const rules = isRecord(state.rules) ? state.rules : undefined;
  const actWhen = rules?.actWhen ?? state.goal;
  const stopWhen = rules?.stopWhen ?? '不满足目标要求或无法确认下一步';
  const passWhen = rules?.passWhen ?? state.goal;
  if (typeof actWhen !== 'string' || typeof stopWhen !== 'string' || typeof passWhen !== 'string')
    return stopped;
  const action = proposal?.action;
  if (!planning && (!proposal || !validProposal(proposal, state))) return stopped;
  const stage = planning ? 'observe' : action === 'done' ? 'verify' : 'act';
  const review = reviewQuestions[stage];
  const result = await evaluate(
    {
      action: 'decisions',
      model_id: selection.model,
      provider_id: selection.providerId,
      agent_device_id: selection.agentDeviceId,
      questions: { review },
      state: JSON.stringify(reviewState(stage, state, { actWhen, stopWhen, passWhen }, proposal)),
    },
    {
      signal,
      assertCurrent: () => signal.throwIfAborted(),
      readImage: async () => {
        throw new Error('CINDY_TEST_REMOTE_DECISION_ONLY');
      },
    },
  );
  signal.throwIfAborted();
  if (
    result.ok !== true ||
    (selection.agentDeviceId
      ? result.source !== 'remote' || result.agent_device_id !== selection.agentDeviceId
      : result.model !== selection.model ||
        result.agent_device_id !== undefined ||
        (selection.providerId === 'xd'
          ? result.source !== undefined && result.source !== 'cindy'
          : result.source !== 'own' || result.provider_id !== selection.providerId)) ||
    !isRecord(result.answers) ||
    !isRecord(result.answers.review)
  )
    throw new Error('CINDY_TEST_REMOTE_UNAVAILABLE');
  const { choice, confidence } = result.answers.review;
  if (
    typeof choice !== 'string' ||
    !Object.hasOwn(review.criteria, choice) ||
    choice === 'stop' ||
    typeof confidence !== 'number' ||
    !Number.isFinite(confidence) ||
    confidence <= 0.5 ||
    confidence > 1
  ) {
    if (reportStop) {
      const weak =
        choice !== 'stop' &&
        typeof choice === 'string' &&
        Object.hasOwn(review.criteria, choice) &&
        typeof confidence === 'number' &&
        confidence >= 0 &&
        confidence <= 0.5;
      throw Error(weak ? 'CINDY_TEST_DECISION_LOW_CONFIDENCE' : 'CINDY_TEST_DECISION_DENIED');
    }
    return stopped;
  }
  if (choice === 'interact') {
    return JSON.stringify({
      plan: actWhen.slice(0, 1000),
      acceptance: passWhen.slice(0, 1000),
    });
  }
  return JSON.stringify({ verdict: choice });
}

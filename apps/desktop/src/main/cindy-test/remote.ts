import { reviewDecision } from './decisionReview.js';
import type { CatalogModelPinRoute } from '../../shared/catalogModelPin.js';
import { listRemoteDecisionModels } from '../cindy-evaluate/remoteDecisions.js';
import { callEvaluate } from '../cindy-evaluate/service.js';

export async function listRemoteChoices() {
  return (await listRemoteDecisionModels()).map((entry) => ({
    model: entry.id,
    providerId: entry.provider_id,
    agentDeviceId: entry.agent_device_id,
    name: entry.device_name + ' · ' + entry.name,
  }));
}

export async function invokeRemote(
  selection: CatalogModelPinRoute,
  prompt: string,
  image: Buffer | undefined,
  signal: AbortSignal,
  reportStop = false,
): Promise<string> {
  if (!selection.agentDeviceId) throw new Error('CINDY_TEST_REMOTE_DECISION_ONLY');
  return invokeDecision(selection, prompt, image, signal, reportStop);
}

export async function invokeDecision(
  selection: CatalogModelPinRoute,
  prompt: string,
  image: Buffer | undefined,
  signal: AbortSignal,
  reportStop = false,
): Promise<string> {
  return reviewDecision(callEvaluate, selection, prompt, image, signal, reportStop);
}

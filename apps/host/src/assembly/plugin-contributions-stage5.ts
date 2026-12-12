import { throwIpcError } from '../../../desktop/src/main/utils/ipcValidate.js';
import { companionPayloadPlugins, type CompanionPayloadPorts } from '../../../desktop/src/main/maker-ipc/companionPayloadPluginsCore.js';
import { createContributionQueryCore, type ContributionQueryPorts } from '../../../desktop/src/main/plugin-contributions/contributionQueryCore.js';
import { createReviewReadStateCore, type ReviewReadPorts } from '../../../desktop/src/main/plugin-contributions/reviewReadStateCore.js';
import type { createHostPluginGateway } from '../plugins/gateway.js';

interface ProfileScope {
  owner: string;
  ownerGeneration: number;
  profileHoldGeneration: number;
  held: boolean;
}
interface AnswerSession { clearedAt: string | number | null; remoteHostId?: string | null; sharedTask: boolean }
export interface PluginContributionPorts {
  scope(): ProfileScope | null;
  query: Omit<ContributionQueryPorts, 'assertCurrent'>;
  reviews(check: () => void): ReviewReadPorts;
  payload: Omit<CompanionPayloadPorts, 'assertCurrent'>;
  caller(): { deviceId: string; sharedTask: boolean } | null;
  session(id: string): AnswerSession | null;
  gateway: Pick<ReturnType<typeof createHostPluginGateway>, 'answerPluginCall'>;
}
export function createPluginContributionsStage5(ports: PluginContributionPorts) {
  function capture() {
    const original = ports.scope();
    if (!original || original.held) throwIpcError('PRECONDITION_FAILED', 'Plugin profile unavailable');
    const { owner, ownerGeneration, profileHoldGeneration } = original;
    const check = () => {
      const now = ports.scope();
      if (!now || now.held || now.owner !== owner || now.ownerGeneration !== ownerGeneration ||
        now.profileHoldGeneration !== profileHoldGeneration) throwIpcError('PRECONDITION_FAILED', 'Plugin profile changed');
    };
    return { check, key: JSON.stringify([owner, ownerGeneration, profileHoldGeneration]) };
  }
  let reviews: { key: string; core: ReturnType<typeof createReviewReadStateCore> } | undefined;
  function reviewState() {
    const { key, check } = capture();
    if (reviews?.key !== key) {
      const review = ports.reviews(check);
      reviews = { key, core: createReviewReadStateCore({ ...review, organizationScope() { check(); return review.organizationScope(); }, assertOwner(owner) { check(); review.assertOwner(owner); } }) };
    }
    return reviews.core;
  }
  const query = () => createContributionQueryCore({ ...ports.query, assertCurrent: capture().check });
  return {
    list: (...args: Parameters<ReturnType<typeof query>['listMyPlugins']>) => query().listMyPlugins(...args),
    detail: (...args: Parameters<ReturnType<typeof query>['myPluginDetail']>) => query().myPluginDetail(...args),
    releases: (...args: Parameters<ReturnType<typeof query>['myPluginReleases']>) => query().myPluginReleases(...args),
    submission: (...args: Parameters<ReturnType<typeof query>['myPluginSubmission']>) => query().myPluginSubmission(...args),
    cancelReview: (...args: Parameters<ReturnType<typeof query>['cancelPluginReview']>) => query().cancelPluginReview(...args),
    reviewUpdates: () => reviewState().reviewUpdates(),
    organizationReviewUpdates: () => reviewState().organizationReviewUpdates(),
    markReviewRead: (id: string, key: string) => reviewState().markReviewRead(id, key),
    companionPayload: (bot: unknown, plugin?: unknown, enabled?: unknown, scope?: unknown) =>
      companionPayloadPlugins({ ...ports.payload, assertCurrent: capture().check }, bot, plugin, enabled, scope),
    async answerPluginCall(id: string, input: unknown) {
      const { check } = capture();
      const source = ports.caller();
      if (!source?.deviceId || source.sharedTask) throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_OWNER_ONLY');
      if (!id || typeof id !== 'string') throwIpcError('INVALID_PARAMS', 'ANSWER_CALL_INVALID_REQUEST');
      const session = ports.session(id);
      check();
      if (!session || session.sharedTask !== false || session.remoteHostId) throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_OWNER_ONLY');
      const clearedAt = session.clearedAt;
      const checkSession = (confirmed?: { clearedAt?: unknown; remoteHostId?: string | null }) => {
        check();
        if (confirmed && (confirmed.clearedAt !== clearedAt || confirmed.remoteHostId))
          throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_CHANGED');
        const latest = ports.session(id);
        if (!latest || latest.remoteHostId || latest.sharedTask !== false || latest.clearedAt !== clearedAt)
          throwIpcError('PRECONDITION_FAILED', 'ANSWER_CALL_CHANGED');
      };
      const result = await ports.gateway.answerPluginCall('device:' + source.deviceId, id, input, checkSession);
      checkSession();
      return result;
    },
  };
}

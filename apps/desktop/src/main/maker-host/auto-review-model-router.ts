import {
  DEDICATED_AUTO_REVIEW_CANDIDATES,
  requestDedicatedAutoReviewCandidateText,
} from '../utility-model/oneShotCandidates.js';
import {
  createAutoReviewModelRouter as createAutoReviewModelRouterCore,
  type AutoReviewModelRouterDeps as AutoReviewModelRouterCoreDeps,
} from './autoReviewModelRouterCore.js';

export {
  AUTO_REVIEW_AUXILIARY_TIMEOUT_MS,
  AUTO_REVIEW_CANDIDATE_TIMEOUT_MS,
  AUTO_REVIEW_CHAIN_TIMEOUT_MS,
  AUTO_REVIEW_HANDOFF_TIMEOUT_MS,
  AUTO_REVIEW_ROUTER_GUARD_TIMEOUT_MS,
  AUTO_REVIEW_TOTAL_TIMEOUT_MS,
} from './autoReviewModelRouterCore.js';

type AutoReviewModelRouterDeps = Omit<AutoReviewModelRouterCoreDeps, 'candidates' | 'requestCandidate'>
  & Partial<Pick<AutoReviewModelRouterCoreDeps, 'candidates' | 'requestCandidate'>>;

export function createAutoReviewModelRouter(
  deps: AutoReviewModelRouterDeps,
): ReturnType<typeof createAutoReviewModelRouterCore> {
  return createAutoReviewModelRouterCore({
    ...deps,
    candidates: deps.candidates ?? DEDICATED_AUTO_REVIEW_CANDIDATES,
    requestCandidate: deps.requestCandidate ?? requestDedicatedAutoReviewCandidateText,
  });
}

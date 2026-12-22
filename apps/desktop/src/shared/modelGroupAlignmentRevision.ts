import {
  DEFAULT_MODEL_GROUP_TIER, modelGroupCandidateKey, modelGroupSourceKey, modelGroupWeight,
  type ModelGroupRoute, type ModelGroupSourceRoute,
} from './modelGroups.js';

export function modelGroupAlignmentRevision(route: ModelGroupRoute | ModelGroupSourceRoute): string {
  const sourceRoute = 'sources' in route ? route : undefined;
  const modelRoute = 'candidates' in route ? route : undefined;
  const exceptions = route.exceptions?.map(({ when, use }) => when.type === 'hours'
    ? [when.type, when.from, when.to, when.days, use === 'vision' ? use : use.routeId]
    : [when.type]);
  return JSON.stringify([
    route.id, route.strategy, route.autoSwitch !== false, route.reservePercent, route.effort, exceptions ?? [],
    sourceRoute?.sources.map(source => [
      modelGroupSourceKey(source), !!source.off, modelGroupWeight(source.weight), source.tier ?? DEFAULT_MODEL_GROUP_TIER,
      !!source.sameModelsOnly, !!source.allowCredits,
    ]),
    sourceRoute?.accountSettings?.map(account => [
      modelGroupSourceKey(account), account.off, account.weight, account.tier, account.allowCredits,
    ]) ?? [],
    sourceRoute?.sourceOrder ?? [],
    modelRoute?.parent && [modelRoute.parent.id, modelRoute.parent.model],
    modelRoute?.candidates.map(candidate => [
      modelGroupCandidateKey(candidate), !!candidate.off, modelGroupWeight(candidate.weight), candidate.tier ?? DEFAULT_MODEL_GROUP_TIER,
      candidate.effort, !!candidate.allowCredits, candidate.via && [
        candidate.via.key, candidate.via.strategy, candidate.via.weight, candidate.via.tier, candidate.via.reservePercent,
      ],
    ]),
  ]);
}

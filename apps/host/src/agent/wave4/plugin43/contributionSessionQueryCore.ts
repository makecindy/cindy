import { delistRequest } from '../../../../../desktop/src/shared/pluginContributionContract.js';
import { z } from 'zod';
import type { AuthorReply, AuthorReplyApproval, ReviewMarkReadInput, ReviewReadQuery } from '../../../../../desktop/src/main/plugin-contributions/apiCore.js';
import { throwIpcError } from '../../../../../desktop/src/main/utils/ipcValidate.js';
import type { HostPluginContribRuntime } from '../pluginContribRuntime.js';
import type { ContributionSessionCaller, ContributionSessionConfirmation } from './contributionSessionOriginCore.js';

type Contributions = HostPluginContribRuntime['contributions'];
type Scope = NonNullable<Parameters<Contributions['listMyPlugins']>[1]> & { assertDeliveryCurrent(): void };
export type ContributionSessionScoped = <T>(
  session: ContributionSessionCaller,
  run: (runtime: HostPluginContribRuntime, scope: Scope) => Promise<T>,
  writes?: boolean,
) => Promise<T>;

const id = z.string().min(1).max(256).refine(value => value !== '.' && value !== '..');
const cursor = z.string().max(4096).optional();
const list = z.object({
  query: z.string().max(200),
  filter: z.enum(['all', 'pending', 'needs_action', 'published']),
  cursor,
}).strict();
const page = z.object({ pluginId: id, cursor }).strict();
const submission = z.object({ pluginId: id, submissionId: id }).strict();
const target = z.object({ pluginId: id, releaseId: id }).strict();
const cancel = z.object({
  pluginId: id,
  release: z.object({ releaseId: id, sha256: z.string().regex(/^[a-f0-9]{64}$/), revision: z.string().datetime() }).strict(),
}).strict();

function parse<T>(schema: z.ZodType<T>, raw: unknown): T {
  const result = schema.safeParse(raw);
  if (!result.success) throwIpcError('INVALID_PARAMS', 'Invalid contribution request');
  return result.data;
}

export function createContributionSessionQueries(scoped: ContributionSessionScoped) {
  return {
    list(session: ContributionSessionCaller, raw: unknown) {
      const input = parse(list, raw);
      return scoped(session, (runtime, scope) => runtime.contributions.listMyPlugins(input, scope));
    },
    detail(session: ContributionSessionCaller, pluginId: unknown, next?: unknown) {
      const input = parse(page, { pluginId, cursor: next });
      return scoped(session, (runtime, scope) => runtime.contributions.myPluginDetail(input.pluginId, input.cursor, scope));
    },
    submission(session: ContributionSessionCaller, pluginId: unknown, submissionId: unknown) {
      const input = parse(submission, { pluginId, submissionId });
      return scoped(session, (runtime, scope) => runtime.contributions.myPluginSubmission(input.pluginId, input.submissionId, scope));
    },
    readReviews(session: ContributionSessionCaller, query: ReviewReadQuery) {
      return scoped(session, (runtime, scope) => runtime.contributions.readReviews(query, () => session.assert(), scope));
    },
    markReviewRead(session: ContributionSessionCaller, input: ReviewMarkReadInput) {
      return scoped(session, (runtime, scope) => runtime.contributions.markReviewRead(input, () => session.assert(), scope), true);
    },
    replyToReview(session: ContributionSessionCaller, input: AuthorReply, approve: AuthorReplyApproval) {
      return scoped(session, (runtime, scope) =>
        runtime.contributions.replyToReview(input, approve, () => session.assert(), scope), true);
    },
    reviewTarget(session: ContributionSessionCaller, pluginId: unknown, releaseId: unknown) {
      const input = parse(target, { pluginId, releaseId });
      return scoped(session, (runtime, scope) => runtime.contributions.myPluginReviewTarget(input.pluginId, input.releaseId, scope));
    },
    async delist(session: ContributionSessionCaller, raw: unknown) {
      const input = parse(delistRequest, raw);
      await session.assert();
      return scoped(session, (runtime, scope) => runtime.contributions.delistPlugin(input, async () => {
        scope.assertCurrent();
        await session.assert();
        scope.assertCurrent();
      }, scope), true);
    },
    async cancelReview(session: ContributionSessionCaller, pluginId: unknown, release: unknown, confirmed: ContributionSessionConfirmation) {
      const input = parse(cancel, { pluginId, release });
      if (confirmed.preparedId !== input.release.releaseId || confirmed.ghostId !== input.pluginId || confirmed.sha256 !== input.release.sha256)
        throwIpcError('CONTRIBUTION_REVISION_STALE', 'Refresh this version before cancelling its review');
      await session.assert();
      return scoped(session, (runtime, scope) => runtime.contributions.cancelPluginReview(input.pluginId, input.release, async () => {
        scope.assertCurrent();
        await session.assert();
        scope.assertCurrent();
      }, scope), true);
    },
  };
}

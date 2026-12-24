import type { GithubPrRefresh } from '../scheduler-host/webhook/github';
import { changesBetween, type PrFollowWatch } from './prFollowWatch';
import type { PrStatusService } from './prStatusService';
import { PR_GRAPHQL_BATCH_MAX } from './prSummary';

function query(url: string) {
  const match = /^https:\/\/github\.com\/([^/]+)\/([^/]+)\/pull\/(\d+)$/i.exec(url);
  return match ? { owner: match[1]!, repo: match[2]!, prNumber: Number(match[3]) } : null;
}

export async function cachedGithubPrHeads(service: PrStatusService, urls: readonly string[]): Promise<Record<string, string>> {
  const valid = urls.flatMap(url => { const pr = query(url); return pr ? [{ url, pr }] : []; });
  const statuses = await service.cachedStatuses(valid.map(item => item.pr));
  return Object.fromEntries(valid.flatMap(({ url }, index) => {
    const result = statuses[index];
    return result?.ok && result.headSha ? [[url, result.headSha]] : [];
  }));
}

export async function refreshGithubPrEvents(
  service: PrStatusService,
  watch: Pick<PrFollowWatch, 'notify' | 'observedSignature'> &
    Partial<Pick<PrFollowWatch, 'notifyChange' | 'needsCommentReconcile' | 'markCommentReconciled'>>,
  urls: readonly string[],
  isCurrent: () => boolean, refresh: GithubPrRefresh,
): Promise<void> {
  const notify = new Set(refresh.notify);
  const items = [...new Set(urls)].flatMap((url) => {
    const pr = query(url);
    return pr ? [{ url, pr }] : [];
  });
  if (items.length === 0) return;

  let firstTransientError: Error | null = null;
  for (let offset = 0; offset < items.length; offset += PR_GRAPHQL_BATCH_MAX) {
    if (!isCurrent()) return;
    const chunk = items.slice(offset, offset + PR_GRAPHQL_BATCH_MAX);
    const beforeSignatures = chunk.map(({ pr }) => watch.observedSignature(pr));
    let timer: ReturnType<typeof setTimeout> | undefined;
    let results;
    try {
      results = await Promise.race([
        service.getStatuses(chunk.map(({ pr }) => pr), { waitForFresh: true, refresh: true, respectBackoff: true }),
        new Promise<never>((_resolve, reject) => {
          timer = setTimeout(() => reject(new Error('PR_VERIFICATION_TIMEOUT')), 30_000);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      if (!isCurrent()) return;
      firstTransientError ??= error instanceof Error ? error : new Error('PR_VERIFICATION_FAILED');
      continue;
    } finally {
      if (timer) clearTimeout(timer);
    }
    if (!isCurrent()) return;
    if (results.length !== chunk.length) {
      firstTransientError ??= new Error('PR_VERIFICATION_FAILED');
      continue;
    }

    for (let i = 0; i < chunk.length; i += 1) {
      if (!isCurrent()) return;
      const { url, pr } = chunk[i]!;
      const result = results[i];
      if (!result?.ok) {
        const isolated =
          result?.reason === 'gh-sso-required' ||
          service.isPermissionOrSsoBackedOff?.(pr) === true;
        if (!isolated) {
          firstTransientError ??= new Error('PR_VERIFICATION_FAILED');
        }
        continue;
      }
      const before = beforeSignatures[i];
      const after = watch.observedSignature(pr);
      if (refresh.closed?.includes(url) && result.status === 'merged' && !result.metadata?.merged_at && before === undefined) {
        await watch.notifyChange?.(url, 'merged', isCurrent);
      }
      if (refresh.reviews?.includes(url) && !changesBetween(before, after).includes('review')) {
        await watch.notifyChange?.(url, 'review', isCurrent);
      }
      const updatedAt = typeof result.metadata?.updated_at === 'string' && result.metadata.updated_at
        ? result.metadata.updated_at
        : undefined;
      const changed = before !== undefined && changesBetween(before, after).length > 0;
      if (notify.has(url) && !changed) {
        if (refresh.reason === 'event' || !watch.notifyChange) {
          await watch.notify(url, isCurrent);
          if (isCurrent()) watch.markCommentReconciled?.(pr, updatedAt);
        } else if (before === undefined || (watch.needsCommentReconcile ? watch.needsCommentReconcile(pr, updatedAt) : true)) {
          await watch.notifyChange(url, 'reconcile', isCurrent);
          if (isCurrent()) watch.markCommentReconciled?.(pr, updatedAt);
        }
      } else if (changed && isCurrent()) {
        watch.markCommentReconciled?.(pr, updatedAt);
      }
    }
  }
  if (isCurrent() && firstTransientError) throw firstTransientError;
}

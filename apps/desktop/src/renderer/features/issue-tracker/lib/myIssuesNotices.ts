import type { MyIssuesResult } from '@/../shared/myIssues';

function hasRemoteData(data: MyIssuesResult): boolean {
  return data.items.some((item) => item.state !== 'unknown');
}

function platformNoticeKey(data: MyIssuesResult, reason: 'unavailable' | 'fetchFailed'): string {
  const suffix = hasRemoteData(data) ? 'PartialHint' : 'Hint';
  const base = reason === 'unavailable' ? 'platformUnavailable' : 'fetchFailed';
  return `issueTracker.mine.${base}${suffix}`;
}

export function canTrustEmptyList(data: MyIssuesResult): boolean {
  return (
    data.degraded === null && data.githubEnhancement !== null && !data.githubEnhancementFailed
  );
}

export function selectMyIssuesNotices(data: MyIssuesResult): string[] {
  const notices: string[] = [];

  if (data.degraded === 'platform-unavailable') {
    notices.push(platformNoticeKey(data, 'unavailable'));
  }
  if (data.degraded === 'not-signed-in') {
    notices.push('issueTracker.mine.notSignedInHint');
  }
  if (data.degraded === 'fetch-failed') {
    notices.push(platformNoticeKey(data, 'fetchFailed'));
  }
  if (data.githubEnhancementFailed) {
    notices.push(
      data.githubEnhancement?.source === 'ghost'
        ? 'issueTracker.mine.enhancementFailedHint'
        : 'issueTracker.mine.enhancementFailedGenericHint',
    );
  }
  if (data.truncated) {
    notices.push('issueTracker.mine.truncatedHint');
  }

  return notices;
}

export interface IssueConfirmDraft {
  title: string;
  body: string;
  type: 'bug' | 'feature';
  submissionIdentityKind?: 'platform' | 'github-user';
  publicName?: string;
}

const draftsBySession = new Map<string, Map<string, IssueConfirmDraft>>();

export function getIssueConfirmDraft(
  sessionId: string,
  requestId: string,
): IssueConfirmDraft | undefined {
  return draftsBySession.get(sessionId)?.get(requestId);
}

export function saveIssueConfirmDraft(
  sessionId: string,
  requestId: string,
  draft: IssueConfirmDraft,
): void {
  let sessionDrafts = draftsBySession.get(sessionId);
  if (!sessionDrafts) {
    sessionDrafts = new Map();
    draftsBySession.set(sessionId, sessionDrafts);
  }
  sessionDrafts.set(requestId, draft);
}

export function clearIssueConfirmDraft(sessionId: string, requestId: string): void {
  const sessionDrafts = draftsBySession.get(sessionId);
  if (!sessionDrafts) return;
  sessionDrafts.delete(requestId);
  if (sessionDrafts.size === 0) draftsBySession.delete(sessionId);
}

export function clearIssueConfirmDraftsForSession(sessionId: string): void {
  draftsBySession.delete(sessionId);
}

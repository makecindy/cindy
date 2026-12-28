import type { AudienceDraft } from '@cindy/plugin-protocol/audience-draft';
import type { AskQuestion } from '@cindy/maker-shared/interaction';

export interface AskUserDraft {
  answers: Record<string, string>;
  skippedKeys?: string[];
  confirmedKeys?: string[];
  currentIndex: number;
  customInput: string;
  questionsIdentity?: string;
  selectedLabels: string[];
  showCustomInput: boolean;
}

export interface PlanReviewDraft {
  feedback: string;
  feedbackOpen: boolean;
  planText: string;
}

const MAX_INTERACTION_DRAFTS = 64;

function setBoundedDraft<V>(map: Map<string, V>, key: string, value: V): void {
  map.delete(key);
  map.set(key, value);
  while (map.size > MAX_INTERACTION_DRAFTS) {
    const oldest = map.keys().next().value;
    if (oldest === undefined) break;
    map.delete(oldest);
  }
}

const publishDrafts = new Map<string, { sessionId: string; draft: AudienceDraft }>();

export function readPluginPublishDraft(sessionId: string, requestId: string): AudienceDraft | undefined {
  const entry = publishDrafts.get(requestId);
  return entry?.sessionId === sessionId ? entry.draft : undefined;
}

export function savePluginPublishDraft(sessionId: string, requestId: string, draft: AudienceDraft): void {
  setBoundedDraft(publishDrafts, requestId, { sessionId, draft });
}

export function clearPluginPublishDraft(requestId: string): void {
  publishDrafts.delete(requestId);
}

export function prunePluginPublishDrafts(sessionId: string, presentIds?: ReadonlySet<string>): void {
  for (const [id, entry] of publishDrafts) {
    if (entry.sessionId === sessionId && !presentIds?.has(id)) publishDrafts.delete(id);
  }
}

const askUserDrafts = new Map<string, AskUserDraft>();
const planReviewDrafts = new Map<string, PlanReviewDraft>();
export interface IssueConfirmDraft {
  title: string;
  body: string;
  type: 'bug' | 'feature';
  publicName: string;
  identityKind: 'platform' | 'github-user';
}
const issueConfirmDrafts = new Map<string, IssueConfirmDraft>();
export function readIssueConfirmDraft(id: string): IssueConfirmDraft | undefined {
  const draft = issueConfirmDrafts.get(id);
  return draft && { ...draft };
}
export function saveIssueConfirmDraft(id: string, draft: IssueConfirmDraft): void {
  setBoundedDraft(issueConfirmDrafts, id, { ...draft });
}
export function clearIssueConfirmDraft(id: string): void {
  issueConfirmDrafts.delete(id);
}

export function readAskUserDraft(requestId: string): AskUserDraft | null {
  const draft = askUserDrafts.get(requestId);
  return draft ? cloneDraft(draft) : null;
}

export function askQuestionsIdentity(questions: AskQuestion[]): string {
  return JSON.stringify(questions.map((question) => [
    question.id,
    question.question,
    question.header,
    question.multiSelect,
    question.answerConstraints,
    (question.options ?? []).map((option) => [option.label, option.description, option.preview]),
  ]));
}

export function readAskUserDraftFor(requestId: string, questionsIdentity: string): AskUserDraft | null {
  const draft = readAskUserDraft(requestId);
  return draft?.questionsIdentity === questionsIdentity ? draft : null;
}

export function saveAskUserDraft(requestId: string, draft: AskUserDraft): void {
  if (!requestId) return;
  setBoundedDraft(askUserDrafts, requestId, cloneDraft(draft));
}

export function clearAskUserDraft(requestId: string): void {
  askUserDrafts.delete(requestId);
}

export interface AskFollowUpDraft {
  draftAnswers: Record<string, string>;
  multiSelections: Record<string, string[]>;
  customTexts: Record<string, string>;
}

interface AskFollowUpDraftRevision extends AskFollowUpDraft {
  revision: symbol;
}

type AskFollowUpDraftClearListener = (revision: symbol | null) => void;
const askFollowUpDrafts = new Map<string, AskFollowUpDraftRevision>();
const askFollowUpDraftClearListeners = new Map<string, Set<AskFollowUpDraftClearListener>>();

export function readAskFollowUpDraft(key: string): AskFollowUpDraftRevision | null {
  const saved = askFollowUpDrafts.get(key);
  return saved ? { ...cloneAskFollowUpDraft(saved), revision: saved.revision } : null;
}
export function saveAskFollowUpDraft(key: string, draft: AskFollowUpDraft): symbol {
  const revision = Symbol();
  setBoundedDraft(askFollowUpDrafts, key, { ...cloneAskFollowUpDraft(draft), revision });
  return revision;
}
export function subscribeAskFollowUpDraftClear(key: string, listener: AskFollowUpDraftClearListener): () => void {
  const listeners = askFollowUpDraftClearListeners.get(key) ?? new Set<AskFollowUpDraftClearListener>();
  listeners.add(listener);
  askFollowUpDraftClearListeners.set(key, listeners);
  return () => {
    listeners.delete(listener);
    if (!listeners.size) askFollowUpDraftClearListeners.delete(key);
  };
}
export function clearAskFollowUpDraftIfRevision(key: string, revision: symbol | undefined): void {
  if (revision !== undefined && askFollowUpDrafts.get(key)?.revision === revision) {
    askFollowUpDrafts.delete(key);
    askFollowUpDraftClearListeners.get(key)?.forEach((listener) => listener(revision));
  }
}

export function readPlanReviewDraft(requestId: string): PlanReviewDraft | null {
  const draft = planReviewDrafts.get(requestId);
  return draft ? clonePlanReviewDraft(draft) : null;
}

export function savePlanReviewDraft(requestId: string, draft: PlanReviewDraft): void {
  if (!requestId) return;
  setBoundedDraft(planReviewDrafts, requestId, clonePlanReviewDraft(draft));
}

export function clearPlanReviewDraft(requestId: string): void {
  planReviewDrafts.delete(requestId);
}

export function clearAllInteractionDrafts(): void {
  askUserDrafts.clear();
  askFollowUpDrafts.clear();
  planReviewDrafts.clear();
  issueConfirmDrafts.clear();
  publishDrafts.clear();
  for (const listeners of askFollowUpDraftClearListeners.values()) {
    listeners.forEach((listener) => listener(null));
  }
}

function cloneAskFollowUpDraft(draft: AskFollowUpDraft): AskFollowUpDraft {
  const multiSelections: Record<string, string[]> = {};
  for (const [key, labels] of Object.entries(draft.multiSelections)) multiSelections[key] = [...labels];
  return {
    draftAnswers: { ...draft.draftAnswers },
    multiSelections,
    customTexts: { ...draft.customTexts },
  };
}

function cloneDraft(draft: AskUserDraft): AskUserDraft {
  return {
    answers: { ...draft.answers },
    ...(draft.confirmedKeys !== undefined ? { confirmedKeys: [...draft.confirmedKeys] } : {}),
    ...(draft.skippedKeys?.length ? { skippedKeys: [...draft.skippedKeys] } : {}),
    currentIndex: Math.max(0, Math.floor(draft.currentIndex)),
    customInput: draft.customInput,
    ...(draft.questionsIdentity !== undefined ? { questionsIdentity: draft.questionsIdentity } : {}),
    selectedLabels: [...draft.selectedLabels],
    showCustomInput: draft.showCustomInput,
  };
}

function clonePlanReviewDraft(draft: PlanReviewDraft): PlanReviewDraft {
  return {
    feedback: draft.feedback,
    feedbackOpen: draft.feedbackOpen,
    planText: draft.planText,
  };
}

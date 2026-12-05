import { FollowUpAnswer, Question, QuestionHistory, QuestionHistoryItem, Row } from './workspace';
export function questionHistoryLinks(rows: Row[], queued?: string[], originId?: string): Row[];
export function followUpField(item: QuestionHistoryItem, drafts: FollowUpAnswer[]): Question;
export function editFollowUp(receipt: QuestionHistory, drafts: FollowUpAnswer[], key: string, value: string, select: boolean): FollowUpAnswer[];
export function canSubmitFollowUp(receipt: QuestionHistory, drafts: FollowUpAnswer[]): boolean;

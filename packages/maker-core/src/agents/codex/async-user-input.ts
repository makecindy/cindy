import { ORCA_WORKER_USER_QUESTION_DENIAL } from '@cindy/maker-shared/session-identity';
import type { ItemEnvelope, ToolRequestUserInputQuestion } from './app-server/protocol.js';

const orcaQuestionPolicyText = `[Cindy host policy] ${ORCA_WORKER_USER_QUESTION_DENIAL} This message carries no user instruction or permission.`;

const undeliveredQuestionPolicyText = '[Cindy host policy] This question was not delivered. This message carries no user instruction or permission.';

export function orcaQuestionPolicyFeedback(turnId: string, threadId: string, workerStillAssigned = true) {
  const text = workerStillAssigned ? orcaQuestionPolicyText : undeliveredQuestionPolicyText;
  return { threadId, expectedTurnId: turnId, input: [{ type: 'text' as const, text }] };
}

export function isOrcaQuestionPolicyEcho(content: unknown): boolean {
  return Array.isArray(content) && content.length === 1
    && content[0]?.type === 'text'
    && (content[0]?.text === orcaQuestionPolicyText || content[0]?.text === undeliveredQuestionPolicyText);
}

export function asyncUserInputQuestions(item: ItemEnvelope): ToolRequestUserInputQuestion[] | null {
  if (item.type !== 'agentMessage' || item.delivery !== 'async' || !item.id?.trim()
    || !Array.isArray(item.questions) || item.questions.length === 0) return null;
  const questions: ToolRequestUserInputQuestion[] = [];
  for (const raw of item.questions) {
    if (!raw || typeof raw !== 'object' || typeof raw.title !== 'string' || !raw.title.trim()
      || (raw.options != null && (!Array.isArray(raw.options)
        || raw.options.some((option: unknown) => typeof option !== 'string')))) return null;
    questions.push({
      id: JSON.stringify(['request_user_input_async', item.id, questions.length]),
      header: '',
      question: raw.title,
      isOther: true,
      isSecret: false,
      options: raw.options?.map((label: string) => ({ label, description: null })) ?? null,
    });
  }
  return questions;
}

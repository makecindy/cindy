import { REMOTE_DECISION_MAX_QUESTIONS, REMOTE_TEXT_DECISION_MAX_QUESTIONS } from '@cindy/device-link';
import type { DecisionModelExecution } from '../../shared/decisionModels.js';

export const OPENAI_DECISION_MODEL = 'gpt-6-luna';
export const OPENAI_DECISION_ORIGIN = 'https://api.openai.com';
export const OPENAI_DECISION_ENDPOINT = `${OPENAI_DECISION_ORIGIN}/v1/decisions`;

export const SYSTEM_ONE_DECISION_PROTOCOL = 'typesafe-system-one';
export const SYSTEM_ONE_DECISION_PATH = '/v1/systemone';

export const OPENAI_DECISION_EXECUTION = {
  execution_mode: 'native',
  capabilities: { images: true, box: false, max_questions: REMOTE_DECISION_MAX_QUESTIONS },
} as const satisfies DecisionModelExecution;

export const SYSTEM_ONE_DECISION_EXECUTION = {
  execution_mode: 'native',
  capabilities: { images: true, box: false, max_questions: REMOTE_DECISION_MAX_QUESTIONS },
} as const satisfies DecisionModelExecution;

export const SIMULATED_DECISION_EXECUTION = {
  execution_mode: 'llm_simulated',
  capabilities: { images: false, box: false, max_questions: REMOTE_TEXT_DECISION_MAX_QUESTIONS },
} as const satisfies DecisionModelExecution;

export function unprefixDecisionModelId(id: string): string {
  return id.replace(/^chatgpt\//, '');
}

export function decisionsNativeFirst(a: DecisionModelExecution, b: DecisionModelExecution): number {
  return Number(b.execution_mode === 'native') - Number(a.execution_mode === 'native');
}

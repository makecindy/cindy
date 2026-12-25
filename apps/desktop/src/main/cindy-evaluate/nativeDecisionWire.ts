import { usageTokenCount } from '../../shared/auxiliaryUsage.js';
import type { NativeDecisionUsage } from '../../shared/decisionModels.js';
import { isRecord, type DecisionQuestion } from './decisionQuestions.js';

export function toQuestion(question: DecisionQuestion, name: string) {
  const { instructions } = question;
  if (question.type === 'noul') {
    const criteria = [instructions];
    if (question.criteria?.true) criteria.push(`The condition is true when: ${question.criteria.true}`);
    if (question.criteria?.false) criteria.push(`The condition is false when: ${question.criteria.false}`);
    return { name, type: 'predicate', instructions: criteria.join('\n') };
  }
  if (question.type === 'choice') {
    return { name, type: 'choice', instructions,
      choices: question.options.map(([value, description]) => ({ value, description })) };
  }
  return { name, type: 'score', instructions,
    levels: question.levels.map((description, index) => ({ label: String(index), description })) };
}

export function toInput(state: unknown) {
  if (typeof state === 'string') return state;
  if (!Array.isArray(state) || !state.length) return JSON.stringify(state);
  return [{ role: 'user', content: state.map(item => {
    if (isRecord(item) && item.type === 'image_url' && isRecord(item.image_url)) {
      return { type: 'input_image', image_url: item.image_url.url };
    }
    const text = isRecord(item) && item.type === 'text' && typeof item.text === 'string'
      ? item.text : typeof item === 'string' ? item : JSON.stringify(item);
    return { type: 'input_text', text };
  }) }];
}

function isProbability(value: unknown): value is number {
  return typeof value === 'number' && value >= 0 && value <= 1;
}

function readProbabilities(raw: unknown, values: Array<string | number>): Record<string, number> | null {
  if (!Array.isArray(raw) || raw.length !== values.length) return null;
  const remaining = new Set(values);
  const entries: Array<[string, number]> = [];
  for (const item of raw) {
    if (!isRecord(item) || !isProbability(item.probability)
      || (typeof item.value !== 'string' && typeof item.value !== 'number')
      || !remaining.delete(item.value)) return null;
    entries.push([String(item.value), item.probability]);
  }
  return Object.fromEntries(entries);
}

function readAnswer(answer: Record<string, unknown>, question: DecisionQuestion): unknown {
  if (question.type === 'noul') {
    return answer.type === 'predicate' && isProbability(answer.probability)
      ? { type: 'noul', noul: answer.probability } : null;
  }
  if (answer.type !== question.type || !isProbability(answer.confidence)) return null;
  const { confidence } = answer;
  if (question.type === 'choice') {
    const probabilities = readProbabilities(answer.probabilities, question.options.map(([value]) => value));
    return probabilities && typeof answer.choice === 'string' && Object.hasOwn(probabilities, answer.choice)
      ? { type: 'choice', choice: answer.choice, probabilities, confidence } : null;
  }
  const probabilities = readProbabilities(answer.probabilities, question.levels.map((_, index) => index));
  const { score } = answer;
  if (!probabilities || typeof score !== 'number' || !Number.isFinite(score) || score < 0 || score > question.levels.length - 1) return null;
  const legend = Object.fromEntries(question.levels.map((label, index) => [String(index), label]));
  return { type: 'score', score, probabilities, confidence, legend };
}

export function readAnswers(raw: unknown, questions: ReadonlyMap<string, DecisionQuestion>): Record<string, unknown> | null {
  if (!Array.isArray(raw) || raw.length !== questions.size) return null;
  const byName = new Map<string, Record<string, unknown>>();
  for (const item of raw) {
    if (!isRecord(item) || typeof item.name !== 'string' || byName.has(item.name)) return null;
    byName.set(item.name, item);
  }
  const answers: Array<[string, unknown]> = [];
  for (const [index, [id, question]] of [...questions].entries()) {
    const answer = byName.get(`q${index}`);
    const parsed = answer && readAnswer(answer, question);
    if (!parsed) return null;
    answers.push([id, parsed]);
  }
  return Object.fromEntries(answers);
}

export function readUsage(raw: unknown): NativeDecisionUsage | null {
  if (!isRecord(raw) || raw.output_tokens !== 0) return null;
  const input = usageTokenCount(raw.input_tokens);
  if (input === undefined) return null;
  const details = isRecord(raw.input_tokens_details) ? raw.input_tokens_details : {};
  const cached = usageTokenCount(details.cached_tokens) ?? 0;
  const writes = usageTokenCount(details.cache_write_tokens) ?? 0;
  if (cached + writes > input) return null;
  return { input_tokens: input, output_tokens: 0, cached_tokens: cached, cache_write_tokens: writes };
}

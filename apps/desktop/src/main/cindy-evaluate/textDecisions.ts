export const TEXT_DECISION_MAX_QUESTIONS = 40;
export const TEXT_DECISION_MAX_STATE_CHARS = 48_000;
const MAX_OPTIONS = 20;
const MAX_LEVELS = 10;
const MAX_REPLY_TOKENS = 8192;

type TextQuestion =
  | { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: 'choice'; instructions: string; options: [string, string][] }
  | { type: 'score'; instructions: string; levels: string[] };

function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function hasImage(state: unknown): boolean {
  return Array.isArray(state) && state.some(item => isRecord(item) && item.type === 'image_url');
}

function readQuestion(raw: unknown): TextQuestion | string {
  if (!isRecord(raw)) return '问题格式无效';
  const instructions = raw.instructions;
  if (typeof instructions !== 'string') return '问题必须提供 instructions';
  if (raw.type === 'box') return '所选模型不支持 box 题，请换用 Cindy AI 的决策模型';
  if (raw.type === 'noul') {
    if (raw.criteria === undefined) return { type: 'noul', instructions };
    if (!isRecord(raw.criteria)) return 'noul 的 criteria 只能写 true、false 两项说明';
    const { true: yes, false: no } = raw.criteria;
    if ((yes !== undefined && typeof yes !== 'string') || (no !== undefined && typeof no !== 'string')) return 'noul 的 criteria 只能写 true、false 两项说明';
    return { type: 'noul', instructions, criteria: { true: yes as string | undefined, false: no as string | undefined } };
  }
  if (raw.type === 'choice') {
    if (!isRecord(raw.criteria)) return 'choice 必须提供 criteria 选项';
    const options = Object.entries(raw.criteria);
    if (!options.length || options.length > MAX_OPTIONS || options.some(([, label]) => typeof label !== 'string')) {
      return `choice 需要 1–${MAX_OPTIONS} 个文字选项`;
    }
    return { type: 'choice', instructions, options: options as [string, string][] };
  }
  if (raw.type === 'score') {
    const levels = raw.criteria;
    if (!Array.isArray(levels) || levels.length < 2 || levels.length > MAX_LEVELS || levels.some(level => typeof level !== 'string')) {
      return `score 需要 2–${MAX_LEVELS} 个从低到高的等级说明`;
    }
    return { type: 'score', instructions, levels: levels as string[] };
  }
  return '问题必须提供合法 type';
}

export type TextDecisionPlan = { prompt: string; maxTokens: number; questions: Map<string, TextQuestion> };

export function planTextDecisions(questions: Record<string, unknown>, state: unknown): TextDecisionPlan | string {
  const entries = Object.entries(questions);
  if (entries.length > TEXT_DECISION_MAX_QUESTIONS) return `所选模型单次最多 ${TEXT_DECISION_MAX_QUESTIONS} 道题`;
  if (hasImage(state)) return '所选模型不支持图片材料，请换用 Cindy AI 的决策模型';
  const material = typeof state === 'string' ? state : JSON.stringify(state);
  if (material.length > TEXT_DECISION_MAX_STATE_CHARS) return `所选模型的判断材料不能超过 ${TEXT_DECISION_MAX_STATE_CHARS} 个字符`;
  const parsed = new Map<string, TextQuestion>();
  for (const [id, raw] of entries) {
    const question = readQuestion(raw);
    if (typeof question === 'string') return question;
    parsed.set(id, question);
  }
  const lines: string[] = [];
  const example: [string, unknown][] = [];
  let slots = 0;
  for (const [id, question] of parsed) {
    if (question.type === 'noul') {
      lines.push(`[${JSON.stringify(id)}] yes/no: ${question.instructions}`);
      if (question.criteria?.true) lines.push(`  true means: ${question.criteria.true}`);
      if (question.criteria?.false) lines.push(`  false means: ${question.criteria.false}`);
      lines.push('  answer: {"p": probability that it is true, from 0 to 1}');
      example.push([id, { p: 0.5 }]);
      slots += 1;
    } else if (question.type === 'choice') {
      lines.push(`[${JSON.stringify(id)}] single choice: ${question.instructions}`);
      for (const [value, label] of question.options) lines.push(`  - ${JSON.stringify(value)}: ${label}`);
      lines.push('  answer: an object giving every option id its probability, summing to 1');
      example.push([id, Object.fromEntries(question.options.map(([value]) => [value, 0]))]);
      slots += question.options.length;
    } else {
      lines.push(`[${JSON.stringify(id)}] graded score: ${question.instructions}`);
      question.levels.forEach((label, index) => lines.push(`  - "${index}": ${label}`));
      lines.push('  levels go from lowest ("0") to highest');
      lines.push('  answer: an object giving every level index its probability, summing to 1');
      example.push([id, Object.fromEntries(question.levels.map((_, index) => [String(index), 0]))]);
      slots += question.levels.length;
    }
  }
  const shape = JSON.stringify(Object.fromEntries(example));
  const needed = Math.ceil((Buffer.byteLength(shape, 'utf8') + slots * 6) / 3);
  if (needed > MAX_REPLY_TOKENS) return '问题或选项的 ID 太长，所选模型无法完整作答，请缩短 ID 或减少题目';
  const prompt = [
    'You are a decision model. Read the material and answer every question with calibrated probabilities.',
    'Judge only from the material. Do not explain. Reply with exactly one JSON object and nothing else.',
    '',
    '<material>',
    material,
    '</material>',
    '',
    'Questions:',
    ...lines,
    '',
    `Reply shape (replace the numbers): ${shape}`,
  ].join('\n');
  return { prompt, maxTokens: Math.min(MAX_REPLY_TOKENS, 256 + needed * 2), questions: parsed };
}

function own(record: Record<string, unknown>, key: string): unknown {
  return Object.hasOwn(record, key) ? record[key] : undefined;
}

function round(value: number): number {
  return Math.round(value * 10_000) / 10_000;
}

function probability(value: unknown): number | null {
  if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
  if (value <= 1) return value;
  return value <= 100 ? value / 100 : null;
}

function distribution(raw: unknown, keys: readonly string[]): Record<string, number> | null {
  if (!isRecord(raw) && !Array.isArray(raw)) return null;
  const values: number[] = [];
  for (const [index, key] of keys.entries()) {
    const value = (Array.isArray(raw) ? raw[index] : own(raw, key)) ?? 0;
    if (typeof value !== 'number' || !Number.isFinite(value) || value < 0) return null;
    values.push(value);
  }
  const total = values.reduce((sum, value) => sum + value, 0);
  if (!(total > 0)) return null;
  return Object.fromEntries(keys.map((key, index) => [key, round(values[index] / total)]));
}

function strongest(probabilities: Record<string, number>): [string, number] {
  return Object.entries(probabilities).reduce((best, entry) => entry[1] > best[1] ? entry : best);
}

function extractJson(text: string): unknown {
  const start = text.indexOf('{');
  const end = text.lastIndexOf('}');
  if (start < 0 || end <= start) return null;
  try { return JSON.parse(text.slice(start, end + 1)); } catch { return null; }
}

export function readTextDecisionAnswers(text: string, plan: TextDecisionPlan): Record<string, unknown> | null {
  const reply = extractJson(text);
  if (!isRecord(reply)) return null;
  const answers: [string, unknown][] = [];
  for (const [id, question] of plan.questions) {
    const raw = own(reply, id);
    if (question.type === 'noul') {
      const value = probability(isRecord(raw) ? raw.p : raw);
      if (value === null) return null;
      answers.push([id, { type: 'noul', noul: round(value) }]);
    } else if (question.type === 'choice') {
      if (Array.isArray(raw) && raw.length !== question.options.length) return null;
      const probabilities = distribution(raw, question.options.map(([value]) => value));
      if (!probabilities) return null;
      const [choice, confidence] = strongest(probabilities);
      answers.push([id, { type: 'choice', choice, confidence, probabilities }]);
    } else {
      const keys = question.levels.map((_, index) => String(index));
      const probabilities = distribution(raw, keys);
      if (!probabilities) return null;
      const [, confidence] = strongest(probabilities);
      const score = round(keys.reduce((sum, key, index) => sum + index * probabilities[key], 0));
      answers.push([id, { type: 'score', score, confidence, probabilities,
        legend: Object.fromEntries(question.levels.map((label, index) => [String(index), label])) }]);
    }
  }
  return Object.fromEntries(answers);
}

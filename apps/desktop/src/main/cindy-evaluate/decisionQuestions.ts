const MAX_LEVELS = 10;

export type DecisionQuestion =
  | { type: 'noul'; instructions: string; criteria?: { true?: string; false?: string } }
  | { type: 'choice'; instructions: string; options: [string, string][] }
  | { type: 'score'; instructions: string; levels: string[] };

export function isRecord(value: unknown): value is Record<string, unknown> {
  return Boolean(value) && typeof value === 'object' && !Array.isArray(value);
}

function readQuestion(raw: unknown, minOptions: number, maxOptions: number): DecisionQuestion | string {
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
    if (options.length < minOptions || options.length > maxOptions || options.some(([, label]) => typeof label !== 'string')) {
      return `choice 需要 ${minOptions}–${maxOptions} 个文字选项`;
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

export function readDecisionQuestions(questions: Record<string, unknown>, limits: {
  maxQuestions: number; minOptions: number; maxOptions: number;
}): Map<string, DecisionQuestion> | string {
  const entries = Object.entries(questions);
  if (entries.length === 0) return 'decisions 必须提供至少一道题';
  if (entries.length > limits.maxQuestions) return `所选模型单次最多 ${limits.maxQuestions} 道题`;
  const parsed = new Map<string, DecisionQuestion>();
  for (const [id, raw] of entries) {
    const question = readQuestion(raw, limits.minOptions, limits.maxOptions);
    if (typeof question === 'string') return question;
    parsed.set(id, question);
  }
  return parsed;
}

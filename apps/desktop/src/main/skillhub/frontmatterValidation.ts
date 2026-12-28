import { parseFrontmatterDocument } from '@cindy/frontmatter';

export type MdKind = 'skill' | 'command' | 'agent' | 'sibling';

export interface FrontmatterIssue {
  field: string;
  message: string;
}

interface FieldRule {
  required?: boolean;
  validate?: (value: unknown) => string | null;
}

const isNonEmptyString = (v: unknown): v is string =>
  typeof v === 'string' && v.trim().length > 0;

const SKILL_RULES: Record<string, FieldRule> = {
  name: {
    required: true,
    validate: (v) =>
      isNonEmptyString(v) ? null : 'name 必填,且为非空字符串',
  },
  description: {
    required: true,
    validate: (v) =>
      isNonEmptyString(v) ? null : 'description 必填,且为非空字符串',
  },
  version: {
    validate: (v) =>
      v == null || typeof v === 'string' || typeof v === 'number'
        ? null
        : 'version 应为字符串或数字',
  },
};

const COMMAND_RULES: Record<string, FieldRule> = {
  description: {
    validate: (v) =>
      v == null || isNonEmptyString(v)
        ? null
        : 'description 应为非空字符串(或省略)',
  },
};

function rulesFor(kind: MdKind): Record<string, FieldRule> | null {
  if (kind === 'skill') return SKILL_RULES;
  if (kind === 'command') return COMMAND_RULES;
  return null;
}

function validateParsed(
  frontmatter: Record<string, unknown> | null | undefined,
  kind: MdKind,
): FrontmatterIssue[] {
  const rules = rulesFor(kind);
  if (!rules) return [];
  const issues: FrontmatterIssue[] = [];
  const fm = frontmatter ?? {};
  for (const [field, rule] of Object.entries(rules)) {
    const value = fm[field];
    if (rule.required && (value == null || value === '')) {
      issues.push({ field, message: `${field} 必填` });
      continue;
    }
    if (rule.validate) {
      const msg = rule.validate(value);
      if (msg) issues.push({ field, message: msg });
    }
  }
  return issues;
}

export function parseAndValidateFrontmatter(
  content: string,
  kind: MdKind,
): { issues: FrontmatterIssue[] } {
  let data: Record<string, unknown> | null = null;
  try {
    data = (parseFrontmatterDocument(content).data as Record<string, unknown>) ?? null;
  } catch {
    return { issues: [] };
  }
  return { issues: validateParsed(data, kind) };
}

import { InvalidArgsFeedback } from './shared/invalidArgs.js';
import { z } from 'zod';
import { coerceArgsForZodSchema } from './shared/coerceSchemaArgs.js';
import { ensureZodDefaultLocale } from './shared/zodLocale.js';

export type FeishuBotToolCategory = 'bot';

export type FeishuBotToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface FeishuBotToolResult {
  content: FeishuBotToolContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export type FeishuBotToolHandler<T = Record<string, unknown>> = (
  args: T,
) => Promise<FeishuBotToolResult>;

export interface FeishuBotToolDef {
  name: string;
  category: FeishuBotToolCategory;
  description: string;
  rules?: string[];
  inputShape: z.ZodRawShape;
  handler: FeishuBotToolHandler;
}

export interface FeishuBotToolSummary {
  name: string;
  category: FeishuBotToolCategory;
  description: string;
  rules?: string[];
}

export class FeishuBotToolRegistry {
  constructor(private readonly invalidArgs = new InvalidArgsFeedback()) {}

  private readonly tools = new Map<string, FeishuBotToolDef>();

  register<T extends z.ZodRawShape>(def: {
    name: string;
    category: FeishuBotToolCategory;
    description: string;
    rules?: string[];
    inputShape: T;
    handler: FeishuBotToolHandler<{ [K in keyof T]: z.infer<T[K]> }>;
  }): void {
    if (this.tools.has(def.name)) {
      throw new Error(`[cindy_feishuBotToolRegistry] duplicate tool name: ${def.name}`);
    }
    this.tools.set(def.name, def as unknown as FeishuBotToolDef);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): FeishuBotToolDef | undefined {
    return this.tools.get(name);
  }

  list(category?: FeishuBotToolCategory): FeishuBotToolSummary[] {
    const all: FeishuBotToolSummary[] = [];
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      all.push({
        name: t.name,
        category: t.category,
        description: t.description,
        ...(t.rules && t.rules.length > 0 ? { rules: t.rules } : {}),
      });
    }
    return all;
  }

  collectRuleKeys(category?: FeishuBotToolCategory): string[] {
    const set = new Set<string>();
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      for (const k of t.rules ?? []) set.add(k);
    }
    return Array.from(set);
  }

  listCategories(): FeishuBotToolCategory[] {
    const set = new Set<FeishuBotToolCategory>();
    for (const t of this.tools.values()) set.add(t.category);
    return Array.from(set);
  }

  async call(name: string, rawArgs: unknown): Promise<FeishuBotToolResult> {
    const def = this.tools.get(name);
    if (!def) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              errorCode: 'UNKNOWN_TOOL',
              data: {
                requested: name,
                available: Array.from(this.tools.keys()),
                hint: '调用 list_tools 查看完整工具列表',
              },
            }),
          },
        ],
        isError: true,
      };
    }

    ensureZodDefaultLocale();
    const objSchema = z.strictObject(def.inputShape);
    const parsed = objSchema.safeParse(coerceArgsForZodSchema(rawArgs ?? {}, objSchema));
    if (!parsed.success) {
      return {
        content: [
          {
            type: 'text',
            text: JSON.stringify({
              ok: false,
              errorCode: 'INVALID_ARGS',
              data: this.invalidArgs.describe(name, rawArgs, parsed.error.issues, objSchema),
            }),
          },
        ],
        isError: true,
      };
    }

    return def.handler(parsed.data as Record<string, unknown>);
  }
}

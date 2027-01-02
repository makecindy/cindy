import { InvalidArgsFeedback } from './shared/invalidArgs.js';
import { z } from 'zod';
import { ensureZodDefaultLocale } from './shared/zodLocale.js';

export type SchedulerToolCategory = 'scheduler';

export type SchedulerToolContentBlock =
  | { type: 'text'; text: string }
  | { type: 'image'; data: string; mimeType: string };

export interface SchedulerToolResult {
  content: SchedulerToolContentBlock[];
  isError?: boolean;
  [k: string]: unknown;
}

export type SchedulerToolHandler<T = Record<string, unknown>> = (
  args: T,
) => Promise<SchedulerToolResult>;

export interface SchedulerToolDef {
  name: string;
  category: SchedulerToolCategory;
  description: string;
  rules?: string[];
  inputShape: z.ZodRawShape;
  handler: SchedulerToolHandler;
}

export interface SchedulerToolSummary {
  name: string;
  category: SchedulerToolCategory;
  description: string;
  params: string[];
  rules?: string[];
}

function summarizeInputParams(inputShape: z.ZodRawShape): string[] {
  return Object.entries(inputShape).map(([key, schema]) => {
    const optional = schema instanceof z.ZodType && schema.isOptional();
    return optional ? `${key}?` : key;
  });
}

export class SchedulerToolRegistry {
  constructor(private readonly invalidArgs = new InvalidArgsFeedback()) {}

  private readonly tools = new Map<string, SchedulerToolDef>();
  private readonly compiledSchemas = new Map<string, z.ZodObject<z.ZodRawShape>>();

  register<T extends z.ZodRawShape>(def: {
    name: string;
    category: SchedulerToolCategory;
    description: string;
    rules?: string[];
    inputShape: T;
    handler: SchedulerToolHandler<{ [K in keyof T]: z.infer<T[K]> }>;
  }): void {
    if (this.tools.has(def.name)) {
      throw new Error(`[cindy_schedulerToolRegistry] duplicate tool name: ${def.name}`);
    }
    this.compiledSchemas.delete(def.name);
    this.tools.set(def.name, def as unknown as SchedulerToolDef);
  }

  has(name: string): boolean {
    return this.tools.has(name);
  }

  get(name: string): SchedulerToolDef | undefined {
    return this.tools.get(name);
  }

  list(category?: SchedulerToolCategory): SchedulerToolSummary[] {
    const all: SchedulerToolSummary[] = [];
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      all.push({
        name: t.name,
        category: t.category,
        description: t.description,
        params: summarizeInputParams(t.inputShape),
        ...(t.rules && t.rules.length > 0 ? { rules: t.rules } : {}),
      });
    }
    return all;
  }

  collectRuleKeys(category?: SchedulerToolCategory): string[] {
    const set = new Set<string>();
    for (const t of this.tools.values()) {
      if (category && t.category !== category) continue;
      for (const k of t.rules ?? []) set.add(k);
    }
    return Array.from(set);
  }

  listCategories(): SchedulerToolCategory[] {
    const set = new Set<SchedulerToolCategory>();
    for (const t of this.tools.values()) set.add(t.category);
    return Array.from(set);
  }

  async call(name: string, rawArgs: unknown): Promise<SchedulerToolResult> {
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
    let objSchema = this.compiledSchemas.get(def.name);
    if (!objSchema) {
      objSchema = z.strictObject(def.inputShape);
      this.compiledSchemas.set(def.name, objSchema);
    }
    const parsed = objSchema.safeParse(rawArgs ?? {});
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
